import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { MessageSavedWithoutTurnError } from '../agent-messaging/message-saved-error';
import {
  AgentChatSendAttempt,
  AgentTurnUnconfirmedError,
  registerPendingAgentSend,
} from '../canopy-runtime/agent-chat-send-attempt';
import { mainHostedTerminalInput } from '../canopy-runtime/daemon-chat-provider-event-route';
import { typedChatDaemonError } from '../canopy-runtime/daemon-chat-session';
import { AUTOMATION_CHAT_WAIT } from './automation-chat-turns';

type Target = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
>;

interface Handover {
  readonly target: Target;
  readonly text: string;
  readonly send: () => Promise<void>;
  sending?: Promise<void>;
}

const MAX_HANDOVERS = 256;
const CHAT_IS_BUSY = 'core.chat.ingest.turnNotHeld';
const handovers = new Map<string, Handover>();
const forgotten = new Set<string>();

export const HANDOVER_CHANGED_MESSAGE =
  "This message wasn't sent, because it no longer matches the one that was scheduled. To send this text yourself, copy it into a new message.";

function isBusy(thrown: unknown): boolean {
  const error = typedChatDaemonError(thrown);
  return (
    error instanceof CanopyOperationError && error.payload.code === CHAT_IS_BUSY
  );
}

const mayBeSaved = (error: unknown): boolean =>
  error instanceof MessageSavedWithoutTurnError ||
  error instanceof AgentTurnUnconfirmedError;

async function takeFromTerminal(
  target: Target,
  mutationId: string,
  beforeCommit: (() => void) | undefined,
): Promise<void> {
  const attempt = new AgentChatSendAttempt(target.userMessageId, {
    ...(beforeCommit && { assertCurrent: beforeCommit }),
  });
  const unregister = registerPendingAgentSend(target, attempt);
  const { pausesMs } = AUTOMATION_CHAT_WAIT;
  try {
    for (let refusals = 0; ; refusals += 1) {
      attempt.assertCurrent();
      try {
        await mainHostedTerminalInput(target, { action: 'claim', mutationId });
        return;
      } catch (error) {
        if (!isBusy(error)) throw error;
      }
      await pause(pausesMs[Math.min(refusals, pausesMs.length - 1)]);
    }
  } finally {
    unregister();
  }
}

export function noteTerminalHandover(
  target: Target,
  text: string,
  {
    beforeCommit,
    send,
  }: {
    readonly beforeCommit?: () => void;
    readonly send: () => Promise<void>;
  },
): void {
  const { userMessageId } = target;
  handovers.delete(userMessageId);
  forgotten.delete(userMessageId);
  handovers.set(userMessageId, {
    target,
    text,
    send: async () => {
      const mutationId = randomUUID();
      await takeFromTerminal(target, mutationId, beforeCommit);
      try {
        await send();
      } catch (error) {
        if (!mayBeSaved(error))
          await mainHostedTerminalInput(target, {
            action: 'restore',
            claimMutationId: mutationId,
          }).catch(() => undefined);
        throw error;
      }
    },
  });
  for (const oldest of handovers.keys()) {
    if (handovers.size <= MAX_HANDOVERS) break;
    handovers.delete(oldest);
    forgotten.add(oldest);
  }
}

export function forgetTerminalHandover({ userMessageId }: Target): void {
  handovers.delete(userMessageId);
}

export function terminalHandoverOf(
  request: Target & Pick<ChatSendMessageRequest, 'text'>,
): (() => Promise<void>) | 'refused' | undefined {
  const { userMessageId } = request;
  const handover = handovers.get(userMessageId);
  if (!handover) return forgotten.has(userMessageId) ? 'refused' : undefined;
  const { target, text } = handover;
  if (
    text !== request.text ||
    target.chatId !== request.chatId ||
    target.worktreeId !== request.worktreeId ||
    target.projectId !== request.projectId
  )
    return 'refused';
  return () =>
    (handover.sending ??= handover.send().catch((error: unknown) => {
      handover.sending = undefined;
      throw error;
    }));
}

export function resetTerminalHandoversForTests(): void {
  handovers.clear();
  forgotten.clear();
}

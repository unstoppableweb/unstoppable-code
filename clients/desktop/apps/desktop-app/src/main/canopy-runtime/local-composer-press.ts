import type {
  ChatSendMessageRequest,
  ChatSendRefusal,
} from '@canopy/desktop-shared/types';
import { BackgroundServiceRefusedBeforeSaveError } from '../agent-runs/background-service-refusal';
import { hasWaitingSend } from './daemon-chat-main-hosted-peer';
import { holdsDaemonLaunch } from './daemon-chat-send-launch';
import {
  claimedBefore,
  MainHostedDeliveryUnknownError,
  MainHostedPromptNotSentError,
  queuedPaired,
  sentHere,
  sentPrompts,
  turnKey,
  unsentMainHostedPrompt,
} from './main-hosted-prompts';
import { canonicalDaemonChatScope } from '../lib/cowork-migration-map';
import { leavesSendUnknown, notSentReason } from '../lib/send-failure';
import { desktopRunId } from '../lib/workspace-startup';
import { WorkflowChatSendRefusedError } from '../pipeline-editor/workflow-send-refusal';

interface Attempts {
  active: number;
  writes: number;
}

const attempts = new Map<string, Attempts>();

export function resetComposerAttemptsForTests(): void {
  attempts.clear();
}

function keyOf(request: ChatSendMessageRequest): string {
  const scope = canonicalDaemonChatScope({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  });
  return turnKey({ ...scope, chatId: request.chatId }, request.userMessageId);
}

export function assertNoComposerAttempt(request: ChatSendMessageRequest): void {
  if (attempts.has(keyOf(request))) throw new MainHostedDeliveryUnknownError();
}

export function earlierTryMayHaveArrived(
  request: ChatSendMessageRequest,
): boolean {
  const key = turnKey(request, request.userMessageId);
  if (sentHere.has(key) || sentPrompts.has(key)) return true;
  const unsent = unsentMainHostedPrompt(request);
  if (unsent) return !(unsent instanceof MainHostedPromptNotSentError);
  const tries = attempts.get(keyOf(request));
  return (
    (tries !== undefined && (tries.active > 1 || tries.writes > 0)) ||
    claimedBefore.has(key) ||
    queuedPaired.has(key) ||
    hasWaitingSend(request) ||
    holdsDaemonLaunch(request, request.userMessageId)
  );
}

export interface LocalComposerPress {
  readonly billing?: ChatSendMessageRequest['billing'];
  assertNoEarlierAttempt(): void;
  mayHaveWritten(): boolean;
  assertFresh(): void;
  disconnected(cause?: unknown): never;
  refusalOf(error: unknown): ChatSendRefusal | undefined;
  writing(): () => void;
  finish(): void;
}

export function beginComposerPress(
  request: ChatSendMessageRequest,
  createdIn: string | undefined,
): LocalComposerPress {
  const key = turnKey(request, request.userMessageId);
  const attemptKey = keyOf(request);
  const known = attempts.get(attemptKey);
  const state = known ?? { active: 0, writes: 0 };
  const first = !known && createdIn !== undefined && createdIn === desktopRunId;
  state.active++;
  attempts.set(attemptKey, state);
  function forgetIdle(): void {
    if (
      state.active === 0 &&
      state.writes === 0 &&
      attempts.get(attemptKey) === state
    )
      attempts.delete(attemptKey);
  }
  function hasEarlierAttempt(): boolean {
    return (
      known !== undefined ||
      state.active !== 1 ||
      state.writes !== 0 ||
      sentHere.has(key) ||
      sentPrompts.has(key) ||
      claimedBefore.has(key) ||
      queuedPaired.has(key) ||
      unsentMainHostedPrompt(request) !== undefined ||
      hasWaitingSend(request) ||
      holdsDaemonLaunch(request, request.userMessageId)
    );
  }
  function mayHaveWritten(): boolean {
    return !first || hasEarlierAttempt();
  }
  function assertFresh(): void {
    if (mayHaveWritten()) throw new MainHostedDeliveryUnknownError();
  }
  return {
    ...(request.billing && { billing: request.billing }),
    assertNoEarlierAttempt() {
      if (hasEarlierAttempt()) throw new MainHostedDeliveryUnknownError();
    },
    mayHaveWritten,
    assertFresh,
    disconnected(cause) {
      assertFresh();
      throw new BackgroundServiceRefusedBeforeSaveError(cause);
    },
    refusalOf(error) {
      if (
        mayHaveWritten() ||
        error instanceof MainHostedDeliveryUnknownError ||
        leavesSendUnknown(error)
      )
        return undefined;
      const { code, message } = new WorkflowChatSendRefusedError(
        notSentReason(error),
      );
      return { code, message };
    },
    writing() {
      state.writes++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        state.writes--;
        forgetIdle();
      };
    },
    finish() {
      state.active--;
      forgetIdle();
    },
  };
}

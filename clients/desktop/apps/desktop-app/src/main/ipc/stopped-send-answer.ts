import {
  IPC_CHANNELS,
  type ChatSendMessageResult,
} from '@canopy/desktop-shared/types';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { classifyError } from '@canopy/protocol/app-errors';
import { z } from 'zod';
import {
  forgetStoppedSend,
  mayHaveRunBefore,
  type SentMessage,
  stoppedSendEnd,
  StoppedSendReturnedError,
} from '../canopy-runtime/stopped-send-ends';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { MainHostedDeliveryUnknownError } from '../canopy-runtime/main-hosted-prompts';
import { WorkflowChatSendRefusedError } from '../pipeline-editor/workflow-send-refusal';
import {
  remoteBridgeReadsSendRefusal,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';

export async function notSentToDevice(
  message: SentMessage,
  refusal: Error,
): Promise<Error> {
  const { neverReachedDaemon } =
    await import('../canopy-runtime/daemon-chat-main-hosted-peer');
  return (await neverReachedDaemon(message).catch(() => false))
    ? classifyError(refusal, 'external.chat_message_not_sent')
    : new MainHostedDeliveryUnknownError();
}

const sentMessage = z.object({
  projectId: z.string(),
  worktreeId: z.string(),
  chatId: z.string(),
  userMessageId: z.string(),
});

export function stoppedSendAnswer(
  channel: string,
  [request]: readonly unknown[],
  sender: { readonly id: number },
  error?: unknown,
): ChatSendMessageResult | Error | Promise<Error> | undefined {
  if (channel !== IPC_CHANNELS.chatSendMessage) return undefined;
  const { data: message } = sentMessage.safeParse(request);
  if (!message) return undefined;
  const heldBefore = error instanceof StoppedSendReturnedError;
  const end = heldBefore ? 'returned' : stoppedSendEnd(message);
  if (!end) return undefined;
  const unsure = heldBefore || mayHaveRunBefore(message);
  forgetStoppedSend(message);
  if (end === 'waits') return { disposition: 'dispatched' };
  if (end === 'unknown') return new CanopyOutcomeUnknownError();
  logMainProcessWarn('[chat] A stopped send failed', {
    error: error instanceof Error ? error.name : 'unknown',
  });
  const refusal = new WorkflowChatSendRefusedError(
    'You stopped this message before the agent got it. Check it, then send it again.',
  );
  if (
    resolveRemoteBridgeSender(sender) !== null &&
    !remoteBridgeReadsSendRefusal(sender)
  )
    return unsure
      ? notSentToDevice(message, refusal)
      : classifyError(refusal, 'external.chat_message_not_sent');
  return { refusedSend: { code: refusal.code, message: refusal.message } };
}

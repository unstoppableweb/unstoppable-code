import { setTimeout as pause } from 'node:timers/promises';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { runningMainHostedTurn } from '../canopy-runtime/daemon-chat-provider-event-route';
import { isSendStepLive } from '../pipelines/live-send-steps';

type Target = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
>;

export const AUTOMATION_CHAT_WAIT = { pausesMs: [1_000, 2_000, 5_000, 15_000] };

const LIVENESS_CHECK_MS = 1_000;

export function automationRunEnded(
  request: Pick<ChatSendMessageRequest, 'agentSenderProvenance'>,
): boolean {
  const sender = request.agentSenderProvenance?.sender;
  if (sender?.kind !== 'pipeline') return false;
  const { executionId, stepId } = sender;
  return (
    executionId !== undefined &&
    stepId !== undefined &&
    !isSendStepLive({ executionId, stepId })
  );
}

export function chatFreeWait(
  target: Target,
  {
    isBusy,
    assertWanted,
  }: {
    readonly isBusy: (error: unknown) => boolean;
    readonly assertWanted: () => void;
  },
): (error: unknown) => Promise<void> {
  const { pausesMs } = AUTOMATION_CHAT_WAIT;
  let refusals = 0;
  return async (error) => {
    if (!isBusy(error)) throw error;
    const pauseMs = pausesMs[Math.min(refusals, pausesMs.length - 1)] ?? 0;
    refusals += 1;
    do
      for (let left = pauseMs; left > 0; left -= LIVENESS_CHECK_MS) {
        await pause(Math.min(left, LIVENESS_CHECK_MS));
        assertWanted();
      }
    while (runsAnotherTurn(target));
    assertWanted();
  };
}

export async function sendWhenChatIsFree<Result>(
  target: Target,
  controls: Parameters<typeof chatFreeWait>[1],
  send: () => Promise<Result>,
): Promise<Result> {
  const untilFree = chatFreeWait(target, controls);
  controls.assertWanted();
  for (;;)
    try {
      return await send();
    } catch (error) {
      await untilFree(error);
    }
}

export function runsAnotherTurn(target: Target): boolean {
  const running = runningMainHostedTurn(target, { includePending: true });
  return (
    running !== undefined &&
    running.target.userMessageId !== target.userMessageId
  );
}

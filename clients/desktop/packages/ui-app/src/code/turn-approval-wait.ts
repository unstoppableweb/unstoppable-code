import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import {
  NO_TOOL_APPROVAL_WAIT,
  isTurnTimerPaused,
  type ToolApprovalWait,
} from '@canopy/ui-shared/components';
import { normalizeChatMessageParts } from './ChatMessageView';
import { isPendingQuestion } from './clean-turn-steps';

const PAUSED_TURN_WAIT: ToolApprovalWait = {
  isCallWaiting: () => true,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function awaitsAnswer(messages: readonly RemoteControlChatMessage[]): boolean {
  return messages.some((message) =>
    normalizeChatMessageParts(message.parts ?? []).some(isPendingQuestion),
  );
}

export function remoteControlTurnApprovalWait({
  complete,
  timer,
  messages,
}: {
  readonly complete: boolean;
  readonly timer: unknown;
  readonly messages: readonly RemoteControlChatMessage[];
}): ToolApprovalWait {
  if (complete || !isRecord(timer)) return NO_TOOL_APPROVAL_WAIT;
  const paused = isTurnTimerPaused({
    finishedAt: readNumber(timer.completedAt) ?? null,
    pausedAt: readNumber(timer.pausedAt) ?? null,
    resumedAt: readNumber(timer.resumedAt) ?? null,
  });
  if (!paused || awaitsAnswer(messages)) return NO_TOOL_APPROVAL_WAIT;
  return PAUSED_TURN_WAIT;
}

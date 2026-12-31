import { memo, useEffect, useMemo, useState, type JSX } from 'react';
import type { BotApprovalRowView } from '@canopy/desktop-shared/lib/bot-approvals';
import {
  BOT_APPROVAL_LINE_IDLE,
  BOT_MODE_ICON,
  deriveBotApprovalLineModel,
  type BotApprovalLineProblem,
} from '@canopy/ui-app/bots';
import { BotApprovalLine } from '@canopy/ui-shared/components/bots';
import {
  answerBotApproval,
  useBotApprovalChatRows,
} from '@/lib/bots/bot-approval-rows';

const MINUTE_MS = 60_000;

const UNAVAILABLE: BotApprovalLineProblem = 'unavailable';

/** The time a waiting row formats "5m ago" from, renewed each minute. */
function useMinuteNow(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), MINUTE_MS);
    return (): void => clearInterval(timer);
  }, [active]);
  return nowMs;
}

/**
 * One "Waiting for you" row (CAN-10159), on its tool call or in the chat's
 * end strip. Its words come from the shared model; its state from main's
 * view of the store. While the last read failed, its answers wait (U3).
 */
export const BotApprovalRowLine = memo(function BotApprovalRowLine({
  chatId,
  view,
}: {
  chatId: string;
  view: BotApprovalRowView;
}): JSX.Element {
  const rows = useBotApprovalChatRows(chatId);
  const stored = rows.local[view.approvalId] ?? BOT_APPROVAL_LINE_IDLE;
  const local = useMemo(
    () =>
      rows.listFailed && stored.problem === null
        ? { ...stored, problem: UNAVAILABLE }
        : stored,
    [rows.listFailed, stored],
  );
  const nowMs = useMinuteNow(view.state === 'pending');
  const content = useMemo(
    () => deriveBotApprovalLineModel(view, local, nowMs),
    [view, local, nowMs],
  );
  const Icon = BOT_MODE_ICON[view.requestedMode];
  const approvalId = view.approvalId;
  return (
    <BotApprovalLine
      content={content}
      icon={<Icon size={16} aria-hidden className="shrink-0 fg-secondary" />}
      onApprove={(): void => answerBotApproval(chatId, approvalId, 'approve')}
      onAlwaysAllow={(): void =>
        answerBotApproval(chatId, approvalId, 'always-allow')
      }
      onDecline={(): void => answerBotApproval(chatId, approvalId, 'decline')}
      testId={`bot-approval-row-${approvalId}`}
    />
  );
});

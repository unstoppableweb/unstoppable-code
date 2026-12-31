import { randomUUID } from 'node:crypto';
import type { PlanExitRequestEvent } from '@canopy/desktop-shared/types';
import {
  chatPlanReviewOpenKey,
  chatPlanReviewWithdrawKey,
  CoreChatPlanReviewSchema,
  isCoreChatPlanContentValue,
  type CoreChatPlanReview,
  type CoreChatPlanReviewWithdrawResult,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { watchPlanReviewPush } from './daemon-chat-plan-push';
import {
  mainHostedUnserved,
  planTurnReplaced,
  runningMainHostedTurn,
  type MainHostedTurn,
} from './daemon-chat-provider-event-route';

interface PlanTurnTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

function proposingTurn(
  { projectId, worktreeId, chatId }: PlanTurnTarget,
  userMessageId: string | undefined,
): MainHostedTurn {
  const turn = runningMainHostedTurn({ projectId, worktreeId, chatId });
  if (
    !turn ||
    (userMessageId !== undefined && !turn.runsMessage(userMessageId))
  )
    throw planTurnReplaced();
  return turn;
}

export function assertPlanFits(
  content: Readonly<Record<string, unknown>>,
): void {
  if (!Object.values(content).every(isCoreChatPlanContentValue))
    throw new Error(
      'This plan is too long to review here. Ask for a shorter plan.',
    );
}

function planReview(event: PlanExitRequestEvent): CoreChatPlanReview {
  const { planId, revisionNumber, pendingSystemInstructions } = event;
  const content = JSON.parse(JSON.stringify(event.toolInput)) as Record<
    string,
    unknown
  >;
  assertPlanFits(content);
  return CoreChatPlanReviewSchema.parse({
    requestId: event.requestId,
    ...(event.source !== undefined && { source: event.source }),
    ...(event.reviewMode !== undefined && { reviewMode: event.reviewMode }),
    content,
    ...(planId !== undefined &&
      revisionNumber !== undefined && { planId, revisionNumber }),
    ...(pendingSystemInstructions?.length && {
      pendingSystemInstructions: pendingSystemInstructions.map(
        ({ id, text }) => ({ id, text }),
      ),
    }),
  });
}

const always = (): boolean => true;

export async function openDaemonPlanReview(
  event: PlanExitRequestEvent,
  isCurrent: () => boolean = always,
): Promise<boolean> {
  const review = planReview(event);
  const key = chatPlanReviewOpenKey(event.chatId, review.requestId);
  const turn = proposingTurn(event, event.turnUserMessageId);
  const push = watchPlanReviewPush(event, review.requestId);
  try {
    const opened = await turn.planReviewWrite(
      key,
      isCurrent,
      (client, { turnRunId }) => {
        if (!client.openPlanReview)
          throw mainHostedUnserved('core.chat.planReview.open');
        return client.openPlanReview(
          turn.target,
          { turnRunId, review },
          { idempotencyKey: key },
        );
      },
    );
    if (opened?.outcome !== 'opened') return false;
    if (!(await push.delivered()))
      logMainProcessWarn(
        `[plan-review] Request ${review.requestId} was saved, but its push did not reach the windows in time`,
      );
    return true;
  } finally {
    push.stop();
  }
}

export async function withdrawDaemonPlanReview(
  target: PlanTurnTarget & { readonly userMessageId?: string },
  isCurrent: () => boolean,
): Promise<CoreChatPlanReviewWithdrawResult | undefined> {
  const turn = proposingTurn(target, target.userMessageId);
  const withdrawalId = randomUUID();
  const key = chatPlanReviewWithdrawKey(target.chatId, withdrawalId);
  return turn.planReviewWrite(key, isCurrent, (client, { turnRunId }) => {
    if (!client.withdrawPlanReview)
      throw mainHostedUnserved('core.chat.planReview.withdraw');
    return client.withdrawPlanReview(
      turn.target,
      { turnRunId, withdrawalId },
      { idempotencyKey: key },
    );
  });
}

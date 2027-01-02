'use client';

import type { JSX } from 'react';
import type { BotDecisionView } from '@canopy/protocol/canopy-core';
import { Notice, NoticeButton, Stack } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { AnswerDetails } from './DecisionAnswerSummary';
import { DecisionDeliveryLine } from './DecisionDeliveryLine';
import { problemCopy } from './DecisionStatusStrip';
import { DECISIONS_COPY } from './decisions-copy';
import {
  decisionIsAnswerable,
  decisionSubject,
  latestAnswer,
} from './decisions-model';
import type {
  DecisionSendOutcome,
  PendingDecisionAnswer,
} from './decisions-store';

export interface DecisionResult {
  readonly decision: BotDecisionView;
  readonly pending: PendingDecisionAnswer | undefined;
  readonly outcome: DecisionSendOutcome | undefined;
}

export function resultProblem({
  decision,
  pending,
  outcome,
}: DecisionResult): { readonly title: string; readonly body: string } | null {
  const attempt = pending ?? outcome?.attempt;
  return attempt === undefined
    ? null
    : problemCopy(
        { decision, attempt, pending, outcome },
        decisionSubject(decision),
      );
}

export function resultTitle(result: DecisionResult, botName: string): string {
  const { decision, pending, outcome } = result;
  const subject = decisionSubject(decision);
  const problem = resultProblem(result);
  if (problem !== null) return problem.title;
  if (decision.state === 'withdrawn')
    return DECISIONS_COPY.chat.withdrawn(botName, subject);
  if (decision.state === 'replaced')
    return DECISIONS_COPY.chat.replaced(botName, subject);
  const answer =
    (pending ?? outcome?.attempt ?? latestAnswer(decision))?.answer ?? null;
  return answer === null
    ? subject
    : DECISIONS_COPY.status.answered[answer.kind](subject);
}

export function DecisionResultRow({
  decision,
  pending,
  outcome,
  botName,
  onUndo,
  onSendNow,
  onRetry,
  onReview,
  onDismiss,
}: DecisionResult & {
  readonly botName: string;
  readonly onUndo: () => void;
  readonly onSendNow: () => void;
  readonly onRetry: () => void;
  readonly onReview?: () => void;
  readonly onDismiss: () => void;
}): JSX.Element {
  const result: DecisionResult = { decision, pending, outcome };
  const problem = resultProblem(result);
  const settling = pending !== undefined || outcome?.kind === 'sending';
  const answer =
    decision.state === 'withdrawn' || decision.state === 'replaced'
      ? null
      : ((pending ?? outcome?.attempt ?? latestAnswer(decision))?.answer ??
        null);
  const retryable =
    outcome?.kind === 'failed' && decisionIsAnswerable(decision);
  return (
    <Notice
      intent={problem === null ? 'neutral' : 'attention'}
      role="none"
      title={
        <span className={REPLAY_BLOCK_CLASS}>
          {resultTitle(result, botName)}
        </span>
      }
      {...(settling
        ? {}
        : {
            onDismiss,
            dismissLabel: DECISIONS_COPY.dismiss,
            dismissTestId: 'decision-chat-result-dismiss',
          })}
      actions={
        retryable || onReview !== undefined ? (
          <>
            {onReview === undefined ? null : (
              <NoticeButton
                onClick={onReview}
                data-testid="decision-chat-result-review"
              >
                {DECISIONS_COPY.status.review}
              </NoticeButton>
            )}
            {retryable ? (
              <NoticeButton
                onClick={onRetry}
                data-testid="decision-chat-result-retry"
              >
                {DECISIONS_COPY.retry}
              </NoticeButton>
            ) : null}
          </>
        ) : undefined
      }
      data-testid="decision-chat-result"
      data-decision-id={decision.decisionId}
      data-decision-state={decision.state}
    >
      {problem === null ? (
        <Stack gap="tight">
          {decision.withdrawReason === null ? null : (
            <span className={REPLAY_BLOCK_CLASS}>
              {decision.withdrawReason}
            </span>
          )}
          {answer === null ? null : (
            <>
              <DecisionDeliveryLine
                decision={decision}
                pending={pending}
                outcome={outcome}
                botName={botName}
                actionsFirst
                onUndo={onUndo}
                onSendNow={onSendNow}
              />
              <AnswerDetails decision={decision} answer={answer} />
            </>
          )}
        </Stack>
      ) : (
        problem.body
      )}
    </Notice>
  );
}

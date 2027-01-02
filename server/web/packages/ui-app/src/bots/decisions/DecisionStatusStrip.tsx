'use client';

import { useId, type JSX, type MouseEvent } from 'react';
import type { BotDecisionView } from '@canopy/protocol/canopy-core';
import { useBotIdentity } from '@canopy/ui-shared';
import {
  Inline,
  Notice,
  NoticeButton,
  OverlayScrollArea,
  Stack,
  Surface,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { DecisionDeliveryLine } from './DecisionDeliveryLine';
import { DECISIONS_COPY } from './decisions-copy';
import {
  decisionIsAnswerable,
  decisionSubject,
  latestAnswer,
} from './decisions-model';
import type {
  DecisionAnswerAttempt,
  DecisionSendOutcome,
  DecisionsSnapshot,
  DecisionsStore,
  PendingDecisionAnswer,
} from './decisions-store';

export interface DecisionStatus {
  readonly decision: BotDecisionView;
  readonly attempt: DecisionAnswerAttempt;
  readonly pending: PendingDecisionAnswer | undefined;
  readonly outcome: DecisionSendOutcome | undefined;
}

type OpenAnswered = (
  decision: BotDecisionView,
  attempt: DecisionAnswerAttempt,
) => void;

function decisionStatuses(snapshot: DecisionsSnapshot): DecisionStatus[] {
  return snapshot.decisions
    .flatMap((decision) => {
      const pending = snapshot.pending.get(decision.decisionId);
      const outcome = snapshot.outcomes.get(decision.decisionId);
      const attempt = pending ?? outcome?.attempt;
      return attempt === undefined
        ? []
        : [{ decision, attempt, pending, outcome }];
    })
    .sort((left, right) => left.attempt.answeredAt - right.attempt.answeredAt);
}

export function problemCopy(
  { decision, outcome }: DecisionStatus,
  subject: string,
): { readonly title: string; readonly body: string } | null {
  const undeliverable = {
    title: DECISIONS_COPY.status.undeliverable(subject),
    body: DECISIONS_COPY.undeliverableBody,
  };
  switch (outcome?.kind) {
    case 'changed':
      return {
        title: DECISIONS_COPY.status.changed(subject),
        body: decisionIsAnswerable(decision) ? DECISIONS_COPY.changedBody : '',
      };
    case 'refused':
      return {
        title: DECISIONS_COPY.status.refused(subject),
        body: DECISIONS_COPY.refusedBody,
      };
    case 'failed':
      return outcome.unconfirmed === true
        ? {
            title: DECISIONS_COPY.status.unconfirmed(subject),
            body: DECISIONS_COPY.status.unconfirmedBody,
          }
        : {
            title: DECISIONS_COPY.status.failed(subject),
            body: DECISIONS_COPY.failedBody,
          };
    case 'sent':
      return latestAnswer(decision)?.delivery.state === 'undeliverable'
        ? undeliverable
        : null;
    case 'undeliverable':
      return undeliverable;
    default:
      return null;
  }
}

function statusText(status: DecisionStatus): string {
  const subject = decisionSubject(status.decision);
  return (
    problemCopy(status, subject)?.title ??
    DECISIONS_COPY.status.answered[status.attempt.answer.kind](subject)
  );
}

function announcement(status: DecisionStatus): string {
  const problem = problemCopy(status, decisionSubject(status.decision));
  return problem === null
    ? statusText(status)
    : `${problem.title} ${problem.body}`.trim();
}

function problemsLast(statuses: readonly DecisionStatus[]): DecisionStatus[] {
  const isProblem = (status: DecisionStatus): boolean =>
    problemCopy(status, decisionSubject(status.decision)) !== null;
  return [
    ...statuses.filter((status) => !isProblem(status)),
    ...statuses.filter(isProblem),
  ];
}

export function dropRepeatedClick(event: MouseEvent): void {
  if (event.detail <= 1) return;
  event.preventDefault();
  event.stopPropagation();
}

function DecisionStatusRow({
  status,
  store,
  selectedId,
  onOpen,
  onRetry,
}: {
  readonly status: DecisionStatus;
  readonly store: DecisionsStore;
  readonly selectedId: string | null;
  readonly onOpen: OpenAnswered;
  readonly onRetry: (decisionId: string) => void;
}): JSX.Element {
  const { decision, attempt, pending, outcome } = status;
  const { decisionId } = decision;
  const botName =
    useBotIdentity(decision.botId)?.name ?? DECISIONS_COPY.botUnknown;
  const problem = problemCopy(status, decisionSubject(decision));
  const labelId = useId();
  if (problem === null)
    return (
      <div
        role="group"
        aria-labelledby={labelId}
        data-testid={`decisions-status-${decisionId}`}
      >
        <Inline gap="inline" align="center" wrap>
          <span
            id={labelId}
            className={`${REPLAY_BLOCK_CLASS} max-w-48 truncate text-s fg-primary @5xl:max-w-80`}
          >
            {statusText(status)}
          </span>
          <DecisionDeliveryLine
            decision={decision}
            pending={pending}
            outcome={outcome}
            botName={botName}
            actionsFirst
            onUndo={(): void => {
              store.undo(decisionId);
              onOpen(decision, attempt);
            }}
            onSendNow={(): void => store.sendNow(decisionId)}
          />
        </Inline>
      </div>
    );
  const retryable =
    outcome?.kind === 'failed' && decisionIsAnswerable(decision);
  return (
    <div
      role="group"
      aria-labelledby={labelId}
      data-testid={`decisions-status-${decisionId}`}
    >
      <Notice
        intent="attention"
        role="none"
        title={
          <span id={labelId} className={REPLAY_BLOCK_CLASS}>
            {problem.title}
          </span>
        }
        onDismiss={(): void => store.clearOutcome(decisionId)}
        dismissLabel={DECISIONS_COPY.dismiss}
        dismissTestId="decisions-outcome-dismiss"
        actions={
          retryable || decisionId !== selectedId ? (
            <>
              {decisionId === selectedId ? null : (
                <NoticeButton
                  onClick={(): void => onOpen(decision, attempt)}
                  data-testid="decisions-review"
                >
                  {DECISIONS_COPY.status.review}
                </NoticeButton>
              )}
              {retryable ? (
                <NoticeButton
                  onClick={(): void => onRetry(decisionId)}
                  data-testid="decisions-retry"
                >
                  {DECISIONS_COPY.retry}
                </NoticeButton>
              ) : null}
            </>
          ) : undefined
        }
        data-testid={`decisions-outcome-${outcome?.kind ?? 'sent'}`}
      >
        {problem.body}
      </Notice>
    </div>
  );
}

export function DecisionStatusStrip({
  snapshot,
  store,
  selectedId,
  onOpen,
  onRetry,
}: {
  readonly snapshot: DecisionsSnapshot;
  readonly store: DecisionsStore;
  readonly selectedId: string | null;
  readonly onOpen: OpenAnswered;
  readonly onRetry: (decisionId: string) => void;
}): JSX.Element {
  const statuses = decisionStatuses(snapshot);
  return (
    <div className="@container shrink-0">
      <div
        className={`${REPLAY_BLOCK_CLASS} sr-only`}
        role="status"
        aria-atomic="false"
        data-testid="decisions-announcement"
      >
        {statuses.map((status) => (
          <p key={status.decision.decisionId}>{announcement(status)}</p>
        ))}
      </div>
      {statuses.length === 0 ? null : (
        <Surface
          as="section"
          variant="section"
          boundary="top"
          aria-label={DECISIONS_COPY.status.label}
          onClickCapture={dropRepeatedClick}
          data-testid="decisions-status"
        >
          <OverlayScrollArea viewportClassName="max-h-48">
            <div className="px-4 py-2">
              <Stack gap="inline">
                {problemsLast(statuses).map((status) => (
                  <DecisionStatusRow
                    key={status.decision.decisionId}
                    status={status}
                    store={store}
                    selectedId={selectedId}
                    onOpen={onOpen}
                    onRetry={onRetry}
                  />
                ))}
              </Stack>
            </div>
          </OverlayScrollArea>
        </Surface>
      )}
    </div>
  );
}

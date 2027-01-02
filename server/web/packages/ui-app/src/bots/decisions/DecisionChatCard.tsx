'use client';

import { useMemo, type JSX } from 'react';
import type { BotsClient } from '@canopy/app-core';
import type { BotDecisionView } from '@canopy/protocol/canopy-core';
import { useBotIdentity } from '@canopy/ui-shared';
import { Badge, Surface } from '@canopy/ui-shared/components';
import {
  NoticeButton,
  NoticeShapeProvider,
} from '@canopy/ui-shared/primitives/Notice';
import { RaisedHandIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { hasUnsentAnswer } from './decision-drafts';
import { DECISIONS_COPY } from './decisions-copy';
import {
  approveRecommendedAnswer,
  decisionIsAnswerable,
  decisionIsSnoozed,
  latestAnswer,
  recommendedOptionLabel,
} from './decisions-model';
import {
  decisionsStoreFor,
  projectDecisions,
  useDecisionClock,
  useDecisionsSnapshot,
  type DecisionAnswerAttempt,
  type DecisionSendOutcome,
  type PendingDecisionAnswer,
} from './decisions-store';
import { AnswerDetails } from './DecisionAnswerSummary';
import { DecisionDeliveryLine } from './DecisionDeliveryLine';

const snoozeFormat = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  hour: 'numeric',
  minute: '2-digit',
});

export interface DecisionChatCardProps {
  readonly decision: BotDecisionView;
  readonly botName: string;
  readonly now: number;
  readonly pending: PendingDecisionAnswer | undefined;
  readonly outcome: DecisionSendOutcome | undefined;
  readonly onOpen: () => void;
  readonly onApprove: () => void;
  readonly onUndo: () => void;
  readonly onSendNow: () => void;
}

function cardMeta(decision: BotDecisionView, botName: string): string[] {
  const { content } = decision;
  const label = recommendedOptionLabel(content);
  const parts = [
    label === null
      ? DECISIONS_COPY.card.questions(content.questions.length)
      : DECISIONS_COPY.card.recommends(botName, label),
  ];
  if (content.artifacts.length > 0)
    parts.push(DECISIONS_COPY.card.files(content.artifacts.length));
  return parts;
}

function outcomeProblem(
  outcome: DecisionSendOutcome | undefined,
): string | null {
  switch (outcome?.kind) {
    case 'failed':
      return outcome.unconfirmed === true
        ? DECISIONS_COPY.unconfirmedBody
        : DECISIONS_COPY.failedTitle;
    case 'changed':
      return DECISIONS_COPY.changedTitle;
    case 'refused':
      return DECISIONS_COPY.refusedTitle;
    default:
      return null;
  }
}

function DecisionClosedState({
  decision,
  attempt,
}: {
  readonly decision: BotDecisionView;
  readonly attempt: DecisionAnswerAttempt | undefined;
}): JSX.Element | null {
  const answer = attempt?.answer ?? latestAnswer(decision)?.answer ?? null;
  if (decision.state === 'withdrawn')
    return <Badge tone="neutral">{DECISIONS_COPY.withdrawn}</Badge>;
  if (decision.state === 'replaced')
    return <Badge tone="neutral">{DECISIONS_COPY.replaced}</Badge>;
  if (answer === null) return null;
  return (
    <Badge
      tone={
        answer.kind === 'hold' || answer.kind === 'snooze'
          ? 'neutral'
          : 'success'
      }
    >
      {DECISIONS_COPY.answerKinds[answer.kind]}
    </Badge>
  );
}

export function DecisionChatCard({
  decision,
  botName,
  now,
  pending,
  outcome,
  onOpen,
  onApprove,
  onUndo,
  onSendNow,
}: DecisionChatCardProps): JSX.Element {
  const answerable =
    decisionIsAnswerable(decision) &&
    pending === undefined &&
    outcome?.kind !== 'sending';
  const approvable =
    answerable && recommendedOptionLabel(decision.content) !== null;
  const sending = outcome?.kind === 'sending' ? outcome.attempt : undefined;
  const settled =
    pending !== undefined ||
    sending !== undefined ||
    !decisionIsAnswerable(decision);
  const answered =
    settled && decision.state !== 'withdrawn' && decision.state !== 'replaced'
      ? ((pending ?? sending ?? latestAnswer(decision))?.answer ?? null)
      : null;
  const snoozed = decisionIsSnoozed(decision, now);
  const meta = cardMeta(decision, botName);
  return (
    <div className="pt-1">
      <Surface
        variant="outline"
        corner="16"
        padding="compact"
        className="max-w-xl"
        data-testid="decision-chat-card"
        data-decision-id={decision.decisionId}
        data-decision-state={decision.state}
        data-chat-notice=""
      >
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-w-0 items-start gap-1.5">
            <RaisedHandIcon
              size={14}
              aria-hidden="true"
              className="mt-0.5 shrink-0 fg-warning"
            />
            <span
              className={`min-w-0 text-s font-medium text-pretty fg-primary ${REPLAY_BLOCK_CLASS}`}
              data-testid="decision-chat-card-title"
            >
              {DECISIONS_COPY.card.title(decision.content.title)}
            </span>
          </div>
          <p
            className={`text-xs text-pretty fg-secondary ${REPLAY_BLOCK_CLASS}`}
          >
            {meta.join(' · ')}
          </p>
          {snoozed && decision.snoozedUntil !== null ? (
            <p className="text-xs fg-tertiary">
              {DECISIONS_COPY.snoozedUntil(
                snoozeFormat.format(Date.parse(decision.snoozedUntil)),
              )}
            </p>
          ) : null}
          {settled || decision.state === 'held' ? (
            <div
              className="flex flex-wrap items-center gap-2"
              data-testid="decision-chat-card-answer"
            >
              <DecisionClosedState
                decision={decision}
                attempt={pending ?? sending}
              />
              {settled ? (
                <DecisionDeliveryLine
                  decision={decision}
                  pending={pending}
                  outcome={outcome}
                  botName={botName}
                  onUndo={onUndo}
                  onSendNow={onSendNow}
                />
              ) : null}
            </div>
          ) : null}
          {answered === null ? null : (
            <AnswerDetails decision={decision} answer={answered} />
          )}
          {outcomeProblem(outcome) === null ? null : (
            <p
              role="status"
              className="text-xs text-pretty fg-warning"
              data-testid="decision-chat-card-problem"
            >
              {outcomeProblem(outcome)}
            </p>
          )}
          <NoticeShapeProvider shape="default" actionSize="compact">
            <div className="flex flex-wrap items-center justify-end gap-2">
              <NoticeButton
                variant={approvable ? 'secondary' : 'primary'}
                onClick={onOpen}
                data-testid="decision-chat-card-open"
              >
                {DECISIONS_COPY.card.open}
              </NoticeButton>
              {approvable ? (
                <NoticeButton
                  variant="primary"
                  onClick={onApprove}
                  data-testid="decision-chat-card-approve"
                >
                  {DECISIONS_COPY.approve}
                </NoticeButton>
              ) : null}
            </div>
          </NoticeShapeProvider>
          {answerable ? (
            <p className="text-xs fg-tertiary">{DECISIONS_COPY.card.shared}</p>
          ) : null}
        </div>
      </Surface>
    </div>
  );
}

export interface ConnectedDecisionChatCardProps {
  readonly bots: BotsClient | undefined;
  readonly decisionId: string;
  readonly onOpen: (decision: BotDecisionView) => void;
}

export function ConnectedDecisionChatCard({
  bots,
  decisionId,
  onOpen,
}: ConnectedDecisionChatCardProps): JSX.Element | null {
  const store = decisionsStoreFor(bots);
  const snapshot = useDecisionsSnapshot(store);
  const decisions = useMemo(() => projectDecisions(snapshot), [snapshot]);
  const now = useDecisionClock(decisions);
  const decision =
    decisions.find((candidate) => candidate.decisionId === decisionId) ?? null;
  const raw =
    snapshot.decisions.find(
      (candidate) => candidate.decisionId === decisionId,
    ) ?? null;
  const identity = useBotIdentity(decision?.botId);
  if (store === null || decision === null || raw === null) return null;
  return (
    <DecisionChatCard
      decision={decision}
      botName={identity?.name ?? DECISIONS_COPY.botUnknown}
      now={now}
      pending={snapshot.pending.get(decisionId)}
      outcome={snapshot.outcomes.get(decisionId)}
      onOpen={(): void => onOpen(decision)}
      onApprove={(): void => {
        if (hasUnsentAnswer(store.drafts.getSnapshot(), raw)) onOpen(decision);
        else
          store.answer(
            raw,
            approveRecommendedAnswer({ note: '', comments: [] }),
          );
      }}
      onUndo={(): void => store.undo(decisionId)}
      onSendNow={(): void => store.sendNow(decisionId)}
    />
  );
}

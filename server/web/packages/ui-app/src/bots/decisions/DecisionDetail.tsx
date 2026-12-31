'use client';

import type { JSX, ReactNode } from 'react';
import type {
  BotDecisionAnswer,
  BotDecisionArtifact,
  BotDecisionChatAddress,
  BotDecisionComment,
  BotDecisionView,
} from '@canopy/protocol/canopy-core';
import {
  Badge,
  BotGlyph,
  Button,
  ChoiceField,
  ChoiceList,
  Heading,
  Inline,
  ListRow,
  Markdown,
  Notice,
  OverlayScrollArea,
  Stack,
  Surface,
  Tooltip,
} from '@canopy/ui-shared/components';
import type { BotGlyph as BotGlyphValue } from '@canopy/protocol/bot-glyph';
import {
  BackIcon,
  ChatIcon,
  ExternalIcon,
  FileIcon,
  FolderIcon,
  GitPullRequestIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { DECISIONS_COPY } from './decisions-copy';
import {
  decisionIsAnswerable,
  decisionIsSnoozed,
  fileName,
  formatDuration,
  latestAnswer,
  pullRequestLink,
  ticketLabel,
  waitedMsNow,
  type DecisionPicks,
  type SnoozeChoice,
} from './decisions-model';
import type {
  DecisionSendOutcome,
  PendingDecisionAnswer,
} from './decisions-store';
import { DecisionAnswerBar } from './DecisionAnswerBar';
import { DecisionDeliveryLine } from './DecisionDeliveryLine';

export interface DecisionLinkActions {
  readonly onOpenChat?: (address: BotDecisionChatAddress) => void;
  readonly onOpenWorktree?: (target: {
    readonly projectId: string;
    readonly taskId: string;
  }) => void;
  readonly onOpenUrl?: (url: string) => void;
}

export interface DecisionDetailProps extends DecisionLinkActions {
  readonly decision: BotDecisionView;
  readonly botName: string;
  readonly botGlyph: BotGlyphValue | null;
  readonly now: number;
  readonly pending: PendingDecisionAnswer | undefined;
  readonly outcome: DecisionSendOutcome | undefined;
  readonly picks: DecisionPicks;
  readonly onPick: (questionId: string, optionId: string) => void;
  readonly changed: boolean;
  readonly note: string;
  readonly onNoteChange: (note: string) => void;
  readonly comments: readonly BotDecisionComment[];
  readonly onRemoveComment: (index: number) => void;
  readonly onApprove: () => void;
  readonly onApproveChanges: () => void;
  readonly onHold: () => void;
  readonly onSnooze: (choice: SnoozeChoice) => void;
  readonly onUndo: () => void;
  readonly onSendNow: () => void;
  readonly onRetry: () => void;
  readonly onDismissOutcome: () => void;
  readonly previewPath: string | null;
  readonly onPreview: (
    artifact: BotDecisionArtifact & { kind: 'file' },
  ) => void;
  readonly onBack: () => void;
  readonly onNext: (() => void) | null;
  readonly onOpenReplacement: ((decisionId: string) => void) | null;
}

const timeFormat = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  hour: 'numeric',
  minute: '2-digit',
});

function formatWhen(iso: string): string {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? timeFormat.format(at) : iso;
}

function Block({
  title,
  children,
  testId,
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly testId: string;
}): JSX.Element {
  return (
    <Surface
      variant="outline"
      padding="default"
      gap="inline"
      data-testid={testId}
    >
      <Heading level={3} variant="label">
        {title}
      </Heading>
      {children}
    </Surface>
  );
}

function AnswerSummary({
  decision,
  answer,
  botName,
}: {
  readonly decision: BotDecisionView;
  readonly answer: BotDecisionAnswer;
  readonly botName: string;
}): JSX.Element {
  const picks =
    answer.kind === 'approve_with_changes'
      ? answer.picks.flatMap((pick) => {
          const question = decision.content.questions.find(
            (candidate) => candidate.id === pick.questionId,
          );
          const option = question?.options.find(
            (candidate) => candidate.id === pick.optionId,
          );
          return question === undefined || option === undefined
            ? []
            : [
                {
                  key: pick.questionId,
                  prompt: question.prompt,
                  label: option.label,
                },
              ];
        })
      : [];
  const nextStep =
    answer.kind === 'hold'
      ? DECISIONS_COPY.nextStepHeld(botName)
      : answer.kind === 'snooze'
        ? DECISIONS_COPY.nextStepSnoozed(formatWhen(answer.until))
        : DECISIONS_COPY.nextStepApproved(botName);
  return (
    <Stack gap="inline">
      <Inline gap="inline" align="center">
        <Badge
          tone={
            answer.kind === 'hold' || answer.kind === 'snooze'
              ? 'neutral'
              : 'success'
          }
        >
          {DECISIONS_COPY.answerKinds[answer.kind]}
        </Badge>
      </Inline>
      {picks.length === 0 ? null : (
        <ul
          className={`${REPLAY_BLOCK_CLASS} flex flex-col gap-1 text-s fg-primary`}
        >
          {picks.map((pick) => (
            <li key={pick.key} className="text-pretty">
              <span className="fg-secondary">{pick.prompt}</span> {pick.label}
            </li>
          ))}
        </ul>
      )}
      {answer.note === undefined ? null : (
        <p className={`${REPLAY_BLOCK_CLASS} text-s text-pretty fg-primary`}>
          <span className="fg-secondary">{DECISIONS_COPY.noteLabel}: </span>
          {answer.note}
        </p>
      )}
      {answer.comments === undefined ? null : (
        <ul
          className={`${REPLAY_BLOCK_CLASS} flex flex-col gap-1 text-s fg-primary`}
        >
          {answer.comments.map((comment, index) => (
            <li
              key={`${comment.artifactPath}:${String(index)}`}
              className="text-pretty"
            >
              <span className="fg-secondary">
                {comment.screenTitle ?? fileName(comment.artifactPath)}:{' '}
              </span>
              {comment.text}
            </li>
          ))}
        </ul>
      )}
      <p
        className="text-s text-pretty fg-secondary"
        data-testid="decisions-next-step"
      >
        <span className="fg-tertiary">{DECISIONS_COPY.nextStep}: </span>
        {nextStep}
      </p>
    </Stack>
  );
}

function ArtifactRow({
  artifact,
  selected,
  onPreview,
  onOpenUrl,
}: {
  readonly artifact: BotDecisionArtifact;
  readonly selected: boolean;
  readonly onPreview: (
    artifact: BotDecisionArtifact & { kind: 'file' },
  ) => void;
  readonly onOpenUrl: ((url: string) => void) | undefined;
}): JSX.Element | null {
  if (artifact.kind === 'file') {
    const name = fileName(artifact.path);
    return (
      <ListRow
        size="md"
        selected={selected}
        icon={<FileIcon size={16} aria-hidden="true" />}
        onClick={(): void => onPreview(artifact)}
        aria-label={DECISIONS_COPY.preview(artifact.label ?? name)}
        data-testid={`decisions-artifact-${artifact.path}`}
        trailing={
          artifact.label === undefined ? undefined : (
            <span className={`${REPLAY_BLOCK_CLASS} text-xs fg-tertiary`}>
              {name}
            </span>
          )
        }
      >
        <span className={`${REPLAY_BLOCK_CLASS} truncate`}>
          {artifact.label ?? name}
        </span>
      </ListRow>
    );
  }
  const link = pullRequestLink(artifact.url);
  if (link === null || onOpenUrl === undefined) return null;
  return (
    <ListRow
      size="md"
      icon={<GitPullRequestIcon size={16} aria-hidden="true" />}
      onClick={(): void => onOpenUrl(link.href)}
      aria-label={DECISIONS_COPY.openPullRequest(link.label)}
      data-testid="decisions-artifact-pull-request"
      trailing={<span className="text-xs fg-tertiary">{link.label}</span>}
    >
      <span className={`${REPLAY_BLOCK_CLASS} truncate`}>
        {artifact.label ?? link.label}
      </span>
    </ListRow>
  );
}

export function DecisionDetail(props: DecisionDetailProps): JSX.Element {
  const {
    decision,
    botName,
    botGlyph,
    now,
    pending,
    outcome,
    picks,
    onPick,
    onOpenChat,
    onOpenWorktree,
    onOpenUrl,
  } = props;
  const { content } = decision;
  const answerable =
    decisionIsAnswerable(decision) &&
    pending === undefined &&
    outcome?.kind !== 'sending';
  const ticket = content.links.ticket;
  const worktree = content.links.worktree;
  const shownAnswer = pending?.answer ?? latestAnswer(decision)?.answer ?? null;
  const showSummary =
    pending !== undefined ||
    outcome?.kind === 'sending' ||
    (shownAnswer !== null && decision.state !== 'open');
  const waited = formatDuration(waitedMsNow(decision, now));
  const snoozed = decisionIsSnoozed(decision, now);
  const undelivered = decision.answers.some(
    (entry) => entry.delivery.state === 'undeliverable',
  );
  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="decisions-detail"
    >
      <Surface
        variant="section"
        boundary="bottom"
        padding="compact"
        gap="inline"
      >
        <Inline gap="inline" justify="between" align="center">
          <Inline gap="inline" align="center" className="min-w-0">
            <span className="@3xl:hidden">
              <Tooltip label={DECISIONS_COPY.back}>
                <Button
                  variant="ghost"
                  size="compact"
                  iconOnly
                  aria-label={DECISIONS_COPY.back}
                  onClick={props.onBack}
                  data-testid="decisions-back"
                >
                  <BackIcon size={16} aria-hidden="true" />
                </Button>
              </Tooltip>
            </span>
            {botGlyph === null ? null : <BotGlyph value={botGlyph} size="xs" />}
            <span className="truncate text-xs fg-secondary">
              {botName}
              {ticket === undefined ? null : ` · ${ticketLabel(ticket)}`}
            </span>
          </Inline>
          {decisionIsAnswerable(decision) && pending === undefined ? (
            <Badge tone={snoozed ? 'neutral' : 'warning'}>
              {snoozed && decision.snoozedUntil !== null
                ? DECISIONS_COPY.snoozedUntil(formatWhen(decision.snoozedUntil))
                : DECISIONS_COPY.waited(waited)}
            </Badge>
          ) : null}
        </Inline>
        <Heading level={2} variant="page">
          <span className={REPLAY_BLOCK_CLASS}>{content.title}</span>
        </Heading>
        <p className={`${REPLAY_BLOCK_CLASS} text-s text-pretty fg-primary`}>
          {content.summary}
        </p>
        <p className={`${REPLAY_BLOCK_CLASS} text-s text-pretty fg-secondary`}>
          <span className="fg-tertiary">{DECISIONS_COPY.blocks}: </span>
          {content.blocks}
        </p>
        <Inline gap="inline" wrap>
          {onOpenChat === undefined ? null : (
            <Button
              variant="ghost"
              size="sm"
              leadingIcon
              onClick={(): void => onOpenChat(decision.openedIn)}
              data-testid="decisions-open-chat"
            >
              <ChatIcon size="sm" aria-hidden />
              {DECISIONS_COPY.openChat}
            </Button>
          )}
          {worktree === undefined || onOpenWorktree === undefined ? null : (
            <Button
              variant="ghost"
              size="sm"
              leadingIcon
              onClick={(): void => onOpenWorktree(worktree)}
              data-testid="decisions-open-worktree"
            >
              <FolderIcon size="sm" aria-hidden />
              {DECISIONS_COPY.openWorktree}
            </Button>
          )}
          {ticket === undefined || onOpenUrl === undefined ? null : (
            <Button
              variant="ghost"
              size="sm"
              leadingIcon
              onClick={(): void => onOpenUrl(ticket.url)}
              data-testid="decisions-open-ticket"
            >
              <ExternalIcon size="sm" aria-hidden />
              {DECISIONS_COPY.openTicket(ticketLabel(ticket))}
            </Button>
          )}
        </Inline>
      </Surface>
      <OverlayScrollArea
        key={showSummary ? 'summary' : 'question'}
        className="min-h-0 flex-1"
      >
        <div className="px-4 py-4">
          <Stack gap="item">
            {outcome?.kind === 'changed' ? (
              <Notice
                intent="attention"
                title={DECISIONS_COPY.changedTitle}
                onDismiss={props.onDismissOutcome}
                dismissLabel={DECISIONS_COPY.dismiss}
                data-testid="decisions-outcome-changed"
              >
                {DECISIONS_COPY.changedBody}
              </Notice>
            ) : null}
            {outcome?.kind === 'refused' ? (
              <Notice
                intent="attention"
                title={DECISIONS_COPY.refusedTitle}
                onDismiss={props.onDismissOutcome}
                dismissLabel={DECISIONS_COPY.dismiss}
                data-testid="decisions-outcome-refused"
              >
                {DECISIONS_COPY.refusedBody}
              </Notice>
            ) : null}
            {outcome?.kind === 'failed' ? (
              <Notice
                intent="attention"
                title={DECISIONS_COPY.failedTitle}
                onDismiss={props.onDismissOutcome}
                dismissLabel={DECISIONS_COPY.dismiss}
                actions={
                  decisionIsAnswerable(decision) ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={props.onRetry}
                      data-testid="decisions-retry"
                    >
                      {DECISIONS_COPY.retry}
                    </Button>
                  ) : null
                }
                data-testid="decisions-outcome-failed"
              >
                {outcome.unconfirmed === true
                  ? DECISIONS_COPY.unconfirmedBody
                  : DECISIONS_COPY.failedBody}
              </Notice>
            ) : null}
            {undelivered && pending === undefined ? (
              <Notice
                intent="attention"
                title={DECISIONS_COPY.undeliverableTitle}
                data-testid="decisions-undeliverable"
              >
                {DECISIONS_COPY.undeliverableBody}
              </Notice>
            ) : null}
            {decision.state === 'withdrawn' ? (
              <Notice
                data-testid="decisions-withdrawn"
                title={DECISIONS_COPY.withdrawn}
              >
                <span className={REPLAY_BLOCK_CLASS}>
                  {decision.withdrawReason ?? ''}
                </span>
              </Notice>
            ) : null}
            {decision.state === 'replaced' ? (
              <Notice
                data-testid="decisions-replaced"
                title={DECISIONS_COPY.replaced}
                actions={
                  decision.replacedBy === null ||
                  props.onOpenReplacement === null ? undefined : (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={(): void => {
                        if (decision.replacedBy !== null)
                          props.onOpenReplacement?.(decision.replacedBy);
                      }}
                    >
                      {DECISIONS_COPY.openReplacement}
                    </Button>
                  )
                }
              >
                {DECISIONS_COPY.replacedBody}
              </Notice>
            ) : null}
            {showSummary && shownAnswer !== null ? (
              <Block
                title={DECISIONS_COPY.answeredTitle}
                testId="decisions-answered"
              >
                <AnswerSummary
                  decision={decision}
                  answer={shownAnswer}
                  botName={botName}
                />
                <Inline gap="inline" justify="between" align="center" wrap>
                  <DecisionDeliveryLine
                    decision={decision}
                    pending={pending}
                    outcome={outcome}
                    botName={botName}
                    onUndo={props.onUndo}
                    onSendNow={props.onSendNow}
                  />
                  {props.onNext === null ? null : (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={props.onNext}
                      data-testid="decisions-next"
                    >
                      {DECISIONS_COPY.next}
                    </Button>
                  )}
                </Inline>
              </Block>
            ) : null}
            <Block
              title={DECISIONS_COPY.recommendation}
              testId="decisions-recommendation"
            >
              <div
                className={`${REPLAY_BLOCK_CLASS} text-s text-pretty fg-primary`}
              >
                <Markdown>{content.recommendation}</Markdown>
              </div>
            </Block>
            <Block
              title={DECISIONS_COPY.questions}
              testId="decisions-questions"
            >
              <Stack gap="item">
                {content.questions.map((question, index) => (
                  <Stack key={question.id} gap="inline">
                    <p
                      className={`${REPLAY_BLOCK_CLASS} text-s font-medium text-pretty fg-primary`}
                    >
                      {String(index + 1)}. {question.prompt}
                    </p>
                    <ChoiceList
                      kind="radio"
                      aria-label={question.prompt}
                      data-testid={`decisions-question-${question.id}`}
                    >
                      {question.options.map((option) => (
                        <ChoiceField
                          key={option.id}
                          layout="row"
                          kind="radio"
                          name={`${decision.decisionId}:${question.id}`}
                          checked={picks[question.id] === option.id}
                          disabled={!answerable}
                          onChange={(): void => onPick(question.id, option.id)}
                          data-testid={`decisions-option-${question.id}-${option.id}`}
                          label={
                            <span className={REPLAY_BLOCK_CLASS}>
                              {option.label}
                            </span>
                          }
                          description={
                            option.detail === undefined ? undefined : (
                              <span className={REPLAY_BLOCK_CLASS}>
                                {option.detail}
                              </span>
                            )
                          }
                          trailing={
                            option.recommended === true ? (
                              <Badge tone="info" size="compact">
                                {DECISIONS_COPY.recommended}
                              </Badge>
                            ) : undefined
                          }
                        />
                      ))}
                    </ChoiceList>
                  </Stack>
                ))}
              </Stack>
            </Block>
            {content.artifacts.length === 0 ? null : (
              <Block
                title={DECISIONS_COPY.artifacts}
                testId="decisions-artifacts"
              >
                <Stack gap="tight">
                  {content.artifacts.map((artifact) => (
                    <ArtifactRow
                      key={
                        artifact.kind === 'file' ? artifact.path : artifact.url
                      }
                      artifact={artifact}
                      selected={
                        artifact.kind === 'file' &&
                        artifact.path === props.previewPath
                      }
                      onPreview={props.onPreview}
                      onOpenUrl={onOpenUrl}
                    />
                  ))}
                </Stack>
              </Block>
            )}
            <Block title={DECISIONS_COPY.context} testId="decisions-context">
              <div
                className={`${REPLAY_BLOCK_CLASS} text-s text-pretty fg-primary`}
              >
                <Markdown>{content.context}</Markdown>
              </div>
            </Block>
          </Stack>
        </div>
      </OverlayScrollArea>
      {answerable ? (
        <DecisionAnswerBar
          botName={botName}
          changed={props.changed}
          note={props.note}
          onNoteChange={props.onNoteChange}
          comments={props.comments}
          onRemoveComment={props.onRemoveComment}
          onApprove={props.onApprove}
          onApproveChanges={props.onApproveChanges}
          onHold={props.onHold}
          onSnooze={props.onSnooze}
          canHold={decision.state !== 'held'}
        />
      ) : null}
    </div>
  );
}

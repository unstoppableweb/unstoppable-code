'use client';

import { useId, type JSX, type ReactNode, type Ref } from 'react';
import type { BotDecisionView } from '@canopy/protocol/canopy-core';
import {
  Badge,
  Button,
  Disclosure,
  Heading,
  Inline,
  Markdown,
  OverlayScrollArea,
  Stack,
  Surface,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  ChevronDownMediumIcon,
  ChevronLeftMediumIcon,
  ChevronRightMediumIcon,
  RaisedHandIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { DECISIONS_COPY } from './decisions-copy';
import type { DecisionDraft } from './decision-drafts';
import {
  changedPicks,
  formatDuration,
  waitedMsNow,
  type SnoozeChoice,
} from './decisions-model';
import { DecisionAnswerBar, DecisionComments } from './DecisionAnswerBar';
import { DecisionQuestionList } from './DecisionQuestionList';

export interface DecisionPromptCardProps {
  readonly decision: BotDecisionView;
  readonly botName: string;
  readonly now: number;
  readonly draft: DecisionDraft;
  readonly position: { readonly index: number; readonly count: number };
  readonly status?: ReactNode;
  readonly settling?: boolean;
  readonly cardRef?: Ref<HTMLElement>;
  readonly onStep: (by: 1 | -1) => void;
  readonly onFoldedChange: (folded: boolean) => void;
  readonly onPick: (questionId: string, optionId: string) => void;
  readonly onNoteChange: (note: string) => void;
  readonly onRemoveComment: (index: number) => void;
  readonly onApprove: () => void;
  readonly onApproveChanges: () => void;
  readonly onHold: () => void;
  readonly onSnooze: (choice: SnoozeChoice) => void;
  readonly onOpen: () => void;
}

function HeaderButton({
  label,
  testId,
  disabled = false,
  expanded,
  onClick,
  children,
}: {
  readonly label: string;
  readonly testId: string;
  readonly disabled?: boolean;
  readonly expanded?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <Tooltip label={label}>
      <Button
        variant="ghost"
        size="compact"
        iconOnly
        aria-label={label}
        aria-expanded={expanded}
        disabled={disabled}
        onClick={onClick}
        data-testid={testId}
      >
        {children}
      </Button>
    </Tooltip>
  );
}

export function DecisionPromptCard({
  decision,
  botName,
  now,
  draft,
  position,
  status,
  settling = false,
  cardRef,
  onStep,
  onFoldedChange,
  onPick,
  onNoteChange,
  onRemoveComment,
  onApprove,
  onApproveChanges,
  onHold,
  onSnooze,
  onOpen,
}: DecisionPromptCardProps): JSX.Element {
  const titleId = useId();
  const { content } = decision;
  const { index, count } = position;
  const folded = draft.foldedInChat;
  const files = content.artifacts.length;
  return (
    <Surface
      ref={cardRef}
      variant="subtle"
      corner="16"
      role="group"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="flex min-h-0 flex-col overflow-hidden"
      data-testid="decision-chat-prompt"
      data-decision-id={decision.decisionId}
    >
      <Surface variant="section" padding="compact" gap="tight">
        <Inline gap="inline" justify="between" align="center">
          <Inline gap="inline" align="center" className="min-w-0">
            <RaisedHandIcon
              size={14}
              aria-hidden="true"
              className="shrink-0 fg-warning"
            />
            <span className="truncate text-xs fg-secondary">
              {DECISIONS_COPY.notification.title(botName)}
            </span>
            <Badge tone="warning" size="compact">
              {DECISIONS_COPY.waited(
                formatDuration(waitedMsNow(decision, now)),
              )}
            </Badge>
          </Inline>
          <Inline gap="tight" align="center" className="shrink-0">
            {count < 2 ? null : (
              <>
                <span
                  className="text-xs tabular-nums fg-secondary"
                  data-testid="decision-chat-prompt-position"
                >
                  {DECISIONS_COPY.chat.position(index + 1, count)}
                </span>
                <HeaderButton
                  label={DECISIONS_COPY.chat.previous}
                  testId="decision-chat-prompt-previous"
                  disabled={index === 0}
                  onClick={(): void => onStep(-1)}
                >
                  <ChevronLeftMediumIcon aria-hidden="true" size="sm" />
                </HeaderButton>
                <HeaderButton
                  label={DECISIONS_COPY.next}
                  testId="decision-chat-prompt-next"
                  disabled={index === count - 1}
                  onClick={(): void => onStep(1)}
                >
                  <ChevronRightMediumIcon aria-hidden="true" size="sm" />
                </HeaderButton>
              </>
            )}
            <HeaderButton
              label={
                folded ? DECISIONS_COPY.chat.unfold : DECISIONS_COPY.chat.fold
              }
              testId="decision-chat-prompt-fold"
              expanded={!folded}
              onClick={(): void => onFoldedChange(!folded)}
            >
              <ChevronDownMediumIcon
                aria-hidden="true"
                size="sm"
                className={folded ? 'rotate-180' : undefined}
              />
            </HeaderButton>
          </Inline>
        </Inline>
        <Heading level={3} variant="title" id={titleId}>
          <span className={REPLAY_BLOCK_CLASS}>{content.title}</span>
        </Heading>
      </Surface>
      {folded ? (
        status === undefined ? null : (
          <div className="px-3 pb-3">{status}</div>
        )
      ) : (
        <>
          <OverlayScrollArea viewportClassName="max-h-[min(calc(var(--chat-panel-height,100vh)*0.36),20rem)]">
            <div className="px-3 pb-3">
              <Stack gap="item">
                {status}
                <Stack gap="tight">
                  <p
                    className={`${REPLAY_BLOCK_CLASS} text-s text-pretty fg-primary`}
                  >
                    {content.summary}
                  </p>
                  <p
                    className={`${REPLAY_BLOCK_CLASS} text-s text-pretty fg-secondary`}
                  >
                    <span className="fg-tertiary">
                      {DECISIONS_COPY.blocks}:{' '}
                    </span>
                    {content.blocks}
                  </p>
                </Stack>
                <DecisionQuestionList
                  decision={decision}
                  picks={draft.picks}
                  disabled={settling}
                  onPick={onPick}
                />
                <DecisionComments
                  comments={draft.comments}
                  onRemoveComment={onRemoveComment}
                />
                <Disclosure
                  label={DECISIONS_COPY.chat.background}
                  dataTestId="decision-chat-prompt-background"
                >
                  <div
                    className={`${REPLAY_BLOCK_CLASS} text-s text-pretty fg-primary`}
                  >
                    <Markdown>{content.recommendation}</Markdown>
                  </div>
                  <div
                    className={`${REPLAY_BLOCK_CLASS} text-s text-pretty fg-secondary`}
                  >
                    <Markdown>{content.context}</Markdown>
                  </div>
                </Disclosure>
                <Inline gap="inline" justify="between" align="center" wrap>
                  <span className="text-xs text-pretty fg-tertiary">
                    {DECISIONS_COPY.chat.goesTo(botName)}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onOpen}
                    data-testid="decision-chat-prompt-open"
                  >
                    {files === 0
                      ? DECISIONS_COPY.card.open
                      : `${DECISIONS_COPY.card.open} · ${DECISIONS_COPY.card.files(files)}`}
                  </Button>
                </Inline>
              </Stack>
            </div>
          </OverlayScrollArea>
          {settling ? null : (
            <DecisionAnswerBar
              botName={botName}
              changed={changedPicks(content, draft.picks).length > 0}
              note={draft.note}
              onNoteChange={onNoteChange}
              comments={draft.comments}
              onRemoveComment={onRemoveComment}
              onApprove={onApprove}
              onApproveChanges={onApproveChanges}
              shortcutReady={false}
              compact
              onHold={onHold}
              onSnooze={onSnooze}
              canHold={decision.state !== 'held'}
            />
          )}
        </>
      )}
    </Surface>
  );
}

'use client';

import { useEffect, useId, useRef, useState, type JSX } from 'react';
import type { BotDecisionComment } from '@canopy/protocol/canopy-core';
import {
  Button,
  Chip,
  Inline,
  Menu,
  MenuItem,
  OverlayScrollArea,
  Stack,
  Surface,
  TextArea,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { DECISIONS_COPY } from './decisions-copy';
import { SNOOZE_CHOICES, fileName, type SnoozeChoice } from './decisions-model';

const NOTE_CHARS_MAX = 2000;

export interface DecisionAnswerBarProps {
  readonly botName: string;
  readonly changed: boolean;
  readonly note: string;
  readonly onNoteChange: (note: string) => void;
  readonly comments: readonly BotDecisionComment[];
  readonly onRemoveComment: (index: number) => void;
  readonly onApprove: () => void;
  readonly onApproveChanges: () => void;
  readonly shortcutReady: boolean;
  readonly onHold: () => void;
  readonly onSnooze: (choice: SnoozeChoice) => void;
  readonly canHold: boolean;
  readonly compact?: boolean;
}

function commentLabel(comment: BotDecisionComment): string {
  return comment.screenTitle ?? fileName(comment.artifactPath);
}

function isOutsideAnswerScope(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [data-decisions-comment]',
    ) !== null
  );
}

export function DecisionComments({
  comments,
  onRemoveComment,
}: Pick<
  DecisionAnswerBarProps,
  'comments' | 'onRemoveComment'
>): JSX.Element | null {
  if (comments.length === 0) return null;
  return (
    <Inline gap="inline" wrap data-testid="decisions-answer-comments">
      <span className="text-xs fg-tertiary">
        {DECISIONS_COPY.commentsHeading(comments.length)}
      </span>
      {comments.map((comment, index) => (
        <Chip
          key={`${comment.artifactPath}:${String(index)}`}
          onRemove={(): void => onRemoveComment(index)}
          removeLabel={DECISIONS_COPY.removeComment}
          removeTestId={`decisions-answer-comment-remove-${String(index)}`}
        >
          <span className={REPLAY_BLOCK_CLASS}>{commentLabel(comment)}</span>
        </Chip>
      ))}
    </Inline>
  );
}

export function DecisionAnswerBar({
  botName,
  changed,
  note,
  onNoteChange,
  comments,
  onRemoveComment,
  onApprove,
  onApproveChanges,
  shortcutReady,
  onHold,
  onSnooze,
  canHold,
  compact = false,
}: DecisionAnswerBarProps): JSX.Element {
  const snoozeRef = useRef<HTMLButtonElement>(null);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const menuId = useId();
  const approveRef = useRef(changed ? onApproveChanges : onApprove);
  approveRef.current = changed ? onApproveChanges : onApprove;
  useEffect(() => {
    if (!shortcutReady) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.key !== 'Enter') return;
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey)
        return;
      if (isOutsideAnswerScope(event.target)) return;
      event.preventDefault();
      if (event.repeat) return;
      approveRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return (): void => document.removeEventListener('keydown', onKeyDown);
  }, [shortcutReady]);
  const noteField = (
    <TextArea
      autoGrow
      rows={1}
      maxLength={NOTE_CHARS_MAX}
      value={note}
      onChange={(event): void => onNoteChange(event.target.value)}
      placeholder={DECISIONS_COPY.notePlaceholder(botName)}
      aria-label={DECISIONS_COPY.note}
      data-testid="decisions-answer-note"
    />
  );
  return (
    <Surface
      variant="section"
      boundary="top"
      padding="compact"
      gap="inline"
      data-testid="decisions-answer-bar"
    >
      <Stack gap="inline">
        {compact ? null : (
          <DecisionComments
            comments={comments}
            onRemoveComment={onRemoveComment}
          />
        )}
        <div className={REPLAY_BLOCK_CLASS}>
          {compact ? (
            <OverlayScrollArea
              className="-m-1"
              viewportClassName="max-h-[clamp(3.5rem,calc(var(--chat-panel-height,100vh)*0.12),6rem)]"
              contentClassName="p-1"
            >
              {noteField}
            </OverlayScrollArea>
          ) : (
            noteField
          )}
        </div>
        <Inline gap="inline" justify="between" align="center" wrap>
          <Button
            ref={snoozeRef}
            variant="ghost"
            size="sm"
            aria-haspopup="menu"
            aria-expanded={snoozeOpen}
            aria-controls={snoozeOpen ? menuId : undefined}
            onClick={(): void => setSnoozeOpen((open) => !open)}
            data-testid="decisions-answer-snooze"
          >
            {DECISIONS_COPY.snooze}
          </Button>
          <Menu
            id={menuId}
            open={snoozeOpen}
            onOpenChange={setSnoozeOpen}
            anchorRef={snoozeRef}
            returnFocusRef={snoozeRef}
            placement="top-left"
            interaction="menu"
            aria-label={DECISIONS_COPY.snooze}
            data-testid="decisions-answer-snooze-menu"
            className="min-w-44"
          >
            {SNOOZE_CHOICES.map((choice) => (
              <MenuItem
                key={choice}
                data-testid={`decisions-answer-snooze-${choice}`}
                onClick={(): void => {
                  setSnoozeOpen(false);
                  onSnooze(choice);
                }}
              >
                {DECISIONS_COPY.snoozeChoices[choice]}
              </MenuItem>
            ))}
          </Menu>
          <Inline gap="inline" justify="end" wrap>
            {canHold ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={onHold}
                data-testid="decisions-answer-hold"
              >
                {DECISIONS_COPY.hold}
              </Button>
            ) : null}
            <Button
              variant={changed ? 'primary' : 'secondary'}
              size="sm"
              disabled={!changed}
              {...(changed && shortcutReady ? { shortcut: '⌘↵' } : {})}
              onClick={onApproveChanges}
              data-testid="decisions-answer-approve-changes"
            >
              {DECISIONS_COPY.approveChanges}
            </Button>
            <Button
              variant={changed ? 'secondary' : 'primary'}
              size="sm"
              {...(!changed && shortcutReady ? { shortcut: '⌘↵' } : {})}
              onClick={onApprove}
              data-testid="decisions-answer-approve"
            >
              {DECISIONS_COPY.approve}
            </Button>
          </Inline>
        </Inline>
      </Stack>
    </Surface>
  );
}

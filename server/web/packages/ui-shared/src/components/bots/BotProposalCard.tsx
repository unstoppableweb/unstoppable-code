'use client';

import { useState, type JSX } from 'react';
import { Button } from '../../primitives/Button';
import { ChoiceField } from '../../primitives/Choice';
import { DialogModal } from '../../primitives/DialogModal';
import { Fact, FactList } from '../../primitives/FactList';
import { NoticeButton, NoticeShapeProvider } from '../../primitives/Notice';
import { Surface } from '../../primitives/Surface';
import { Tooltip } from '../../primitives/Tooltip';
import { CircleCheckIcon, MaximizeIcon } from '../../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { DocumentProse } from '../DocumentProse';
import { Markdown } from '../Markdown';
import { BotGlyph } from './BotGlyph';
import type {
  BotProposalCardModel,
  BotProposalCardPreview,
} from './bot-proposal-card-model';

export interface BotProposalCardProps {
  readonly model: BotProposalCardModel;
  /**
   * The person's answer. Omit where the host can't answer (a viewer of
   * another computer's chat): the card then shows the proposal and its
   * state as read-only text, without buttons.
   */
  readonly onAnswer?: (answer: 'accept' | 'decline') => void;
  /**
   * The "Don't ask again" checkbox (CAN-8702). Omit where the host can't
   * answer; the checkbox then doesn't show.
   */
  readonly onDontAskAgainChange?: (checked: boolean) => void;
  readonly testId?: string;
}

const MESSAGE_TONE: Record<BotProposalCardModel['intent'], string> = {
  neutral: 'fg-secondary',
  attention: 'fg-warning',
  positive: 'fg-success',
};

/** The small icon button that opens long text in full (CAN-8925). */
function PreviewButton({
  preview,
  onOpen,
  testId,
}: {
  readonly preview: BotProposalCardPreview;
  readonly onOpen: (preview: BotProposalCardPreview) => void;
  readonly testId: string;
}): JSX.Element {
  return (
    <Tooltip label={preview.buttonLabel}>
      <Button
        variant="ghost"
        size="compact"
        iconOnly
        aria-label={preview.buttonLabel}
        // Inside a one-line row, so the 28px target doesn't make it taller.
        className="-my-1.5"
        data-testid={testId}
        onClick={(): void => onOpen(preview)}
      >
        <MaximizeIcon size={12} aria-hidden="true" />
      </Button>
    </Tooltip>
  );
}

/** One plain line, truncated, with its preview button when text is cut. */
function PreviewLine({
  value,
  preview,
  onOpen,
  testId,
}: {
  readonly value: string;
  readonly preview: BotProposalCardPreview | undefined;
  readonly onOpen: (preview: BotProposalCardPreview) => void;
  readonly testId: string;
}): JSX.Element {
  return (
    <span className="flex min-w-0 items-center gap-1">
      <span className={`min-w-0 truncate ${REPLAY_BLOCK_CLASS}`} title={value}>
        {value}
      </span>
      {preview !== undefined ? (
        <PreviewButton preview={preview} onOpen={onOpen} testId={testId} />
      ) : null}
    </span>
  );
}

/**
 * A Bot proposal in the chat that made it (CAN-8133): what would be created
 * or changed, in plain words, and the person's answer. Compact like the
 * inline work cards (CAN-8925): long text is one plain line with a preview
 * button, and a change applied without asking is one line. Pure display;
 * the host reads the proposal and sends the answer.
 */
export function BotProposalCard({
  model,
  onAnswer,
  onDontAskAgainChange,
  testId = 'bot-proposal-card',
}: BotProposalCardProps): JSX.Element {
  const [open, setOpen] = useState<BotProposalCardPreview | null>(null);
  const dialog =
    open === null ? null : (
      <DialogModal
        title={model.title}
        subtitle={open.buttonLabel}
        onClose={(): void => setOpen(null)}
        maxWidth="2xl"
        maxHeight="80vh"
        dataTestId={`${testId}-preview`}
        trapFocus
      >
        <div className={REPLAY_BLOCK_CLASS}>
          <DocumentProse variant="preview">
            <Markdown>{open.markdown}</Markdown>
          </DocumentProse>
        </div>
      </DialogModal>
    );

  if (model.variant === 'note')
    return (
      <div
        className="flex min-w-0 max-w-xl items-center gap-1.5 pt-1 text-xs fg-secondary"
        role="status"
        data-testid={testId}
        data-bot-proposal-phase={model.phase}
        data-bot-proposal-variant="note"
      >
        <CircleCheckIcon
          size={14}
          aria-hidden="true"
          className="flex-shrink-0 fg-success"
        />
        <span className={`min-w-0 truncate ${REPLAY_BLOCK_CLASS}`}>
          {model.title}
        </span>
        {model.notePreview !== null ? (
          <PreviewButton
            preview={model.notePreview}
            onOpen={setOpen}
            testId={`${testId}-note-preview`}
          />
        ) : null}
        {dialog}
      </div>
    );

  const dontAskAgain =
    onAnswer === undefined ||
    onDontAskAgainChange === undefined ||
    model.dontAskAgain === null ? null : (
      <ChoiceField
        label={model.dontAskAgain.label}
        checked={model.dontAskAgain.checked}
        disabled={model.dontAskAgain.disabled}
        className="mr-auto"
        data-testid={`${testId}-dont-ask-again`}
        onChange={(event): void =>
          onDontAskAgainChange(event.currentTarget.checked)
        }
      />
    );
  const actions =
    onAnswer === undefined || model.actions.length === 0
      ? null
      : model.actions.map((action) => (
          <NoticeButton
            key={`${action.answer}:${action.label}`}
            variant={action.answer === 'accept' ? 'primary' : 'secondary'}
            disabled={action.disabled}
            busy={action.busy}
            data-testid={`${testId}-${action.answer}`}
            onClick={(): void => onAnswer(action.answer)}
          >
            {action.label}
          </NoticeButton>
        ));
  return (
    <div className="pt-1">
      <Surface
        variant="base"
        corner="16"
        padding="compact"
        className="max-w-xl"
        data-testid={testId}
        data-bot-proposal-phase={model.phase}
        data-bot-proposal-variant="card"
        data-chat-notice=""
      >
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            {model.glyph ? <BotGlyph value={model.glyph} size="sm" /> : null}
            <span
              className={`truncate text-s font-medium fg-primary ${REPLAY_BLOCK_CLASS}`}
              title={model.title}
            >
              {model.title}
            </span>
          </div>
          {model.summary !== null ? (
            <div className="text-xs fg-secondary">
              <PreviewLine
                value={model.summary}
                preview={model.summaryPreview ?? undefined}
                onOpen={setOpen}
                testId={`${testId}-summary-preview`}
              />
            </div>
          ) : null}
          {model.rows.length > 0 ? (
            <FactList rowGap="0.5" columnGap="3">
              {model.rows.map((row, index) => (
                <Fact key={row.label} label={row.label}>
                  <PreviewLine
                    value={row.value}
                    preview={row.preview}
                    onOpen={setOpen}
                    testId={`${testId}-row-preview-${index}`}
                  />
                </Fact>
              ))}
            </FactList>
          ) : null}
          {/* Always mounted, so a state change is announced. */}
          <p
            role="status"
            className={`text-xs empty:hidden ${MESSAGE_TONE[model.intent]}`}
            data-testid={`${testId}-message`}
          >
            {model.message}
          </p>
          {dontAskAgain !== null || actions !== null ? (
            <NoticeShapeProvider shape="default" actionSize="compact">
              <div className="flex flex-wrap items-center justify-end gap-2">
                {dontAskAgain}
                {actions}
              </div>
            </NoticeShapeProvider>
          ) : null}
        </div>
      </Surface>
      {dialog}
    </div>
  );
}

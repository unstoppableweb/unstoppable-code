'use client';

import { useRef, useState, type FormEvent, type JSX } from 'react';
import type { NewBotDraft, NewBotValidation } from '@canopy/app-state/bots';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  Button,
  DialogModal,
  Disclosure,
  InstructionsEditor,
  Notice,
  Stack,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  BotIdentityFields,
  type BotIdentityProject,
} from './BotIdentityFields';
import {
  MIGRATE_TO_BOT_COPY,
  MIGRATE_TO_BOT_FAILURE_COPY,
  MIGRATE_TO_BOT_REASON_COPY,
  NEW_BOT_COPY,
  NEW_BOT_FIELD_ERRORS,
} from './bots-copy';

export { MIGRATE_TO_BOT_COPY };

/** The step a migration stopped at; the task it migrates stays where it is. */
export type MigrateToBotStep = keyof typeof MIGRATE_TO_BOT_FAILURE_COPY;

/** Why a migration stopped, when the host names a reason with its own line. */
export type MigrateToBotFailureReason = keyof typeof MIGRATE_TO_BOT_REASON_COPY;

/** Where a migration is (CAN-9530); the host maps its result onto this. */
export type MigrateToBotStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running' }
  | {
      readonly kind: 'failed';
      readonly step: MigrateToBotStep;
      /** Shown instead of the step's line. */
      readonly reason?: MigrateToBotFailureReason;
    }
  /** A step's outcome isn't known yet; Try again continues from it. */
  | { readonly kind: 'pending' };

/** What the Migrate into a Bot dialog shows. */
export interface MigrateToBotDialogView {
  /** The task being migrated; each task's dialog starts fresh. */
  readonly taskId: string;
  /** The task's title, as its row names it. */
  readonly taskTitle: string;
  readonly draft: NewBotDraft;
  /** What the instructions field shows. */
  readonly instructions: string;
  /** New Bot's rules, applied to this draft. */
  readonly validation: NewBotValidation;
  /** Field errors show after the first Migrate, not while typing. */
  readonly showValidation: boolean;
  readonly status: MigrateToBotStatus;
  /**
   * Main holds a journal for this task: the fields are locked and Try again
   * continues it, never a second Bot.
   */
  readonly locked: boolean;
  /**
   * The Bot main's journal names for this task: the dialog is titled
   * "Archive into" it, and Try again resumes into it (CAN-9556).
   */
  readonly destination: string | null;
}

export interface MigrateToBotDialogControls {
  /** Null while the dialog is closed. */
  readonly view: MigrateToBotDialogView | null;
  readonly close: () => void;
  readonly setName: (name: string) => void;
  readonly setDescription: (description: string) => void;
  readonly setGlyph: (glyph: BotGlyph) => void;
  readonly setPins: (pins: readonly string[]) => void;
  readonly setInstructions: (instructions: string) => void;
  /** Migrate, and Try again while main holds this task's journal. */
  readonly onConfirm: () => void;
}

export interface MigrateToBotDialogProps {
  readonly dialog: MigrateToBotDialogControls;
  /** Projects the new Bot can be pinned to; none hides the field. */
  readonly projects: readonly BotIdentityProject[];
}

/**
 * Migrate into a Bot (CAN-9530): confirms that a legacy Orchestrator task
 * moves into a new Bot of its own. The name and avatar show; the
 * description, pinned projects and instructions of New Bot wait under More
 * options, collapsed on every open, and open when one of them has an error.
 * The migration itself lives in the host's controls.
 */
export function MigrateToBotDialog({
  dialog,
  projects,
}: MigrateToBotDialogProps): JSX.Element | null {
  const { view } = dialog;
  if (view === null) return null;
  // Keyed so every open, of this task or another, starts collapsed.
  return (
    <MigrateToBotDialogBody
      key={view.taskId}
      view={view}
      dialog={dialog}
      projects={projects}
    />
  );
}

function MigrateToBotDialogBody({
  view,
  dialog,
  projects,
}: MigrateToBotDialogProps & {
  readonly view: MigrateToBotDialogView;
}): JSX.Element {
  const nameRef = useRef<HTMLInputElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const { draft, validation, status, locked } = view;
  const running = status.kind === 'running';
  const fieldsDisabled = running || locked;
  const show = view.showValidation;
  const instructionsMessage =
    show && validation.instructions !== null
      ? NEW_BOT_FIELD_ERRORS.instructionsTooLong
      : null;
  // An error under More options never hides behind it.
  const detailsError =
    show && (validation.description !== null || instructionsMessage !== null);
  // Once an error opened More options, it stays open after the fix, so the
  // field being edited keeps its place and focus (CAN-9556).
  const [errorShown, setErrorShown] = useState(detailsError);
  if (errorShown !== detailsError) {
    setErrorShown(detailsError);
    if (detailsError) setMoreOpen(true);
  }
  // Try again continues main's journal; with none, Migrate sends the form.
  const submitLabel = running
    ? MIGRATE_TO_BOT_COPY.migrating
    : locked
      ? MIGRATE_TO_BOT_COPY.tryAgain
      : MIGRATE_TO_BOT_COPY.confirm;
  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!running) dialog.onConfirm();
  };
  return (
    <DialogModal
      title={
        view.destination === null ? (
          MIGRATE_TO_BOT_COPY.title
        ) : (
          // Rule M (CAN-9556): the Bot's name, often the task's title, is
          // masked for replay; the static prefix is not.
          <>
            {MIGRATE_TO_BOT_COPY.archiveIntoPrefix}{' '}
            <span className={REPLAY_MASK_CLASS}>{view.destination}</span>
          </>
        )
      }
      onClose={dialog.close}
      closeOnBackdrop={!running}
      closeOnEscape={!running}
      closeButtonDisabled={running}
      maxWidth="lg"
      scrollableBody
      dataTestId="migrate-to-bot-dialog"
      trapFocus
      initialFocusRef={nameRef}
    >
      <form
        className="flex flex-col gap-4.5 pt-3"
        onSubmit={handleSubmit}
        data-testid="migrate-to-bot-form"
      >
        <p
          className="text-pretty text-m fg-secondary"
          data-testid="migrate-to-bot-body"
        >
          “<span className={REPLAY_MASK_CLASS}>{view.taskTitle}</span>”{' '}
          {MIGRATE_TO_BOT_COPY.bodyAfterTitle}
        </p>
        {status.kind === 'failed' && (
          <Notice
            intent="attention"
            announcement="assertive"
            title={MIGRATE_TO_BOT_COPY.failedTitle}
            data-testid="migrate-to-bot-failure"
          >
            {status.reason === undefined
              ? MIGRATE_TO_BOT_FAILURE_COPY[status.step]
              : MIGRATE_TO_BOT_REASON_COPY[status.reason]}
          </Notice>
        )}
        {status.kind === 'pending' && (
          <Notice intent="neutral" data-testid="migrate-to-bot-pending">
            {MIGRATE_TO_BOT_COPY.pending}
          </Notice>
        )}
        <Stack gap="item">
          <BotIdentityFields
            name={draft.name}
            description={draft.description}
            glyph={draft.glyph}
            pins={draft.pins}
            nameError={show ? validation.name : null}
            descriptionError={show ? validation.description : null}
            disabled={fieldsDisabled}
            onNameChange={dialog.setName}
            onDescriptionChange={dialog.setDescription}
            onGlyphChange={dialog.setGlyph}
            onPinsChange={dialog.setPins}
            projects={projects}
            testIdPrefix="migrate-to-bot"
            nameRef={nameRef}
            renderDetails={(details) => (
              <Disclosure
                label={MIGRATE_TO_BOT_COPY.moreOptions}
                open={moreOpen || detailsError}
                onOpenChange={setMoreOpen}
                dataTestId="migrate-to-bot-more-options"
              >
                <Stack gap="item">
                  {details}
                  <InstructionsEditor
                    label={NEW_BOT_COPY.instructions}
                    showHeading
                    description={NEW_BOT_COPY.instructionsHelp}
                    value={view.instructions}
                    onChange={dialog.setInstructions}
                    disabled={fieldsDisabled}
                    mono
                    textareaTestId="migrate-to-bot-instructions"
                    grow
                    notices={
                      instructionsMessage === null ? undefined : (
                        <Notice
                          intent="attention"
                          data-testid="migrate-to-bot-instructions-error"
                        >
                          {instructionsMessage}
                        </Notice>
                      )
                    }
                  />
                </Stack>
              </Disclosure>
            )}
          />
        </Stack>
        <div className="flex items-center justify-end gap-2">
          <Button
            variant="secondary"
            size="compact"
            onClick={dialog.close}
            disabled={running}
            data-testid="migrate-to-bot-cancel"
          >
            {MIGRATE_TO_BOT_COPY.cancel}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="compact"
            disabled={running}
            aria-busy={running}
            data-testid="migrate-to-bot-confirm"
          >
            {submitLabel}
          </Button>
        </div>
      </form>
    </DialogModal>
  );
}

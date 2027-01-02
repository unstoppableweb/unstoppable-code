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

export type MigrateToBotStep = keyof typeof MIGRATE_TO_BOT_FAILURE_COPY;

export type MigrateToBotFailureReason = keyof typeof MIGRATE_TO_BOT_REASON_COPY;

export type MigrateToBotStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running' }
  | {
      readonly kind: 'failed';
      readonly step: MigrateToBotStep;
      readonly reason?: MigrateToBotFailureReason;
    }
  | { readonly kind: 'pending' };

export interface MigrateToBotDialogView {
  readonly taskId: string;
  readonly taskTitle: string;
  readonly draft: NewBotDraft;
  readonly instructions: string;
  readonly validation: NewBotValidation;
  readonly showValidation: boolean;
  readonly status: MigrateToBotStatus;
  readonly locked: boolean;
  readonly destination: string | null;
}

export interface MigrateToBotDialogControls {
  readonly view: MigrateToBotDialogView | null;
  readonly close: () => void;
  readonly setName: (name: string) => void;
  readonly setDescription: (description: string) => void;
  readonly setGlyph: (glyph: BotGlyph) => void;
  readonly setPins: (pins: readonly string[]) => void;
  readonly setInstructions: (instructions: string) => void;
  readonly onConfirm: () => void;
}

export interface MigrateToBotDialogProps {
  readonly dialog: MigrateToBotDialogControls;
  readonly projects: readonly BotIdentityProject[];
}

export function MigrateToBotDialog({
  dialog,
  projects,
}: MigrateToBotDialogProps): JSX.Element | null {
  const { view } = dialog;
  if (view === null) return null;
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
  const detailsError =
    show && (validation.description !== null || instructionsMessage !== null);
  const [errorShown, setErrorShown] = useState(detailsError);
  if (errorShown !== detailsError) {
    setErrorShown(detailsError);
    if (detailsError) setMoreOpen(true);
  }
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

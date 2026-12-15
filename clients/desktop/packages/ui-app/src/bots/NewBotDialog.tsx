'use client';

import { useId, useRef, type FormEvent, type JSX } from 'react';
import type { BotsWriteFailureReason } from '@canopy/app-core';
import {
  BOT_STARTER_TEMPLATES,
  botStarterTemplate,
  type BotStarterTemplateId,
} from '@canopy/app-core/bots';
import type { NewBotDialogControls } from '@canopy/app-state/bots';
import {
  Button,
  DialogModal,
  FormField,
  InstructionsEditor,
  Notice,
  SettingsSelect,
  Stack,
  type BotAvatarGenerator,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import {
  BotIdentityFields,
  type BotIdentityProject,
} from './BotIdentityFields';
import {
  NEW_BOT_COPY,
  NEW_BOT_FAILURE_COPY,
  NEW_BOT_FIELD_ERRORS,
} from './bots-copy';

/** A project the new Bot can be pinned to. */
export type NewBotProject = BotIdentityProject;

export interface NewBotDialogProps {
  readonly dialog: NewBotDialogControls;
  /** Projects the person can pin the Bot to; none hides the field. */
  readonly projects: readonly NewBotProject[];
  /** The host's avatar generation (CAN-9946); absent, no Generate tab. */
  readonly generateAvatar?: BotAvatarGenerator;
}

type TemplateChoice = BotStarterTemplateId | 'blank';

const TEMPLATE_OPTIONS: readonly SettingsSelectOption<TemplateChoice>[] = [
  {
    value: 'blank',
    label: NEW_BOT_COPY.blankTemplate,
    testId: 'new-bot-template-blank',
  },
  ...BOT_STARTER_TEMPLATES.map((template) => ({
    value: template.id,
    label: template.name,
    testId: `new-bot-template-${template.id}`,
  })),
];

/** Why a Create failed, as one sentence. */
export function newBotFailureCopy(reason: BotsWriteFailureReason): string {
  switch (reason) {
    case 'name_conflict':
    case 'unknown_project':
    case 'experiment_off':
    case 'offline':
      return NEW_BOT_FAILURE_COPY[reason];
    default:
      return NEW_BOT_FAILURE_COPY.fallback;
  }
}

/**
 * The New Bot dialog (BOTS-26), the same on every host that offers it: the
 * avatar (the glyph picker), a starter template, name, description, pinned
 * projects and instructions prefilled from the orchestration template. The
 * state and the create live in `useNewBotDialog`; this renders it.
 */
export function NewBotDialog({
  dialog,
  projects,
  generateAvatar,
}: NewBotDialogProps): JSX.Element | null {
  const id = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const { view } = dialog;
  if (view === null) return null;
  const { draft, validation, phase, failure, locked } = view;
  const busy = phase === 'creating';
  const fieldsDisabled = busy || locked || phase !== 'editing';
  const show = view.showValidation;
  const instructionsMessage =
    show && validation.instructions !== null
      ? NEW_BOT_FIELD_ERRORS.instructionsTooLong
      : null;
  const retry = locked || phase === 'instructions_not_saved';
  const submitLabel = busy
    ? NEW_BOT_COPY.creating
    : retry
      ? NEW_BOT_COPY.tryAgain
      : NEW_BOT_COPY.create;
  const templateValue: TemplateChoice =
    draft.templateId !== null && botStarterTemplate(draft.templateId)
      ? draft.templateId
      : 'blank';
  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    dialog.submit();
  };
  return (
    <DialogModal
      title={NEW_BOT_COPY.title}
      onClose={dialog.close}
      closeOnBackdrop={!busy}
      closeOnEscape={!busy}
      closeButtonDisabled={busy}
      maxWidth="2xl"
      scrollableBody
      dataTestId="new-bot-dialog"
      trapFocus
      initialFocusRef={nameRef}
    >
      <form
        className="flex flex-col gap-4.5 pt-3"
        onSubmit={handleSubmit}
        data-testid="new-bot-form"
      >
        {phase === 'instructions_not_saved' && (
          <Notice
            intent="attention"
            announcement="assertive"
            title={NEW_BOT_COPY.instructionsNotSavedTitle}
            data-testid="new-bot-instructions-not-saved"
          >
            {NEW_BOT_COPY.instructionsNotSaved}
          </Notice>
        )}
        {failure !== null && (
          <Notice
            intent="attention"
            announcement="assertive"
            title={NEW_BOT_COPY.failedTitle}
            data-testid="new-bot-failure"
          >
            {newBotFailureCopy(failure)}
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
            generateAvatar={generateAvatar}
            testIdPrefix="new-bot"
            nameRef={nameRef}
            afterName={
              <FormField label={NEW_BOT_COPY.startFrom} id={`${id}-template`}>
                <SettingsSelect<TemplateChoice>
                  id={`${id}-template`}
                  options={TEMPLATE_OPTIONS}
                  value={templateValue}
                  onValueChange={(value): void =>
                    dialog.applyTemplate(value === 'blank' ? null : value)
                  }
                  width="wide"
                  disabled={fieldsDisabled}
                  data-testid="new-bot-template"
                />
              </FormField>
            }
          />
          <InstructionsEditor
            label={NEW_BOT_COPY.instructions}
            showHeading
            description={NEW_BOT_COPY.instructionsHelp}
            value={view.instructions}
            onChange={dialog.setInstructions}
            disabled={fieldsDisabled}
            mono
            textareaTestId="new-bot-instructions"
            notices={
              instructionsMessage === null ? undefined : (
                <Notice
                  intent="attention"
                  data-testid="new-bot-instructions-error"
                >
                  {instructionsMessage}
                </Notice>
              )
            }
          />
        </Stack>
        <div className="flex items-center justify-end gap-2">
          <Button
            variant="secondary"
            size="compact"
            onClick={dialog.close}
            disabled={busy}
            data-testid="new-bot-cancel"
          >
            {phase === 'instructions_not_saved'
              ? NEW_BOT_COPY.close
              : NEW_BOT_COPY.cancel}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="compact"
            disabled={busy}
            aria-busy={busy}
            data-testid="new-bot-create"
          >
            {submitLabel}
          </Button>
        </div>
      </form>
    </DialogModal>
  );
}

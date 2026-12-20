'use client';

import { useRef, type FormEvent, type JSX, type Ref } from 'react';
import type { BotsWriteFailureReason } from '@canopy/app-core';
import type {
  NewBotDialogControls,
  NewBotDialogView,
} from '@canopy/app-state/bots';
import {
  BOT_TEMPLATES,
  botTemplate,
  type BotTemplate,
} from '@canopy/protocol/bots/bot-templates';
import type { BotTriggerEventKind } from '@canopy/protocol/bots/bot-triggers';
import {
  BotGlyph,
  Button,
  ChoiceList,
  DialogModal,
  InstructionsEditor,
  ListRow,
  Notice,
  Stack,
  type BotAvatarGenerator,
} from '@canopy/ui-shared/components';
import { ChevronRightIcon } from '@canopy/ui-shared/icons/AppIcons';
import { describeSchedule } from '@canopy/ui-shared/lib/schedule-presets';
import {
  BotIdentityFields,
  type BotIdentityProject,
} from './BotIdentityFields';
import {
  BOT_TRIGGERS_COPY,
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
  /**
   * Whether this host shows a Bot's Triggers tab: only then does "Comes
   * with" list a template's suggested triggers (CAN-10494).
   */
  readonly showSuggestedTriggers?: boolean;
}

/** The sources whose Triggers tab shows a template's suggestion (CAN-10493). */
const SUGGESTED_TRIGGER_SOURCES = ['linear', 'github', 'webhook'] as const;
type SuggestedTriggerSource = (typeof SUGGESTED_TRIGGER_SOURCES)[number];

/** What a template brings beyond its fields, one line each. */
function comesWithLines(
  template: BotTemplate,
  showSuggestedTriggers: boolean,
): readonly { readonly key: string; readonly text: string }[] {
  const triggers = showSuggestedTriggers
    ? SUGGESTED_TRIGGER_SOURCES.flatMap((source) => {
        const events: readonly BotTriggerEventKind<SuggestedTriggerSource>[] =
          template.suggestedTriggers[source] ?? [];
        return events.length === 0
          ? []
          : [
              {
                key: `trigger-${source}`,
                text: NEW_BOT_COPY.comesWithTrigger(
                  BOT_TRIGGERS_COPY.sources[source],
                  events.map((event) => BOT_TRIGGERS_COPY.events[event]),
                ),
              },
            ];
      })
    : [];
  const routines = template.routines.map((routine) => {
    const described = describeSchedule({
      kind: 'cron',
      expression: routine.schedule.expression,
    });
    const when =
      described.kind === 'cron' && described.words !== null
        ? described.words
        : routine.schedule.expression;
    return {
      key: `routine-${routine.id}`,
      text: NEW_BOT_COPY.comesWithRoutine(routine.name, when),
    };
  });
  return [...triggers, ...routines];
}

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
 * The New Bot dialog (BOTS-26), the same on every host that offers it. It
 * opens on the template gallery (CAN-10494): "Start from scratch", then the
 * built-in templates. A pick opens the form: the avatar, name, description,
 * pinned projects and instructions prefilled from the orchestration template
 * plus the template's job, and what the template comes with. The state and
 * the create live in `useNewBotDialog`; this renders it.
 */
export function NewBotDialog({
  dialog,
  projects,
  generateAvatar,
  showSuggestedTriggers = false,
}: NewBotDialogProps): JSX.Element | null {
  const nameRef = useRef<HTMLInputElement>(null);
  const firstChoiceRef = useRef<HTMLButtonElement>(null);
  const { view } = dialog;
  if (view === null) return null;
  const gallery = view.step === 'gallery';
  return (
    <DialogModal
      title={NEW_BOT_COPY.title}
      onClose={dialog.close}
      closeOnBackdrop={view.phase !== 'creating'}
      closeOnEscape={view.phase !== 'creating'}
      closeButtonDisabled={view.phase === 'creating'}
      maxWidth="2xl"
      scrollableBody
      dataTestId="new-bot-dialog"
      trapFocus
      initialFocusRef={gallery ? firstChoiceRef : nameRef}
    >
      {gallery ? (
        <NewBotGallery
          dialog={dialog}
          view={view}
          firstChoiceRef={firstChoiceRef}
        />
      ) : (
        <NewBotForm
          dialog={dialog}
          view={view}
          projects={projects}
          generateAvatar={generateAvatar}
          showSuggestedTriggers={showSuggestedTriggers}
          nameRef={nameRef}
        />
      )}
    </DialogModal>
  );
}

/** "Start from scratch", then every built-in template, in list order. */
function NewBotGallery({
  dialog,
  view,
  firstChoiceRef,
}: {
  readonly dialog: NewBotDialogControls;
  readonly view: NewBotDialogView;
  readonly firstChoiceRef: Ref<HTMLButtonElement>;
}): JSX.Element {
  const chevron = (
    <ChevronRightIcon size="sm" aria-hidden className="fg-tertiary" />
  );
  return (
    <div className="flex flex-col gap-4.5 pt-3" data-testid="new-bot-gallery">
      <p className="text-s fg-secondary">{NEW_BOT_COPY.galleryIntro}</p>
      <ChoiceList
        aria-label={NEW_BOT_COPY.galleryLabel}
        data-testid="new-bot-gallery-list"
      >
        <ListRow
          ref={firstChoiceRef}
          size="lg"
          icon={<BotGlyph value={{ kind: 'default' }} size="md" />}
          description={NEW_BOT_COPY.fromScratchDescription}
          trailing={chevron}
          onClick={(): void => dialog.pickTemplate(null)}
          data-testid="new-bot-template-scratch"
        >
          {NEW_BOT_COPY.fromScratch}
        </ListRow>
        {BOT_TEMPLATES.map((template) => (
          <ListRow
            key={template.id}
            size="lg"
            icon={<BotGlyph value={template.glyph} size="md" />}
            description={template.description}
            trailing={chevron}
            onClick={(): void => dialog.pickTemplate(template.id)}
            data-testid={`new-bot-template-${template.id}`}
          >
            {template.name}
          </ListRow>
        ))}
      </ChoiceList>
      <div className="flex items-center justify-end gap-2">
        <Button
          variant="secondary"
          size="compact"
          onClick={view.changingTemplate ? dialog.backToForm : dialog.close}
          data-testid="new-bot-gallery-cancel"
        >
          {view.changingTemplate ? NEW_BOT_COPY.back : NEW_BOT_COPY.cancel}
        </Button>
      </div>
    </div>
  );
}

function NewBotForm({
  dialog,
  view,
  projects,
  generateAvatar,
  showSuggestedTriggers,
  nameRef,
}: {
  readonly dialog: NewBotDialogControls;
  readonly view: NewBotDialogView;
  readonly projects: readonly NewBotProject[];
  readonly generateAvatar: BotAvatarGenerator | undefined;
  readonly showSuggestedTriggers: boolean;
  readonly nameRef: Ref<HTMLInputElement>;
}): JSX.Element {
  const { draft, validation, phase, failure, locked } = view;
  const busy = phase === 'creating';
  const fieldsDisabled = busy || locked || phase !== 'editing';
  const show = view.showValidation;
  const instructionsMessage =
    show && validation.instructions !== null
      ? NEW_BOT_FIELD_ERRORS.instructionsTooLong
      : null;
  const notFinished =
    phase === 'instructions_not_saved' || phase === 'template_not_saved';
  const retry = locked || notFinished;
  const submitLabel = busy
    ? NEW_BOT_COPY.creating
    : retry
      ? NEW_BOT_COPY.tryAgain
      : NEW_BOT_COPY.create;
  const template =
    draft.templateId === null ? undefined : botTemplate(draft.templateId);
  const comesWith =
    template === undefined
      ? []
      : comesWithLines(template, showSuggestedTriggers);
  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    dialog.submit();
  };
  return (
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
      {phase === 'template_not_saved' && (
        <Notice
          intent="attention"
          announcement="assertive"
          title={NEW_BOT_COPY.templateNotSavedTitle}
          data-testid="new-bot-template-not-saved"
        >
          {NEW_BOT_COPY.templateNotSaved}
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
      <div
        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-s fg-secondary"
        data-testid="new-bot-template-line"
      >
        <span data-testid="new-bot-template-name">
          {template === undefined
            ? NEW_BOT_COPY.fromScratchLine
            : NEW_BOT_COPY.fromTemplate(template.name)}
        </span>
        <Button
          variant="link"
          onClick={dialog.changeTemplate}
          disabled={fieldsDisabled}
          data-testid="new-bot-change-template"
        >
          {NEW_BOT_COPY.changeTemplate}
        </Button>
      </div>
      {view.keptInstructions && (
        <Notice intent="neutral" data-testid="new-bot-kept-instructions">
          {NEW_BOT_COPY.keptInstructions}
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
        />
        {comesWith.length > 0 && (
          <div
            className="flex flex-col gap-1 text-s"
            data-testid="new-bot-comes-with"
          >
            <span className="font-medium fg-primary">
              {NEW_BOT_COPY.comesWith}
            </span>
            <ul className="list-disc pl-5 fg-secondary">
              {comesWith.map((line) => (
                <li
                  key={line.key}
                  data-testid={`new-bot-comes-with-${line.key}`}
                >
                  {line.text}
                </li>
              ))}
            </ul>
            <span className="fg-secondary">
              {comesWith.length === 1
                ? NEW_BOT_COPY.comesWithOffOne
                : NEW_BOT_COPY.comesWithOff}
            </span>
          </div>
        )}
        <InstructionsEditor
          label={NEW_BOT_COPY.instructions}
          showHeading
          description={NEW_BOT_COPY.instructionsHelp}
          value={view.instructions}
          onChange={dialog.setInstructions}
          disabled={fieldsDisabled}
          mono
          textareaTestId="new-bot-instructions"
          grow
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
          {notFinished ? NEW_BOT_COPY.close : NEW_BOT_COPY.cancel}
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
  );
}

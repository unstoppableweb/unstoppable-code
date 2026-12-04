'use client';

import { useEffect, type JSX, type ReactNode } from 'react';
import type {
  BotsSnapshot,
  BotsWriteFailureReason,
  OrchestratorSettingsDraftClient,
} from '@canopy/app-core';
import {
  useBotSettingsDialog,
  type BotSettingsDialogControls,
} from '@canopy/app-state/bots';
import { useOrchestratorSettingsDraft } from '@canopy/app-state';
import {
  Button,
  ConfirmDialog,
  ErrorState,
  Notice,
  SettingsRowsRow,
  SettingsRowsSection,
  Stack,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { OrchestratorSettingsModal } from '../orchestrator/OrchestratorSettingsModal';
import {
  BotIdentityFields,
  type BotIdentityProject,
} from './BotIdentityFields';
import { BOT_SETTINGS_COPY, BOT_SETTINGS_FAILURE_COPY } from './bots-copy';

const PREFIX = 'bot-settings';
const DEFAULT_DAYS = 7;

/** Why a Bot settings Save failed, as one sentence. */
export function botSettingsFailureCopy(reason: BotsWriteFailureReason): string {
  switch (reason) {
    case 'name_conflict':
    case 'unknown_project':
    case 'revision_conflict':
    case 'experiment_off':
    case 'offline':
      return BOT_SETTINGS_FAILURE_COPY[reason];
    default:
      return BOT_SETTINGS_FAILURE_COPY.fallback;
  }
}

export interface BotSettingsDialogProps {
  readonly dialog: BotSettingsDialogControls;
  /**
   * The Bot's instructions and chat retention, where the host can read and
   * save them. Absent, Bot settings show the Bot's identity read-only.
   */
  readonly settingsClient?: OrchestratorSettingsDraftClient;
  /** Projects the person can pin the Bot to. */
  readonly projects: readonly BotIdentityProject[];
  /** The host's plugin picker for this Bot, under the identity fields. */
  readonly plugins?: ReactNode;
  /**
   * The host's "Don't ask again" choices for agents' proposals, per kind
   * (CAN-8702, CAN-8925), in Advanced before Delete. Absent where the host
   * can't answer proposals.
   */
  readonly proposalAutoApply?: ReactNode;
  readonly onClose: () => void;
}

function IdentityFields({
  dialog,
  projects,
  disabled,
}: {
  readonly dialog: BotSettingsDialogControls;
  readonly projects: readonly BotIdentityProject[];
  readonly disabled: boolean;
}): JSX.Element | null {
  const { draft } = dialog;
  if (draft === null) return null;
  const show = dialog.showValidation;
  return (
    <BotIdentityFields
      name={draft.name}
      description={draft.description}
      glyph={draft.glyph}
      pins={draft.pins}
      nameError={show ? dialog.validation.name : null}
      descriptionError={show ? dialog.validation.description : null}
      disabled={disabled}
      onNameChange={dialog.setName}
      onDescriptionChange={dialog.setDescription}
      onGlyphChange={dialog.setGlyph}
      onPinsChange={dialog.setPins}
      projects={projects}
      testIdPrefix={PREFIX}
    />
  );
}

function DeleteSection({
  dialog,
}: {
  readonly dialog: BotSettingsDialogControls;
}): JSX.Element | null {
  const { bot } = dialog;
  if (bot === null || !dialog.deletable) return null;
  const deleting = dialog.deletePhase === 'deleting';
  const failure =
    dialog.deleteFailure === null
      ? null
      : (dialog.deleteFailure.message ??
        BOT_SETTINGS_COPY.deleteFailedFallback);
  return (
    <>
      <SettingsRowsSection
        title={BOT_SETTINGS_COPY.deleteTitle}
        dataTestId={`${PREFIX}-delete-section`}
      >
        <SettingsRowsRow
          label={BOT_SETTINGS_COPY.deleteTitle}
          description={BOT_SETTINGS_COPY.deleteDescription}
          control={
            <Button
              variant="destructive"
              size="compact"
              onClick={dialog.requestDelete}
              disabled={dialog.deletePhase !== 'idle'}
              data-testid={`${PREFIX}-delete`}
            >
              {BOT_SETTINGS_COPY.deleteAction}
            </Button>
          }
        />
      </SettingsRowsSection>
      {dialog.deletePhase !== 'idle' ? (
        <ConfirmDialog
          title={
            <>
              Delete <span className={REPLAY_MASK_CLASS}>{bot.name}</span>?
            </>
          }
          message={BOT_SETTINGS_COPY.deleteConfirmBody}
          confirmLabel={BOT_SETTINGS_COPY.deleteConfirm}
          busyLabel={BOT_SETTINGS_COPY.deleteBusy}
          busy={deleting}
          destructive
          focusCancel
          onConfirm={dialog.confirmDelete}
          onCancel={dialog.cancelDelete}
          dataTestId={`${PREFIX}-delete-dialog`}
          confirmTestId={`${PREFIX}-delete-confirm`}
          cancelTestId={`${PREFIX}-delete-cancel`}
          // Main logs the failed delete; the sentence is the person's answer.
          errorMessage={failure}
          errorRecordingDisabled
        />
      ) : null}
    </>
  );
}

function SaveFailure({
  reason,
}: {
  readonly reason: BotsWriteFailureReason | null;
}): JSX.Element | null {
  if (reason === null) return null;
  return (
    <div className="px-5 pb-3">
      <Notice
        intent="attention"
        announcement="assertive"
        title={BOT_SETTINGS_COPY.saveFailedTitle}
        data-testid={`${PREFIX}-save-failure`}
      >
        {botSettingsFailureCopy(reason)}
      </Notice>
    </div>
  );
}

/** The editable dialog: identity, plugins, instructions, retention, Delete. */
function EditableBotSettings({
  dialog,
  settingsClient,
  projects,
  plugins,
  proposalAutoApply,
  onClose,
  title,
}: BotSettingsDialogProps & {
  readonly settingsClient: OrchestratorSettingsDraftClient;
  readonly title: string;
}): JSX.Element {
  const draft = useOrchestratorSettingsDraft(settingsClient, () => true);
  const busy = dialog.saving || draft.saving;
  const failed = dialog.failure !== null || draft.saveError !== null;
  const dirty = dialog.dirty || draft.isDirty;
  return (
    <OrchestratorSettingsModal
      onClose={onClose}
      title={title}
      defaultsLabel={BOT_SETTINGS_COPY.generalTab}
      testIdPrefix={PREFIX}
      formLayout="stack"
      defaults={
        <Stack gap="item">
          <IdentityFields dialog={dialog} projects={projects} disabled={busy} />
          {plugins}
        </Stack>
      }
      instructions={draft.instructions}
      onInstructionsChange={draft.setInstructions}
      instructionsLoading={draft.instructionsLoading}
      instructionsError={
        draft.instructionsLoadError ? (
          <ErrorState
            space="panel"
            message="Couldn't load instructions."
            onRetry={draft.retryInstructions}
            retrying={draft.instructionsLoading}
            testId={`${PREFIX}-instructions-load-error`}
            retryTestId={`${PREFIX}-instructions-load-retry`}
          />
        ) : null
      }
      instructionsPlaceholder={`# ${title} instructions`}
      retentionDays={draft.retentionDays}
      onRetentionDaysChange={draft.setRetentionDays}
      autoArchiveEnabled={draft.autoArchiveEnabled}
      onAutoArchiveEnabledChange={draft.setAutoArchiveEnabled}
      autoArchiveDays={draft.autoArchiveDays}
      onAutoArchiveDaysChange={draft.setAutoArchiveDays}
      advancedExtra={
        <>
          {proposalAutoApply}
          <DeleteSection dialog={dialog} />
        </>
      }
      showSave={dirty || failed}
      saveDisabled={busy || !dirty}
      saving={busy}
      onSave={(): void => {
        void dialog.save().then((saved) => {
          if (saved && draft.isDirty) return draft.save();
          return undefined;
        });
      }}
      error={
        <>
          <SaveFailure reason={dialog.failure} />
          {draft.saveError !== null ? (
            <SaveFailure reason="storage_failed" />
          ) : null}
        </>
      }
    />
  );
}

/**
 * A custom Bot's settings (BOTS-26): the Orchestrator's settings dialog,
 * generalized and titled with the Bot's name. Where the host has the
 * person's edit route, the General tab edits the Bot's avatar, name,
 * description and pinned projects, beside the host's plugin picker;
 * Instructions and Advanced (chat retention, Delete) follow. Elsewhere the
 * dialog shows the Bot's identity read-only and says where to change it.
 * The dialog closes when the Bot is deleted, archived or gone.
 */
export function BotSettingsDialog(
  props: BotSettingsDialogProps,
): JSX.Element | null {
  const { dialog, settingsClient, projects, onClose } = props;
  const gone = dialog.bot === null;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);
  if (dialog.bot === null) return null;
  const title = dialog.bot.name;
  if (dialog.editable && settingsClient !== undefined)
    return (
      <EditableBotSettings
        {...props}
        settingsClient={settingsClient}
        title={title}
      />
    );
  return (
    <OrchestratorSettingsModal
      onClose={onClose}
      title={title}
      sections={['defaults']}
      defaultsLabel={BOT_SETTINGS_COPY.generalTab}
      testIdPrefix={PREFIX}
      formLayout="stack"
      defaults={
        <Stack gap="item">
          <Notice
            intent="neutral"
            title={BOT_SETTINGS_COPY.readOnlyTitle}
            data-testid={`${PREFIX}-read-only`}
          >
            {BOT_SETTINGS_COPY.readOnlyBody}
          </Notice>
          <IdentityFields dialog={dialog} projects={projects} disabled />
        </Stack>
      }
      instructions=""
      onInstructionsChange={(): void => undefined}
      instructionsPlaceholder=""
      retentionDays={DEFAULT_DAYS}
      onRetentionDaysChange={(): void => undefined}
      autoArchiveEnabled={false}
      onAutoArchiveEnabledChange={(): void => undefined}
      autoArchiveDays={DEFAULT_DAYS}
      onAutoArchiveDaysChange={(): void => undefined}
      showSave={false}
      saveDisabled
      saving={false}
      onSave={(): void => undefined}
    />
  );
}

export interface ReadOnlyBotSettingsDialogProps {
  readonly snapshot: BotsSnapshot;
  readonly botId: string;
  /** Projects the Bot may be pinned to, to name its pins. */
  readonly projects: readonly BotIdentityProject[];
  readonly onClose: () => void;
}

/**
 * A custom Bot's settings where the host has no person-scoped route to
 * change them (Remote Control and cloud on the web): the Bot's identity from
 * the registry read, read-only.
 */
export function ReadOnlyBotSettingsDialog({
  snapshot,
  botId,
  projects,
  onClose,
}: ReadOnlyBotSettingsDialogProps): JSX.Element | null {
  const dialog = useBotSettingsDialog(undefined, snapshot, botId);
  return (
    <BotSettingsDialog dialog={dialog} projects={projects} onClose={onClose} />
  );
}

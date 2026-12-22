'use client';

import { useEffect, type JSX, type ReactNode } from 'react';
import type { SlackInterestAgent } from '@canopy/protocol/remote-control/slack-interest-terms';
import type {
  BotsSnapshot,
  BotsWriteFailureReason,
  OrchestratorSettingsDraftClient,
} from '@canopy/app-core';
import { BotsWriteRefusedError } from '@canopy/app-core';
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
  type BotAvatarGenerator,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  OrchestratorSettingsModal,
  type OrchestratorSettingsTab,
} from '../orchestrator/OrchestratorSettingsModal';
import {
  BotIdentityFields,
  type BotIdentityProject,
} from './BotIdentityFields';
import {
  BOT_SETTINGS_COPY,
  BOT_SETTINGS_FAILURE_COPY,
  BOT_SHARE_COPY,
} from './bots-copy';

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
    case 'settings_unreadable':
      return BOT_SETTINGS_FAILURE_COPY[reason];
    default:
      return BOT_SETTINGS_FAILURE_COPY.fallback;
  }
}

/**
 * Why a Bot's plugins weren't saved, as one sentence. Plugins save on their
 * own as soon as they change, so an unreadable settings file names only them.
 */
export function botPluginsFailureCopy(reason: BotsWriteFailureReason): string {
  return reason === 'settings_unreadable'
    ? BOT_SETTINGS_FAILURE_COPY.pluginsUnreadable
    : BOT_SETTINGS_FAILURE_COPY.fallback;
}

/** A failed plugins save, shown under the Bot's plugin picker. */
export function BotPluginsSaveFailure({
  reason,
}: {
  readonly reason: BotsWriteFailureReason | null;
}): JSX.Element | null {
  if (reason === null) return null;
  return (
    <Notice
      intent="attention"
      announcement="assertive"
      data-testid={`${PREFIX}-plugins-failure`}
    >
      {botPluginsFailureCopy(reason)}
    </Notice>
  );
}

export interface BotSettingsDialogProps {
  readonly dialog: BotSettingsDialogControls;
  /** The tab the settings open on; the first tab when absent. */
  readonly initialTab?: OrchestratorSettingsTab;
  /**
   * The Bot's instructions and chat retention, where the host can read and
   * save them. Absent, Bot settings show the Bot's identity read-only.
   */
  readonly settingsClient?: OrchestratorSettingsDraftClient;
  /** Projects the person can pin the Bot to. */
  readonly projects: readonly BotIdentityProject[];
  /**
   * CAN-10683: names the Bot's pins outside its scope, which changing its
   * pins drops. Absent, nothing.
   */
  readonly pinsNote?: string;
  /** The host's plugin picker for this Bot, under the identity fields. */
  readonly plugins?: ReactNode;
  /** CAN-10682: a notice above the identity fields (a paused Bot's Resume). */
  readonly notice?: ReactNode;
  /**
   * CAN-10216: the Bot's Triggers tab, given its Slack settings as the first
   * tab (CAN-10305). Absent, Triggers holds only Slack, while Slack shows.
   */
  readonly triggers?: (slack: ReactNode | null) => ReactNode;
  /**
   * CAN-10513: the Bot's schedules, shown first in Triggers (CAN-10653: no
   * Schedules tab). Absent, none.
   */
  readonly schedules?: () => ReactNode;
  /**
   * CAN-9525: the host stops the Bot's share as part of Delete. Absent
   * where the host can't share Bots.
   */
  readonly deleteStopSharing?: BotDeleteStopSharing;
  /** The host's avatar generation (CAN-9946); absent, no Generate tab. */
  readonly generateAvatar?: BotAvatarGenerator;
  readonly onClose: () => void;
}

/**
 * A shared Bot's Delete (CAN-9525): the confirm says the share stops too,
 * with no opt-out. The host stops the share first; if that fails, nothing
 * is deleted and `error` says why.
 */
export interface BotDeleteStopSharing {
  /** The share state is still being read: Delete waits. */
  readonly reading: boolean;
  /**
   * `shared`: the confirm says the share stops too. `unknown`: the read
   * failed, so it says Delete also stops any sharing.
   */
  readonly offer: 'shared' | 'unknown' | null;
  /** The host is getting ready, before the delete itself starts. */
  readonly stopping: boolean;
  readonly error: string | null;
  /**
   * The share couldn't be read or confirmed gone, so nothing was stopped:
   * Delete anyway forgets the share on this computer and deletes.
   */
  readonly forgetOffered?: boolean;
}

/** The Bot whose Slack interest terms its Slack tab lists (CAN-9847). */
function botSlackAgent(
  dialog: BotSettingsDialogControls,
): SlackInterestAgent | undefined {
  return dialog.bot === null
    ? undefined
    : { kind: 'bot', botId: dialog.bot.botId };
}

function IdentityFields({
  dialog,
  projects,
  pinsNote,
  disabled,
  generateAvatar,
}: {
  readonly dialog: BotSettingsDialogControls;
  readonly projects: readonly BotIdentityProject[];
  readonly pinsNote?: string;
  readonly disabled: boolean;
  readonly generateAvatar?: BotAvatarGenerator;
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
      onPinsChange={(picked) =>
        dialog.setPins(
          picked,
          projects.map((project) => project.id),
        )
      }
      projects={projects}
      {...(pinsNote === undefined ? {} : { pinsNote })}
      testIdPrefix={PREFIX}
      generateAvatar={generateAvatar}
    />
  );
}

function DeleteSection({
  dialog,
  stopSharing,
}: {
  readonly dialog: BotSettingsDialogControls;
  readonly stopSharing: BotDeleteStopSharing | undefined;
}): JSX.Element | null {
  const { bot } = dialog;
  if (bot === null || !dialog.deletable) return null;
  const deleting =
    dialog.deletePhase === 'deleting' || stopSharing?.stopping === true;
  // The latest attempt's result only: every Delete clears the earlier share
  // error, so one shown is this attempt's, in the share dialog's words. As
  // in the Archive confirmation.
  const failure =
    stopSharing?.error ??
    (dialog.deleteFailure === null
      ? null
      : (dialog.deleteFailure.message ??
        BOT_SETTINGS_COPY.deleteFailedFallback));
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
          confirmLabel={
            stopSharing?.forgetOffered === true
              ? BOT_SHARE_COPY.deleteAnyway
              : BOT_SETTINGS_COPY.deleteConfirm
          }
          busyLabel={BOT_SETTINGS_COPY.deleteBusy}
          busy={deleting}
          confirmDisabled={stopSharing?.reading === true}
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
        >
          {stopSharing?.offer != null && (
            <p
              className="text-s"
              data-testid={`${PREFIX}-delete-stops-sharing`}
            >
              {stopSharing.offer === 'shared'
                ? BOT_SHARE_COPY.deleteStopsSharing
                : BOT_SHARE_COPY.deleteStopsSharingUnknown}
            </p>
          )}
          {stopSharing?.forgetOffered === true && (
            <p className="text-s" data-testid={`${PREFIX}-delete-forget-share`}>
              {BOT_SHARE_COPY.deleteAnywayForgets}
            </p>
          )}
        </ConfirmDialog>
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
  pinsNote,
  plugins,
  notice,
  triggers,
  schedules,
  deleteStopSharing,
  generateAvatar,
  onClose,
  title,
  initialTab,
}: BotSettingsDialogProps & {
  readonly settingsClient: OrchestratorSettingsDraftClient;
  readonly title: string;
}): JSX.Element {
  // A refusal the host can name (an unreadable settings file) says why;
  // every other failed save reads as not saved.
  const draft = useOrchestratorSettingsDraft(
    settingsClient,
    (error: unknown): BotsWriteFailureReason =>
      error instanceof BotsWriteRefusedError ? error.reason : 'storage_failed',
  );
  const slackAgent = botSlackAgent(dialog);
  const busy = dialog.saving || draft.saving;
  const failed = dialog.failure !== null || draft.saveError !== null;
  const dirty = dialog.dirty || draft.isDirty;
  return (
    <OrchestratorSettingsModal
      onClose={onClose}
      title={title}
      {...(initialTab === undefined ? {} : { initialTab })}
      defaultsLabel={BOT_SETTINGS_COPY.generalTab}
      testIdPrefix={PREFIX}
      slackAgent={slackAgent}
      // A custom Bot's Slack settings sit in Triggers (CAN-10305).
      slackPlacement="triggers"
      {...(triggers === undefined ? {} : { triggers })}
      {...(schedules === undefined ? {} : { schedules })}
      formLayout="stack"
      defaults={
        <Stack gap="item">
          {notice}
          <IdentityFields
            dialog={dialog}
            projects={projects}
            {...(pinsNote === undefined ? {} : { pinsNote })}
            disabled={busy}
            generateAvatar={generateAvatar}
          />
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
          <DeleteSection dialog={dialog} stopSharing={deleteStopSharing} />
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
          <SaveFailure reason={draft.saveError} />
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
  const { dialog, settingsClient, projects, triggers, schedules, onClose } =
    props;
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
      // Read-only identity; the Slack tab still lists and removes the Bot's
      // terms, a removal the computer serves to this controller (CAN-9847).
      // With the Bot's read-only triggers (CAN-10466), Slack sits in
      // Triggers, as on desktop (CAN-10305).
      // Its read-only schedules (CAN-10513) open Triggers (CAN-10653).
      sections={[
        'defaults',
        'slack',
        ...(triggers === undefined && schedules === undefined
          ? []
          : ['triggers' as const]),
      ]}
      slackPlacement={triggers === undefined ? 'tab' : 'triggers'}
      {...(triggers === undefined ? {} : { triggers })}
      {...(schedules === undefined ? {} : { schedules })}
      defaultsLabel={BOT_SETTINGS_COPY.generalTab}
      testIdPrefix={PREFIX}
      slackAgent={botSlackAgent(dialog)}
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
  /**
   * The Bot's read-only Triggers tab (CAN-10466), given its Slack settings
   * as the first sub-tab. Absent, Slack keeps its own tab.
   */
  readonly triggers?: (slack: ReactNode | null) => ReactNode;
  /** The Bot's read-only Schedules tab (CAN-10513); absent, none. */
  readonly schedules?: () => ReactNode;
  readonly onClose: () => void;
}

/**
 * A custom Bot's settings where the host has no person-scoped route to
 * change them (Remote Control and cloud on the web): the Bot's identity from
 * the registry read, and its triggers where the host reads them, read-only.
 */
export function ReadOnlyBotSettingsDialog({
  snapshot,
  botId,
  projects,
  triggers,
  schedules,
  onClose,
}: ReadOnlyBotSettingsDialogProps): JSX.Element | null {
  const dialog = useBotSettingsDialog(undefined, snapshot, botId);
  return (
    <BotSettingsDialog
      dialog={dialog}
      projects={projects}
      {...(triggers === undefined ? {} : { triggers })}
      {...(schedules === undefined ? {} : { schedules })}
      onClose={onClose}
    />
  );
}

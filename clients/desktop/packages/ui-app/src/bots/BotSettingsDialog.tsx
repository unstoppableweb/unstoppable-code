'use client';

import { useEffect, useId, type JSX, type ReactNode } from 'react';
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
  BotGlyph,
  Button,
  FactList,
  Fact,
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
  NEW_BOT_COPY,
} from './bots-copy';

const PREFIX = 'bot-settings';
const DEFAULT_DAYS = 7;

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

export function botPluginsFailureCopy(reason: BotsWriteFailureReason): string {
  return reason === 'settings_unreadable'
    ? BOT_SETTINGS_FAILURE_COPY.pluginsUnreadable
    : BOT_SETTINGS_FAILURE_COPY.fallback;
}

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
  readonly initialTab?: OrchestratorSettingsTab;
  readonly settingsClient?: OrchestratorSettingsDraftClient;
  readonly projects: readonly BotIdentityProject[];
  readonly pinsNote?: string;
  readonly mode?: ReactNode;
  readonly plugins?: ReactNode;
  readonly savedRules?: ReactNode;
  readonly notice?: ReactNode;
  readonly triggers?: (slack: ReactNode | null) => ReactNode;
  readonly schedules?: () => ReactNode;
  readonly deleteStopSharing?: BotDeleteStopSharing;
  readonly generateAvatar?: BotAvatarGenerator;
  readonly onClose: () => void;
}

export interface BotDeleteStopSharing {
  readonly reading: boolean;
  readonly offer: 'shared' | 'unknown' | null;
  readonly stopping: boolean;
  readonly error: string | null;
  readonly forgetOffered?: boolean;
}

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
      layout="profile"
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

function ReadOnlyProfile({
  dialog,
  projects,
}: Pick<BotSettingsDialogProps, 'dialog' | 'projects'>): JSX.Element | null {
  const { bot } = dialog;
  if (!bot) return null;
  const pinned = projects.filter((project) =>
    bot.pins.some((pin) => pin.projectId === project.id),
  );
  return (
    <Stack gap="item">
      <div className="flex min-w-0 flex-col items-center gap-2 text-center">
        <BotGlyph value={bot.glyph} size="lg" />
        <div className={`w-full break-words ${REPLAY_MASK_CLASS}`}>
          <p className="text-m font-medium fg-primary">{bot.name}</p>
          {bot.description && (
            <p className="text-xs text-pretty fg-secondary">
              {bot.description}
            </p>
          )}
        </div>
      </div>
      {pinned.length > 0 && (
        <FactList size="s" labelTone="tertiary">
          <Fact label={NEW_BOT_COPY.pins}>
            <span className={REPLAY_MASK_CLASS}>
              {pinned.map((project) => project.name).join(', ')}
            </span>
          </Fact>
        </FactList>
      )}
    </Stack>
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
    <Notice
      intent="attention"
      announcement="assertive"
      title={BOT_SETTINGS_COPY.saveFailedTitle}
      data-testid={`${PREFIX}-save-failure`}
    >
      {botSettingsFailureCopy(reason)}
    </Notice>
  );
}

function EditableBotSettings({
  dialog,
  settingsClient,
  projects,
  pinsNote,
  mode,
  plugins,
  savedRules,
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
  const draft = useOrchestratorSettingsDraft(
    settingsClient,
    (error: unknown): BotsWriteFailureReason =>
      error instanceof BotsWriteRefusedError ? error.reason : 'storage_failed',
  );
  const slackAgent = botSlackAgent(dialog);
  const formId = useId();
  const busy = dialog.saving || draft.saving;
  return (
    <OrchestratorSettingsModal
      onClose={onClose}
      onSheetClose={draft.clearSaveError}
      title={BOT_SETTINGS_COPY.settings}
      placement="top"
      {...(initialTab === undefined ? {} : { initialTab })}
      testIdPrefix={PREFIX}
      slackAgent={slackAgent}
      slackPlacement="triggers"
      {...(triggers === undefined ? {} : { triggers })}
      {...(schedules === undefined ? {} : { schedules })}
      formLayout="stack"
      defaults={
        <Stack gap="item">
          {notice}
          <form
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              if (dialog.dirty && !busy) void dialog.save();
            }}
          >
            <Stack gap="group">
              <IdentityFields
                dialog={dialog}
                projects={projects}
                {...(pinsNote === undefined ? {} : { pinsNote })}
                disabled={busy}
                generateAvatar={generateAvatar}
              />
              <SaveFailure reason={dialog.failure} />
            </Stack>
          </form>
          {mode}
          {savedRules}
        </Stack>
      }
      defaultsFooter={
        (dialog.dirty || dialog.saving) && (
          <>
            <Button
              variant="secondary"
              size="compact"
              disabled={busy}
              onClick={dialog.discardChanges}
              data-testid={`${PREFIX}-profile-cancel`}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              form={formId}
              variant="primary"
              size="compact"
              loading={dialog.saving}
              loadingLabel="Saving…"
              disabled={!dialog.dirty || draft.saving}
              data-testid={`${PREFIX}-profile-save`}
            >
              Save
            </Button>
          </>
        )
      }
      instructions={draft.instructions}
      savedInstructions={draft.savedInstructions}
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
      advancedSettings={plugins}
      advancedExtra={
        <>
          <DeleteSection dialog={dialog} stopSharing={deleteStopSharing} />
        </>
      }
      showSave={draft.isDirty || draft.saveError !== null}
      saveDisabled={draft.saving || !draft.isDirty}
      saving={busy}
      onSave={(): void => {
        void draft.save();
      }}
      error={
        draft.saveError !== null && (
          <div className="px-5 pb-3">
            <SaveFailure reason={draft.saveError} />
          </div>
        )
      }
    />
  );
}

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
      title={BOT_SETTINGS_COPY.settings}
      readOnly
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
      testIdPrefix={PREFIX}
      slackAgent={botSlackAgent(dialog)}
      formLayout="stack"
      defaults={
        <Stack gap="group">
          <ReadOnlyProfile dialog={dialog} projects={projects} />
          {props.mode}
          <p
            data-testid={`${PREFIX}-read-only`}
            className="text-xs text-pretty fg-secondary"
          >
            {BOT_SETTINGS_COPY.readOnlyBody}
          </p>
        </Stack>
      }
      instructions=""
      savedInstructions=""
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
  readonly projects: readonly BotIdentityProject[];
  readonly mode?: ReactNode;
  readonly triggers?: (slack: ReactNode | null) => ReactNode;
  readonly schedules?: () => ReactNode;
  readonly onClose: () => void;
}

export function ReadOnlyBotSettingsDialog({
  snapshot,
  botId,
  projects,
  mode,
  triggers,
  schedules,
  onClose,
}: ReadOnlyBotSettingsDialogProps): JSX.Element | null {
  const dialog = useBotSettingsDialog(undefined, snapshot, botId);
  return (
    <BotSettingsDialog
      dialog={dialog}
      projects={projects}
      mode={mode}
      {...(triggers === undefined ? {} : { triggers })}
      {...(schedules === undefined ? {} : { schedules })}
      onClose={onClose}
    />
  );
}

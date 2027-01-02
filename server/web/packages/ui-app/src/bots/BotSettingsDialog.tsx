'use client';

import { useEffect, useId, useState, type JSX, type ReactNode } from 'react';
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
  BOT_ADVANCED_SETTINGS_COPY,
  BOT_SETTINGS_COPY,
  BOT_SETTINGS_FAILURE_COPY,
  BOT_SHARE_COPY,
  NEW_BOT_COPY,
} from './bots-copy';

import {
  useLeaveBotSettings,
  type LeaveBotSettings,
} from './use-leave-bot-settings';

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

function botSaveFailureCopy(
  identity: BotsWriteFailureReason | null,
  draft: BotsWriteFailureReason | null,
  advanced: BotsWriteFailureReason | null,
): string | null {
  if (identity !== null) return botSettingsFailureCopy(identity);
  const parts = [
    ...(draft === null ||
    (draft === 'settings_unreadable' && advanced === draft)
      ? []
      : [botSettingsFailureCopy(draft)]),
    ...(advanced === null
      ? []
      : [
          advanced === 'settings_unreadable'
            ? BOT_ADVANCED_SETTINGS_COPY.unreadable
            : botSettingsFailureCopy(advanced),
        ]),
  ];
  return parts.length === 0 ? null : [...new Set(parts)].join(' ');
}

export interface BotAdvancedSettings {
  readonly rows: ReactNode;
  readonly dirty: boolean;
  readonly failure: BotsWriteFailureReason | null;
  readonly save: () => Promise<boolean>;
}

export interface BotSettingsDialogProps {
  readonly dialog: BotSettingsDialogControls;
  readonly initialTab?: OrchestratorSettingsTab;
  readonly settingsClient?: OrchestratorSettingsDraftClient;
  readonly projects: readonly BotIdentityProject[];
  readonly pinsNote?: string;
  readonly advanced?: BotAdvancedSettings;
  readonly savedRules?: ReactNode;
  readonly notice?: ReactNode;
  readonly triggers?: (
    slack: ReactNode | null,
    leave: LeaveBotSettings,
  ) => ReactNode;
  readonly schedules?: () => ReactNode;
  readonly deleteStopSharing?: BotDeleteStopSharing;
  readonly workflowCount?: number;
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
      botId={dialog.bot?.botId}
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
        <BotGlyph value={bot.glyph} botId={bot.botId} size="lg" />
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
      <SettingsRowsRow
        label={BOT_SETTINGS_COPY.deleteTitle}
        dataTestId={`${PREFIX}-delete-section`}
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

function SaveFailure({ children }: { readonly children: string }): JSX.Element {
  return (
    <Notice
      intent="attention"
      announcement="assertive"
      title={BOT_SETTINGS_COPY.saveFailedTitle}
      data-testid={`${PREFIX}-save-failure`}
    >
      {children}
    </Notice>
  );
}

function EditableBotSettings({
  dialog,
  settingsClient,
  projects,
  pinsNote,
  advanced,
  savedRules,
  notice,
  triggers,
  schedules,
  deleteStopSharing,
  workflowCount,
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
  const [saving, setSaving] = useState(false);
  const dirty = dialog.dirty || draft.isDirty || advanced?.dirty === true;
  const { leave, dismiss, closeSaved, confirm } = useLeaveBotSettings(
    dirty,
    onClose,
  );
  const saveDrafts = async (): Promise<OrchestratorSettingsTab | undefined> => {
    if (dialog.dirty && !(await dialog.save())) return 'defaults';
    const draftSaved = !draft.isDirty || (await draft.save());
    const advancedSaved = advanced?.dirty !== true || (await advanced.save());
    if (draftSaved && advancedSaved) closeSaved();
    return undefined;
  };
  const save = async (): Promise<OrchestratorSettingsTab | undefined> => {
    if (!dirty || saving) return undefined;
    setSaving(true);
    try {
      return await saveDrafts();
    } finally {
      setSaving(false);
    }
  };
  const failure = botSaveFailureCopy(
    dialog.dirty ? dialog.failure : null,
    draft.saveError,
    advanced?.failure ?? null,
  );
  return (
    <OrchestratorSettingsModal
      onClose={onClose}
      onDismiss={dismiss}
      title={BOT_SETTINGS_COPY.settings}
      placement="top"
      {...(initialTab === undefined ? {} : { initialTab })}
      testIdPrefix={PREFIX}
      slackAgent={slackAgent}
      slackPlacement="triggers"
      {...(triggers === undefined
        ? {}
        : {
            triggers: (slack: ReactNode | null): ReactNode =>
              triggers(slack, leave),
          })}
      {...(schedules === undefined ? {} : { schedules })}
      defaultsFormId={formId}
      showInstructionsGuidance
      {...(workflowCount === undefined
        ? {}
        : { workflowCount, workflowBotName: title })}
      defaults={
        <Stack gap="item">
          {notice}
          <form
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <IdentityFields
              dialog={dialog}
              projects={projects}
              {...(pinsNote === undefined ? {} : { pinsNote })}
              disabled={saving}
              generateAvatar={generateAvatar}
            />
          </form>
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
      retentionLoading={draft.retentionLoading}
      retentionError={
        draft.retentionLoadError ? (
          <ErrorState
            space="panel"
            message="Couldn't load chat cleanup settings."
            onRetry={draft.retryRetention}
            retrying={draft.retentionLoading}
            testId={`${PREFIX}-retention-load-error`}
            retryTestId={`${PREFIX}-retention-load-retry`}
          />
        ) : null
      }
      retentionDays={draft.retentionDays}
      onRetentionDaysChange={draft.setRetentionDays}
      autoArchiveEnabled={draft.autoArchiveEnabled}
      onAutoArchiveEnabledChange={draft.setAutoArchiveEnabled}
      autoArchiveDays={draft.autoArchiveDays}
      onAutoArchiveDaysChange={draft.setAutoArchiveDays}
      advancedSettings={advanced?.rows}
      advancedExtra={
        <>
          {savedRules}
          <DeleteSection dialog={dialog} stopSharing={deleteStopSharing} />
        </>
      }
      saveDisabled={saving || !dirty}
      saving={saving}
      onSave={save}
      error={failure === null ? null : <SaveFailure>{failure}</SaveFailure>}
      overlay={confirm}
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
      {...(triggers === undefined
        ? {}
        : {
            triggers: (slack: ReactNode | null): ReactNode =>
              triggers(slack, (next) => {
                onClose();
                next();
              }),
          })}
      {...(schedules === undefined ? {} : { schedules })}
      testIdPrefix={PREFIX}
      slackAgent={botSlackAgent(dialog)}
      defaults={
        <div className="pb-3">
          <Stack gap="group">
            <ReadOnlyProfile dialog={dialog} projects={projects} />
            <p
              data-testid={`${PREFIX}-read-only`}
              className="text-xs text-pretty fg-secondary"
            >
              {BOT_SETTINGS_COPY.readOnlyBody}
            </p>
          </Stack>
        </div>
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
      saveDisabled
      saving={false}
      onSave={(): Promise<undefined> => Promise.resolve(undefined)}
    />
  );
}

export interface ReadOnlyBotSettingsDialogProps {
  readonly snapshot: BotsSnapshot;
  readonly botId: string;
  readonly projects: readonly BotIdentityProject[];
  readonly triggers?: (slack: ReactNode | null) => ReactNode;
  readonly schedules?: () => ReactNode;
  readonly onClose: () => void;
}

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

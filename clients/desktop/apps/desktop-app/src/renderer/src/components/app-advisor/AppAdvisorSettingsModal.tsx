import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  ErrorState,
  ModelReplacedNotice,
  Notice,
  SettingsRowsGroup,
  Stack,
} from '@canopy/ui-shared/components';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  taskRowModelFallback,
  useOptionalCanopyClient,
  useOrchestratorSettingsDraft,
} from '@canopy/app-state';
import {
  useDefaultBotIdentity,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import {
  BOT_SETTINGS_COPY,
  DEFAULT_BOT_SETTINGS_COPY,
  botSettingsFailureCopy,
  OrchestratorAvatarSaveFailure,
  OrchestratorIdentityField,
  OrchestratorPinsField,
  useLeaveBotSettings,
} from '@canopy/ui-app/bots';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { useBotPinProjects } from '@/components/bots/useBotPinProjects';
import { OrchestratorSettingsModal } from '@canopy/ui-app/orchestrator/OrchestratorSettingsModal';
import { generateDesktopBotAvatar } from '@/lib/bots/desktop-bots-client';
import { ORCHESTRATOR_SLACK_AGENT } from '@canopy/ui-app/orchestrator/SlackInterestTermsPanel';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import type {
  ChatTabPluginSelections,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { pluginSelectionsEqual } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { appAdvisorSaveFailure } from './appAdvisorSaveFailure';
import { useDesktopBotAdvancedDraft } from '@/lib/bots/desktop-bot-advanced-settings';
import { useDesktopBotWorkEnabled } from '@/lib/bots/bot-work-enabled';
import { DesktopBotCheckInSettings } from '@/components/bots/DesktopBotCheckInSettings';
import { DesktopBotStartTab } from '@/components/bots/DesktopBotStartTab';
import {
  BOT_PLUGINS_LABEL,
  BOT_PLUGINS_SELECTION_COPY,
  ORCHESTRATOR_PLUGINS_LABEL,
  ORCHESTRATOR_PLUGINS_SELECTION_COPY,
  orchestratorStartModelLabel,
} from '@canopy/ui-shared/lib';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { ModelThinkingPreferenceRow } from '@/components/settings/ModelThinkingPreferenceRow';
import { useBotWorkflowCounts } from '@/hooks/useBotWorkflowCounts';
import { SettingsPluginPicker } from '@/components/settings/SettingsPluginPicker';
import { saveAppAdvisorPreferencePatch } from '@/lib/appAdvisorPreferenceSave';
import type { ProviderModelSelection } from '@canopy/protocol/preferences';
import { createOrchestratorSettingsDraftClient } from '@/client/orchestrator-settings-client';
import {
  modelReplacedNoticeFacts,
  refreshModelFallbacks,
  useModelFallbacks,
} from '@/stores/modelFallbacksStore';

const DEFAULT_THINKING_LEVEL = 'high';

interface ModelDraft {
  readonly model?: ProviderModelSelection['model'];
  readonly thinkingLevel: ProviderModelSelection['thinkingLevel'];
}

export interface AppAdvisorSettingsModalProps {
  onClose: () => void;
}

export function AppAdvisorSettingsModal({
  onClose,
}: AppAdvisorSettingsModalProps): JSX.Element {
  const client = useOptionalCanopyClient();
  const settingsClient = useMemo(
    () =>
      client?.orchestratorSettingsDraft ??
      createOrchestratorSettingsDraftClient(),
    [client],
  );
  const draft = useOrchestratorSettingsDraft(settingsClient, (error) =>
    appAdvisorSaveFailure(toAppError(resolveClientAppError(error))),
  );
  const [prefs, setPrefs] = useState<PreferencesData | null>(null);
  const [prefsError, setPrefsError] = useState(false);
  const [prefsAttempt, setPrefsAttempt] = useState(0);
  const [prefsRetrying, setPrefsRetrying] = useState(false);
  const modelSelectRef = useRef<HTMLButtonElement>(null);
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const orchestratorName = useOrchestratorName();
  const orchestratorReplaced = taskRowModelFallback(
    useModelFallbacks(),
    'orchestrator',
  );
  const bots =
    botsEnabled && client?.capabilities.bots === true ? client.bots : undefined;
  const snapshot = useSharedBotsSnapshot();
  const avatar = useDefaultBotIdentity(bots, snapshot);
  const { offered: pinProjects } = useBotPinProjects();
  const defaultBot =
    botsEnabled && snapshot.status === 'ready'
      ? (snapshot.bots.find((bot) => bot.botId === APP_ADVISOR_BOT_ID) ?? null)
      : null;
  const workEnabled = useDesktopBotWorkEnabled();
  const showCheckIns = defaultBot !== null && workEnabled;
  const checkIns = useDesktopBotAdvancedDraft(
    showCheckIns ? APP_ADVISOR_BOT_ID : null,
  );
  const [modelDraft, setModelDraft] = useState<ModelDraft | null>(null);
  const [pluginsDraft, setPluginsDraft] =
    useState<ChatTabPluginSelections | null>(null);
  const [prefsSaveFailed, setPrefsSaveFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const workflowCount = useBotWorkflowCounts()?.get(APP_ADVISOR_BOT_ID);
  useEffect(() => {
    let cancelled = false;
    void window.api
      .loadPreferences({ view: 'persisted' })
      .then((loaded) => {
        if (cancelled) return;
        setPrefsRetrying(false);
        setPrefsError(false);
        setPrefs(loaded);
      })
      .catch(() => {
        if (cancelled) return;
        setPrefsRetrying(false);
        setPrefsError(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [prefsAttempt]);
  const savedModel =
    prefs && !botsEnabled
      ? {
          model: prefs.appAdvisorModel,
          thinkingLevel: prefs.appAdvisorThinkingLevel,
        }
      : null;
  const shownModel =
    savedModel && modelDraft
      ? { ...modelDraft, model: modelDraft.model ?? savedModel.model }
      : savedModel;
  const modelReplaced =
    modelDraft?.model === undefined ? orchestratorReplaced : null;
  const modelChanged =
    modelDraft !== null &&
    savedModel !== null &&
    ((modelDraft.model !== undefined &&
      (orchestratorReplaced !== null ||
        modelDraft.model !== savedModel.model)) ||
      (modelDraft.thinkingLevel ?? DEFAULT_THINKING_LEVEL) !==
        (savedModel.thinkingLevel ?? DEFAULT_THINKING_LEVEL));
  const pluginsChanged =
    pluginsDraft !== null &&
    !pluginSelectionsEqual(pluginsDraft, prefs?.appAdvisorPluginSelections);
  const prefsDirty = modelChanged || pluginsChanged;
  const dirty = draft.isDirty || avatar.dirty || prefsDirty || checkIns.dirty;
  const { leave, dismiss, closeSaved, confirm } = useLeaveBotSettings(
    dirty,
    onClose,
  );
  const savePreferences = async (): Promise<boolean> => {
    if (!prefs || !prefsDirty) return true;
    setPrefsSaveFailed(false);
    try {
      setPrefs(
        await saveAppAdvisorPreferencePatch(prefs, {
          ...(modelChanged && modelDraft.model !== undefined
            ? { appAdvisorModel: modelDraft.model }
            : {}),
          ...(modelChanged
            ? { appAdvisorThinkingLevel: modelDraft.thinkingLevel }
            : {}),
          ...(pluginsChanged
            ? { appAdvisorPluginSelections: pluginsDraft }
            : {}),
        }),
      );
      setModelDraft(null);
      setPluginsDraft(null);
      void refreshModelFallbacks();
      return true;
    } catch (error) {
      reportClientAppError(error);
      setPrefsSaveFailed(true);
      setPrefsAttempt((attempt) => attempt + 1);
      return false;
    }
  };
  const saveDrafts = async (): Promise<'defaults' | 'advanced' | undefined> => {
    if (avatar.dirty && !(await avatar.save())) return 'defaults';
    if (!(await savePreferences()))
      return botsEnabled ? 'advanced' : 'defaults';
    if (checkIns.dirty && !(await checkIns.save())) return 'advanced';
    if (draft.isDirty && !(await draft.save())) return undefined;
    closeSaved();
    return undefined;
  };
  const save = async (): Promise<'defaults' | 'advanced' | undefined> => {
    if (saving || !dirty) return undefined;
    setSaving(true);
    try {
      return await saveDrafts();
    } finally {
      setSaving(false);
    }
  };
  const preferencesFallback = prefsError ? (
    <ErrorState
      space="panel"
      message="Couldn't load preferences."
      onRetry={(): void => {
        setPrefsRetrying(true);
        setPrefsAttempt((attempt) => attempt + 1);
      }}
      retrying={prefsRetrying}
      testId="app-advisor-preferences-load-error"
      retryTestId="app-advisor-preferences-load-retry"
    />
  ) : (
    <div className="py-8 text-center text-s fg-secondary">
      Loading preferences...
    </div>
  );
  const plugins = prefs ? (
    <SettingsPluginPicker
      layout="wide"
      label={botsEnabled ? BOT_PLUGINS_LABEL : ORCHESTRATOR_PLUGINS_LABEL}
      selectionCopy={
        botsEnabled
          ? BOT_PLUGINS_SELECTION_COPY
          : ORCHESTRATOR_PLUGINS_SELECTION_COPY
      }
      selections={pluginsDraft ?? prefs.appAdvisorPluginSelections}
      onChange={(selections): void => {
        setPrefsSaveFailed(false);
        setPluginsDraft(selections);
      }}
    />
  ) : (
    preferencesFallback
  );
  const identityRow = (
    <OrchestratorIdentityField
      identity={avatar}
      generateAvatar={generateDesktopBotAvatar}
      disabled={saving}
      testIdPrefix="app-advisor"
    />
  );
  const pins = (
    <OrchestratorPinsField
      identity={avatar}
      projects={pinProjects}
      disabled={saving}
      testIdPrefix="app-advisor"
    />
  );
  return (
    <OrchestratorSettingsModal
      onClose={onClose}
      onDismiss={dismiss}
      {...(botsEnabled
        ? {
            title: BOT_SETTINGS_COPY.settings,
            placement: 'top' as const,
            advancedSettings: (
              <>
                {showCheckIns ? (
                  <DesktopBotCheckInSettings draft={checkIns} />
                ) : null}
                {plugins}
              </>
            ),
            advancedExtra: (
              <p
                className="text-xs text-pretty fg-secondary"
                data-testid="app-advisor-settings-cannot-delete"
              >
                {DEFAULT_BOT_SETTINGS_COPY.cannotDelete}
              </p>
            ),
          }
        : {})}
      testIdPrefix="app-advisor"
      slackAgent={ORCHESTRATOR_SLACK_AGENT}
      {...(defaultBot === null
        ? {}
        : {
            slackPlacement: 'triggers' as const,
            triggers: (slack: ReactNode | null): JSX.Element => (
              <DesktopBotStartTab
                key={defaultBot.botId}
                bot={defaultBot}
                bots={bots}
                slack={slack}
                leave={leave}
              />
            ),
          })}
      {...(workflowCount === undefined ? {} : { workflowCount })}
      defaults={
        <Stack gap="inline">
          {prefs && shownModel && modelReplaced ? (
            <ModelReplacedNotice
              {...modelReplacedNoticeFacts(modelReplaced)}
              scope="orchestrator"
              onChooseModel={(): void => {
                modelSelectRef.current?.focus();
                modelSelectRef.current?.click();
              }}
              testId="app-advisor-settings-model-replaced"
            />
          ) : null}
          <SettingsRowsGroup surface="compact">
            {identityRow}
            {pins}
            {prefs && shownModel ? (
              <>
                <ModelThinkingPreferenceRow
                  layout="wide"
                  modelSelectRef={modelSelectRef}
                  title="Model"
                  selectLabel={orchestratorStartModelLabel(false)}
                  model={shownModel.model}
                  thinkingLevel={shownModel.thinkingLevel}
                  defaultThinkingLevel={DEFAULT_THINKING_LEVEL}
                  includeOllama={true}
                  includeCursor
                  onModelChange={(model, thinkingLevel): void => {
                    setPrefsSaveFailed(false);
                    setModelDraft({ model, thinkingLevel });
                  }}
                  onThinkingChange={(thinkingLevel): void => {
                    setPrefsSaveFailed(false);
                    setModelDraft((current) => ({ ...current, thinkingLevel }));
                  }}
                />
              </>
            ) : null}
            {botsEnabled ? null : plugins}
          </SettingsRowsGroup>
        </Stack>
      }
      showInstructionsGuidance={botsEnabled}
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
            testId="app-advisor-instructions-load-error"
            retryTestId="app-advisor-instructions-load-retry"
          />
        ) : null
      }
      instructionsPlaceholder={`# ${orchestratorName} instructions`}
      retentionLoading={draft.retentionLoading}
      retentionError={
        draft.retentionLoadError ? (
          <ErrorState
            space="panel"
            message="Couldn't load chat cleanup settings."
            onRetry={draft.retryRetention}
            retrying={draft.retentionLoading}
            testId="app-advisor-retention-load-error"
            retryTestId="app-advisor-retention-load-retry"
          />
        ) : null
      }
      retentionDays={draft.retentionDays}
      onRetentionDaysChange={draft.setRetentionDays}
      autoArchiveEnabled={draft.autoArchiveEnabled}
      onAutoArchiveEnabledChange={draft.setAutoArchiveEnabled}
      autoArchiveDays={draft.autoArchiveDays}
      onAutoArchiveDaysChange={draft.setAutoArchiveDays}
      saveDisabled={
        saving ||
        !dirty ||
        avatar.nameError !== null ||
        avatar.descriptionTooLong
      }
      saving={saving}
      onSave={save}
      error={
        <>
          <OrchestratorAvatarSaveFailure
            avatar={avatar}
            testIdPrefix="app-advisor"
          />
          {checkIns.failure === null ? null : (
            <Notice
              intent="attention"
              announcement="assertive"
              title={BOT_SETTINGS_COPY.saveFailedTitle}
            >
              {botSettingsFailureCopy(checkIns.failure)}
            </Notice>
          )}
          {prefsSaveFailed && prefsDirty ? (
            <Notice
              intent="attention"
              announcement="assertive"
              data-testid="app-advisor-settings-preferences-failure"
            >
              {botsEnabled
                ? 'Couldn’t save the plugins. Try again.'
                : 'Couldn’t save the model and plugins. Try again.'}
            </Notice>
          ) : null}
        </>
      }
      overlay={confirm}
      footerError={
        <DesktopErrorBanner
          errorSource="app-advisor-settings-save-error"
          className=""
          error={draft.saveError?.error}
          {...(draft.saveError?.details === undefined
            ? {}
            : { details: draft.saveError.details })}
          testId="app-advisor-settings-save-error"
        />
      }
    />
  );
}

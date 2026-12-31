import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import {
  ErrorState,
  ModelReplacedNotice,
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
  OrchestratorAvatarField,
  OrchestratorAvatarSaveFailure,
  OrchestratorNameField,
  OrchestratorPinsField,
} from '@canopy/ui-app/bots';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { useBotPinProjects } from '@/components/bots/useBotPinProjects';
import {
  OrchestratorSettingsModal,
  type OrchestratorSettingsTab,
} from '@canopy/ui-app/orchestrator/OrchestratorSettingsModal';
import { generateDesktopBotAvatar } from '@/lib/bots/desktop-bots-client';
import { ORCHESTRATOR_SLACK_AGENT } from '@canopy/ui-app/orchestrator/SlackInterestTermsPanel';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import type {
  ChatTabPluginSelections,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { appAdvisorSaveFailure } from './appAdvisorSaveFailure';
import { DesktopBotModeSetting } from '@/components/bots/DesktopBotModeControl';
import { DesktopBotStartTab } from '@/components/bots/DesktopBotStartTab';
import {
  BOT_PLUGINS_DESCRIPTION,
  BOT_PLUGINS_LABEL,
  BOT_PLUGINS_SELECTION_COPY,
  ORCHESTRATOR_PLUGINS_LABEL,
  ORCHESTRATOR_PLUGINS_SELECTION_COPY,
  orchestratorStartModelRowCopy,
} from '@canopy/ui-shared/lib';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { ModelThinkingPreferenceRow } from '@/components/settings/ModelThinkingPreferenceRow';
import { useBotWorkflowCounts } from '@/hooks/useBotWorkflowCounts';
import { SettingsPluginPicker } from '@/components/settings/SettingsPluginPicker';
import { saveAppAdvisorPreferencePatch } from '@/lib/appAdvisorPreferenceSave';
import type { ProviderModelSelection } from '@canopy/protocol/preferences';
import { holdsStoredPreferences } from '@/components/settings/stored-preference-reads';
import {
  defaultBotModelPatch,
  readDefaultBotModel,
} from '@/components/settings/default-bot-model-selection';
import { useDefaultBotModelRow } from '@/components/settings/default-bot-model-row';
import { createOrchestratorSettingsDraftClient } from '@/client/orchestrator-settings-client';
import {
  modelReplacedNoticeFacts,
  refreshModelFallbacks,
  useModelFallbacks,
} from '@/stores/modelFallbacksStore';

export interface AppAdvisorSettingsModalProps {
  onClose: () => void;
  initialTab?: OrchestratorSettingsTab;
}

export function AppAdvisorSettingsModal({
  onClose,
  initialTab,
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
  const defaultBotModel = botsEnabled;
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
  const saving = draft.saving || avatar.saving;
  const latestDraft = useRef(draft);
  useEffect(() => {
    latestDraft.current = draft;
  }, [draft]);
  const dirty = draft.isDirty || avatar.dirty;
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
  function savePreferences(patch: Partial<PreferencesData>): void {
    if (!prefs) return;
    saveAppAdvisorPreferencePatch(prefs, patch, (saved) => {
      setPrefs(saved);
      void refreshModelFallbacks();
    });
  }
  function saveDefaultBotModel(
    choose: (stored: ProviderModelSelection) => ProviderModelSelection | null,
  ): void {
    void window.api
      .loadPreferences({ view: 'persisted' })
      .then((stored) => {
        if (!holdsStoredPreferences(stored)) return;
        const selection = choose(readDefaultBotModel(stored));
        const patch = selection && defaultBotModelPatch(stored, selection);
        if (patch) savePreferences(patch);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
  }
  const startModel =
    prefs && defaultBotModel
      ? readDefaultBotModel(prefs)
      : prefs
        ? {
            model: prefs.appAdvisorModel,
            thinkingLevel: prefs.appAdvisorThinkingLevel,
          }
        : null;
  const defaultBotRow = useDefaultBotModelRow(
    defaultBotModel && startModel ? startModel : undefined,
  );
  const shownModel = defaultBotRow?.shown ?? startModel;
  const modelReplaced = defaultBotModel
    ? (defaultBotRow?.notice ?? null)
    : orchestratorReplaced;
  return (
    <OrchestratorSettingsModal
      onClose={onClose}
      {...(botsEnabled ? { title: BOT_SETTINGS_COPY.settings } : {})}
      {...(initialTab === undefined ? {} : { initialTab })}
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
                onClose={onClose}
              />
            ),
          })}
      formLayout="stack"
      {...(workflowCount === undefined ? {} : { workflowCount })}
      defaults={
        <Stack gap="group">
          <OrchestratorAvatarField
            avatar={avatar}
            generateAvatar={generateDesktopBotAvatar}
            disabled={saving}
            testIdPrefix="app-advisor"
          />
          <OrchestratorNameField
            identity={avatar}
            disabled={saving}
            testIdPrefix="app-advisor"
          />
          <OrchestratorPinsField
            identity={avatar}
            projects={pinProjects}
            disabled={saving}
            testIdPrefix="app-advisor"
          />
          <DesktopBotModeSetting
            botId={APP_ADVISOR_BOT_ID}
            layout="field"
            onClose={onClose}
          />
          {prefs && shownModel ? (
            <Stack gap="group">
              {modelReplaced ? (
                <ModelReplacedNotice
                  {...modelReplacedNoticeFacts(modelReplaced)}
                  scope={defaultBotModel ? 'defaultBot' : 'orchestrator'}
                  onChooseModel={(): void => {
                    modelSelectRef.current?.focus();
                    modelSelectRef.current?.click();
                  }}
                  testId="app-advisor-settings-model-replaced"
                />
              ) : null}
              <ModelThinkingPreferenceRow
                layout="field"
                modelSelectRef={modelSelectRef}
                {...orchestratorStartModelRowCopy(defaultBotModel)}
                model={shownModel.model}
                thinkingLevel={shownModel.thinkingLevel}
                defaultThinkingLevel="high"
                includeOllama={true}
                includeCursor
                onModelChange={(model, thinkingLevel) =>
                  defaultBotModel
                    ? saveDefaultBotModel(() => ({ model, thinkingLevel }))
                    : savePreferences({
                        appAdvisorModel: model,
                        appAdvisorThinkingLevel: thinkingLevel,
                      })
                }
                onThinkingChange={(thinkingLevel) =>
                  defaultBotModel
                    ? saveDefaultBotModel((stored) =>
                        stored.model ===
                        (defaultBotRow?.configuredModel ?? shownModel.model)
                          ? { ...stored, thinkingLevel }
                          : null,
                      )
                    : savePreferences({
                        appAdvisorThinkingLevel: thinkingLevel,
                      })
                }
              />
              <SettingsPluginPicker
                layout="field"
                label={
                  botsEnabled ? BOT_PLUGINS_LABEL : ORCHESTRATOR_PLUGINS_LABEL
                }
                selectionCopy={
                  botsEnabled
                    ? BOT_PLUGINS_SELECTION_COPY
                    : ORCHESTRATOR_PLUGINS_SELECTION_COPY
                }
                description={
                  botsEnabled
                    ? BOT_PLUGINS_DESCRIPTION
                    : `Loaded when ${ORCHESTRATOR_LABEL} starts a new chat.`
                }
                selections={prefs.appAdvisorPluginSelections}
                onChange={(selections: ChatTabPluginSelections) =>
                  savePreferences({ appAdvisorPluginSelections: selections })
                }
              />
            </Stack>
          ) : prefsError ? (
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
          )}
        </Stack>
      }
      showInstructionsGuidance={botsEnabled}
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
            testId="app-advisor-instructions-load-error"
            retryTestId="app-advisor-instructions-load-retry"
          />
        ) : null
      }
      instructionsPlaceholder={`# ${orchestratorName} instructions\n\nAdd assistant instructions here...`}
      retentionDays={draft.retentionDays}
      onRetentionDaysChange={draft.setRetentionDays}
      autoArchiveEnabled={draft.autoArchiveEnabled}
      onAutoArchiveEnabledChange={draft.setAutoArchiveEnabled}
      autoArchiveDays={draft.autoArchiveDays}
      onAutoArchiveDaysChange={draft.setAutoArchiveDays}
      showSave={dirty || draft.saveError !== null || avatar.failure !== null}
      saveDisabled={saving || !dirty || avatar.nameError !== null}
      saving={saving}
      onSave={(): void => {
        void avatar.save().then((saved) => {
          const current = latestDraft.current;
          if (saved && current.isDirty) return current.save();
          return undefined;
        });
      }}
      error={
        <OrchestratorAvatarSaveFailure
          avatar={avatar}
          testIdPrefix="app-advisor"
        />
      }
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

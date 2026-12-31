'use client';
import { useRef, type JSX, type ReactNode } from 'react';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import {
  useOptionalCanopyClient,
  useOrchestratorRemoteSettings,
  type OrchestratorRemoteSettingsSource,
} from '@canopy/app-state';
import {
  AppAdvisorProjectAgentAccessControl,
  ErrorBanner,
  ErrorState,
  ModelReplacedNotice,
  SettingsSelect,
  ThinkingLevelControl,
  ThinkingLevelProviderHint,
  Stack,
  FormField,
} from '@canopy/ui-shared/components';
import { settingsActionErrorCopy } from '../settings/errors';
import {
  countRemoteControlPluginSelections,
  RemoteControlPluginsPicker,
} from '../code/composer/RemoteControlPluginsPicker';
import {
  BOT_PLUGINS_DESCRIPTION,
  BOT_PLUGINS_LABEL,
  BOT_PLUGINS_SELECTION_COPY,
  ORCHESTRATOR_PLUGINS_LABEL,
  ORCHESTRATOR_PLUGINS_SELECTION_COPY,
  orchestratorPluginsCountText,
  orchestratorStartModelRowCopy,
} from '@canopy/ui-shared/lib';
import { BOT_SETTINGS_COPY } from '../bots/bots-copy';
import { useOrchestratorName } from './OrchestratorName';
import { OrchestratorSettingsModal } from './OrchestratorSettingsModal';
import { ORCHESTRATOR_SLACK_AGENT } from './SlackInterestTermsPanel';

export interface OrchestratorRemoteSettingsModalProps extends OrchestratorRemoteSettingsSource {
  readonly onClose: () => void;
  readonly brandDisplayName: string;
  readonly mode?: ReactNode;
  readonly triggers?: (slack: ReactNode | null) => ReactNode;
  readonly schedules?: () => ReactNode;
}
export function OrchestratorRemoteSettingsModal({
  onClose,
  brandDisplayName,
  mode,
  triggers,
  schedules,
  ...source
}: OrchestratorRemoteSettingsModalProps): JSX.Element {
  const draft = useOrchestratorRemoteSettings(source, (error, action) =>
    settingsActionErrorCopy(error, { action }),
  );
  const {
    settings,
    setSettings,
    selectedModel,
    supportedThinkingLevels,
    handleModelChange,
    handlePluginChange,
    savingProjectAgentAccess,
    handleProjectAgentAccessChange,
    saveDefaults,
  } = draft;
  const modelSelectRef = useRef<HTMLButtonElement>(null);
  const botsEnabled = useOptionalCanopyClient()?.capabilities.bots === true;
  const orchestratorName = useOrchestratorName();
  const modelRowCopy = orchestratorStartModelRowCopy(
    settings?.modelScope === 'default-bot',
  );
  return (
    <OrchestratorSettingsModal
      showInstructionsGuidance={botsEnabled}
      onClose={onClose}
      {...(botsEnabled ? { title: BOT_SETTINGS_COPY.settings } : {})}
      testIdPrefix="remote-control-app-advisor"
      slackAgent={ORCHESTRATOR_SLACK_AGENT}
      {...(triggers === undefined ? {} : { triggers })}
      {...(schedules === undefined ? {} : { schedules })}
      {...(triggers === undefined && schedules === undefined
        ? {}
        : { slackPlacement: 'triggers' as const })}
      formLayout="flow"
      contentReady={settings !== null}
      loading={
        settings ? null : draft.loadingError ? (
          <ErrorState
            space="panel"
            message={
              botsEnabled
                ? "Couldn't load Bot settings."
                : `Couldn't load ${ORCHESTRATOR_LABEL} settings.`
            }
            onRetry={draft.reload}
            retrying={draft.reloading}
            testId="remote-control-app-advisor-settings-load-error"
            retryTestId="remote-control-app-advisor-settings-load-retry"
          />
        ) : (
          <div className="py-8 text-center text-s fg-secondary">
            Loading settings...
          </div>
        )
      }
      defaults={
        settings ? (
          <Stack gap="section">
            {mode}
            {settings.modelFallback ? (
              <ModelReplacedNotice
                {...settings.modelFallback}
                scope={
                  settings.modelScope === 'default-bot'
                    ? 'defaultBot'
                    : 'orchestrator'
                }
                computerLabel="the connected computer"
                onChooseModel={(): void => {
                  modelSelectRef.current?.focus();
                  modelSelectRef.current?.click();
                }}
                testId="remote-control-app-advisor-settings-model-replaced"
              />
            ) : null}
            <FormField
              label={modelRowCopy.title}
              description={modelRowCopy.description}
            >
              <div className="flex min-w-0 flex-1 gap-2">
                <span className="inline-flex min-w-0 flex-1">
                  <SettingsSelect
                    ref={modelSelectRef}
                    aria-label={modelRowCopy.title}
                    width="fill"
                    options={settings.availableModels
                      .filter((model) => model.kind !== 'agent')
                      .map((model) => ({
                        value: model.id,
                        label: model.label,
                        disabled: !model.available,
                      }))}
                    value={settings.model}
                    onValueChange={(value): void => handleModelChange(value)}
                    data-testid="remote-control-app-advisor-settings-model"
                  />
                </span>
                {supportedThinkingLevels.length > 0 ? (
                  <div className="min-w-0 flex-1">
                    <ThinkingLevelProviderHint
                      providerHint={selectedModel?.provider}
                    >
                      <ThinkingLevelControl
                        value={settings.thinkingLevel}
                        supportedLevels={supportedThinkingLevels}
                        onChange={(next): void => {
                          if (next !== undefined && next !== 'persistent') {
                            void saveDefaults({
                              thinkingLevel: next,
                            });
                          }
                        }}
                        variant="select"
                        selectFill
                        testId="remote-control-app-advisor-settings-thinking"
                      />
                    </ThinkingLevelProviderHint>
                  </div>
                ) : null}
              </div>
            </FormField>

            <FormField
              label={
                botsEnabled ? BOT_PLUGINS_LABEL : ORCHESTRATOR_PLUGINS_LABEL
              }
              description={
                botsEnabled
                  ? BOT_PLUGINS_DESCRIPTION
                  : `Loaded when ${ORCHESTRATOR_LABEL} starts a new chat.`
              }
            >
              <div className="flex min-w-0 items-center gap-2">
                <RemoteControlPluginsPicker
                  catalog={settings.pluginCatalog}
                  selections={settings.pluginSelections}
                  providerType={selectedModel?.provider}
                  brandDisplayName={brandDisplayName}
                  onChange={handlePluginChange}
                  selectionCopy={
                    botsEnabled
                      ? BOT_PLUGINS_SELECTION_COPY
                      : ORCHESTRATOR_PLUGINS_SELECTION_COPY
                  }
                />
                <span className="text-xs fg-secondary">
                  {orchestratorPluginsCountText(
                    countRemoteControlPluginSelections(
                      settings.pluginSelections,
                    ),
                  )}
                </span>
              </div>
            </FormField>
            {settings.projectAgentAccess ? (
              <AppAdvisorProjectAgentAccessControl
                subject={botsEnabled ? 'bots' : 'orchestrator'}
                value={settings.projectAgentAccess}
                ownerOptions={settings.projectAgentAccessOwnerOptions ?? []}
                onChange={handleProjectAgentAccessChange}
                saving={savingProjectAgentAccess}
              />
            ) : null}
          </Stack>
        ) : null
      }
      instructions={settings?.instructions ?? ''}
      savedInstructions={draft.savedInstructions}
      onInstructionsChange={(instructions) => {
        setSettings((current) => current && { ...current, instructions });
      }}
      instructionsPlaceholder={`# ${orchestratorName} instructions`}
      retentionDays={draft.retentionDays}
      onRetentionDaysChange={draft.setRetentionDays}
      autoArchiveEnabled={draft.autoArchiveEnabled}
      onAutoArchiveEnabledChange={draft.setAutoArchiveEnabled}
      autoArchiveDays={draft.autoArchiveDays}
      onAutoArchiveDaysChange={draft.setAutoArchiveDays}
      showSave={draft.isDirty || draft.saveError !== null}
      saveDisabled={draft.saving || !draft.isDirty}
      saving={draft.saving}
      onSave={() => void draft.handleSave()}
      error={
        draft.saveError !== null ? (
          <div className="px-5 pb-3">
            <ErrorBanner
              errorSource="portal-app-advisor-settings-modal-save"
              className=""
              error={draft.saveError}
            />
          </div>
        ) : null
      }
    />
  );
}

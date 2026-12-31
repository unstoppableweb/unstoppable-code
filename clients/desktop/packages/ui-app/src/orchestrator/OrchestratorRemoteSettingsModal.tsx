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
  Heading,
} from '@canopy/ui-shared/components';
import { settingsActionErrorCopy } from '../settings/errors';
import {
  countRemoteControlPluginSelections,
  RemoteControlPluginsPicker,
} from '../code/composer/RemoteControlPluginsPicker';
import {
  ORCHESTRATOR_PLUGINS_LABEL,
  ORCHESTRATOR_PLUGINS_SELECTION_COPY,
  orchestratorPluginsCountText,
  orchestratorStartModelRowCopy,
} from '@canopy/ui-shared/lib';
import { BOT_SETTINGS_COPY } from '../bots/bots-copy';
import { InsertOrchestrationGuidance } from './InsertOrchestrationGuidance';
import { OrchestratorSettingsModal } from './OrchestratorSettingsModal';
import { ORCHESTRATOR_SLACK_AGENT } from './SlackInterestTermsPanel';

export interface OrchestratorRemoteSettingsModalProps extends OrchestratorRemoteSettingsSource {
  readonly onClose: () => void;
  readonly brandDisplayName: string;
  /**
   * CAN-10646: the default Bot's triggers, read only, as a custom Bot's
   * settings show them. Given either this or `schedules`, its Slack settings
   * move into Triggers, as for a custom Bot.
   */
  readonly triggers?: (slack: ReactNode | null) => ReactNode;
  /** CAN-10646: the default Bot's schedules, read only, in Triggers. */
  readonly schedules?: () => ReactNode;
}
export function OrchestratorRemoteSettingsModal({
  onClose,
  brandDisplayName,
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
  // The paired computer has Bots on: the access setting covers every Bot,
  // and the default Bot's instructions offer the orchestration guidance.
  const botsEnabled = useOptionalCanopyClient()?.capabilities.bots === true;
  // The same copy as the desktop dialog: with Bots on the paired computer the
  // row is the Default Bot model (CAN-7405).
  const modelRowCopy = orchestratorStartModelRowCopy(
    settings?.modelScope === 'default-bot',
  );
  return (
    <OrchestratorSettingsModal
      instructionsAction={
        botsEnabled && settings !== null ? (
          <InsertOrchestrationGuidance
            value={settings.instructions}
            onChange={(instructions): void =>
              setSettings({ ...settings, instructions })
            }
            testId="remote-control-app-advisor-insert-guidance"
          />
        ) : undefined
      }
      onClose={onClose}
      testIdPrefix="remote-control-app-advisor"
      slackAgent={ORCHESTRATOR_SLACK_AGENT}
      // With Bots on, its first tab is a custom Bot's "General", as on desktop.
      {...(botsEnabled ? { defaultsLabel: BOT_SETTINGS_COPY.generalTab } : {})}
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
            message={`Couldn't load ${ORCHESTRATOR_LABEL} settings.`}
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
            <div className="flex items-start justify-between gap-4">
              <Stack gap="tight">
                <Heading level={2} variant="title">
                  {modelRowCopy.title}
                </Heading>
                <p className="text-s fg-secondary">
                  {modelRowCopy.description}
                </p>
              </Stack>
              <div className="flex items-center gap-2">
                <SettingsSelect
                  ref={modelSelectRef}
                  aria-label={modelRowCopy.title}
                  width="field"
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
                {supportedThinkingLevels.length > 0 ? (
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
                      testId="remote-control-app-advisor-settings-thinking"
                    />
                  </ThinkingLevelProviderHint>
                ) : null}
              </div>
            </div>

            <div className="flex items-start justify-between gap-4">
              <Stack gap="tight">
                <Heading level={2} variant="title">
                  {ORCHESTRATOR_PLUGINS_LABEL}
                </Heading>
                <p className="text-s fg-secondary">
                  Loaded when {ORCHESTRATOR_LABEL} starts a new chat.
                </p>
              </Stack>
              <div className="flex items-center gap-2">
                <span className="text-xs fg-secondary">
                  {orchestratorPluginsCountText(
                    countRemoteControlPluginSelections(
                      settings.pluginSelections,
                    ),
                  )}
                </span>
                <RemoteControlPluginsPicker
                  catalog={settings.pluginCatalog}
                  selections={settings.pluginSelections}
                  providerType={selectedModel?.provider}
                  brandDisplayName={brandDisplayName}
                  onChange={handlePluginChange}
                  selectionCopy={ORCHESTRATOR_PLUGINS_SELECTION_COPY}
                />
              </div>
            </div>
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
      onInstructionsChange={(instructions) => {
        if (settings) setSettings({ ...settings, instructions });
      }}
      instructionsPlaceholder={`# ${ORCHESTRATOR_LABEL} instructions`}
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

'use client';
import { useRef, useState, type JSX, type ReactNode } from 'react';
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
  SettingsFieldButton,
  SettingsSelect,
  ThinkingLevelControl,
  ThinkingLevelProviderHint,
  SettingsRowsGroup,
  SettingsRowsRow,
  Stack,
} from '@canopy/ui-shared/components';
import { settingsActionErrorCopy } from '../settings/errors';
import {
  countRemoteControlPluginSelections,
  RemoteControlPluginsPicker,
} from '../code/composer/RemoteControlPluginsPicker';
import {
  BOT_PLUGINS_LABEL,
  BOT_PLUGINS_SELECTION_COPY,
  ORCHESTRATOR_PLUGINS_LABEL,
  ORCHESTRATOR_PLUGINS_SELECTION_COPY,
  orchestratorPluginsCountText,
  orchestratorStartModelLabel,
} from '@canopy/ui-shared/lib';
import { BOT_SETTINGS_COPY } from '../bots/bots-copy';
import { useLeaveBotSettings } from '../bots/use-leave-bot-settings';
import { useOrchestratorName } from './OrchestratorName';
import { OrchestratorSettingsModal } from './OrchestratorSettingsModal';
import { ORCHESTRATOR_SLACK_AGENT } from './SlackInterestTermsPanel';

export interface OrchestratorRemoteSettingsModalProps extends OrchestratorRemoteSettingsSource {
  readonly onClose: () => void;
  readonly brandDisplayName: string;
  readonly triggers?: (slack: ReactNode | null) => ReactNode;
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
    handleProjectAgentAccessChange,
    handleThinkingChange,
  } = draft;
  const { dismiss, closeSaved, confirm } = useLeaveBotSettings(
    draft.isDirty,
    onClose,
  );
  const modelSelectRef = useRef<HTMLButtonElement>(null);
  const pluginsButtonRef = useRef<HTMLButtonElement>(null);
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const botsEnabled = useOptionalCanopyClient()?.capabilities.bots === true;
  const pluginsLabel = botsEnabled
    ? BOT_PLUGINS_LABEL
    : ORCHESTRATOR_PLUGINS_LABEL;
  const pluginsText = orchestratorPluginsCountText(
    settings === null
      ? 0
      : countRemoteControlPluginSelections(settings.pluginSelections),
  );
  const orchestratorName = useOrchestratorName();
  const modelLabel = orchestratorStartModelLabel(
    settings?.modelScope === 'default-bot',
  );
  const plugins = settings ? (
    <SettingsRowsRow
      label={pluginsLabel}
      control={
        <div className="w-72 max-w-full">
          <SettingsFieldButton
            ref={pluginsButtonRef}
            aria-label={`${pluginsLabel}: ${pluginsText}`}
            onClick={(): void => setPluginsOpen(true)}
            data-testid="remote-control-app-advisor-settings-plugins"
          >
            {pluginsText}
          </SettingsFieldButton>
          <RemoteControlPluginsPicker
            open={pluginsOpen}
            onOpenChange={setPluginsOpen}
            hideTrigger
            returnFocusRef={pluginsButtonRef}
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
        </div>
      }
    />
  ) : null;
  return (
    <OrchestratorSettingsModal
      showInstructionsGuidance={botsEnabled}
      onClose={onClose}
      onDismiss={dismiss}
      overlay={confirm}
      {...(botsEnabled ? { title: BOT_SETTINGS_COPY.settings } : {})}
      testIdPrefix="remote-control-app-advisor"
      slackAgent={ORCHESTRATOR_SLACK_AGENT}
      {...(triggers === undefined ? {} : { triggers })}
      {...(schedules === undefined ? {} : { schedules })}
      {...(triggers === undefined && schedules === undefined
        ? {}
        : { slackPlacement: 'triggers' as const })}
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
          <Stack gap="inline">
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
            <SettingsRowsGroup surface="compact">
              <SettingsRowsRow
                label="Model"
                control={
                  <div className="flex w-72 max-w-full gap-2">
                    <span className="inline-flex min-w-0 flex-1">
                      <SettingsSelect
                        ref={modelSelectRef}
                        aria-label={modelLabel}
                        width="fill"
                        options={settings.availableModels
                          .filter((model) => model.kind !== 'agent')
                          .map((model) => ({
                            value: model.id,
                            label: model.label,
                            disabled: !model.available,
                          }))}
                        value={settings.model}
                        onValueChange={(value): void =>
                          handleModelChange(value)
                        }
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
                                handleThinkingChange(next);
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
                }
              />
              {botsEnabled ? null : plugins}
            </SettingsRowsGroup>
          </Stack>
        ) : null
      }
      advancedSettings={
        <>
          {botsEnabled ? plugins : null}
          {settings?.projectAgentAccess ? (
            <AppAdvisorProjectAgentAccessControl
              layout="wide"
              subject={botsEnabled ? 'bots' : 'orchestrator'}
              value={settings.projectAgentAccess}
              ownerOptions={settings.projectAgentAccessOwnerOptions ?? []}
              onChange={handleProjectAgentAccessChange}
            />
          ) : null}
        </>
      }
      instructions={settings?.instructions ?? ''}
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
      saveDisabled={draft.saving || !draft.isDirty}
      saving={draft.saving}
      onSave={async (): Promise<undefined> => {
        if (await draft.handleSave()) closeSaved();
        return undefined;
      }}
      error={
        draft.saveError === null ? null : (
          <ErrorBanner
            errorSource="portal-app-advisor-settings-modal-save"
            className=""
            error={draft.saveError}
          />
        )
      }
    />
  );
}

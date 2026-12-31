import type {
  AgentModelConfig,
  AgentProviderType,
  ChatCommandRequest,
  ChatCommandResult,
  ChatTabSettingsPatch,
  PersistedChatTab,
  ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { withCodexSpeed } from '@canopy/execution-engine/lib/codex-speed';
import type { CodexSpeed } from '@canopy/execution-engine/lib/codex-speed';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type {
  ChatSettingsCommitPort,
  CoreChatModelChange,
  CoreChatModelRepair,
  CoreChatSettingsHost,
  CoreChatSettingsTarget,
} from '../canopy-runtime/core-chat-command-adapter';

export interface ChatSettingsLiveEffects {
  planMode(target: CoreChatSettingsTarget, enabled: boolean): Promise<void>;
  thinkingLevel(
    target: CoreChatSettingsTarget,
    level: ThinkingLevel,
  ): Promise<void>;
  speed(target: CoreChatSettingsTarget, speed: CodexSpeed): Promise<void>;
}

export interface ChatSettingsHostDependencies {
  withChatSettingsLock<T>(
    target: CoreChatSettingsTarget,
    work: () => Promise<T>,
  ): Promise<T>;
  readTab(
    target: CoreChatSettingsTarget,
  ): Promise<PersistedChatTab | undefined>;
  effects: ChatSettingsLiveEffects;
  changeModel(
    change: CoreChatModelChange,
    port: ChatSettingsCommitPort,
  ): Promise<ChatCommandResult>;
  applyModel(
    target: CoreChatSettingsTarget,
    model: string,
    providerType: AgentProviderType,
  ): Promise<void>;
}

export function isModelChangeSuperseded(
  tab: PersistedChatTab | undefined,
  model: string,
): boolean {
  return tab !== undefined && tab.model !== model;
}

const MAX_MODEL_REPAIR_PASSES = 3;

export async function repairLiveModel(
  dependencies: Pick<ChatSettingsHostDependencies, 'readTab' | 'applyModel'>,
  { target, model, providerType }: CoreChatModelRepair,
): Promise<void> {
  let applied: string | undefined;
  for (let pass = 0; pass < MAX_MODEL_REPAIR_PASSES; pass += 1) {
    const tab =
      (await dependencies.readTab(target)) ??
      (await dependencies.readTab(target));
    if (!tab) {
      logMainProcessWarn(
        '[chat-settings] A repeated model change was not checked against the saved chat: it could not be read.',
      );
      return;
    }
    if (tab.model === undefined) return;
    const current =
      applied === undefined ? tab.model !== model : tab.model === applied;
    if (current) return;
    applied = tab.model;
    await dependencies.applyModel(
      target,
      applied,
      tab.providerType ?? providerType,
    );
  }
}

export function createCoreChatSettingsHost(
  dependencies: ChatSettingsHostDependencies,
): CoreChatSettingsHost {
  return {
    applySettings: (change, port) =>
      dependencies.withChatSettingsLock(change.target, async () => {
        const { planMode, thinkingLevel, speed, target } = change;
        let modelConfig: AgentModelConfig | undefined;
        let markExplicitEffort = false;
        if (thinkingLevel !== undefined || speed !== undefined) {
          modelConfig = {};
          if (thinkingLevel !== undefined) {
            const current = await dependencies.readTab(target);
            modelConfig.thinkingLevel = thinkingLevel;
            markExplicitEffort =
              current?.defaultStampModel !== undefined &&
              !current.modelExplicitlyChosen;
          }
          if (speed !== undefined)
            modelConfig = withCodexSpeed(modelConfig, speed);
        }
        const patch: ChatTabSettingsPatch = {
          ...(planMode === undefined ? {} : { planMode }),
          ...(modelConfig === undefined ? {} : { modelConfig }),
          ...(markExplicitEffort ? { thinkingLevelExplicit: true } : {}),
        };
        const request: ChatCommandRequest = {
          schemaVersion: 1,
          commandId: change.commandId,
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          ...(change.expectedRevision === undefined
            ? {}
            : { expectedRevision: change.expectedRevision }),
          ...(change.expectedTabRevision === undefined
            ? {}
            : { expectedTabRevision: change.expectedTabRevision }),
          ...(change.origin === undefined ? {} : { origin: change.origin }),
          command: {
            type: 'chat.patch_tab_settings',
            tabId: target.chatId,
            patch,
          },
        };
        const result = await (change.remote
          ? port.command(request, change.remote.executionOptions)
          : port.command(request));
        if (
          result.outcome !== 'applied' &&
          result.outcome !== 'already_applied' &&
          result.outcome !== 'not_found'
        )
          return result;
        if (
          (change.remote || thinkingLevel === 'persistent') &&
          result.outcome !== 'applied'
        )
          return result;
        let tab =
          result.outcome === 'not_found'
            ? undefined
            : await dependencies.readTab(target);
        if (!tab && result.outcome === 'already_applied') {
          tab = await dependencies.readTab(target);
          if (!tab)
            logMainProcessWarn(
              '[chat-settings] A repeated change was not applied to the live session: its chat could not be read.',
            );
        }
        const isCurrent = (
          matches: (tab: PersistedChatTab) => boolean,
        ): boolean =>
          tab === undefined
            ? result.outcome !== 'already_applied'
            : matches(tab);
        if (
          planMode !== undefined &&
          isCurrent((tab) => (tab.planMode === true) === planMode)
        )
          await dependencies.effects.planMode(target, planMode);
        if (
          thinkingLevel !== undefined &&
          isCurrent(
            (tab) =>
              (tab.modelConfig?.thinkingLevel ?? tab.thinkingLevel) ===
              thinkingLevel,
          )
        )
          await dependencies.effects.thinkingLevel(target, thinkingLevel);
        if (
          speed !== undefined &&
          isCurrent((tab) => tab.modelConfig?.speed === speed)
        )
          await dependencies.effects.speed(target, speed);
        return result;
      }),
    changeModel: (change, port) => dependencies.changeModel(change, port),
    repairModel: (repair) =>
      dependencies.withChatSettingsLock(repair.target, () =>
        repairLiveModel(dependencies, repair),
      ),
  };
}

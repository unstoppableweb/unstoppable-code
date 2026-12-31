import { inheritedTurnPlugins } from '@canopy/core-runtime/node/catalog/invocable-inventory-data-root';
import type { OpenCodeTurnSources } from './agent-turn-capabilities';
import { join } from 'node:path';
import {
  assertClaudeSettingsFiles,
  ClaudeSettingsFileRefusedError,
} from '@canopy/core-runtime/node/claude-settings-file';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { readWorkspaceManifest } from '@canopy/core-runtime/node/workspace/read-formats';
import { discoverInheritedCursorCapabilities } from '@canopy/desktop-shared/node/cursor/inherited-capabilities';
import { resolveInheritedCursorRoots } from '@canopy/desktop-shared/node/cursor/inherited-roots';
import { readClaudeEnabledPlugins } from '@canopy/execution-engine/node/claude/claude-enabled-plugins';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import { losesForkedMessages } from '@canopy/core-runtime/node/chat/owed-history';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { workspaceManifestType } from './workspace-manifest-type';

export type DaemonCursorAppOnlyReason =
  | 'chat_unread'
  | 'cowork'
  | 'forked_history'
  | 'plugins'
  | 'inherited_skills'
  | 'settings_variables';

export function holdsAnyPick(selection: unknown): boolean {
  return (
    typeof selection === 'object' &&
    selection !== null &&
    Object.values(selection).some(
      (value: unknown) => Array.isArray(value) && value.length > 0,
    )
  );
}

export async function inheritedFolderPlugins(
  dataRoot: string,
  environment: Readonly<Record<string, string | undefined>>,
  cwd: string,
  sources: OpenCodeTurnSources,
  preferences: PreferencesData,
): Promise<OpenCodeTurnSources['plugins'] | string> {
  const { claudeConfigDir } = resolveInheritedCursorRoots(environment);
  try {
    await assertClaudeSettingsFiles([
      join(claudeConfigDir, 'settings.json'),
      join(cwd, '.claude', 'settings.json'),
      join(cwd, '.claude', 'settings.local.json'),
    ]);
  } catch (error) {
    if (error instanceof ClaudeSettingsFileRefusedError)
      return `${error.message} Nothing was sent.`;
    throw error;
  }
  const enabled = await readClaudeEnabledPlugins(
    claudeConfigDir,
    cwd,
    undefined,
    {
      includeMissingInstalls: true,
    },
  );
  if (!enabled)
    return "The installed plugins couldn't be read. Nothing was sent.";
  if (!enabled.size) return [];
  const refs = await inheritedTurnPlugins(
    dataRoot,
    claudeConfigDir,
    enabled,
    sources.plugins,
    { pluginRefs: sources.turnedOff ?? [] },
    preferences,
  );
  if (typeof refs === 'string') return refs;
  return refs.map(({ marketplaceId, pluginName, installPath }) => ({
    marketplaceId,
    pluginName,
    path: installPath,
    category: '',
    mode: 'native',
    provider: 'claude',
  }));
}

export function createDaemonCursorTurnFacts(options: {
  readonly dataRoot: string;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly getRepository: () =>
    | Pick<ChatStateV2Repository, 'getState'>
    | undefined;
  readonly readPreferences: () => Promise<PreferencesData> | undefined;
  readonly preparesFolders?: boolean;
  readonly readsForks?: boolean;
  readonly readsProjectVariables?: boolean;
  readonly hasSettingsVariables: (workspaceId: string) => Promise<boolean>;
}): (
  scope: WorkerAgentTurnScope,
  cwd: string,
  cowork?: boolean,
) => Promise<DaemonCursorAppOnlyReason | null> {
  const readProject = async (
    workspaceId: string,
  ): Promise<{ readonly cowork: boolean; readonly picks: boolean }> => {
    const manifest = readWorkspaceManifest(
      await readNodeW5File(
        join(options.dataRoot, 'workspaces', workspaceId, 'workspace.json'),
      ),
    );
    if (manifest.authority === 'unreadable')
      throw new Error("The project's settings can't be read.");
    if (manifest.authority !== 'ok') return { cowork: false, picks: false };
    const { document } = manifest;
    return {
      cowork: workspaceManifestType(document) === 'cowork',
      picks: holdsAnyPick(document.defaultPluginSelections),
    };
  };
  const inherits = async (cwd: string): Promise<boolean> => {
    const roots = resolveInheritedCursorRoots(options.environment());
    if (options.preparesFolders) return false;
    const found = await discoverInheritedCursorCapabilities(roots);
    return (
      found.skills.length > 0 ||
      found.commands.length > 0 ||
      found.skipped.length > 0 ||
      ((await readClaudeEnabledPlugins(roots.claudeConfigDir, cwd))?.size ??
        0) > 0
    );
  };
  return async (scope, cwd, cowork = false) => {
    const { workspaceId: projectId, worktreeId, chatId } = scope;
    try {
      const state = await options
        .getRepository()
        ?.getState({ projectId, worktreeId }, { chatIds: [chatId] });
      const tab = state?.tabsFile.tabs.find(({ id }) => id === chatId);
      const preferences = await options.readPreferences();
      if (!tab || tab.kind === 'file' || !preferences) return 'chat_unread';
      const forked =
        tab.forkedFrom !== undefined && !tab.forkedFrom.continuedFromProvider;
      if (isBotProjectId(projectId))
        return forked &&
          (!options.readsForks || losesForkedMessages(tab.forkedFrom))
          ? 'forked_history'
          : null;
      const project = await readProject(projectId);
      if (project.cowork !== cowork) return 'cowork';
      if (forked && !options.readsForks) return 'forked_history';
      if (
        !options.preparesFolders &&
        (holdsAnyPick(tab.pluginSelections) ||
          holdsAnyPick(preferences.globalPluginSelections) ||
          project.picks)
      )
        return 'plugins';
      const isSet = await options
        .hasSettingsVariables(projectId)
        .catch(() => undefined);
      if (isSet === undefined || (isSet && !options.readsProjectVariables))
        return 'settings_variables';
      return (await inherits(cwd)) ? 'inherited_skills' : null;
    } catch {
      return 'chat_unread';
    }
  };
}

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { PLUGIN_CAPABLE_SESSION_MAX_PLUGINS } from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import type { ChatPluginStore } from '@canopy/core-runtime/node/catalog/chat-plugins/chat-plugin-store';
import { readDaemonPluginsCache } from '@canopy/core-runtime/node/catalog/plugin-read-handlers';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  WORKER_AGENT_APPROVAL_MODES,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { SelectionPluginRef } from '@canopy/protocol/plugins/selections';
import type { DaemonClaudePluginInputs } from './agent-host-in-process';
import type { DaemonTurnCapabilities } from './agent-turn-capabilities';
import type { PersistedChatTab } from './chat-host-ports';
import { storedAgent } from './chat-turn-provider';
import { resolveClaudeCatalogPluginPath } from './claude-mods';
import type { createDaemonInvocableInventory } from './invocable-inventory';

type ClaudePluginCatalog = Extract<
  Awaited<ReturnType<typeof readDaemonPluginsCache>>,
  { readonly state: 'valid' }
>['cache'];

type DisabledPolicy = Awaited<
  ReturnType<
    ReturnType<typeof createDaemonInvocableInventory>['readDisabledPolicy']
  >
>;

export async function findClaudePluginSource(
  { marketplaceId, pluginName, owner }: SelectionPluginRef,
  { marketplaces }: ClaudePluginCatalog,
  policy: Pick<DisabledPolicy, 'isDisabled' | 'claudePluginSettingsUnreadable'>,
): Promise<string | undefined> {
  if (owner || policy.isDisabled({ kind: 'plugin', marketplaceId, pluginName }))
    return undefined;
  const markets = marketplaces.filter((item) => item.id === marketplaceId);
  const market = markets[0];
  if (!market || markets.length !== 1) return undefined;
  const matches = market.plugins.filter((item) => item.name === pluginName);
  const plugin = matches[0];
  if (!plugin || plugin.marketplaceId !== marketplaceId || matches.length !== 1)
    return undefined;
  return (await resolveClaudeCatalogPluginPath(market, plugin)) ?? undefined;
}

export function createDaemonClaudePlugins(options: {
  readonly dataRoot: string;
  readonly repository: () =>
    | Pick<ChatStateV2Repository, 'getState'>
    | undefined;
  readonly store: () => Pick<ChatPluginStore, 'project'>;
  readonly readDisabledPolicy: ReturnType<
    typeof createDaemonInvocableInventory
  >['readDisabledPolicy'];
  readonly approvalDefault: (scope: WorkerAgentTurnScope) => Promise<string>;
  readonly turns?: Pick<
    DaemonTurnCapabilities,
    'claude' | 'skillRoots' | 'mcpServers' | 'leftOutMarks'
  >;
  readonly withoutApp?: (turnRunId: string) => boolean;
}): DaemonClaudePluginInputs {
  const refused = (): never => {
    throw new Error('The saved plugin selection is unavailable.');
  };
  const readTab = async ({
    workspaceId: projectId,
    worktreeId,
    chatId,
  }: WorkerAgentTurnScope): Promise<PersistedChatTab> => {
    const state = await options
      .repository()
      ?.getState(
        { projectId, worktreeId },
        { chatIds: [chatId] },
        { initializeIfMissing: false },
      );
    const tab = state?.tabsFile.tabs.find((item) => item.id === chatId);
    if (
      !tab ||
      tab.kind === 'file' ||
      storedAgent(tab) !== 'claude' ||
      (!options.turns &&
        tab.executionContext != null &&
        tab.executionContext !== 'personal')
    )
      return refused();
    return tab;
  };
  return {
    async storedSession(scope) {
      return (await readTab(scope)).sdkSessionId ?? null;
    },
    async savedApproval(scope) {
      const tab = await readTab(scope);
      if (tab.planMode === true) return undefined;
      const saved = tab.approvalMode ?? (await options.approvalDefault(scope));
      return WORKER_AGENT_APPROVAL_MODES.find((mode) => mode === saved);
    },
    roots: [join(options.dataRoot, 'chat-plugins')],
    ...(options.turns && {
      skillRoots: options.turns.skillRoots,
      mcpServers: options.turns.mcpServers,
      leftOutMarks: options.turns.leftOutMarks,
    }),
    async resolve(scope, signal, turnRunId) {
      signal.throwIfAborted();
      const ownLookup =
        turnRunId !== undefined && options.withoutApp?.(turnRunId) === true;
      if (options.turns) {
        const list =
          turnRunId === undefined ? undefined : options.turns.claude(turnRunId);
        if (list) return list;
        if (!ownLookup) return refused();
      }
      const { workspaceId: projectId, worktreeId, chatId } = scope;
      const selection = (await readTab(scope)).pluginSelections;
      if (!selection) return null;
      if (
        selection.collectionIds.length ||
        selection.skillRefs.length ||
        selection.mcpServerRefs?.length ||
        selection.unresolvedCapabilities?.length ||
        selection.bundleIds?.length ||
        selection.pluginRefs.length > PLUGIN_CAPABLE_SESSION_MAX_PLUGINS
      )
        return refused();
      if (!selection.pluginRefs.length) return null;
      const [catalog, policy] = await Promise.all([
        readDaemonPluginsCache(options.dataRoot),
        options.readDisabledPolicy(),
      ]);
      if (catalog.state !== 'valid' || policy.claudePluginSettingsUnreadable)
        return refused();
      const plugins: { id: string; path: string }[] = [];
      for (const { marketplaceId, pluginName, owner } of selection.pluginRefs) {
        signal.throwIfAborted();
        const sourcePluginPath = await findClaudePluginSource(
          { marketplaceId, pluginName, ...(owner && { owner }) },
          catalog.cache,
          policy,
        );
        if (!sourcePluginPath) return refused();
        signal.throwIfAborted();
        const copy = await options.store().project({
          kind: 'launch',
          projectId,
          worktreeKey: worktreeStorageKey(projectId, worktreeId),
          chatId,
          sourcePluginPath,
          removeModules: false,
          removeMcpServers: false,
        });
        if (!copy.ok) return refused();
        plugins.push({
          id: createHash('sha256')
            .update(JSON.stringify([marketplaceId, pluginName]))
            .digest('hex'),
          path: copy.path,
        });
      }
      signal.throwIfAborted();
      return plugins;
    },
  };
}

import { currentMcpRemovalAdmission } from './mcp-removal-admission';
import { isPersistedChatTab } from '../lib/persisted-chat-tab-validation';
import {
  isOrganizationSkillSourceId,
  withOnlyAllowedOrganizationRefs,
} from '@canopy/desktop-shared/lib/organization-capabilities';
import { connectorScopeForOwnership } from '@canopy/desktop-shared/lib/connector-scope';
import {
  boundedCatalogPluginHarnesses,
  clipCatalogText,
  marketplaceCatalogSource,
  readCatalogChatSelectionLayers,
  type CatalogPluginFacts,
  type CatalogSelectionPolicy,
  type CatalogSnapshotRead,
  type CatalogSourceRecord,
  type CoreCatalogHost,
} from '@canopy/core-runtime/node/catalog';
import type {
  ForceMcpRemovalRequest,
  ForceMcpRemovalResult,
} from '@canopy/protocol/mcp-removal';
import {
  pluginEntryId,
  type CatalogEntry,
  type CatalogPluginHarnesses,
  type CatalogSelectionRefs,
  type WorkerPipelineCatalogComposerChat,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import {
  chatInheritsProjectDefaults,
  chatSurfaceUsesGlobalPluginDefaults,
  effectiveChatPluginSelections,
  normalizePluginSelectionTombstones,
  pluginSelectionsEqual,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { parseGitHubRepo } from '@canopy/desktop-shared/lib/github-repo';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type {
  ChatTabPluginSelections,
  ChatTabsFile,
  PersistedChatTab,
  PluginSelectionTombstones,
  PreferencesData,
  WorkspaceConfigFile,
} from '@canopy/desktop-shared/types';
import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import type {
  MarketplaceInfo,
  PluginInfo,
  PluginsCache,
} from '@canopy/execution-engine/types/plugins';
import { projectSlashCommandDiscovery } from '@canopy/core-runtime/node/worktree/worktree-slash-commands';
import { marketplaceRefreshState } from '../lib/daemon-marketplace-progress';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { pluginDefaultsWorkspaceId } from '../plugins/plugin-defaults-revision';

export interface DesktopCatalogHostDeps {
  loadMarketplacesCacheOnly(): Promise<IPCResult<PluginsCache>>;
  readPluginHarnessFacts(
    marketplace: MarketplaceInfo,
    plugin: PluginInfo,
  ): Promise<CatalogPluginHarnesses>;
  readPreferences(): Promise<{
    preferences: PreferencesData;
    authority: 'ok' | 'absent' | 'unreadable';
  }>;
  readWorkspaceConfig(workspaceId: string): Promise<{
    config: WorkspaceConfigFile;
    authority: 'ok' | 'absent' | 'unreadable';
    ownerMalformed?: boolean;
  }>;
  readWorkspaceRevision(workspaceId: string): Promise<number>;
  readChatTabs(workspaceId: string, worktreeId: string): Promise<ChatTabsFile>;
  normalizeAccountSelections(
    value: ChatTabPluginSelections,
  ): Promise<ChatTabPluginSelections>;
  normalizeAccountTombstones(
    value: PluginSelectionTombstones | undefined,
  ): Promise<PluginSelectionTombstones | undefined>;
}

export const DESKTOP_CATALOG_SELECTION_POLICY: CatalogSelectionPolicy = {
  normalizePluginSelections,
  chatSurfaceUsesGlobalPluginDefaults,
  chatInheritsProjectDefaults,
  connectorScopeForOwnership,
  effectiveChatPluginSelections,
  withOnlyAllowedOrganizationRefs,
  isOrganizationSkillSourceId,
  pluginSelectionsEqual,
};

const defaultDeps: DesktopCatalogHostDeps = {
  loadMarketplacesCacheOnly: async () =>
    (await import('../plugins/plugin-service')).loadMarketplacesCacheOnly(),
  readPluginHarnessFacts: async (marketplace, plugin) =>
    (await import('../plugins/plugin-harness-facts')).pluginHarnessFacts(
      marketplace,
      plugin,
    ),
  readPreferences: async () =>
    (await import('../lib/preferences-store')).readPreferencesFileDetailed(),
  readWorkspaceConfig: async (workspaceId) =>
    (await import('../lib/workspace-persistence')).readWorkspaceConfigDetailed(
      workspaceId,
    ),
  readWorkspaceRevision: async (workspaceId) => {
    const { readW5Revisions } = await import('../lib/w5-commit-log-file-store');
    return (
      (await readW5Revisions([{ kind: 'workspace', workspaceId }]))[0]
        ?.revision ?? 0
    );
  },
  readChatTabs: async (workspaceId, worktreeId) =>
    (await import('../lib/chat-tabs-reader')).readChatTabsFile(
      workspaceId,
      worktreeId,
    ),
  normalizeAccountSelections: async (value) =>
    (await import('../mcp/account-catalog')).normalizeAccountMcpSelections(
      value,
    ),
  normalizeAccountTombstones: async (value) =>
    (await import('../mcp/account-catalog')).normalizeAccountMcpTombstones(
      value,
    ),
};

export function readDesktopChatSelectionLayers(
  deps: Pick<
    DesktopCatalogHostDeps,
    | 'readPreferences'
    | 'readWorkspaceRevision'
    | 'readWorkspaceConfig'
    | 'readChatTabs'
    | 'normalizeAccountSelections'
    | 'normalizeAccountTombstones'
  >,
  scope: { workspaceId: string; worktreeId: string; chatId: string },
): Promise<{
  read: Awaited<ReturnType<typeof readCatalogChatSelectionLayers>>['read'];
  effective: ChatTabPluginSelections;
  preferences: PreferencesData;
}> {
  return readCatalogChatSelectionLayers(
    {
      policy: DESKTOP_CATALOG_SELECTION_POLICY,
      readPreferences: () => deps.readPreferences(),
      readWorkspaceConfig: (id) => deps.readWorkspaceConfig(id),
      readWorkspaceRevision: (id) => deps.readWorkspaceRevision(id),
      readChatTabs: (workspaceId, worktreeId) =>
        deps.readChatTabs(workspaceId, worktreeId),
      normalizeAccountSelections: (value) =>
        deps.normalizeAccountSelections(value),
      normalizeAccountTombstones: (value) =>
        deps.normalizeAccountTombstones(value),
      readOrganizationLayer: (workspaceId, connectorScope) =>
        import('../organization-capabilities/service')
          .then((service) =>
            service.organizationLayerForWorkspace(workspaceId, connectorScope),
          )
          .catch(() => undefined),
    },
    scope,
    pluginDefaultsWorkspaceId({
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
    }),
  );
}

async function readPluginFacts(
  deps: Pick<DesktopCatalogHostDeps, 'readPluginHarnessFacts'>,
  cache: PluginsCache,
): Promise<Map<string, CatalogPluginFacts>> {
  const facts = new Map<string, CatalogPluginFacts>();
  await Promise.all(
    cache.marketplaces.flatMap((marketplace) =>
      marketplace.plugins.map(async (plugin) => {
        let harnesses: CatalogPluginHarnesses;
        try {
          harnesses = await deps.readPluginHarnessFacts(marketplace, plugin);
        } catch (error) {
          logMainProcessWarn('Catalog snapshot: plugin facts unreadable', {
            marketplaceId: marketplace.id,
            pluginName: plugin.name,
            reason: error instanceof Error ? error.name : typeof error,
          });
          return;
        }
        facts.set(
          pluginEntryId({
            marketplaceId: marketplace.id,
            pluginName: plugin.name,
          }),
          {
            description: plugin.description ?? marketplace.description ?? '',
            harnesses: boundedCatalogPluginHarnesses(harnesses),
          },
        );
      }),
    ),
  );
  return facts;
}

type CatalogMainFactsRequest = Extract<
  WorkerPipelineOwnerRequest,
  { action: 'owner.catalog.mainFacts' }
>;
type CatalogMainFacts = Extract<
  WorkerPipelineOwnerResult,
  { kind: 'catalog.mainFacts' }
>;

const NAME_MAX = 512;
const DESCRIPTION_MAX = 4096;

async function invocableChatTab(
  deps: Pick<DesktopCatalogHostDeps, 'readChatTabs'>,
  target: {
    workspaceId: string;
    worktreeId: string;
    chatId: string;
    tab?: WorkerPipelineCatalogComposerChat;
  },
): Promise<{ tab: PersistedChatTab; started?: boolean } | undefined> {
  const { workspaceId, worktreeId, chatId, tab: sent } = target;
  const isChat = (candidate: PersistedChatTab): boolean =>
    candidate.id === chatId && (candidate.kind ?? 'chat') === 'chat';
  if (sent !== undefined) {
    const { started, ...fields } = sent;
    const { discovery, ...rest } = fields;
    const rebuilt: unknown = {
      ...rest,
      title: '',
      createdAt: '',
      messages: [],
      ...(discovery && {
        discovery: {
          slashCommands: [],
          mcpServers: [],
          discoveredAt: '',
          ...discovery,
        },
      }),
    };
    if (!isPersistedChatTab(rebuilt) || rebuilt.id !== chatId)
      throw new Error('The chat tab is not valid.');
    return isChat(rebuilt) ? { tab: rebuilt, started } : undefined;
  }
  const tab = (await deps.readChatTabs(workspaceId, worktreeId)).tabs.find(
    isChat,
  );
  return tab && { tab };
}

function wireSelections(
  selections: ChatTabPluginSelections,
): NonNullable<CatalogMainFacts['organization']>['layer'] {
  return {
    collectionIds: selections.collectionIds,
    skillRefs: selections.skillRefs,
    pluginRefs: selections.pluginRefs,
    ...(selections.mcpServerRefs
      ? { mcpServerRefs: selections.mcpServerRefs }
      : {}),
    ...(selections.mcpHttpAuthPreferences
      ? { mcpHttpAuthPreferences: selections.mcpHttpAuthPreferences }
      : {}),
    ...(selections.unresolvedCapabilities
      ? { unresolvedCapabilities: selections.unresolvedCapabilities }
      : {}),
  };
}

export async function readDesktopCatalogMainFacts(
  request: CatalogMainFactsRequest,
): Promise<CatalogMainFacts> {
  const deps = defaultDeps;
  const answer: CatalogMainFacts = { kind: 'catalog.mainFacts' };
  if (request.snapshot) {
    const advisor = request.advisorDiscovery;
    const [rows, cache, collections, discovery] = await Promise.all([
      import('../services/plugin-catalog-service').then((service) =>
        advisor
          ? service.readAdvisorInventoryFacts()
          : service.readCatalogMainSnapshotRows(),
      ),
      advisor ? undefined : deps.loadMarketplacesCacheOnly(),
      import('../collections/collection-store').then((store) =>
        store.readCollectionIndex(),
      ),
      advisor
        ? import('../models/advisor-discovery').then((module) =>
            module.readAdvisorDiscovery(),
          )
        : undefined,
    ]);
    if (discovery) answer.advisorDiscovery = discovery;
    if (cache && (!cache.success || !cache.data))
      throw new Error('The plugin cache cannot be read right now.');
    const cached = cache?.data;
    const [facts, codexDisabled] = cached
      ? await Promise.all([
          readPluginFacts(deps, cached),
          import('../installed-items/installed-item-policy').then((policy) =>
            policy.codexDisabledPluginRefsIfItAnswers(cached.marketplaces),
          ),
        ])
      : [undefined, undefined];
    const authorize = async (id: string): Promise<boolean> =>
      (await (
        await import('../collections/collection-store')
      ).readCollectionConfig(id)) !== null;
    const authorized = await Promise.all(
      collections.collections.map(({ id }) => authorize(id)),
    );
    answer.snapshot = {
      allowedCollectionIds: collections.collections
        .filter((_collection, i) => authorized[i])
        .map(({ id }) => id),
      codexDisabledPluginRefs:
        codexDisabled === 'unread'
          ? rows.plugins.map(({ marketplaceId, pluginName }) => ({
              marketplaceId,
              pluginName,
            }))
          : (codexDisabled ?? []),
      skills: rows.skills.map((skill) => ({
        sourceId: skill.sourceId,
        skillName: skill.skillName,
        name: clipCatalogText(skill.name, NAME_MAX),
        description: clipCatalogText(skill.description, DESCRIPTION_MAX),
        source: clipCatalogText(skill.source, NAME_MAX),
        ...(skill.builtIn === true ? { builtIn: true as const } : {}),
      })),
      plugins: rows.plugins.map((plugin) => {
        const fact = facts?.get(pluginEntryId(plugin));
        return {
          marketplaceId: plugin.marketplaceId,
          pluginName: plugin.pluginName,
          name: clipCatalogText(plugin.name, NAME_MAX),
          description: clipCatalogText(plugin.description, DESCRIPTION_MAX),
          marketplaceName: clipCatalogText(plugin.marketplaceName, NAME_MAX),
          ...(advisor &&
            plugin.harnessCompatibility && {
              harnessCompatibility: plugin.harnessCompatibility,
            }),
          claudeSupported: plugin.claudeSupported,
          codexSupported: plugin.codexSupported,
          ...(fact
            ? {
                facts: {
                  description: clipCatalogText(
                    fact.description,
                    DESCRIPTION_MAX,
                  ),
                  harnesses: fact.harnesses,
                },
              }
            : {}),
        };
      }),
      accountMcpServers: rows.accountMcpServers.flatMap((server) =>
        server.connectionId !== undefined &&
        (server.connectionState === 'connected' ||
          server.connectionState === 'reauth_required' ||
          server.connectionState === 'not_connected')
          ? [
              {
                serverId: server.serverId,
                configId: server.configId,
                serverName: clipCatalogText(server.serverName, NAME_MAX),
                configName: clipCatalogText(server.configName, NAME_MAX),
                ...(advisor && {
                  connectionKind: 'CURATED' as const,
                  accountIsDefault: server.accountIsDefault,
                }),
                connectionId: server.connectionId,
                connectionState: server.connectionState,
                ...(server.connectionEnabled === undefined
                  ? {}
                  : { connectionEnabled: server.connectionEnabled }),
              },
            ]
          : [],
      ),
    };
  }
  if (request.accountConnections) {
    const connections = await (
      await import('../mcp/account-catalog')
    ).loadAccountMcpRefConnections();
    answer.accountConnections =
      connections?.map((connection) => ({
        id: connection.id,
        serverKey: connection.serverKey,
        configId: connection.configId,
        kind: connection.kind,
        ...(connection.isDefault === undefined
          ? {}
          : { isDefault: connection.isDefault }),
      })) ?? null;
  }
  if (request.organization) {
    const layer = await (
      await import('../organization-capabilities/service')
    ).organizationLayerForWorkspace(
      request.organization.workspaceId,
      request.organization.connectorScope,
    );
    answer.organization = layer
      ? {
          layer: wireSelections(layer.layer),
          allowed: {
            organizationId: layer.allowed.organizationId,
            selections: wireSelections(layer.allowed.selections),
          },
        }
      : null;
  }
  if (request.chatTabs) {
    const { tabs } = await deps.readChatTabs(
      request.chatTabs.workspaceId,
      request.chatTabs.worktreeId,
    );
    answer.chatTabs = tabs.map((tab) => {
      const tombstones = normalizePluginSelectionTombstones(
        tab.disabledGlobalPluginSelections,
      );
      return {
        id: tab.id,
        ...(tab.pluginSelections
          ? {
              pluginSelections: wireSelections(
                normalizePluginSelections(tab.pluginSelections),
              ),
            }
          : {}),
        ...(tombstones ? { disabledGlobalPluginSelections: tombstones } : {}),
        ...(typeof tab.inheritedPluginDefaultsVersion === 'number'
          ? {
              inheritedPluginDefaultsVersion:
                tab.inheritedPluginDefaultsVersion,
            }
          : {}),
      };
    });
  }
  if (request.invocableChat) {
    const { workspaceId, worktreeId, enableRef } = request.invocableChat;
    const found = await invocableChatTab(deps, request.invocableChat);
    const tab = found?.tab;
    const service = await import('../plugins/invocable-inventory-service');
    const facts =
      found &&
      (await (
        await import('../services/editor-service')
      ).readInvocableChatFacts(
        { workspaceId, worktreeId },
        found.tab,
        enableRef,
        found.started,
      ));
    answer.invocableChat = facts
      ? {
          ...(facts.localSelections && {
            localSelections: wireSelections(
              normalizePluginSelections(facts.localSelections),
            ),
          }),
          ...(facts.enabledLocalSelections && {
            enabledLocalSelections: wireSelections(
              normalizePluginSelections(facts.enabledLocalSelections),
            ),
          }),
          provider: facts.provider,
          ...(facts.discoveryProviderType && {
            discoveryProviderType: facts.discoveryProviderType,
          }),
          ...(found?.started === undefined &&
            tab?.discovery && {
              discovery: projectSlashCommandDiscovery(tab.discovery),
            }),
          ...(facts.skippedMods && { skippedMods: facts.skippedMods }),
          extraDisabledPluginRefs: await service.readExtraDisabledPluginRefs(),
        }
      : null;
  }
  if (request.invocableResolve) {
    const { workspaceId, worktreeId, providerType, entry, selections } =
      request.invocableResolve;
    const row = { providerType, entry, selections };
    const tab = (await invocableChatTab(deps, request.invocableResolve))?.tab;
    if (!tab) throw new Error('The chat was not found.');
    answer.invocableResolve = await (
      await import('../services/editor-service')
    ).readInvocableResolveFacts({ workspaceId, worktreeId }, tab, row);
  }
  if (request.invocableSkillRefs)
    answer.excludedSkillKeys = await (
      await import('../plugins/invocable-inventory-service')
    ).excludedInventorySkillKeys(request.invocableSkillRefs);
  return answer;
}

function entryRefs(entries: readonly CatalogEntry[]): CatalogSelectionRefs {
  const refs: CatalogSelectionRefs = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  for (const entry of entries) {
    const { content } = entry;
    if (content.kind === 'collection')
      refs.collectionIds.push(entry.entryId.slice('collection:'.length));
    else if (content.kind === 'skill' && content.selectionRef)
      refs.skillRefs.push(content.selectionRef);
    else if (content.kind === 'plugin' && content.selectionRef)
      refs.pluginRefs.push(content.selectionRef);
    else if (content.kind === 'mcp_server' && content.selectionRef)
      refs.mcpServerRefs?.push(content.selectionRef);
  }
  return refs;
}

const MUTATIONS_LATER = 'Catalog mutations are served from CAN-4123 PR4.';
const SERVED_BY_DAEMON =
  'Catalog selections are served by core-daemon (CAN-9911).';

export function createDesktopCatalogHost(): CoreCatalogHost {
  return {
    snapshot: async (): Promise<CatalogSnapshotRead> => {
      const { readDaemonSnapshot } =
        await import('../lib/daemon-catalog-selection-route');
      const entries = await readDaemonSnapshot();
      return { entries, refs: entryRefs(entries) };
    },
    readSelection: () => Promise.reject(new Error(SERVED_BY_DAEMON)),
    replaceGlobalSelection: () => Promise.reject(new Error(SERVED_BY_DAEMON)),
    replaceWorkspaceSelection: () =>
      Promise.reject(new Error(SERVED_BY_DAEMON)),
    listSources: async () => {
      const cache = await defaultDeps.loadMarketplacesCacheOnly();
      if (!cache.success || !cache.data)
        throw new Error('The plugin cache cannot be read right now.');
      return cache.data.marketplaces
        .map((marketplace) =>
          marketplaceCatalogSource(
            marketplace,
            marketplaceRefreshState().operationId,
            parseGitHubRepo,
          ),
        )
        .filter((source): source is CatalogSourceRecord => source !== null);
    },
    addGitSource: () => Promise.reject(new Error(MUTATIONS_LATER)),
    deleteSource: () => Promise.reject(new Error(MUTATIONS_LATER)),
    refreshSources: () => Promise.reject(new Error(MUTATIONS_LATER)),
    findPlugin: () => Promise.reject(new Error(MUTATIONS_LATER)),
    installPlugin: () => Promise.reject(new Error(MUTATIONS_LATER)),
  };
}

export async function forceDesktopMcpRemoval(
  request: ForceMcpRemovalRequest,
): Promise<ForceMcpRemovalResult> {
  const { forceDeviceMcpRemoval } = await import('../ipc/mcp-servers');
  return forceDeviceMcpRemoval(request, currentMcpRemovalAdmission());
}

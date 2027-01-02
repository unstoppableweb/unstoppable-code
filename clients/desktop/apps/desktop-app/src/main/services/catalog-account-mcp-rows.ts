import { join } from 'node:path';
import {
  accountMcpAccountName,
  type AccountMcpConnection,
} from '@canopy/protocol/mcp-servers';
import {
  BUILTIN_PLUGIN_MARKETPLACE_ID,
  isCuratedPluginMarketplaceId,
  parseHarnessCompatibility,
  parsePluginManifestPreviewResult,
  type PluginManifestPreviewResult,
} from '@canopy/protocol/plugins';
import type {
  RemoteControlPluginCatalog,
  RemoteControlPluginCatalogMcpServer,
} from '@canopy/protocol/remote-control/shell';
import type {
  CatalogPluginCatalogListResult,
  CatalogPluginManifestPreviewResult,
  CatalogPluginMarketplacesLoadResult,
  CatalogPluginMarketplacesLoadCacheOnlyResult,
  CatalogPluginPortableRefsResolveResult,
  CatalogPluginPortableEnableRefResolveParams,
  CatalogPluginPortableEnableRefResolveResult,
  CatalogPluginRecommendedInspectParams,
  CatalogPluginRecommendedInspectResult,
} from '@canopy/protocol/canopy-core';
import {
  WORKSPACE_ROOT_REPO_ID,
  type InspectRecommendedPluginsResponse,
} from '@canopy/desktop-shared/types';
import { getCanopyJsonPath } from '../lib/canopy-json';
import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import type { PluginsCache } from '@canopy/execution-engine/types/plugins';
import { decodeHydratedPluginsCache } from '../plugins/plugin-catalog-store';
import type { ManagedPluginCatalogEntry } from '../plugins/plugin-service';
import {
  getDataDir,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreeRootRepoDir,
} from '../lib/paths';

type AccountFields = Pick<
  RemoteControlPluginCatalogMcpServer,
  | 'configName'
  | 'connectionId'
  | 'connectionState'
  | 'connectionEnabled'
  | 'accountIsDefault'
  | 'connectionKind'
>;

function accountFields(connection: AccountMcpConnection): AccountFields {
  return {
    configName: accountMcpAccountName(connection),
    connectionId: connection.id,
    connectionKind: 'CURATED',
    connectionState:
      connection.status === 'CONNECTED'
        ? 'connected'
        : connection.status === 'REAUTH_REQUIRED'
          ? 'reauth_required'
          : 'not_connected',
    ...(connection.enabled === undefined
      ? {}
      : { connectionEnabled: connection.enabled }),
    ...(connection.isDefault === undefined
      ? {}
      : { accountIsDefault: connection.isDefault }),
  };
}

export function catalogAccountMcpServers(
  deviceServerIds: readonly string[],
  connections: readonly AccountMcpConnection[],
): RemoteControlPluginCatalogMcpServer[] {
  const deviceServers = new Set(deviceServerIds);
  return connections
    .filter(
      (connection) =>
        connection.kind === 'CURATED' &&
        !deviceServers.has(connection.serverKey),
    )
    .map((connection): RemoteControlPluginCatalogMcpServer => ({
      serverId: connection.serverKey,
      configId: connection.configId,
      serverName: connection.displayName,
      description: '',
      transport: 'http',
      ...accountFields(connection),
    }));
}

export function mergeCatalogAccountMcpServers(
  deviceRows: readonly RemoteControlPluginCatalogMcpServer[],
  deviceServerIds: readonly string[],
  connections: readonly AccountMcpConnection[],
): RemoteControlPluginCatalogMcpServer[] {
  const accounts = catalogAccountMcpServers(deviceServerIds, connections);
  const severalAccounts = accounts.filter(
    (account) =>
      accounts.filter((row) => row.serverId === account.serverId).length >= 2,
  );
  return [...deviceRows, ...severalAccounts];
}

async function enrichCatalogAccountMcpServers(
  deviceRows: readonly RemoteControlPluginCatalogMcpServer[],
  deviceServerIds: readonly string[],
): Promise<RemoteControlPluginCatalogMcpServer[]> {
  try {
    const { loadAccountMcpRefConnections, ACCOUNT_MCP_REF_LOADER_WAIT } =
      await import('../mcp/account-catalog');
    const connections = await loadAccountMcpRefConnections(
      ACCOUNT_MCP_REF_LOADER_WAIT,
    );
    return connections
      ? mergeCatalogAccountMcpServers(deviceRows, deviceServerIds, connections)
      : [...deviceRows];
  } catch {
    return [...deviceRows];
  }
}

async function filterAuthorizedCatalogCollections(
  collections: RemoteControlPluginCatalog['collections'],
): Promise<RemoteControlPluginCatalog['collections']> {
  const { resourceContextEnabled } = await import('../lib/resource-context');
  if (!resourceContextEnabled()) return collections;
  const { readCollectionIndex } =
    await import('../collections/collection-store');
  const authorized = await readCollectionIndex();
  const allowedIds = new Set(authorized.collections.map((entry) => entry.id));
  return collections.filter((entry) => allowedIds.has(entry.id));
}

async function filterAuthorizedCatalogSkills(
  skills: RemoteControlPluginCatalog['skills'],
): Promise<RemoteControlPluginCatalog['skills']> {
  try {
    const { filterStoredSkillContexts } =
      await import('../skills/skill-install-context');
    return await filterStoredSkillContexts(skills);
  } catch {
    return [];
  }
}

export async function projectDaemonPluginCatalog(
  result: CatalogPluginCatalogListResult,
): Promise<RemoteControlPluginCatalog | null> {
  const managedKeys = await loadManagedPluginEntries();
  const daemonPluginMap = new Map(
    result.plugins.map((p) => [`${p.marketplaceId}/${p.pluginName}`, p]),
  );
  if (
    [...managedKeys.entries()].some(([key, local]) => {
      const daemonPlugin = daemonPluginMap.get(key);
      return !daemonPlugin || managedPluginDrifted(local, daemonPlugin);
    }) ||
    result.plugins.some(
      (plugin) =>
        isManagedMarketplace(plugin.marketplaceId) &&
        !managedKeys.has(`${plugin.marketplaceId}/${plugin.pluginName}`),
    )
  )
    return null;
  const [collections, skills, mcpServers] = await Promise.all([
    filterAuthorizedCatalogCollections(result.collections),
    filterAuthorizedCatalogSkills(result.skills),
    enrichCatalogAccountMcpServers(
      result.mcpServers,
      result.deviceMcpServerIds,
    ),
  ]);
  return {
    collections,
    skills,
    plugins: result.plugins.map((plugin) => ({
      marketplaceId: plugin.marketplaceId,
      pluginName: plugin.pluginName,
      name: plugin.name,
      description: plugin.description,
      marketplaceName: plugin.marketplaceName,
      claudeSupported: plugin.claudeSupported,
      codexSupported: plugin.codexSupported,
      harnessCompatibility: parseHarnessCompatibility(
        plugin.harnessCompatibility,
      ),
    })),
    mcpServers,
  };
}

export async function projectDaemonRecommendedPluginsResult(
  params: CatalogPluginRecommendedInspectParams,
  result: CatalogPluginRecommendedInspectResult,
): Promise<InspectRecommendedPluginsResponse | null> {
  if (result.hasEnvironmentDependencies) return null;
  const managedKeys = await loadManagedPluginEntries();
  const normalizedKeys = new Set(
    [...managedKeys.keys()].map((key) => key.toLowerCase()),
  );
  if (
    result.items.some((item) => {
      if (item.ref.type === 'skill') return false;
      const marketplaceId =
        item.ref.type === 'codex_plugin'
          ? item.ref.marketplace.id.trim().toLowerCase()
          : item.ref.marketplace.type === 'builtin'
            ? BUILTIN_PLUGIN_MARKETPLACE_ID
            : null;
      if (marketplaceId === null || !isManagedMarketplace(marketplaceId))
        return false;
      const present = normalizedKeys.has(
        `${marketplaceId}/${item.ref.plugin_name.trim()}`.toLowerCase(),
      );
      return present
        ? item.installState === 'unavailable'
        : item.installState !== 'unavailable';
    })
  )
    return null;
  const worktreeRoot =
    params.repoId && params.repoId !== WORKSPACE_ROOT_REPO_ID
      ? getWorkspaceWorktreeRepoDir(
          params.workspaceId,
          params.worktreeId,
          params.repoId,
        )
      : getWorkspaceWorktreeRootRepoDir(params.workspaceId, params.worktreeId);
  return {
    workspaceId: result.workspaceId,
    ...(result.worktreeId !== undefined
      ? { worktreeId: result.worktreeId }
      : {}),
    ...(result.repoId !== undefined ? { repoId: result.repoId } : {}),
    scopeLabel: result.scopeLabel,
    sourcePath: result.sourceFileName
      ? join(worktreeRoot, result.sourceFileName)
      : getCanopyJsonPath(worktreeRoot),
    items: result.items,
    promptItems: result.promptItems,
    requirements: [],
  };
}

function managedPluginDrifted(
  local: ManagedPluginCatalogEntry,
  daemon: CatalogPluginCatalogListResult['plugins'][number],
): boolean {
  return (
    local.name !== daemon.name ||
    local.description !== daemon.description ||
    local.marketplaceName !== daemon.marketplaceName ||
    local.claudeSupported !== daemon.claudeSupported ||
    local.codexSupported !== daemon.codexSupported ||
    JSON.stringify(local.harnessCompatibility ?? null) !==
      JSON.stringify(
        parseHarnessCompatibility(daemon.harnessCompatibility) ?? null,
      )
  );
}

async function loadManagedPluginEntries(): Promise<
  ReadonlyMap<string, ManagedPluginCatalogEntry>
> {
  try {
    const { readActiveManagedPluginEntries } =
      await import('../plugins/plugin-service');
    return await readActiveManagedPluginEntries();
  } catch {
    return new Map();
  }
}

function isManagedMarketplace(id: string): boolean {
  return (
    id === BUILTIN_PLUGIN_MARKETPLACE_ID || isCuratedPluginMarketplaceId(id)
  );
}

export async function daemonPortablePluginRefsNeedFallback(
  data: CatalogPluginPortableRefsResolveResult,
): Promise<boolean> {
  if (data.unresolved.length > 0) return true;
  const managedKeys = await loadManagedPluginEntries();
  return data.selections.pluginRefs.some(
    (ref) =>
      isManagedMarketplace(ref.marketplaceId) &&
      !managedKeys.has(`${ref.marketplaceId}/${ref.pluginName}`),
  );
}

export async function daemonPortableEnableRefNeedsFallback(
  params: CatalogPluginPortableEnableRefResolveParams,
  result: CatalogPluginPortableEnableRefResolveResult,
): Promise<boolean> {
  if (result.ref === null) return true;
  if (
    params.enableRef.kind !== 'plugin' ||
    !isManagedMarketplace(params.enableRef.marketplaceId)
  )
    return false;
  const managedKeys = await loadManagedPluginEntries();
  return !managedKeys.has(
    `${params.enableRef.marketplaceId}/${params.enableRef.pluginName}`,
  );
}

export async function projectDaemonMarketplacesCache(
  result:
    | CatalogPluginMarketplacesLoadResult
    | CatalogPluginMarketplacesLoadCacheOnlyResult,
  isCatalogCurrent?: () => boolean,
): Promise<IPCResult<PluginsCache> | null> {
  if ('needsRefresh' in result && result.needsRefresh) return null;
  const data = await decodeHydratedPluginsCache(getDataDir(), result.cache);
  if (data === null) return null;
  if (isCatalogCurrent === undefined) return { success: true, data };
  const { projectDaemonLoadedMarketplaces } =
    await import('../plugins/plugin-service');
  return projectDaemonLoadedMarketplaces(data, isCatalogCurrent);
}

export function projectDaemonManifestPreview(
  result: CatalogPluginManifestPreviewResult,
): IPCResult<PluginManifestPreviewResult> | null {
  if (!result.ok && result.remotePreviewRequired) return null;
  const parsed = parsePluginManifestPreviewResult(result);
  return parsed === null ? null : { success: true, data: parsed };
}

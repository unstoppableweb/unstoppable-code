import {
  companionLinkKeys,
  harnessInstallItemKey,
  officialMarketplaceRelativePackageUrl,
  parseHarnessCompatibility,
  type ItemHarnessInstalls,
} from '@canopy/protocol/plugins';
import { listAdvertisedProviderConnectors } from '../mcp/provider-connectors';
import { mergeCatalogAccountMcpServers } from './catalog-account-mcp-rows';
import {
  McpConfigNotFoundError,
  McpConfigStateError,
} from '../mcp/config-repository-format';
import {
  projectRemoteControlMcpStatus,
  type RemoteControlMcpServerStatus,
} from '@canopy/protocol/remote-control/shell';
import {
  createMarketplaceShareResolver as createSharedMarketplaceShareResolver,
  type MarketplaceShareResolver,
} from '@canopy/desktop-shared/lib/marketplace-share-resolution';
import {
  MARKETPLACE_SHARE_BLOCKED_REASONS,
  type MarketplaceEntryShareResolution,
} from '@canopy/protocol/sharing';
import { resourceAccountSnapshot } from '../lib/resource-context';
import { notifyDesktopInventoryChanged } from './desktop-inventory-sync-signals';
import {
  filterPersonalStoredSkills,
  filterStoredSkillContexts,
} from '../skills/skill-install-context';
import { resultByteLength } from '../remote-projection/result-budget';
import type {
  RemoteControlCollectionsListResult,
  RemoteControlMarketplacePluginMcpServer,
  RemoteControlMarketplacePluginSkill,
  RemoteControlMarketplacePluginRow,
  RemoteControlMarketplaceProviderStatusRow,
  RemoteControlMarketplaceRow,
  RemoteControlMcpListServersResult,
  RemoteControlMcpServerRow,
  RemoteControlPluginCatalog,
  RemoteControlPluginCatalogCollection,
  RemoteControlPluginCatalogMcpServer,
  RemoteControlPluginCatalogPlugin,
  RemoteControlPluginCatalogSkill,
  RemoteControlPluginsListMarketplacesResult,
  RemoteControlSkillsListResult,
} from '@canopy/desktop-shared/types';
import { REMOTE_CONTROL_CATALOG_RESULT_MAX_BYTES } from '@canopy/desktop-shared/types';
import type {
  MarketplaceInfo,
  MarketplaceProviderStatus,
  PluginInfo,
  PluginProvider,
} from '@canopy/execution-engine/types/plugins';
import type {
  RemoteControlMarketplaceMutationResult,
  RemoteControlPluginMutationResult,
} from '@canopy/desktop-shared/types';
import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import { pluginDisplayName } from '@canopy/ui-shared/lib/plugin-display-name';
import { parseGitHubRepo } from '@canopy/desktop-shared/lib/github-repo';
import { assertSafeExternalPluginCloneUrl } from '../plugins/external-plugin-url';
import type {
  AccountMcpConnection,
  McpServerStatusEntry,
} from '@canopy/execution-engine/types/mcp-servers';
import { isCustomAccountMcpServerKey } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  readCollectionConfig,
  readCollectionIndex,
  readPersonalCollectionConfig,
  readPersonalCollectionIndex,
} from '../collections/collection-store';
import { loadSkills } from '../skills/skill-service';
import { normalizeInstalledAt } from '@canopy/protocol/installed-items';
import { loadMarketplaces } from '../plugins/plugin-service';
import { readMcpServerIndexStrict } from '../lib/daemon-mcp-server-route';
import {
  offeredPluginHarnesses,
  pluginInfoHarnessRows,
  type PluginHarnessId,
} from '@canopy/plugin-interop/harness-support';
import { pluginNeedsInstall } from '@canopy/ui-shared/lib/plugin-install-status';
import { getAntigravityModelEntries } from '@canopy/execution-engine/model-catalog';

export async function buildPluginCatalog(): Promise<RemoteControlPluginCatalog> {
  const [collections, plugins, mcpServers] = await Promise.all([
    listCatalogCollections(),
    readCatalogPlugins(),
    readCatalogMcpServers(),
  ]);
  return {
    collections,
    skills: await readCatalogSkills(),
    plugins,
    mcpServers,
  };
}

export async function readAdvisorInventoryFacts(): Promise<{
  skills: RemoteControlPluginCatalogSkill[];
  plugins: RemoteControlPluginCatalogPlugin[];
  accountMcpServers: RemoteControlPluginCatalogMcpServer[];
}> {
  const [skills, plugins, accountMcpServers] = await Promise.all([
    readCatalogSkills(),
    readCachedCatalogPlugins(),
    withCatalogAccountMcpServers([], []),
  ]);
  return { skills, plugins, accountMcpServers };
}

export type CachedPluginCatalog = Omit<
  RemoteControlPluginCatalog,
  'collections'
> & { collections: RemoteControlPluginCatalogCollection[] | null };

export async function buildCachedPluginCatalog(): Promise<CachedPluginCatalog> {
  const [collections, plugins, mcpServers] = await Promise.all([
    listCatalogCollections().catch(() => null),
    readCachedCatalogPlugins(),
    readCatalogMcpServers(),
  ]);
  return {
    collections,
    skills: await readCatalogSkills(),
    plugins,
    mcpServers,
  };
}

async function listCatalogCollections(): Promise<
  RemoteControlPluginCatalogCollection[]
> {
  const index = await readCollectionIndex();
  return index.collections.map((collection) => ({
    id: collection.id,
    name: collection.name,
    description: collection.description,
    skillCount: collection.skillCount,
    pluginCount: collection.pluginCount,
    mcpServerCount: collection.mcpServerCount,
  }));
}

async function readCatalogSkills(): Promise<RemoteControlPluginCatalogSkill[]> {
  return readCatalogSkillsStrict().catch(() => []);
}

async function readCatalogSkillsStrict(): Promise<
  RemoteControlPluginCatalogSkill[]
> {
  const result = loadSkills();
  if (result.success && result.data)
    result.data = await filterStoredSkillContexts(result.data);
  if (!result.success || !result.data)
    throw new Error('The installed skills cannot be read right now.');
  return result.data.map((skill) => ({
    sourceId: skill.sourceId,
    skillName: skill.name,
    name: skill.name,
    description: skill.description,
    source: skill.source,
    ...(skill.builtIn ? { builtIn: true } : {}),
  }));
}

async function readCatalogPlugins(): Promise<
  RemoteControlPluginCatalogPlugin[]
> {
  try {
    const result = await loadMarketplaces();
    if (!result.success || !result.data) {
      return [];
    }
    const rows: RemoteControlPluginCatalogPlugin[] = [];
    for (const marketplace of result.data.marketplaces) {
      for (const plugin of marketplace.plugins) {
        rows.push({
          marketplaceId: plugin.marketplaceId,
          pluginName: plugin.name,
          harnessCompatibility: parseHarnessCompatibility(
            plugin.harnessCompatibility,
          ),
          name: plugin.name,
          description: plugin.description ?? '',
          marketplaceName: marketplace.name,
          claudeSupported: plugin.providerSupport.claude === 'native',
          codexSupported: plugin.providerSupport.codex !== 'none',
        });
      }
    }
    return rows;
  } catch {
    return [];
  }
}

async function readCachedCatalogPlugins(): Promise<
  RemoteControlPluginCatalogPlugin[]
> {
  return readCachedCatalogPluginsStrict().catch(() => []);
}

async function readCachedCatalogPluginsStrict(): Promise<
  RemoteControlPluginCatalogPlugin[]
> {
  const { loadMarketplacesCacheOnly } =
    await import('../plugins/plugin-service');
  const result = await loadMarketplacesCacheOnly();
  if (!result.success || !result.data)
    throw new Error('The plugin cache cannot be read right now.');
  const rows: RemoteControlPluginCatalogPlugin[] = [];
  for (const marketplace of result.data.marketplaces) {
    for (const plugin of marketplace.plugins) {
      rows.push({
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.name,
        harnessCompatibility: parseHarnessCompatibility(
          plugin.harnessCompatibility,
        ),
        name: plugin.name,
        description: plugin.description ?? '',
        marketplaceName: marketplace.name,
        claudeSupported: plugin.providerSupport.claude === 'native',
        codexSupported: plugin.providerSupport.codex !== 'none',
      });
    }
  }
  return rows;
}

const CATALOG_STRICT_ACCOUNT_WAIT_MS = 10_000;

const NO_ACCOUNT_CONNECTIONS: ReadonlySet<string> = new Set([
  'cloud-not-configured',
  'missing-api-key',
  'unsupported-capability',
]);

async function readAccountMcpConnectionsStrict(): Promise<
  AccountMcpConnection[]
> {
  const { accountMcpConnectionsAvailable } =
    await import('../mcp/account-catalog');
  if (!accountMcpConnectionsAvailable()) return [];
  const { listAccountMcpConnections } =
    await import('../canopy-cloud/mcp-connections');
  const { CanopyCloudClientError } = await import('../canopy-cloud/client');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      listAccountMcpConnections({ preserveAccountReadErrors: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error('The account MCP connections did not answer.')),
          CATALOG_STRICT_ACCOUNT_WAIT_MS,
        );
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    if (
      error instanceof CanopyCloudClientError &&
      NO_ACCOUNT_CONNECTIONS.has(error.code)
    )
      return [];
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function readCatalogMainSnapshotRows(): Promise<{
  skills: RemoteControlPluginCatalogSkill[];
  plugins: RemoteControlPluginCatalogPlugin[];
  accountMcpServers: RemoteControlPluginCatalogMcpServer[];
}> {
  const [skills, plugins, device, connections] = await Promise.all([
    readCatalogSkillsStrict(),
    readCachedCatalogPluginsStrict(),
    readCatalogDeviceMcpServers(),
    readAccountMcpConnectionsStrict(),
  ]);
  return {
    skills,
    plugins,
    accountMcpServers: mergeCatalogAccountMcpServers(
      device.rows,
      device.serverIds,
      connections,
    ).slice(device.rows.length),
  };
}

function codedError(
  code:
    | 'not_found'
    | 'invalid_payload'
    | 'invalid_target'
    | 'execution_failed'
    | 'conflict'
    | 'permission_denied',
  message: string,
): Error {
  return Object.assign(new Error(message), { code });
}

function withinResultBudget(result: unknown): boolean {
  return resultByteLength(result) <= REMOTE_CONTROL_CATALOG_RESULT_MAX_BYTES;
}

function enforceRemoteControlResultBudget<TResult>(
  result: TResult,
  ladder: Array<(current: TResult) => TResult>,
): TResult {
  let current = result;
  let step = 0;
  while (!withinResultBudget(current)) {
    if (step >= ladder.length) {
      throw new Error(
        'Portal catalog result exceeds the deliverable size budget even after degradation.',
      );
    }
    current = ladder[step](current);
    step += 1;
  }
  return current;
}

function cutListToFit<TItem, TResult>(
  items: TItem[],
  build: (items: TItem[], truncated: boolean) => TResult,
): TResult {
  let low = 0;
  let high = Math.max(0, items.length - 1);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (withinResultBudget(build(items.slice(0, mid), true))) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return build(items.slice(0, low), true);
}

function fitListToResultBudget<TItem, TResult>(
  items: TItem[],
  build: (items: TItem[], truncated: boolean) => TResult,
): TResult {
  return enforceRemoteControlResultBudget(build(items, false), [
    (): TResult => cutListToFit(items, build),
  ]);
}

function toProviderStatusRow(
  status: MarketplaceProviderStatus,
): RemoteControlMarketplaceProviderStatusRow {
  return {
    provider: status.provider,
    state: status.state,
    accepted: status.accepted,
    pluginCount: status.pluginCount,
    lastCheckedAt: status.lastCheckedAt,
    ...(status.error !== undefined ? { error: status.error } : {}),
  };
}

function createMarketplaceShareResolver(
  marketplaces: readonly MarketplaceInfo[],
): MarketplaceShareResolver {
  return createSharedMarketplaceShareResolver(marketplaces, pluginDisplayName);
}

function offeredHarnesses(): PluginHarnessId[] {
  return offeredPluginHarnesses({
    cursor: true,
    copilot: true,
    opencode: true,
    antigravity: getAntigravityModelEntries().length > 0,
  });
}

export function isPluginInstalled(plugin: PluginInfo): boolean {
  return (
    plugin.parked === true ||
    Boolean(plugin.cachePath) ||
    Boolean(plugin.globalInstallStatus?.claude?.installed) ||
    Boolean(plugin.globalInstallStatus?.codex?.installed)
  );
}

function toPluginRow(
  plugin: PluginInfo,
  marketplace?: MarketplaceInfo,
  shareResolver?: MarketplaceShareResolver,
  withHarnessRows = false,
  listedPluginKeys?: ReadonlySet<string>,
): RemoteControlMarketplacePluginRow {
  const installed = isPluginInstalled(plugin);
  const logoUrl = sanitizeRemoteControlArtworkUrl(plugin.logoUrl);
  const companionKeys =
    withHarnessRows && listedPluginKeys !== undefined
      ? companionLinkKeys(plugin.harnessInstalls?.companions).filter((key) =>
          listedPluginKeys.has(key),
        )
      : [];
  return {
    harnessCompatibility: parseHarnessCompatibility(
      plugin.harnessCompatibility,
    ),
    ...(withHarnessRows
      ? {
          ...(plugin.parked === true ? { parked: true } : {}),
          harnessRows: pluginInfoHarnessRows(
            plugin,
            offeredHarnesses(),
            true,
            false,
            pluginNeedsInstall(plugin),
            parseHarnessCompatibility(plugin.harnessCompatibility),
          ).map(({ id, name, installation }) => ({ id, name, installation })),
          ...(companionKeys.length > 0 ? { companionKeys } : {}),
        }
      : {}),
    name: plugin.name,
    marketplaceId: plugin.marketplaceId,
    providerSupport: plugin.providerSupport,
    installed,
    ...(plugin.displayName !== undefined
      ? { displayName: plugin.displayName }
      : {}),
    ...(plugin.description !== undefined
      ? { description: plugin.description }
      : {}),
    ...(plugin.tryNowPrompt !== undefined
      ? { tryNowPrompt: plugin.tryNowPrompt }
      : {}),
    ...(plugin.version !== undefined ? { version: plugin.version } : {}),
    ...(plugin.author !== undefined ? { author: plugin.author } : {}),
    ...(plugin.category !== undefined ? { category: plugin.category } : {}),
    ...(logoUrl !== undefined ? { logoUrl } : {}),
    ...(plugin.builtIn !== undefined ? { builtIn: plugin.builtIn } : {}),
    ...(plugin.curated !== undefined ? { curated: plugin.curated } : {}),
    ...(plugin.recommended !== undefined
      ? { recommended: plugin.recommended }
      : {}),
    ...shareFields(plugin, marketplace, shareResolver),
    ...provenanceFields(plugin, installed, marketplace),
  };
}

function provenanceFields(
  plugin: PluginInfo,
  installed: boolean,
  marketplace: MarketplaceInfo | undefined,
): Pick<
  RemoteControlMarketplacePluginRow,
  'externalSourceUrl' | 'marketplacePackageSourceUrl' | 'mcpServers' | 'skills'
> {
  const sourceUrl = sanitizeRemoteControlUrl(plugin.externalSource?.url);
  const externalSourceUrl =
    sourceUrl !== undefined && /^https?:\/\//i.test(sourceUrl)
      ? sourceUrl
      : undefined;
  const marketplacePackageSourceUrl =
    marketplace && !plugin.externalSource?.url
      ? officialMarketplaceRelativePackageUrl(marketplace, plugin.sourcePath)
      : undefined;
  const mcpServers: RemoteControlMarketplacePluginMcpServer[] = [];
  for (const server of plugin.details?.mcpServers ?? []) {
    if (server.type === 'command') {
      mcpServers.push({ name: server.name, type: 'command' });
      continue;
    }
    const url = sanitizeRemoteControlUrl(server.url);
    if (url !== undefined) {
      mcpServers.push({ name: server.name, type: 'http', url });
    }
  }
  const skills: RemoteControlMarketplacePluginSkill[] = (
    installed ? (plugin.details?.skills ?? []) : []
  ).map((skill) => ({ name: skill.name, description: skill.description }));
  return {
    ...(externalSourceUrl !== undefined ? { externalSourceUrl } : {}),
    ...(marketplacePackageSourceUrl ? { marketplacePackageSourceUrl } : {}),
    ...(mcpServers.length > 0 ? { mcpServers } : {}),
    ...(skills.length > 0 ? { skills } : {}),
  };
}

function shareFields(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo | undefined,
  resolver?: MarketplaceShareResolver,
): Pick<
  RemoteControlMarketplacePluginRow,
  'shareable' | 'shareSourceLabel' | 'sharing' | 'foldedMcp'
> {
  const shareResolver =
    resolver ??
    createMarketplaceShareResolver(marketplace ? [marketplace] : []);
  const sharing = shareResolver.plugin(plugin.marketplaceId, plugin.name);
  const foldedMcp = shareResolver.foldedMcp(plugin);
  const fields = { sharing, ...(foldedMcp ? { foldedMcp } : {}) };
  if (sharing.status !== 'shareable' || sharing.target.kind !== 'plugin')
    return fields;
  return {
    ...fields,
    shareable: true,
    shareSourceLabel: sharing.target.sourceLabel,
  };
}

function toMarketplaceRow(
  marketplace: MarketplaceInfo,
  shareResolver: MarketplaceShareResolver = createMarketplaceShareResolver([
    marketplace,
  ]),
  withHarnessRows = false,
  listedPluginKeys?: ReadonlySet<string>,
): RemoteControlMarketplaceRow {
  return {
    id: marketplace.id,
    name: marketplace.name,
    sourceType: marketplace.sourceType,
    sourceUrl: sanitizeRemoteControlSourceRef(marketplace.sourceUrl),
    pluginCount: marketplace.pluginCount,
    validProviders: marketplace.validProviders,
    providerStatus: {
      claude: toProviderStatusRow(marketplace.providerStatus.claude),
      codex: toProviderStatusRow(marketplace.providerStatus.codex),
    },
    plugins: marketplace.plugins.map((plugin) =>
      toPluginRow(
        plugin,
        marketplace,
        shareResolver,
        withHarnessRows,
        listedPluginKeys,
      ),
    ),
    ...(marketplace.description !== undefined
      ? { description: marketplace.description }
      : {}),
    ...(marketplace.builtIn !== undefined
      ? { builtIn: marketplace.builtIn }
      : {}),
    ...(marketplace.curated !== undefined
      ? { curated: marketplace.curated }
      : {}),
    ...(marketplace.removable !== undefined
      ? { removable: marketplace.removable }
      : {}),
    ...(marketplace.lastUpdated !== undefined
      ? { lastUpdated: marketplace.lastUpdated }
      : {}),
  };
}

async function readCachedMarketplaces(): Promise<{
  marketplaces: MarketplaceInfo[];
  lastRefreshed: string;
  available: boolean;
}> {
  const { loadMarketplacesCacheOnly } =
    await import('../plugins/plugin-service');
  const result = await loadMarketplacesCacheOnly();
  if (!result.success || !result.data) {
    return { marketplaces: [], lastRefreshed: '', available: false };
  }
  return {
    available: true,
    marketplaces: result.data.marketplaces,
    lastRefreshed: result.data.lastRefreshed,
  };
}

async function withServedHarnessInstalls(
  marketplaces: MarketplaceInfo[],
): Promise<MarketplaceInfo[]> {
  const {
    itemHarnessInstallStore,
    servedPluginHarnessInstalls,
    withPluginHarnessInstalls,
  } = await import('../plugins/harness-install-runtime');
  const records = await itemHarnessInstallStore
    .read()
    .catch((): Record<string, never> => ({}));
  if (Object.keys(records).length === 0) return marketplaces;
  const served = await servedPluginHarnessInstalls(records, marketplaces).catch(
    (): Readonly<Record<string, ItemHarnessInstalls>> => records,
  );
  return withPluginHarnessInstalls({ marketplaces }, served).marketplaces;
}

export async function listRemoteControlMarketplaces(): Promise<RemoteControlPluginsListMarketplacesResult> {
  const cached = await readCachedMarketplaces();
  const { lastRefreshed } = cached;
  const marketplaces = await withServedHarnessInstalls(cached.marketplaces);
  const resolver = createMarketplaceShareResolver(marketplaces);
  const listedPluginKeys = new Set(
    marketplaces.flatMap((marketplace) =>
      marketplace.plugins.map((plugin) =>
        harnessInstallItemKey({
          kind: 'plugin',
          marketplaceId: marketplace.id,
          pluginName: plugin.name,
        }),
      ),
    ),
  );
  const rows = marketplaces.map((marketplace) =>
    toMarketplaceRow(marketplace, resolver, true, listedPluginKeys),
  );
  const build = (
    items: RemoteControlMarketplaceRow[],
    truncated: boolean,
  ): RemoteControlPluginsListMarketplacesResult => ({
    marketplaces: items,
    lastRefreshed,
    ...(truncated ? { truncated: true } : {}),
  });
  const withoutRows = rows.map((row): RemoteControlMarketplaceRow => ({
    ...row,
    plugins: row.plugins.map((plugin) => ({
      ...plugin,
      harnessRows: undefined,
      companionKeys: undefined,
    })),
  }));
  return enforceRemoteControlResultBudget(build(rows, false), [
    (): RemoteControlPluginsListMarketplacesResult => build(withoutRows, false),
    (): RemoteControlPluginsListMarketplacesResult =>
      cutListToFit(withoutRows, build),
  ]);
}

function requirePlainId(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 512 ||
    value.includes('\0')
  ) {
    throw codedError('invalid_payload', `Invalid ${label}.`);
  }
  return value;
}

async function findCachedPlugin(
  marketplaceId: string,
  pluginName: string,
): Promise<{
  marketplace: MarketplaceInfo;
  plugin: PluginInfo;
  shareResolver: MarketplaceShareResolver;
}> {
  const { marketplaces } = await readCachedMarketplaces();
  const resolver = createMarketplaceShareResolver(marketplaces);
  const found = resolver.findPlugin(marketplaceId, pluginName);
  if (found.status === 'ambiguous')
    throw codedError(
      'not_found',
      MARKETPLACE_SHARE_BLOCKED_REASONS.unavailable,
    );
  if (found.status !== 'resolved')
    throw codedError(
      'not_found',
      `Plugin "${pluginName}" not found in marketplace "${marketplaceId}".`,
    );
  return {
    ...found.match,
    shareResolver: resolver,
  };
}

function canShareRemoteControlSkill(skill: {
  sourceId: string;
  builtIn?: boolean;
  custom?: boolean;
}): boolean {
  return (
    (skill.custom === true && skill.sourceId === 'custom:app') ||
    (skill.builtIn === true && skill.sourceId === 'builtin:app')
  );
}

async function buildRemoteControlSkillsList(
  filter: typeof filterStoredSkillContexts,
): Promise<RemoteControlSkillsListResult> {
  const { loadSkills: loadInstalledSkills } =
    await import('../skills/skill-service');
  const result = loadInstalledSkills();
  if (result.success && result.data) result.data = await filter(result.data);
  if (!result.success || !result.data) {
    throw new Error(result.error || 'Failed to load installed skills.');
  }
  const identityCounts = new Map<string, number>();
  for (const skill of result.data) {
    const key = JSON.stringify([skill.sourceId, skill.name]);
    identityCounts.set(key, (identityCounts.get(key) ?? 0) + 1);
  }
  return fitListToResultBudget(
    result.data.map((skill) => {
      const unique =
        identityCounts.get(JSON.stringify([skill.sourceId, skill.name])) === 1;
      const sharing: MarketplaceEntryShareResolution =
        unique && canShareRemoteControlSkill(skill)
          ? {
              status: 'shareable',
              target: {
                kind: 'skill',
                sourceId: skill.sourceId,
                skillName: skill.name,
              },
            }
          : {
              status: 'blocked',
              reason: MARKETPLACE_SHARE_BLOCKED_REASONS.unavailable,
            };
      return {
        name: skill.name,
        sourceId: skill.sourceId,
        sharing,
        ...(skill.remote ? { shareRemoteId: skill.remote.remoteId } : {}),
        ...(sharing.status === 'shareable' ? { shareable: true } : {}),
        description: skill.description,
        source: skill.source,
        installedAt: skill.installedAt,
        updatedAt: skill.updatedAt,
        updateAvailable: skill.updateAvailable,
        ...(skill.builtIn !== undefined ? { builtIn: skill.builtIn } : {}),
        ...(skill.custom !== undefined ? { custom: skill.custom } : {}),
      };
    }),
    (rows, truncated) => ({
      skills: rows,
      ...(truncated ? { truncated: true } : {}),
    }),
  );
}

export async function listPersonalRemoteControlSkills(): Promise<RemoteControlSkillsListResult> {
  return buildRemoteControlSkillsList(filterPersonalStoredSkills);
}

async function readRemoteControlMcpStatuses(): Promise<McpServerStatusEntry[]> {
  try {
    const { listMcpServerStatuses } = await import('../mcp/server-status-list');
    return await listMcpServerStatuses();
  } catch {
    return [];
  }
}

function selectRemoteControlMcpStatus(
  statuses: Awaited<ReturnType<typeof readRemoteControlMcpStatuses>>,
  serverId: string,
  configIds: string[],
  account: boolean,
): RemoteControlMcpServerStatus | undefined {
  const matches = statuses.filter(
    (candidate) =>
      candidate.serverId === serverId &&
      (candidate.handler === 'account') === account &&
      candidate.configs.every((config) => configIds.includes(config.configId)),
  );
  const projected = projectRemoteControlMcpStatus(matches[0]);
  if (
    projected?.handler === 'account' &&
    projected.lastCheckedAt === undefined
  ) {
    projected.configs = matches.flatMap(
      (candidate) => projectRemoteControlMcpStatus(candidate)?.configs ?? [],
    );
    projected.connectionStatus = projected.configs.some(
      (config) => config.authStatus === 'error',
    )
      ? 'auth_required'
      : projected.configs.length === configIds.length &&
          projected.configs.every((config) => config.authStatus === 'connected')
        ? 'connected'
        : 'unknown';
  }
  return projected;
}

function storedCreatedAt(value: unknown): { createdAt?: string } {
  const createdAt = normalizeInstalledAt(value);
  return createdAt ? { createdAt } : {};
}

export async function listRemoteControlMcpServers(): Promise<RemoteControlMcpListServersResult> {
  const index = await readMcpServerIndexStrict();
  const servers: RemoteControlMcpServerRow[] = [];
  for (const server of index.servers) {
    const logoUrl = sanitizeRemoteControlUrl(
      typeof server.logoUrl === 'string' ? server.logoUrl : undefined,
    );
    servers.push({
      id: server.id,
      name: server.name,
      description: server.description,
      type: server.type,
      configs: server.configs.map((config) => ({
        id: config.id,
        name: config.name,
        enabled: config.enabled,
      })),
      updatedAt: typeof server.updatedAt === 'string' ? server.updatedAt : '',
      ...(server.scope === 'account' || server.scope === 'device'
        ? { scope: server.scope }
        : {}),
      ...(server.authHandler === 'account' ||
      server.authHandler === 'canopy' ||
      server.authHandler === 'provider'
        ? { authHandler: server.authHandler }
        : {}),
      ...(typeof server.accountConnectionId === 'string'
        ? { accountConnectionId: server.accountConnectionId }
        : {}),
      ...(logoUrl !== undefined ? { logoUrl } : {}),
      ...(typeof server.curatedKey === 'string'
        ? { curatedKey: server.curatedKey }
        : {}),
      ...(typeof server.urlHost === 'string'
        ? { urlHost: server.urlHost }
        : {}),
      ...(typeof server.urlScheme === 'string'
        ? { urlScheme: server.urlScheme }
        : {}),
      ...storedCreatedAt(server.createdAt),
    });
  }
  const { loadAccountMcpRefConnections } =
    await import('../mcp/account-catalog');
  const connections = await loadAccountMcpRefConnections({
    waitMs: REMOTE_CONTROL_ACCOUNT_MCP_LOOKUP_WAIT_MS,
  }).catch(() => null);
  for (const connection of connections ?? []) {
    const detail = toRemoteControlAccountMcpServer([connection]);
    if (
      !detail ||
      servers.some(
        (server) =>
          server.scope === 'account' &&
          server.id === connection.serverKey &&
          server.configs.some((config) => config.id === connection.configId),
      )
    )
      continue;
    servers.push({
      id: detail.id,
      name: detail.name,
      description: detail.description,
      type: 'http',
      scope: 'account',
      authHandler: 'account',
      updatedAt: '',
      configs: detail.configs.map((config) => ({
        id: config.id,
        name: config.name,
        enabled: config.enabled,
      })),
      accountConnectionId: connection.id,
      status: detail.status,
      ...(connection.kind === 'CURATED'
        ? { curatedKey: connection.serverKey }
        : {}),
    });
  }
  const providerConnectors = await readRemoteControlProviderConnectors();
  const statuses = servers.length ? await readRemoteControlMcpStatuses() : [];
  const shareResolver = servers.some(
    (server) => server.curatedKey !== undefined,
  )
    ? await cachedMarketplaceShareResolver()
    : createMarketplaceShareResolver([]);
  return fitListToResultBudget(
    servers.map((server) => ({
      ...server,
      sharing: shareResolver.mcp(server.curatedKey),
      status:
        selectRemoteControlMcpStatus(
          statuses,
          server.id,
          server.configs.map((config) => config.id),
          server.scope === 'account' || server.authHandler === 'account',
        ) ?? server.status,
    })),
    (rows, truncated) => ({
      servers: rows,
      ...(providerConnectors.length ? { providerConnectors } : {}),
      ...(truncated ? { truncated: true } : {}),
    }),
  );
}

type RemoteControlProviderFacts = NonNullable<
  RemoteControlMcpListServersResult['providerConnectors']
>;

interface RemoteControlProviderDiscovery {
  request: Promise<RemoteControlProviderFacts>;
  timedOutProjection?: string;
}

interface RemoteControlProviderContext {
  scope: string;
  facts: RemoteControlProviderFacts;
  pending?: RemoteControlProviderDiscovery;
}

let remoteControlProviderContext: RemoteControlProviderContext | undefined;

async function remoteControlProviderScope(): Promise<string> {
  const account = await resourceAccountSnapshot();
  const { peekProviderAccountIdentity } =
    await import('../auth/provider-auth-state');
  return JSON.stringify([
    account,
    peekProviderAccountIdentity('claude')?.providerAccountKey ?? null,
    peekProviderAccountIdentity('codex')?.providerAccountKey ?? null,
    process.env.CODEX_HOME ?? null,
  ]);
}

function remoteControlProviderProjection(
  facts: RemoteControlProviderFacts,
): string {
  return JSON.stringify(
    facts
      .map(({ provider, connectors }) =>
        JSON.stringify([
          provider,
          connectors
            .map(({ displayName, connected }) =>
              JSON.stringify([displayName, connected]),
            )
            .sort(),
        ]),
      )
      .sort(),
  );
}

async function settleRemoteControlProviderDiscovery(
  context: RemoteControlProviderContext,
  discovery: RemoteControlProviderDiscovery,
  facts: RemoteControlProviderFacts,
): Promise<RemoteControlProviderFacts> {
  const scope = await remoteControlProviderScope();
  if (remoteControlProviderContext !== context || context.scope !== scope)
    return [];
  context.facts = facts;
  if (
    discovery.timedOutProjection !== undefined &&
    discovery.timedOutProjection !== remoteControlProviderProjection(facts)
  )
    notifyDesktopInventoryChanged(['mcp_servers']);
  return facts;
}

async function readRemoteControlProviderConnectors(): Promise<RemoteControlProviderFacts> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let context = remoteControlProviderContext;
  try {
    const scope = await remoteControlProviderScope();
    if (remoteControlProviderContext?.scope !== scope)
      remoteControlProviderContext = { scope, facts: [] };
    context = remoteControlProviderContext;
    const currentContext = context;
    if (!context.pending) {
      const discovery: RemoteControlProviderDiscovery = {
        request: listAdvertisedProviderConnectors()
          .then(
            (rows) =>
              settleRemoteControlProviderDiscovery(
                currentContext,
                discovery,
                rows.map(({ provider, connectors }) => ({
                  provider,
                  connectors: connectors.map(({ displayName, connected }) => ({
                    displayName,
                    connected,
                  })),
                })),
              ),
            () => {
              currentContext.facts = [];
              return settleRemoteControlProviderDiscovery(
                currentContext,
                discovery,
                [],
              );
            },
          )
          .finally(() => {
            if (currentContext.pending === discovery)
              currentContext.pending = undefined;
          }),
      };
      context.pending = discovery;
    }
    const discovery = context.pending;
    const timeout = new Promise<RemoteControlProviderFacts>((resolve): void => {
      timer = setTimeout((): void => {
        discovery.timedOutProjection ??= remoteControlProviderProjection(
          currentContext.facts,
        );
        resolve(currentContext.facts);
      }, 250);
      timer.unref?.();
    });
    const facts = await Promise.race([discovery.request, timeout]);
    const currentScope = await remoteControlProviderScope();
    return remoteControlProviderContext === context && scope === currentScope
      ? facts
      : [];
  } catch {
    if (remoteControlProviderContext === context)
      remoteControlProviderContext = undefined;
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function cachedMarketplaceShareResolver(): Promise<MarketplaceShareResolver> {
  const cached = await readCachedMarketplaces().catch(() => ({
    marketplaces: [],
    lastRefreshed: '',
    available: false,
  }));
  if (cached.available)
    return createMarketplaceShareResolver(cached.marketplaces);
  const resolver = createMarketplaceShareResolver([]);
  return {
    ...resolver,
    mcp: (key): MarketplaceEntryShareResolution =>
      key === undefined
        ? resolver.mcp(key)
        : {
            status: 'blocked',
            reason: MARKETPLACE_SHARE_BLOCKED_REASONS.unavailable,
          },
  };
}

const SAFE_MCP_SERVER_ID_RE = /^[A-Za-z0-9_-]+$/;
const CUSTOM_ACCOUNT_MCP_SERVER_ID_RE =
  /^custom:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const REMOTE_CONTROL_ACCOUNT_MCP_LOOKUP_WAIT_MS = 5_000;

export function isRemoteControlMcpServerId(serverId: string): boolean {
  return (
    SAFE_MCP_SERVER_ID_RE.test(serverId) ||
    CUSTOM_ACCOUNT_MCP_SERVER_ID_RE.test(serverId)
  );
}

function requireRemoteControlMcpServerId(serverId: string): string {
  requirePlainId(serverId, 'MCP server id');
  if (!isRemoteControlMcpServerId(serverId)) {
    throw codedError('invalid_payload', 'Invalid MCP server id.');
  }
  return serverId;
}

async function findRemoteControlAccountMcpConnections(
  serverId: string,
): Promise<AccountMcpConnection[]> {
  const { loadAccountMcpRefConnections } =
    await import('../mcp/account-catalog');
  const connections = await loadAccountMcpRefConnections({
    waitMs: REMOTE_CONTROL_ACCOUNT_MCP_LOOKUP_WAIT_MS,
  });
  const kind = isCustomAccountMcpServerKey(serverId) ? 'CUSTOM' : 'CURATED';
  return (connections ?? [])
    .filter(
      (connection) =>
        connection.kind === kind && connection.serverKey === serverId,
    )
    .sort(
      (a, b) =>
        Number(b.configId === 'default') - Number(a.configId === 'default') ||
        a.id.localeCompare(b.id),
    );
}

function toRemoteControlAccountMcpServer(
  connections: readonly AccountMcpConnection[],
):
  | Pick<
      RemoteControlMcpServerRow,
      'id' | 'name' | 'description' | 'status' | 'configs'
    >
  | undefined {
  const [primary] = connections;
  if (!primary) return undefined;
  return {
    id: primary.serverKey,
    name: primary.displayName,
    description: '',
    status: {
      connectionStatus: connections.some(
        (connection) => connection.status === 'REAUTH_REQUIRED',
      )
        ? 'auth_required'
        : connections.every((connection) => connection.status === 'CONNECTED')
          ? 'connected'
          : 'unknown',
      reachability: 'unknown',
      handler: 'account',
      configs: connections.map((connection) => ({
        configId: connection.configId,
        authStatus:
          connection.status === 'CONNECTED'
            ? 'connected'
            : connection.status === 'REAUTH_REQUIRED'
              ? 'error'
              : 'not_connected',
      })),
    },
    configs: connections.map((connection) => ({
      id: connection.configId,
      name: connection.configId === 'default' ? 'Default' : connection.configId,
      enabled: true,
    })),
  };
}

function sanitizeRemoteControlArtworkUrl(
  raw: string | undefined,
): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return undefined;
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function sanitizeRemoteControlUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) {
    return undefined;
  }
  try {
    const parsed = new URL(raw);
    const base =
      parsed.origin !== 'null'
        ? parsed.origin
        : `${parsed.protocol}//${parsed.host}`;
    return `${base}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

function sanitizeRemoteControlSourceRef(raw: string): string {
  if (raw.includes('://')) {
    return sanitizeRemoteControlUrl(raw) ?? '';
  }
  const atIndex = raw.lastIndexOf('@');
  if (atIndex !== -1) {
    return raw.slice(atIndex + 1);
  }
  return raw;
}

export async function listRemoteControlCollections(): Promise<RemoteControlCollectionsListResult> {
  const index = await readCollectionIndex();
  return buildRemoteControlCollectionsList(
    index,
    readCollectionConfig,
    filterStoredSkillContexts,
  );
}

export async function listPersonalRemoteControlCollections(): Promise<RemoteControlCollectionsListResult> {
  const index = await readPersonalCollectionIndex();
  return buildRemoteControlCollectionsList(
    index,
    readPersonalCollectionConfig,
    filterPersonalStoredSkills,
  );
}

async function buildRemoteControlCollectionsList(
  index: Awaited<ReturnType<typeof readCollectionIndex>>,
  readConfig: typeof readCollectionConfig,
  filterSkills: typeof filterStoredSkillContexts,
): Promise<RemoteControlCollectionsListResult> {
  const sharing = await resolveCollectionSharingState(
    index.collections,
    readConfig,
    filterSkills,
  );
  return fitListToResultBudget(
    index.collections.map((entry) => ({
      id: entry.id,
      name: entry.name,
      description: entry.description,
      ...storedCreatedAt(entry.createdAt),
      updatedAt: entry.updatedAt,
      ...(entry.revision ? { revision: entry.revision } : {}),
      skillCount: entry.skillCount,
      pluginCount: entry.pluginCount,
      mcpServerCount: entry.mcpServerCount,
      ...(sharing.shareable.has(entry.id) ? { shareable: true } : {}),
      ...(sharing.existing.has(entry.id) ? { hasExistingShare: true } : {}),
      ...(entry.remote ? { shareRemoteId: entry.remote.remoteId } : {}),
      ...(entry.sharedSource ? { sharedSource: entry.sharedSource } : {}),
      ...(entry.hasSharedSource ? { hasSharedSource: true } : {}),
      ...(entry.provenanceUnknown ? { provenanceUnknown: true } : {}),
    })),
    (rows, truncated) => ({
      collections: rows,
      ...(truncated ? { truncated: true } : {}),
    }),
  );
}

async function resolveCollectionSharingState(
  entries: readonly { id: string; mcpServerCount: number }[],
  readConfig: typeof readCollectionConfig,
  filterSkills: typeof filterStoredSkillContexts,
): Promise<{
  shareable: ReadonlySet<string>;
  existing: ReadonlySet<string>;
}> {
  if (entries.length === 0) {
    return { shareable: new Set<string>(), existing: new Set<string>() };
  }
  const { loadSkills } = await import('../skills/skill-service');
  const { convertLocalCollectionToEditable } =
    await import('@canopy/desktop-shared/collections/shared-collection-payload');
  const skillsResult = loadSkills();
  if (skillsResult.success && skillsResult.data)
    skillsResult.data = await filterSkills(skillsResult.data);
  const installedSkills =
    skillsResult.success && skillsResult.data ? skillsResult.data : [];
  const { marketplaces } = await readCachedMarketplaces();

  const shareable = new Set<string>();
  const existing = new Set<string>();
  for (const entry of entries) {
    try {
      const file = await readConfig(entry.id);
      if (!file?.collection) continue;
      if (file.collection.remote) existing.add(entry.id);
      if (entry.mcpServerCount > 0 || file.collection.mcpServers.length > 0)
        continue;
      const converted = convertLocalCollectionToEditable({
        config: file.collection,
        installedSkills,
        marketplaces,
      });
      if (
        converted.editable.items.some(
          (item) =>
            item.kind === 'draft_custom_skill' &&
            item.localSkillId.startsWith('local:'),
        )
      ) {
        continue;
      }
      shareable.add(entry.id);
    } catch {}
  }
  return { shareable, existing };
}

async function readCatalogMcpServers(): Promise<
  RemoteControlPluginCatalogMcpServer[]
> {
  const device = await readCatalogDeviceMcpServers();
  return await withCatalogAccountMcpServers(device.rows, device.serverIds);
}

async function readCatalogDeviceMcpServers(): Promise<{
  rows: RemoteControlPluginCatalogMcpServer[];
  serverIds: string[];
}> {
  const rows: RemoteControlPluginCatalogMcpServer[] = [];
  const serverIds: string[] = [];
  const index = await readMcpServerIndexStrict();
  for (const server of index.servers) {
    serverIds.push(server.id);
    const transport: 'command' | 'http' =
      server.type === 'command' ? 'command' : 'http';
    for (const config of server.configs) {
      if (!config.enabled) {
        continue;
      }
      rows.push({
        serverId: server.id,
        configId: config.id,
        serverName: server.name,
        configName: config.name,
        description: server.description,
        transport,
      });
    }
  }
  return { rows, serverIds };
}

async function withCatalogAccountMcpServers(
  deviceRows: RemoteControlPluginCatalogMcpServer[],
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
      : deviceRows;
  } catch {
    return deviceRows;
  }
}

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
async function pluginMutationDeps() {
  const [service, handlers] = await Promise.all([
    import('../plugins/plugin-service'),
    import('../plugins/plugin-handlers'),
  ]);
  return { service, handlers };
}

import { runSerializedPluginMutation } from '../plugins/plugin-mutation-queue';
export { runSerializedPluginMutation };

function unwrapIpcResult<T>(result: IPCResult<T>, fallbackMessage: string): T {
  if (!result.success || result.data === undefined) {
    throw codedError(
      'execution_failed',
      (!result.success && result.error) || fallbackMessage,
    );
  }
  return result.data;
}

function marketplaceMutationResult(
  marketplace: MarketplaceInfo,
): RemoteControlMarketplaceMutationResult {
  const row = toMarketplaceRow(marketplace);
  return fitListToResultBudget(row.plugins, (plugins, truncated) => ({
    marketplace: { ...row, plugins },
    ...(truncated ? { truncated: true } : {}),
  }));
}

const inFlightRemoteControlInstalls = new Map<
  string,
  Promise<RemoteControlPluginInstallOutcome>
>();

export interface RemoteControlPluginInstallOutcome {
  result: RemoteControlPluginMutationResult;
  installedProviders: PluginProvider[];
  failedProviders: PluginProvider[];
}

function remoteControlInstallDedupeKey(
  kind: 'builtin' | 'external',
  marketplaceId: string,
  pluginName: string,
  providers?: PluginProvider[],
): string {
  return JSON.stringify([
    kind,
    marketplaceId,
    pluginName,
    providers ? [...providers].sort() : null,
  ]);
}

function dedupeRemoteControlInstall(
  key: string,
  operation: () => Promise<RemoteControlPluginInstallOutcome>,
): Promise<RemoteControlPluginInstallOutcome> {
  const existing = inFlightRemoteControlInstalls.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const request = operation().finally(() => {
    if (inFlightRemoteControlInstalls.get(key) === request) {
      inFlightRemoteControlInstalls.delete(key);
    }
  });
  inFlightRemoteControlInstalls.set(key, request);
  return request;
}

export async function installRemoteControlBuiltInPlugin(
  marketplaceId: string,
  pluginName: string,
  providers: PluginProvider[],
): Promise<RemoteControlPluginMutationResult> {
  return (
    await installRemoteControlBuiltInPluginWithOutcomes(
      marketplaceId,
      pluginName,
      providers,
    )
  ).result;
}

async function releaseInstalledPluginCompanionLinks(
  marketplaceId: string,
  pluginName: string,
): Promise<void> {
  const { releasePluginCompanionLinks } =
    await import('../plugins/harness-install-runtime');
  await releasePluginCompanionLinks({
    kind: 'plugin',
    marketplaceId,
    pluginName,
  });
}

export async function installRemoteControlBuiltInPluginWithOutcomes(
  marketplaceId: string,
  pluginName: string,
  providers: PluginProvider[],
): Promise<RemoteControlPluginInstallOutcome> {
  requirePlainId(marketplaceId, 'marketplace id');
  requirePlainId(pluginName, 'plugin name');
  return dedupeRemoteControlInstall(
    remoteControlInstallDedupeKey(
      'builtin',
      marketplaceId,
      pluginName,
      providers,
    ),
    () =>
      runSerializedPluginMutation(async () => {
        const { service, handlers } = await pluginMutationDeps();
        const result = await handlers.refreshAfterSuccess(
          'portal.plugins.install_builtin',
          () =>
            service.installBuiltInPlugin({
              marketplaceId,
              pluginName,
              providers,
            }),
        );
        const data = unwrapIpcResult(
          result,
          'The plugin could not be installed.',
        );
        await releaseInstalledPluginCompanionLinks(marketplaceId, pluginName);
        handlers.reportCuratedPluginInstallBestEffort(
          marketplaceId,
          pluginName,
        );
        const installed = (provider: PluginProvider): boolean =>
          data.providerOutcomes[provider]?.installed === true;
        return {
          result: { plugin: toPluginRow(data.plugin) },
          installedProviders: providers.filter(installed),
          failedProviders: providers.filter((provider) => !installed(provider)),
        };
      }),
  );
}

export async function installRemoteControlExternalPlugin(
  marketplaceId: string,
  pluginName: string,
): Promise<RemoteControlPluginMutationResult> {
  requirePlainId(marketplaceId, 'marketplace id');
  requirePlainId(pluginName, 'plugin name');
  const { result } = await dedupeRemoteControlInstall(
    remoteControlInstallDedupeKey('external', marketplaceId, pluginName),
    () =>
      runSerializedPluginMutation(async () => {
        const { plugin } = await findCachedPlugin(marketplaceId, pluginName);
        const sourceUrl =
          plugin.externalSource?.url ??
          plugin.facets.claude?.externalSource?.url;
        if (!sourceUrl) {
          throw codedError(
            'invalid_payload',
            `Plugin "${pluginName}" has no external source to install from.`,
          );
        }
        await assertSafeExternalPluginCloneUrl(sourceUrl);
        const { service, handlers } = await pluginMutationDeps();
        const result = await handlers.refreshAfterSuccess(
          'portal.plugins.install_external',
          () =>
            service.installPlugin(marketplaceId, plugin.name, sourceUrl, {
              disableRedirects: true,
              skipRefresh: true,
              movesToListing: true,
            }),
        );
        const data = unwrapIpcResult(
          result,
          'The plugin could not be installed.',
        );
        await service.refreshMarketplaces().catch(() => undefined);
        await releaseInstalledPluginCompanionLinks(marketplaceId, plugin.name);
        return {
          result: { plugin: toPluginRow(data) },
          installedProviders: ['claude'],
          failedProviders: [],
        };
      }),
  );
  return result;
}

export async function addRemoteControlMarketplace(
  repo: string,
): Promise<RemoteControlMarketplaceMutationResult> {
  const parsed = typeof repo === 'string' ? parseGitHubRepo(repo) : null;
  if (!parsed) {
    throw codedError(
      'invalid_payload',
      'Marketplace source must be an owner/repo reference or a GitHub repository URL.',
    );
  }
  return runSerializedPluginMutation(async () => {
    const { service, handlers } = await pluginMutationDeps();
    const result = await handlers.refreshAfterSuccess(
      'portal.marketplace.add',
      () => service.addMarketplace(parsed),
    );
    const data = unwrapIpcResult(result, 'The marketplace could not be added.');
    return marketplaceMutationResult(data.marketplace);
  });
}

export async function setRemoteControlMcpConfigEnabled(
  serverId: string,
  configId: string,
  enabled: boolean,
  validateCurrent?: () => Promise<void>,
): Promise<void> {
  requireRemoteControlMcpServerId(serverId);
  requirePlainId(configId, 'MCP config id');
  const accountManaged = (): Error =>
    codedError(
      'invalid_payload',
      'Account MCP servers are managed in your account.',
    );
  if (isCustomAccountMcpServerKey(serverId)) throw accountManaged();
  const missingServer = async (): Promise<Error> =>
    (await findRemoteControlAccountMcpConnections(serverId)).length > 0
      ? accountManaged()
      : codedError('not_found', `MCP server "${serverId}" not found.`);
  if (!/^[a-f0-9-]+$/.test(serverId)) throw await missingServer();
  const { setInstalledMcpConfigEnabled } = await import('../ipc/mcp-servers');
  try {
    await setInstalledMcpConfigEnabled(
      serverId,
      configId,
      enabled,
      validateCurrent,
    );
  } catch (error) {
    if (error instanceof McpConfigNotFoundError) {
      throw error.target === 'server'
        ? await missingServer()
        : codedError(
            'not_found',
            `Config "${configId}" not found on MCP server "${serverId}".`,
          );
    }
    if (error instanceof McpConfigStateError)
      throw codedError('execution_failed', error.message);
    throw error;
  }
}

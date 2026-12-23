import {
  accountMcpConnectionsAvailable,
  loadAccountMcpRefConnections,
  normalizeAccountMcpSelections,
} from '../mcp/account-catalog';
import {
  accountMcpConnectionForRef,
  isCustomAccountMcpServerKey,
  legacyAccountMcpConnectionId,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { accountMcpAuthState } from '../mcp/connection-status';
import {
  lookupMcpAccountIndexEntry,
  mcpAccountRoutingFields,
  pluginMcpCuratedKey,
} from '../mcp/account-routing';
import {
  deviceIndexOnce,
  readMcpServerViewFromDaemon,
  type McpDeviceIndex,
  type McpServerViewRead,
} from '../lib/daemon-mcp-server-route';
import { hasSecretValue } from '@canopy/execution-engine/types/stored-secrets';
import {
  CURATED_PLUGIN_MCP_AMBIGUOUS,
  CURATED_PLUGIN_MCP_LIST_UNAVAILABLE,
  CONNECTOR_PLUGIN_MCP_CATALOG_UNAVAILABLE,
  cloudAccountMcpRefs,
  connectorPluginMcpAccountChoice,
  connectorPluginMcpMayBePicked,
  connectorPluginMcpMember,
  curatedPluginMcpMemberKey,
  type ConnectorPluginMcpMember,
  findCuratedAccountMcpConnection,
  findCuratedDeviceMcpServer,
} from '../mcp/curated-plugin-binding';
import {
  readCachedCuratedMcpDesktopOnlyKeys,
  readCachedCuratedMcpServerEntries,
} from '../mcp/curated-catalog';
import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import {
  mcpAuthConnectLabel,
  mcpAuthStatusLabel,
} from '@canopy/ui-shared/lib/mcp-card-display';
import { BRAND } from '@canopy/brand/current';
import { safeReadJson } from '../lib/fs-utils';
import { getMcpServerFilePath } from '../lib/paths';
import { readCollectionForBackgroundInventory } from '../collections/collection-store';
import type {
  ChatTabPluginSelections,
  McpHttpAuthHandler,
} from '@canopy/desktop-shared/types';
import {
  getMcpHttpAuthDefault,
  getMcpHttpAuthHandler,
} from '@canopy/execution-engine/lib/mcp-http-auth';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type { CollectionConfigFile } from '@canopy/desktop-shared/types/collections';
import type {
  AccountMcpConnection,
  DetectedMcpServerInfo,
  ListDetectedMcpServersResponse,
  McpServerAuthStatus,
  McpServerConfigData,
  McpServerFile,
  McpServerRef,
} from '@canopy/execution-engine/types/mcp-servers';
import { normalizeMcpServerFile } from '@canopy/execution-engine/types/mcp-servers';
import { accountMcpAccountName } from '@canopy/protocol/mcp-servers';
import type {
  MarketplaceInfo,
  PluginInfo,
} from '@canopy/execution-engine/types/plugins';
import { probeMcpHttpOAuthRequirement } from '../mcp/oauth-probe';
import {
  pluginMcpOAuthProbeInputs,
  standaloneMcpOAuthProbeCacheLookup,
} from '../mcp/oauth-probe-inputs';
import { getMcpOAuthAuthStatusForDefinition } from '../mcp/oauth-token-store';
import { readPreferencesFile } from '../lib/preferences-store';
import { loadMarketplaces } from './plugin-service';
import {
  readPluginMcpAuthEntries,
  resolvePluginAuthPrimaryPath,
  resolvePluginInfoPath,
} from './plugin-resolver';
import {
  buildPluginHttpMcpServerForAuth,
  hasPluginManagedAuth,
  hasPluginOAuthLikeMetadata,
  type PluginMcpAuthIdentity,
} from './plugin-mcp-auth';

interface StandaloneInventoryRef extends McpServerRef {
  source: 'standalone' | 'collection' | 'bundle';
  collectionId?: string;
  /** @deprecated Legacy Collection id alias. */
  bundleId?: string;
}

type McpHttpOAuthProbeResult = Awaited<
  ReturnType<typeof probeMcpHttpOAuthRequirement>
>;

async function probeMcpHttpOAuthRequirementForInventory(
  mcpUrl: string,
  headers: Record<string, string>,
  context: Record<string, string>,
  cacheKey?: string,
): Promise<McpHttpOAuthProbeResult | null> {
  try {
    return await probeMcpHttpOAuthRequirement(mcpUrl, headers, undefined, {
      cacheOnly: true,
      ...(cacheKey === undefined ? {} : { cacheKey }),
    });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn(
      '[mcp-inventory] Failed to read cached HTTP MCP OAuth requirement; continuing without OAuth requirement.',
      {
        ...context,
        errorName: error instanceof Error ? error.name : typeof error,
      },
    );
    return null;
  }
}

type InventoryCollectionReader = (
  collectionId: string,
) => Promise<CollectionConfigFile['collection'] | null>;

/**
 * Reads each Collection from the daemon, which owns <data>/collections and
 * converts a legacy bundle itself (CAN-10233), at most once per reader: one
 * refresh shares it between its routing probe and its inventory. A missing or
 * unreadable config is null; a store outage throws.
 */
export function createInventoryCollectionReader(): InventoryCollectionReader {
  const reads = new Map<
    string,
    Promise<CollectionConfigFile['collection'] | null>
  >();
  return (collectionId) => {
    let read = reads.get(collectionId);
    if (read === undefined) {
      read = readCollectionForBackgroundInventory(collectionId).then(
        (result) => (result.status === 'found' ? result.file.collection : null),
      );
      reads.set(collectionId, read);
    }
    return read;
  };
}

/** The selected Collections, in order, read concurrently. */
async function readCollectionsForInventory(
  collectionIds: readonly string[],
  readCollection: InventoryCollectionReader,
): Promise<Array<CollectionConfigFile['collection'] | null>> {
  return Promise.all(collectionIds.map(readCollection));
}

function readString(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const entry = value[key];
  return typeof entry === 'string' ? entry : undefined;
}

function authStatusLabel(
  status: McpServerAuthStatus,
  lastError: string | undefined,
  canRefresh = false,
): string {
  return status === 'error' && lastError
    ? lastError
    : mcpAuthStatusLabel(status, canRefresh);
}

async function buildAccountEntry(
  ref: StandaloneInventoryRef,
  connection: AccountMcpConnection,
): Promise<DetectedMcpServerInfo> {
  const state = await accountMcpAuthState({
    serverId: connection.serverKey,
    configId: connection.configId,
    accountConnectionId: connection.id,
  });
  return {
    key: `${ref.source}:${connection.serverKey}:${connection.configId}`,
    source: ref.source,
    serverName: connection.displayName,
    displayName: connection.displayName,
    type: 'http',
    serverId: connection.serverKey,
    configId: connection.configId,
    // The account's own name, so rows for several accounts of one server
    // say which account each acts as.
    configName: accountMcpAccountName(connection),
    collectionId: ref.collectionId,
    bundleId: ref.bundleId,
    enabled: true,
    scope: 'account',
    authHandler: 'account',
    httpAuthHandler: 'account',
    accountConnectionId: connection.id,
    ...(connection.kind === 'CURATED'
      ? { curatedKey: connection.serverKey }
      : {}),
    authStatus: state.authStatus,
    authStatusLabel:
      state.authStatus === 'connected'
        ? 'Account connected'
        : 'Reconnect in cloud',
    canConnect: false,
  };
}

type McpServerViews = (serverId: string) => Promise<McpServerViewRead>;

/**
 * Each server's daemon view read once, on first use, for one inventory build,
 * so several configs on one server cost one round trip. A refusal stays
 * refused for that build, as the device index's does.
 */
function serverViewsOnce(): McpServerViews {
  const reads = new Map<string, Promise<McpServerViewRead>>();
  return (serverId) => {
    const cached = reads.get(serverId);
    if (cached !== undefined) return cached;
    const read = readMcpServerViewFromDaemon(serverId);
    reads.set(serverId, read);
    return read;
  };
}

/**
 * Whether a device config holds a bearer token. A non-empty file value always
 * wins the daemon's vault merge; an empty one may be a stripped slot, which
 * only the daemon's view resolves (CAN-10797). Throws the view read's refusal.
 */
async function standaloneConfigHasAuthToken(
  serverId: string,
  config: Pick<McpServerConfigData, 'id' | 'authToken'>,
  serverViews: McpServerViews,
): Promise<boolean> {
  if (config.authToken === undefined) return false;
  if (config.authToken.length > 0) return true;
  const read = await serverViews(serverId);
  if (read.kind !== 'found') return false;
  return hasSecretValue(
    read.file.server.configs.find((entry) => entry.id === config.id)?.authToken,
  );
}

async function buildStandaloneEntry(
  ref: StandaloneInventoryRef,
  selections: ChatTabPluginSelections,
  defaultHandler: McpHttpAuthHandler,
  warnings: string[],
  accountConnections: () => Promise<AccountMcpConnection[] | null>,
  deviceIndex: McpDeviceIndex,
  serverViews: McpServerViews,
): Promise<DetectedMcpServerInfo | null> {
  const accountOnly =
    legacyAccountMcpConnectionId(ref.serverId) !== undefined ||
    isCustomAccountMcpServerKey(ref.serverId);
  let file: McpServerFile | undefined;
  if (!accountOnly) {
    try {
      file = normalizeMcpServerFile(
        safeReadJson<unknown>(getMcpServerFilePath(ref.serverId)),
        ref.serverId,
      );
    } catch {
      file = undefined;
    }
  }
  if (!file) {
    const connection = accountMcpConnectionsAvailable()
      ? accountMcpConnectionForRef(
          ref,
          (await accountConnections()) ?? [],
          'attended',
        )
      : undefined;
    if (connection) return buildAccountEntry(ref, connection);
    if (!accountOnly)
      warnings.push(`MCP server "${ref.serverId}" could not be loaded.`);
    return null;
  }

  const config = file.server.configs.find((entry) => entry.id === ref.configId);
  if (!config) {
    warnings.push(`MCP server "${ref.serverId}" could not be loaded.`);
    return null;
  }

  const definition = file.server.definition;
  const indexEntry = mcpAccountRoutingFields(
    lookupMcpAccountIndexEntry(await deviceIndex(), definition.id),
    definition.id,
  );
  const base: DetectedMcpServerInfo = {
    key: `${ref.source}:${definition.id}:${config.id}`,
    source: ref.source,
    serverName: definition.name,
    displayName: definition.name,
    description: definition.description,
    type: definition.type,
    url: definition.url,
    serverId: definition.id,
    configId: config.id,
    configName: config.name,
    collectionId: ref.collectionId,
    bundleId: ref.bundleId,
    curatedKey: definition.curated?.key,
    ...indexEntry,
    enabled: config.enabled,
    authStatus: 'not_configured',
    authStatusLabel: 'No auth',
    canConnect: false,
  };

  if (definition.type === 'command') {
    return {
      ...base,
      authStatus: 'unsupported',
      authStatusLabel: 'Command server',
      canToggleCanopyProxy: false,
      canopyProxyEnabled: false,
    };
  }

  const target = {
    kind: 'standalone' as const,
    serverId: definition.id,
    configId: config.id,
  };
  const resolvedHandler = getMcpHttpAuthHandler(
    selections,
    target,
    getMcpHttpAuthDefault(definition, indexEntry, defaultHandler),
  );
  const { handler } = resolvedHandler;
  const source: 'default' | 'server' | 'override' =
    resolvedHandler.source === 'override'
      ? 'override'
      : definition.httpAuthHandler !== undefined
        ? 'server'
        : 'default';
  const withHandler = {
    ...base,
    canToggleCanopyProxy:
      handler !== 'account' && indexEntry?.scope !== 'account',
    authHandler: handler,
    canopyProxyEnabled: handler === 'canopy',
    httpAuthHandler: handler,
    httpAuthHandlerSource: source,
  };

  if (handler === 'account') {
    const { authStatus, accountConnectionId } = await accountMcpAuthState({
      serverId: definition.id,
      configId: config.id,
      curatedKey: definition.curated?.key,
      accountConnectionId: indexEntry?.accountConnectionId,
    });
    return {
      ...withHandler,
      scope: 'account',
      accountConnectionId:
        accountConnectionId ?? indexEntry?.accountConnectionId,
      authStatus,
      authStatusLabel:
        authStatus === 'connected'
          ? 'Connected'
          : authStatus === 'not_connected'
            ? 'Connect in cloud'
            : 'Reconnect in cloud',
      canConnect: false,
    };
  }

  if (handler === 'provider') {
    return {
      ...withHandler,
      authStatus: 'not_configured',
      authStatusLabel: 'Agent provider',
      canConnect: false,
    };
  }

  if (
    definition.type === 'http' &&
    (await standaloneConfigHasAuthToken(definition.id, config, serverViews))
  ) {
    return {
      ...withHandler,
      authStatus: 'connected',
      authStatusLabel: 'Bearer token',
    };
  }

  // Keyed without header values, which the file may hold stripped.
  const probeLookup = standaloneMcpOAuthProbeCacheLookup(definition, config);
  const probe = probeLookup
    ? await probeMcpHttpOAuthRequirementForInventory(
        probeLookup.url,
        {},
        {
          source: ref.source,
          serverId: definition.id,
          configId: config.id,
        },
        probeLookup.cacheKey,
      )
    : null;
  const auth = await getMcpOAuthAuthStatusForDefinition(definition, config);
  const requiresOAuth =
    definition.oauth ||
    probe?.requiresOAuth === true ||
    auth.hasStoredToken === true;

  if (requiresOAuth) {
    return {
      ...withHandler,
      authStatus: auth.status,
      ...(auth.canRefresh ? { canRefresh: true } : {}),
      ...(auth.expiresAt ? { expiresAt: auth.expiresAt } : {}),
      authStatusLabel: authStatusLabel(
        auth.status,
        auth.lastError,
        auth.canRefresh,
      ),
      canConnect:
        mcpAuthConnectLabel(auth.status, auth.canRefresh) !== undefined,
      connectLabel: mcpAuthConnectLabel(auth.status, auth.canRefresh),
      lastError: auth.lastError,
      authErrorRevision: auth.authErrorRevision,
    };
  }

  return {
    ...withHandler,
    authStatusLabel: probe?.requirement === 'none' ? 'No auth' : 'Not checked',
    ...(probeLookup && config.enabled && probe?.requirement !== 'none'
      ? { canConnect: true, connectLabel: 'Connect' as const }
      : {}),
  };
}

/** The label an unbound curated member shows until its connection exists. */
export const CURATED_PLUGIN_MCP_CONNECT_LABEL =
  'Connect from the MCP Servers card';

/**
 * Project a curated plugin member by the connection the resolver binds it to
 * (REG-3033): the connected account connection for its key, else the device
 * server carrying that key, else an unbound row that points at the card. A
 * desktop-only key (REG-3035) skips the account lookup, as the resolver does.
 */
async function buildCuratedPluginEntry(args: {
  base: DetectedMcpServerInfo;
  curatedKey: string;
  handler: McpHttpAuthHandler;
  handlerSource: 'default' | 'override';
  selections: ChatTabPluginSelections;
  defaultHandler: McpHttpAuthHandler;
  warnings: string[];
  accountConnections: () => Promise<AccountMcpConnection[] | null>;
  desktopOnlyKeys: () => Promise<ReadonlySet<string>>;
  deviceIndex: McpDeviceIndex;
  serverViews: McpServerViews;
}): Promise<DetectedMcpServerInfo> {
  const { base, curatedKey } = args;
  const unbound: DetectedMcpServerInfo = {
    ...base,
    curatedKey,
    authHandler: args.handler,
    httpAuthHandler: args.handler,
    httpAuthHandlerSource: args.handlerSource,
    canToggleCanopyProxy: true,
    canopyProxyEnabled: false,
    authStatus: 'not_connected',
    authStatusLabel: CURATED_PLUGIN_MCP_CONNECT_LABEL,
    canConnect: false,
  };
  const label = `${base.pluginName ?? ''}/${base.pluginServerName ?? base.serverName}`;
  if (
    accountMcpConnectionsAvailable() &&
    !(await args.desktopOnlyKeys()).has(curatedKey)
  ) {
    // The same rule as the resolver: the lookup must succeed before a device
    // server is considered; an unreadable list or an ambiguous key stays
    // unbound and points at the card.
    const connections = await args.accountConnections();
    if (connections === null) {
      args.warnings.push(
        `Account MCP server "${label}" skipped: ${CURATED_PLUGIN_MCP_LIST_UNAVAILABLE}`,
      );
      return unbound;
    }
    const lookup = findCuratedAccountMcpConnection(connections, curatedKey, {
      directRefs: args.selections.mcpServerRefs ?? [],
    });
    if (lookup.kind === 'ambiguous') {
      args.warnings.push(
        `Account MCP server "${label}" skipped: ${CURATED_PLUGIN_MCP_AMBIGUOUS}`,
      );
      return unbound;
    }
    if (lookup.kind === 'connection') {
      const { connection } = lookup;
      // The same rule as the resolver: a connection that exists but is not
      // usable fails closed and never falls through to a device server.
      const turnedOff = connection.enabled === false;
      const connected = connection.status === 'CONNECTED' && !turnedOff;
      return {
        ...unbound,
        scope: 'account',
        authHandler: 'account',
        httpAuthHandler: 'account',
        canToggleCanopyProxy: false,
        accountConnectionId: connection.id,
        authStatus: connected
          ? 'connected'
          : connection.status === 'REAUTH_REQUIRED' && !turnedOff
            ? 'error'
            : 'not_connected',
        authStatusLabel: connected
          ? 'Connected'
          : turnedOff
            ? 'Turned off in cloud'
            : 'Reconnect in cloud',
      };
    }
  }
  const device = await findCuratedDeviceMcpServer(curatedKey, args.deviceIndex);
  if (device) {
    const deviceEntry = await buildStandaloneEntry(
      {
        serverId: device.serverFile.server.definition.id,
        configId: device.config.id,
        source: 'standalone',
      },
      args.selections,
      args.defaultHandler,
      args.warnings,
      args.accountConnections,
      args.deviceIndex,
      args.serverViews,
    );
    if (deviceEntry) {
      return {
        ...deviceEntry,
        key: base.key,
        source: 'plugin',
        serverName: base.serverName,
        displayName: base.displayName,
        ...(base.pluginProvider ? { pluginProvider: base.pluginProvider } : {}),
        marketplaceId: base.marketplaceId,
        pluginName: base.pluginName,
        pluginServerName: base.pluginServerName,
        curatedKey,
      };
    }
  }
  return unbound;
}

/**
 * Project a third-party plugin member at a catalog connector's endpoint
 * (`connectorPluginMcpMember`) by the resolver's own choice
 * (`connectorPluginMcpAccountChoice`). With no account of the connector
 * picked it answers `undefined`, and the member shows its own sign-in. Bound
 * to the pick it answers `null`: the picked account's own row is the one
 * server the session loads, so the plugin adds no second row. When the pick
 * can't be honored the row is unbound and names no account, leaving the
 * pick's own row the one place to sign it in or turn it back on. No row names a `curatedKey`: the pick is
 * the selection's own direct ref, which the Send as choice and a scheduled
 * run's account check already read.
 */
async function buildConnectorPluginEntry(args: {
  base: DetectedMcpServerInfo;
  member: ConnectorPluginMcpMember;
  handler: McpHttpAuthHandler;
  handlerSource: 'default' | 'override';
  selections: ChatTabPluginSelections;
  warnings: string[];
  accountConnections: () => Promise<AccountMcpConnection[] | null>;
}): Promise<DetectedMcpServerInfo | null | undefined> {
  if (!accountMcpConnectionsAvailable()) return undefined;
  const directRefs = await cloudAccountMcpRefs(
    args.selections.mcpServerRefs ?? [],
  );
  if (!connectorPluginMcpMayBePicked(directRefs, args.member.connectorKey))
    return undefined;
  const choice = connectorPluginMcpAccountChoice(
    await args.accountConnections(),
    args.member,
    directRefs,
  );
  if (choice.kind === 'own') return undefined;
  if (choice.kind === 'bind') return null;
  const label = `${args.base.pluginName ?? ''}/${args.base.pluginServerName ?? args.base.serverName}`;
  args.warnings.push(`Account MCP server "${label}" skipped: ${choice.reason}`);
  // One recovery row per account: the pick's own row signs it in or turns
  // it back on, so the plugin's row names no account.
  return {
    ...args.base,
    authHandler: args.handler,
    httpAuthHandler: args.handler,
    httpAuthHandlerSource: args.handlerSource,
    canToggleCanopyProxy: true,
    canopyProxyEnabled: false,
    authStatus: 'not_connected',
    authStatusLabel: CURATED_PLUGIN_MCP_CONNECT_LABEL,
    canConnect: false,
  };
}

async function buildPluginEntry(
  marketplaceId: string,
  plugin: PluginInfo,
  serverName: string,
  rawValue: Record<string, unknown>,
  selections: ChatTabPluginSelections,
  defaultHandler: McpHttpAuthHandler,
  identity: PluginMcpAuthIdentity,
  warnings: string[],
  accountConnections: () => Promise<AccountMcpConnection[] | null>,
  desktopOnlyKeys: () => Promise<ReadonlySet<string>>,
  catalogServers: () => Promise<readonly CuratedMcpServerEntry[] | null>,
  deviceIndex: McpDeviceIndex,
  serverViews: McpServerViews,
  provider?: 'claude' | 'codex',
): Promise<DetectedMcpServerInfo | null> {
  const url = readString(rawValue, 'url');
  const httpUrl =
    url !== undefined && (!rawValue.type || rawValue.type === 'http')
      ? url
      : undefined;
  const isHttp = httpUrl !== undefined;
  const isCommand = typeof rawValue.command === 'string';
  if (!isHttp && !isCommand) {
    return null;
  }

  const base: DetectedMcpServerInfo = {
    key: `plugin:${marketplaceId}:${plugin.name}:${serverName}${identity.authNamespace ? ':codex' : ''}`,
    source: 'plugin',
    serverName,
    displayName: identity.authNamespace ? `${serverName} (Codex)` : serverName,
    ...(provider ? { pluginProvider: provider } : {}),
    type: isHttp ? 'http' : 'command',
    url,
    marketplaceId,
    pluginName: plugin.name,
    pluginServerName: serverName,
    enabled: true,
    authStatus: 'not_configured',
    authStatusLabel: 'No auth',
    canConnect: false,
  };

  if (!isHttp) {
    return {
      ...base,
      canToggleCanopyProxy: false,
      canopyProxyEnabled: false,
    };
  }

  const target = {
    kind: 'plugin' as const,
    marketplaceId,
    pluginName: plugin.name,
    serverName,
  };
  const { handler, source } = getMcpHttpAuthHandler(
    selections,
    target,
    defaultHandler,
  );
  const curatedKey = curatedPluginMcpMemberKey(marketplaceId, rawValue);
  if (curatedKey !== undefined && source !== 'override') {
    return buildCuratedPluginEntry({
      base,
      curatedKey,
      handler,
      handlerSource: source,
      selections,
      defaultHandler,
      warnings,
      accountConnections,
      desktopOnlyKeys,
      deviceIndex,
      serverViews,
    });
  }
  // The same rule as the resolver: a third-party member whose URL names a
  // catalog connector shows as the account the selection picks for it.
  if (source !== 'override') {
    const member = connectorPluginMcpMember(
      marketplaceId,
      rawValue,
      await catalogServers(),
    );
    if (member?.kind === 'catalog-unavailable') {
      if (
        accountMcpConnectionsAvailable() &&
        (await cloudAccountMcpRefs(selections.mcpServerRefs ?? [])).length > 0
      ) {
        warnings.push(
          `Account MCP server "${plugin.name}/${serverName}" skipped: ${CONNECTOR_PLUGIN_MCP_CATALOG_UNAVAILABLE}`,
        );
        return {
          ...base,
          authHandler: handler,
          httpAuthHandler: handler,
          httpAuthHandlerSource: source,
          canToggleCanopyProxy: true,
          canopyProxyEnabled: false,
          authStatus: 'not_connected',
          authStatusLabel: CURATED_PLUGIN_MCP_CONNECT_LABEL,
          canConnect: false,
        };
      }
    } else if (member !== undefined) {
      const bound = await buildConnectorPluginEntry({
        base,
        member,
        handler,
        handlerSource: source,
        selections,
        warnings,
        accountConnections,
      });
      if (bound !== undefined) return bound;
    }
  }
  const withHandler = {
    ...base,
    canToggleCanopyProxy: handler !== 'account',
    authHandler: handler,
    canopyProxyEnabled: handler === 'canopy',
    httpAuthHandler: handler,
    httpAuthHandlerSource: source,
  };

  if (handler === 'account') {
    const server = buildPluginHttpMcpServerForAuth(identity, rawValue, false);
    const curatedKey = pluginMcpCuratedKey(rawValue);
    const { authStatus, accountConnectionId } = server
      ? await accountMcpAuthState({
          serverId: server.definition.id,
          configId: server.config.id,
          curatedKey,
        })
      : {
          authStatus: 'not_connected' as const,
          accountConnectionId: undefined,
        };
    return {
      ...withHandler,
      scope: 'account',
      accountConnectionId,
      curatedKey,
      authStatus,
      authStatusLabel:
        authStatus === 'connected'
          ? 'Connected'
          : authStatus === 'not_connected'
            ? 'Connect in cloud'
            : 'Reconnect in cloud',
      canConnect: false,
    };
  }

  if (handler === 'provider') {
    return {
      ...withHandler,
      authStatus: 'not_configured',
      authStatusLabel: 'Agent provider',
      canConnect: false,
    };
  }

  const authManaged = hasPluginManagedAuth(rawValue);
  const oauthLike = hasPluginOAuthLikeMetadata(rawValue);
  const authProbeServer = buildPluginHttpMcpServerForAuth(
    identity,
    rawValue,
    oauthLike,
  );
  const probeInputs = pluginMcpOAuthProbeInputs(identity, rawValue);
  const probe = probeInputs
    ? await probeMcpHttpOAuthRequirementForInventory(
        probeInputs.url,
        probeInputs.headers,
        {
          source: 'plugin',
          marketplaceId,
          pluginName: plugin.name,
          serverName,
        },
      )
    : null;
  const auth =
    authProbeServer && (!authManaged || oauthLike)
      ? await getMcpOAuthAuthStatusForDefinition(
          authProbeServer.definition,
          authProbeServer.config,
        )
      : null;
  const requiresOAuth =
    oauthLike || probe?.requiresOAuth === true || auth?.hasStoredToken === true;
  if (
    authManaged &&
    !requiresOAuth &&
    authProbeServer &&
    authProbeServer.missingAuthEnvVars.length > 0
  ) {
    return {
      ...withHandler,
      authStatus: 'error',
      authStatusLabel: 'Missing plugin auth',
      lastError: `Plugin auth environment variables are not available to ${BRAND.displayName}.`,
      canConnect: false,
    };
  }
  if (requiresOAuth && auth) {
    return {
      ...withHandler,
      authStatus: auth.status,
      ...(auth.canRefresh ? { canRefresh: true } : {}),
      ...(auth.expiresAt ? { expiresAt: auth.expiresAt } : {}),
      authStatusLabel: authStatusLabel(
        auth.status,
        auth.lastError,
        auth.canRefresh,
      ),
      canConnect:
        mcpAuthConnectLabel(auth.status, auth.canRefresh) !== undefined,
      connectLabel: mcpAuthConnectLabel(auth.status, auth.canRefresh),
      lastError: auth.lastError,
      authErrorRevision: auth.authErrorRevision,
    };
  }

  if (authManaged) {
    return {
      ...withHandler,
      authStatusLabel: 'Configured by plugin',
    };
  }

  return {
    ...withHandler,
    authStatusLabel: probe?.requirement === 'none' ? 'No auth' : 'Not checked',
    ...(probeInputs && probe?.requirement !== 'none'
      ? { canConnect: true, connectLabel: 'Connect' as const }
      : {}),
  };
}

async function buildPluginEntries(
  marketplaceId: string,
  plugin: PluginInfo,
  pluginPath: string,
  selections: ChatTabPluginSelections,
  defaultHandler: McpHttpAuthHandler,
  warnings: string[],
  accountConnections: () => Promise<AccountMcpConnection[] | null>,
  desktopOnlyKeys: () => Promise<ReadonlySet<string>>,
  catalogServers: () => Promise<readonly CuratedMcpServerEntry[] | null>,
  deviceIndex: McpDeviceIndex,
  serverViews: McpServerViews,
  provider?: 'claude' | 'codex',
  primaryPluginPath?: string | null,
): Promise<DetectedMcpServerInfo[]> {
  const rawEntries = await readPluginMcpAuthEntries(
    pluginPath,
    marketplaceId,
    plugin.name,
    provider,
    primaryPluginPath,
  );
  const entries = await Promise.all(
    rawEntries.map(
      async ({
        serverName,
        rawValue,
        identity,
      }): Promise<DetectedMcpServerInfo | null> =>
        buildPluginEntry(
          marketplaceId,
          plugin,
          serverName,
          rawValue,
          selections,
          defaultHandler,
          identity,
          warnings,
          accountConnections,
          desktopOnlyKeys,
          catalogServers,
          deviceIndex,
          serverViews,
          provider,
        ),
    ),
  );
  return entries.filter((entry): entry is DetectedMcpServerInfo => {
    return entry !== null;
  });
}

function findMarketplacePlugin(
  marketplaces: readonly MarketplaceInfo[],
  marketplaceId: string,
  pluginName: string,
): { marketplace: MarketplaceInfo; plugin: PluginInfo } | null {
  const marketplace = marketplaces.find((entry) => entry.id === marketplaceId);
  if (!marketplace) {
    return null;
  }

  const plugin = marketplace.plugins.find((entry) => entry.name === pluginName);
  return plugin ? { marketplace, plugin } : null;
}

export async function selectionNeedsMainOnlyDetectedInventory(
  rawSelections: ChatTabPluginSelections,
  readCollection: InventoryCollectionReader = createInventoryCollectionReader(),
): Promise<boolean> {
  if (accountMcpConnectionsAvailable()) return true;
  const normalized = normalizePluginSelections(rawSelections);
  if (normalized.pluginRefs.length > 0) return true;
  const isAccountRef = (serverId: string): boolean =>
    legacyAccountMcpConnectionId(serverId) !== undefined ||
    isCustomAccountMcpServerKey(serverId);
  if (
    (normalized.mcpServerRefs ?? []).some((ref) => isAccountRef(ref.serverId))
  ) {
    return true;
  }
  for (const collection of await readCollectionsForInventory(
    normalized.collectionIds,
    readCollection,
  )) {
    if (!collection) continue;
    if (collection.plugins.length > 0) return true;
    if (
      (collection.mcpServers ?? []).some((ref) => isAccountRef(ref.serverId))
    ) {
      return true;
    }
  }
  return false;
}

export async function overlayDetectedStandaloneOAuthState(
  servers: readonly DetectedMcpServerInfo[],
): Promise<DetectedMcpServerInfo[]> {
  return Promise.all(
    servers.map(async (entry): Promise<DetectedMcpServerInfo> => {
      if (
        entry.type !== 'http' ||
        !entry.serverId ||
        !entry.configId ||
        entry.httpAuthHandler === 'provider' ||
        entry.httpAuthHandler === 'account' ||
        // The daemon's list reports `connected` for these entries only when
        // its view holds a bearer token, which the file may hold stripped.
        entry.authStatus === 'connected'
      ) {
        return entry;
      }
      const raw = safeReadJson<unknown>(getMcpServerFilePath(entry.serverId));
      if (!raw) return entry;
      let file: McpServerFile;
      try {
        file = normalizeMcpServerFile(raw, entry.serverId);
      } catch {
        return entry;
      }
      const config = file.server.configs.find(
        (candidate) => candidate.id === entry.configId,
      );
      // A non-empty file value always wins the daemon's vault merge.
      if (!config || config.authToken) return entry;
      const definition = file.server.definition;
      const probeLookup = standaloneMcpOAuthProbeCacheLookup(
        definition,
        config,
      );
      const probe = probeLookup
        ? await probeMcpHttpOAuthRequirementForInventory(
            probeLookup.url,
            {},
            {
              source: entry.source,
              serverId: definition.id,
              configId: config.id,
            },
            probeLookup.cacheKey,
          )
        : null;
      const auth = await getMcpOAuthAuthStatusForDefinition(definition, config);
      const requiresOAuth =
        Boolean(definition.oauth) ||
        probe?.requiresOAuth === true ||
        auth.hasStoredToken === true;
      if (requiresOAuth) {
        const baseEntry: DetectedMcpServerInfo = { ...entry };
        delete baseEntry.canRefresh;
        delete baseEntry.expiresAt;
        delete baseEntry.connectLabel;
        delete baseEntry.lastError;
        delete baseEntry.authErrorRevision;
        const connectLabel = mcpAuthConnectLabel(auth.status, auth.canRefresh);
        return {
          ...baseEntry,
          authStatus: auth.status,
          ...(auth.canRefresh ? { canRefresh: true } : {}),
          ...(auth.expiresAt ? { expiresAt: auth.expiresAt } : {}),
          authStatusLabel: authStatusLabel(
            auth.status,
            auth.lastError,
            auth.canRefresh,
          ),
          canConnect: connectLabel !== undefined,
          ...(connectLabel !== undefined ? { connectLabel } : {}),
          ...(auth.lastError !== undefined
            ? { lastError: auth.lastError }
            : {}),
          ...(auth.authErrorRevision !== undefined
            ? { authErrorRevision: auth.authErrorRevision }
            : {}),
        };
      }
      const baseEntry: DetectedMcpServerInfo = { ...entry };
      delete baseEntry.connectLabel;
      return {
        ...baseEntry,
        authStatus: 'not_configured',
        authStatusLabel:
          probe?.requirement === 'none' ? 'No auth' : 'Not checked',
        canConnect: Boolean(
          probeLookup && config.enabled && probe?.requirement !== 'none',
        ),
        ...(probeLookup && config.enabled && probe?.requirement !== 'none'
          ? { connectLabel: 'Connect' as const }
          : {}),
      };
    }),
  );
}

export async function listDetectedMcpServersForSelections(
  rawSelections: ChatTabPluginSelections,
  readCollection: InventoryCollectionReader = createInventoryCollectionReader(),
): Promise<ListDetectedMcpServersResponse> {
  const warnings: string[] = [];
  const selections = await normalizeAccountMcpSelections(
    normalizePluginSelections(rawSelections),
    warnings,
  );
  let accountConnections: Promise<AccountMcpConnection[] | null> | undefined;
  const loadAccountConnections = (): Promise<AccountMcpConnection[] | null> =>
    (accountConnections ??= loadAccountMcpRefConnections());
  let desktopOnlyKeys: Promise<ReadonlySet<string>> | undefined;
  const loadDesktopOnlyKeys = (): Promise<ReadonlySet<string>> =>
    (desktopOnlyKeys ??= readCachedCuratedMcpDesktopOnlyKeys());
  let catalogServers:
    | Promise<readonly CuratedMcpServerEntry[] | null>
    | undefined;
  const loadCatalogServers = (): Promise<
    readonly CuratedMcpServerEntry[] | null
  > => (catalogServers ??= readCachedCuratedMcpServerEntries());
  // One device index read for the whole list (CAN-10371).
  const deviceIndex = deviceIndexOnce();
  // One view read per server, however many of its configs need one.
  const serverViews = serverViewsOnce();
  const preferences = await readPreferencesFile();
  const defaultHandler = preferences.mcpHttpAuthDefaultHandler;
  const standaloneRefs = new Map<string, StandaloneInventoryRef>();
  const pluginRefs = new Map<
    string,
    { marketplaceId: string; pluginName: string }
  >();

  for (const ref of selections.mcpServerRefs ?? []) {
    // A project's shared connection (CAN-6246) binds through its claim and
    // the hosted proxy, never the person's own sign-ins, so it has no row
    // here; the card lists it from the organization layer.
    if (ref.owner?.type === 'organization') continue;
    standaloneRefs.set(`${ref.serverId}:${ref.configId}`, {
      ...ref,
      source: 'standalone',
    });
  }
  for (const ref of selections.pluginRefs) {
    pluginRefs.set(`${ref.marketplaceId}:${ref.pluginName}`, ref);
  }

  const collections = await readCollectionsForInventory(
    selections.collectionIds,
    readCollection,
  );
  for (const [index, collectionId] of selections.collectionIds.entries()) {
    const collection = collections[index];
    if (!collection) {
      warnings.push(`Collection "${collectionId}" could not be loaded.`);
      continue;
    }

    for (const ref of collection.mcpServers ?? []) {
      const key = `${ref.serverId}:${ref.configId}`;
      if (!standaloneRefs.has(key)) {
        standaloneRefs.set(key, {
          ...ref,
          source: 'collection',
          collectionId,
          bundleId: collectionId,
        });
      }
    }

    for (const ref of collection.plugins) {
      const key = `${ref.marketplaceId}:${ref.pluginName}`;
      if (!pluginRefs.has(key)) {
        pluginRefs.set(key, ref);
      }
    }
  }

  const servers: DetectedMcpServerInfo[] = [];
  for (const ref of Array.from(standaloneRefs.values())) {
    const entry = await buildStandaloneEntry(
      ref,
      selections,
      defaultHandler,
      warnings,
      loadAccountConnections,
      deviceIndex,
      serverViews,
    );
    if (entry) {
      servers.push(entry);
    }
  }

  // Marketplace discovery can initialize provider runtimes when the cache is
  // cold. Standalone-only inventories do not consume that catalog, so return
  // before doing unrelated work that can delay the Activity panel indefinitely.
  if (pluginRefs.size === 0) {
    return { servers, warnings };
  }

  const cacheResult = await loadMarketplaces();
  const marketplaces =
    cacheResult.success && cacheResult.data
      ? cacheResult.data.marketplaces
      : [];
  const seenPluginServers = new Set<string>();
  for (const ref of Array.from(pluginRefs.values())) {
    const found = findMarketplacePlugin(
      marketplaces,
      ref.marketplaceId,
      ref.pluginName,
    );
    if (!found) {
      warnings.push(`Plugin "${ref.pluginName}" is not installed.`);
      continue;
    }

    const providers: Array<'claude' | 'codex' | undefined> = [];
    if (found.plugin.facets?.claude) providers.push('claude');
    if (found.plugin.facets?.codex) providers.push('codex');
    if (providers.length === 0) providers.push(undefined);
    for (const provider of providers) {
      const pluginPath = await resolvePluginInfoPath(
        found.plugin,
        found.marketplace,
        warnings,
        false,
        provider,
      );
      if (!pluginPath) continue;
      const primaryPath = await resolvePluginAuthPrimaryPath(
        found.plugin,
        found.marketplace,
        provider,
        warnings,
      );
      for (const entry of await buildPluginEntries(
        ref.marketplaceId,
        found.plugin,
        pluginPath,
        selections,
        defaultHandler,
        warnings,
        loadAccountConnections,
        loadDesktopOnlyKeys,
        loadCatalogServers,
        deviceIndex,
        serverViews,
        provider,
        primaryPath,
      )) {
        if (seenPluginServers.has(entry.key)) continue;
        seenPluginServers.add(entry.key);
        servers.push(entry);
      }
    }
  }

  return { servers, warnings };
}

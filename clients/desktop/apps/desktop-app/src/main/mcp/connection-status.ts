import {
  findAccountMcpConnection,
  type AccountMcpConnectionTarget,
} from '../canopy-cloud/mcp-connections';
import { isAccountMcpReauthRequired } from './account-route-status';
import { getMcpHttpAuthDefault } from '@canopy/execution-engine/lib/mcp-http-auth';
import { DEFAULT_MCP_HTTP_AUTH_HANDLER } from '@canopy/desktop-shared/types';
import type {
  McpHttpAuthHandler,
  McpServerAuthStatus,
  McpServerDataView,
  McpServerHealthCheckResult,
  McpServerIndexEntry,
  McpServerStatusEntry,
} from '@canopy/execution-engine/types/mcp-servers';
import { readMcpOAuthAuthStatusForDefinition } from './oauth-facts-cache';
import {
  deviceIndexOnce,
  readMcpServerIndexFromDaemon,
  readMcpServerViewFromDaemon,
  type McpDeviceIndex,
} from '../lib/daemon-mcp-server-route';
import { readPreferencesFile } from '../lib/preferences-store';

const endpointHealth = new Map<string, McpServerHealthCheckResult>();
const endpointHealthGenerations = new Map<string, number>();
const endpointHealthInvalidatedAt = new Map<string, number>();

export function getMcpServerHealthGeneration(serverId: string): number {
  return endpointHealthGenerations.get(serverId) ?? 0;
}

function daemonHealthFenceMs(
  entry: Pick<McpServerStatusEntry, 'lastCheckedAt' | 'probeStartedAt'>,
): number {
  const probeStartedAtMs =
    entry.probeStartedAt !== undefined ? Date.parse(entry.probeStartedAt) : NaN;
  if (Number.isFinite(probeStartedAtMs)) {
    return probeStartedAtMs;
  }
  return entry.lastCheckedAt !== undefined
    ? Date.parse(entry.lastCheckedAt)
    : NaN;
}

export function shouldHydrateDaemonMcpServerHealth(
  entry: Pick<
    McpServerStatusEntry,
    'serverId' | 'connectionStatus' | 'lastCheckedAt' | 'probeStartedAt'
  >,
): boolean {
  if (!entry.lastCheckedAt) return false;
  if (entry.connectionStatus === 'auth_required') return false;
  const checkedAtMs = Date.parse(entry.lastCheckedAt);
  if (!Number.isFinite(checkedAtMs)) return false;
  const fenceMs = daemonHealthFenceMs(entry);
  const invalidatedAt = endpointHealthInvalidatedAt.get(entry.serverId);
  if (invalidatedAt !== undefined && fenceMs <= invalidatedAt) {
    return false;
  }
  const existing = endpointHealth.get(entry.serverId);
  if (existing) {
    if (existing.status === 'needs_auth') return false;
    const existingMs = Date.parse(existing.checkedAt);
    if (!Number.isFinite(existingMs) || checkedAtMs <= existingMs) {
      return false;
    }
  }
  return true;
}

export function daemonMcpServerStatusNeedsLocalResolution(
  entry: McpServerStatusEntry,
): boolean {
  if (
    entry.transport === 'http' &&
    entry.handler === 'canopy' &&
    entry.configs.some((config) => config.authStatus !== 'connected')
  ) {
    return true;
  }
  const invalidatedAt = endpointHealthInvalidatedAt.get(entry.serverId);
  if (
    invalidatedAt !== undefined &&
    (entry.lastCheckedAt !== undefined || entry.probeStartedAt !== undefined)
  ) {
    const daemonMs =
      entry.lastCheckedAt !== undefined ? Date.parse(entry.lastCheckedAt) : NaN;
    const fenceMs = daemonHealthFenceMs(entry);
    if (!Number.isFinite(daemonMs) || fenceMs <= invalidatedAt) {
      return true;
    }
  }
  const localHealth = endpointHealth.get(entry.serverId);
  if (localHealth) {
    if (!entry.lastCheckedAt) return true;
    if (reachabilityOf(localHealth) !== entry.reachability) return true;
    if (
      localHealth.status === 'needs_auth' &&
      entry.handler !== 'provider' &&
      entry.connectionStatus !== 'auth_required'
    ) {
      return true;
    }
    if (
      entry.connectionStatus === 'auth_required' &&
      localHealth.status !== 'needs_auth'
    ) {
      return true;
    }
    const localMs = Date.parse(localHealth.checkedAt);
    const daemonMs = Date.parse(entry.lastCheckedAt);
    if (
      !Number.isFinite(daemonMs) ||
      (Number.isFinite(localMs) && localMs > daemonMs)
    ) {
      return true;
    }
    return false;
  }
  return false;
}

export function recordMcpServerHealth(
  result: McpServerHealthCheckResult,
  expectedGeneration?: number,
): boolean {
  if (
    expectedGeneration !== undefined &&
    getMcpServerHealthGeneration(result.serverId) !== expectedGeneration
  ) {
    return false;
  }
  endpointHealth.set(result.serverId, result);
  return true;
}

export function clearMcpServerAuthHealthCache(serverIds: string[]): void {
  const invalidatedAt = Date.now();
  Array.from(new Set(serverIds)).forEach((id) => {
    endpointHealth.delete(id);
    endpointHealthGenerations.set(id, getMcpServerHealthGeneration(id) + 1);
    endpointHealthInvalidatedAt.set(id, invalidatedAt);
  });
}

export function clearAllMcpServerAuthHealthCache(): void {
  for (const id of new Set([
    ...endpointHealth.keys(),
    ...endpointHealthGenerations.keys(),
  ]))
    endpointHealthGenerations.set(id, getMcpServerHealthGeneration(id) + 1);
  endpointHealth.clear();
}

async function readServer(
  id: string,
  signal?: AbortSignal,
): Promise<McpServerDataView | null> {
  const read = await readMcpServerViewFromDaemon(id, { signal });
  return read.kind === 'found' ? read.file.server : null;
}

function reachabilityOf(
  health: McpServerHealthCheckResult | undefined,
): McpServerStatusEntry['reachability'] {
  if (!health) return 'unknown';
  return health.status === 'unhealthy' ? 'unreachable' : 'reachable';
}

function missingServerStatus(entry: McpServerIndexEntry): McpServerStatusEntry {
  const health = endpointHealth.get(entry.id);
  return {
    serverId: entry.id,
    transport: entry.type,
    connectionStatus:
      health?.status === 'unhealthy' ? 'unreachable' : 'unknown',
    reachability: reachabilityOf(health),
    configs: entry.configs.map((config) => ({
      configId: config.id,
      authStatus: entry.type === 'command' ? 'unsupported' : 'not_configured',
    })),
    ...(health ? { lastCheckedAt: health.checkedAt } : {}),
  };
}

export async function accountMcpAuthState(
  target: AccountMcpConnectionTarget & { serverId: string; configId: string },
): Promise<{ authStatus: McpServerAuthStatus; accountConnectionId?: string }> {
  try {
    const connection = await findAccountMcpConnection(target);
    if (
      connection?.status === 'REAUTH_REQUIRED' ||
      (connection &&
        (isAccountMcpReauthRequired(
          target.serverId,
          target.configId,
          connection.routeId,
        ) ||
          isAccountMcpReauthRequired(
            connection.serverKey,
            connection.configId,
            connection.routeId,
          )))
    )
      return { authStatus: 'error', accountConnectionId: connection?.id };
    return {
      authStatus:
        connection?.status === 'CONNECTED' ? 'connected' : 'not_connected',
      accountConnectionId: connection?.id,
    };
  } catch {
    return { authStatus: 'not_connected' };
  }
}

async function authStatusForConfig(
  server: McpServerDataView,
  configId: string,
  enabled: boolean,
  handler: McpHttpAuthHandler,
  entry: McpServerIndexEntry,
): Promise<{
  authStatus: McpServerAuthStatus;
  canRefresh?: boolean;
  expiresAt?: string;
  authErrorRevision?: string;
  lastError?: string;
}> {
  if (server.definition.type === 'command') {
    return { authStatus: 'unsupported' };
  }
  if (!enabled || handler === 'provider') {
    return { authStatus: 'not_configured' };
  }
  if (handler === 'account')
    return {
      ...(await accountMcpAuthState({
        serverId: server.definition.id,
        configId,
        curatedKey: server.definition.curated?.key,
        accountConnectionId: entry.accountConnectionId,
      })),
    };
  const config = server.configs.find((candidate) => candidate.id === configId);
  if (!config) return { authStatus: 'not_configured' };
  if (config.authToken) return { authStatus: 'connected' };

  const auth = await readMcpOAuthAuthStatusForDefinition(
    server.definition,
    config,
  );
  if (!server.definition.oauth && auth.hasStoredToken !== true) {
    return { authStatus: 'not_configured' };
  }
  return {
    authStatus: auth.status,
    ...(auth.canRefresh ? { canRefresh: true } : {}),
    ...(auth.expiresAt ? { expiresAt: auth.expiresAt } : {}),
    ...(auth.lastError ? { lastError: auth.lastError } : {}),
    ...(auth.authErrorRevision
      ? { authErrorRevision: auth.authErrorRevision }
      : {}),
  };
}

async function buildStatus(
  entry: McpServerIndexEntry,
  server: McpServerDataView,
  globalHandler: McpHttpAuthHandler,
): Promise<McpServerStatusEntry> {
  const health = endpointHealth.get(entry.id);
  const reachability = reachabilityOf(health);
  if (server.definition.type === 'command') {
    return {
      serverId: entry.id,
      transport: 'command',
      connectionStatus:
        reachability === 'reachable'
          ? 'connected'
          : reachability === 'unreachable'
            ? 'unreachable'
            : 'unknown',
      reachability,
      configs: server.configs.map((config) => ({
        configId: config.id,
        authStatus: 'unsupported',
      })),
      ...(health ? { lastCheckedAt: health.checkedAt } : {}),
    };
  }

  const handler = getMcpHttpAuthDefault(
    server.definition,
    entry,
    globalHandler,
  );
  const handlerSource = server.definition.httpAuthHandler
    ? 'server'
    : 'default';
  const configs = await Promise.all(
    server.configs.map(async (config) => ({
      configId: config.id,
      ...(await authStatusForConfig(
        server,
        config.id,
        config.enabled,
        handler,
        entry,
      )),
    })),
  );
  const enabledIds = new Set(
    server.configs
      .filter((config) => config.enabled)
      .map((config) => config.id),
  );
  const enabledAuth = configs.filter((config) =>
    enabledIds.has(config.configId),
  );

  let connectionStatus: McpServerStatusEntry['connectionStatus'];
  if (handler === 'account') {
    connectionStatus =
      enabledAuth.length === 0
        ? 'unknown'
        : enabledAuth.every(
              (config): boolean => config.authStatus === 'connected',
            )
          ? 'connected'
          : 'auth_required';
  } else if (reachability === 'unreachable') {
    connectionStatus = 'unreachable';
  } else if (reachability === 'unknown') {
    connectionStatus = 'unknown';
  } else if (
    handler !== 'provider' &&
    health?.status === 'needs_auth' &&
    !enabledAuth.some(
      (config) => config.authStatus === 'expired' && config.canRefresh,
    )
  ) {
    connectionStatus = 'auth_required';
  } else if (handler === 'provider') {
    connectionStatus = 'connected';
  } else if (enabledAuth.length === 0) {
    connectionStatus = 'unknown';
  } else if (
    enabledAuth.some(
      (config) => config.authStatus === 'expired' && config.canRefresh,
    ) &&
    enabledAuth.every(
      (config) =>
        config.authStatus === 'connected' ||
        (config.authStatus === 'expired' && config.canRefresh),
    )
  ) {
    connectionStatus = 'unknown';
  } else if (
    enabledAuth.every((config) => config.authStatus === 'connected') ||
    (!server.definition.oauth &&
      health?.status === 'healthy' &&
      enabledAuth.every(
        (config) =>
          config.authStatus === 'not_configured' ||
          config.authStatus === 'connected',
      ))
  ) {
    connectionStatus = 'connected';
  } else {
    connectionStatus = 'auth_required';
  }

  return {
    serverId: entry.id,
    transport: 'http',
    connectionStatus,
    reachability,
    handler,
    handlerSource,
    configs,
    ...(health ? { lastCheckedAt: health.checkedAt } : {}),
  };
}

function normalizeServerName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function matchesServerName(
  name: string,
): ((entry: McpServerIndexEntry) => boolean) | null {
  const wanted = normalizeServerName(name);
  if (wanted.length === 0) return null;
  return (candidate) =>
    [candidate.id, candidate.name, candidate.curatedKey].some(
      (value) => value !== undefined && normalizeServerName(value) === wanted,
    );
}

function matchesCatalogId(
  catalogId: string,
): (entry: McpServerIndexEntry) => boolean {
  return (candidate) =>
    candidate.curatedKey === catalogId || candidate.id === catalogId;
}

export interface McpServerStatusLookupOptions {
  readonly index?: McpDeviceIndex;
  readonly signal?: AbortSignal;
}

async function lookupMcpServerStatus(
  matches: (entry: McpServerIndexEntry) => boolean,
  options: McpServerStatusLookupOptions,
): Promise<McpServerStatusEntry | null> {
  const { signal } = options;
  const [read, preferences] = await Promise.all([
    options.index ? options.index() : readMcpServerIndexFromDaemon({ signal }),
    readPreferencesFile(),
  ]);
  if (read.state === 'unusable') return null;
  const entry = read.index.servers.find(matches);
  if (!entry) return null;
  const server = await readServer(entry.id, signal);
  if (!server) return missingServerStatus(entry);
  return buildStatus(
    entry,
    server,
    preferences.mcpHttpAuthDefaultHandler ?? DEFAULT_MCP_HTTP_AUTH_HANDLER,
  );
}

export async function getMcpServerStatusByName(
  name: string,
  options: McpServerStatusLookupOptions = {},
): Promise<McpServerStatusEntry | null> {
  const matches = matchesServerName(name);
  return matches ? lookupMcpServerStatus(matches, options) : null;
}

export async function getMcpServerStatusByCatalogId(
  catalogId: string,
  options: McpServerStatusLookupOptions = {},
): Promise<McpServerStatusEntry | null> {
  return lookupMcpServerStatus(matchesCatalogId(catalogId), options);
}

export interface McpServerStatusLookups {
  byCatalogId(catalogId: string): Promise<McpServerStatusEntry | null>;
  byName(name: string): Promise<McpServerStatusEntry | null>;
}

export function mcpServerStatusLookups(
  signal?: AbortSignal,
): McpServerStatusLookups {
  const options: McpServerStatusLookupOptions = {
    index: deviceIndexOnce(signal ? { signal } : undefined),
    ...(signal ? { signal } : {}),
  };
  return {
    byCatalogId: (catalogId) =>
      getMcpServerStatusByCatalogId(catalogId, options),
    byName: (name) => getMcpServerStatusByName(name, options),
  };
}

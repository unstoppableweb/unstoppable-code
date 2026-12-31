import { useCallback, useEffect, useRef, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  DetectedMcpServerInfo,
  McpHttpAuthHandler,
  McpServerIndexEntry,
  McpServerRef,
  McpServerStatusEntry,
} from '@canopy/execution-engine/types/mcp-servers';
import { DEFAULT_MCP_HTTP_AUTH_HANDLER } from '@canopy/desktop-shared/types';
import type { McpTestTarget } from '@canopy/ui-app/capability';
import type { UnifiedPluginEntry } from '@canopy/ui-shared/lib';
import { MCP_MANAGEMENT_REASONS } from '@canopy/ui-shared/lib/mcp-card-display';
import { mcpHasMultipleTargets } from '@canopy/ui-shared/lib/mcp-row-health';

function mcpServerCandidates(
  servers: readonly McpServerIndexEntry[],
): McpServerIndexEntry[] {
  return servers.flatMap((row) => [row, ...(row.deviceCopies ?? [])]);
}

export function mcpRowSelectionRefs(
  servers: readonly McpServerIndexEntry[],
): McpServerRef[] {
  const seen = new Set<string>();
  const refs: McpServerRef[] = [];
  for (const server of mcpServerCandidates(servers)) {
    for (const config of server.configs) {
      const key = `${server.id}\u0000${config.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ serverId: server.id, configId: config.id });
    }
  }
  return refs;
}

function mcpDeviceServerOf(
  servers: readonly McpServerIndexEntry[],
  serverId: string,
  configId: string | undefined,
): McpServerIndexEntry | undefined {
  for (const candidate of mcpServerCandidates(servers)) {
    if (candidate.id !== serverId || candidate.updatedAt === '') continue;
    const matchesConfig =
      configId === undefined
        ? candidate.configs.length <= 1
        : candidate.configs.some((config) => config.id === configId);
    if (matchesConfig) return candidate;
  }
  return undefined;
}

function mcpDeviceHttpHandler(
  server: McpServerIndexEntry,
  defaultHandler: McpHttpAuthHandler,
): McpHttpAuthHandler {
  return (
    server.authHandler ??
    (server.scope === 'account' ? 'account' : defaultHandler)
  );
}

function mcpDeviceRevision(
  server: McpServerIndexEntry,
  defaultHandler: McpHttpAuthHandler,
): string {
  return server.type === 'http'
    ? `${server.updatedAt}|${mcpDeviceHttpHandler(server, defaultHandler)}`
    : server.updatedAt;
}

interface McpDeviceTarget {
  readonly target: McpTestTarget;
  readonly server: McpServerIndexEntry;
}

function mcpDeviceTargetOf(
  entry: UnifiedPluginEntry,
  servers: readonly McpServerIndexEntry[],
  defaultHandler: McpHttpAuthHandler,
): McpDeviceTarget | null {
  if (mcpHasMultipleTargets(entry)) return null;
  const [only, ...others] = entry.integration?.connections ?? [];
  if (only) {
    if (others.length !== 0 || only.binding !== 'device') return null;
    const server = mcpDeviceServerOf(servers, only.serverId, only.configId);
    return server === undefined
      ? null
      : {
          target: {
            serverId: only.serverId,
            configId: only.configId,
            revision: mcpDeviceRevision(server, defaultHandler),
          },
          server,
        };
  }
  if (entry.ref.type !== 'local-mcp' || entry.placement !== 'desktop')
    return null;
  const { serverId } = entry.ref;
  const server = mcpDeviceServerOf(servers, serverId, entry.ref.configId);
  if (server === undefined) return null;
  const [onlyConfig, ...otherConfigs] = server.configs;
  return onlyConfig !== undefined && otherConfigs.length === 0
    ? {
        target: {
          serverId,
          configId: onlyConfig.id,
          revision: mcpDeviceRevision(server, defaultHandler),
        },
        server,
      }
    : null;
}

export function mcpDeviceTestTarget(
  entry: UnifiedPluginEntry,
  servers: readonly McpServerIndexEntry[],
  defaultHandler: McpHttpAuthHandler,
): McpTestTarget | null {
  const resolved = mcpDeviceTargetOf(entry, servers, defaultHandler);
  return resolved === null ? null : resolved.target;
}

export interface McpStatusSnapshot {
  readonly scope: number;
  readonly entries: McpServerStatusEntry[];
  readonly revisions: ReadonlySet<string>;
}

export function mcpServerRevisionKey(server: McpServerIndexEntry): string {
  return `${server.id}\u0000${server.updatedAt}`;
}

export function mcpServerRevisions(
  servers: readonly McpServerIndexEntry[],
): ReadonlySet<string> {
  return new Set(mcpServerCandidates(servers).map(mcpServerRevisionKey));
}

function mcpMatchedStatusHandler(
  snapshot: McpStatusSnapshot | null,
  scopeGeneration: number,
  server: McpServerIndexEntry,
): McpHttpAuthHandler | undefined {
  if (
    snapshot === null ||
    snapshot.scope !== scopeGeneration ||
    !snapshot.revisions.has(mcpServerRevisionKey(server))
  )
    return undefined;
  return snapshot.entries.find(
    (status) => status.serverId === server.id && status.transport === 'http',
  )?.handler;
}

function mcpRecordedHandler(
  server: McpServerIndexEntry,
): McpHttpAuthHandler | undefined {
  return server.scope === 'account' ? 'account' : server.authHandler;
}

export interface McpRowReadiness {
  readonly servers: readonly McpServerIndexEntry[];
  readonly authDefault: McpHttpAuthHandler | null;
  readonly scopeGeneration: number;
  readonly statusSnapshot: McpStatusSnapshot | null;
}

export interface McpRowConnectReadiness extends McpRowReadiness {
  readonly inventoryAppliedScope: number | null;
  readonly inventoryAppliedRevisions: ReadonlySet<string> | null;
  readonly inventoryServers: readonly DetectedMcpServerInfo[];
  readonly inventoryPending: boolean;
}

export type McpRowTestEligibility =
  | {
      readonly available: true;
      readonly target: McpTestTarget | undefined;
    }
  | { readonly available: false; readonly reason: string };

export type McpRowConnectEligibility =
  | { readonly available: true; readonly target: null }
  | {
      readonly available: true;
      readonly target: McpTestTarget;
      readonly detected: DetectedMcpServerInfo;
    }
  | { readonly available: false; readonly reason: string };

export const MCP_ROW_TEST_DISABLED_REASON =
  'Enable this server before testing its connection.';
export const MCP_ROW_CONNECT_NEEDS_CONFIG_REASON =
  'Add a configuration to log in.';

export function mcpRowTestEligibility(
  entry: UnifiedPluginEntry,
  readiness: McpRowReadiness,
): McpRowTestEligibility {
  const connection = entry.connection ?? entry.aggregateConnection;
  if (connection?.provider)
    return { available: false, reason: MCP_MANAGEMENT_REASONS.provider };
  if (connection?.disabled)
    return { available: false, reason: MCP_ROW_TEST_DISABLED_REASON };
  if (mcpHasMultipleTargets(entry))
    return { available: true, target: undefined };
  const resolved = mcpDeviceTargetOf(
    entry,
    readiness.servers,
    readiness.authDefault ?? DEFAULT_MCP_HTTP_AUTH_HANDLER,
  );
  if (resolved === null)
    return { available: false, reason: MCP_MANAGEMENT_REASONS.cloudTest };
  const { server, target } = resolved;
  if (server.type !== 'http') return { available: true, target };
  const recorded = mcpRecordedHandler(server);
  let handler = recorded;
  if (handler === undefined) {
    handler =
      readiness.authDefault === null
        ? undefined
        : mcpMatchedStatusHandler(
            readiness.statusSnapshot,
            readiness.scopeGeneration,
            server,
          );
    if (handler === undefined)
      return {
        available: false,
        reason: MCP_MANAGEMENT_REASONS.loadingSettings,
      };
  }
  if (handler === 'provider')
    return { available: false, reason: MCP_MANAGEMENT_REASONS.provider };
  if (handler === 'account' && server.configs.length === 0)
    return { available: false, reason: MCP_MANAGEMENT_REASONS.noConfig };
  return { available: true, target };
}

export function mcpRowConnectEligibility(
  entry: UnifiedPluginEntry,
  readiness: McpRowConnectReadiness,
  pairedWindow = false,
): McpRowConnectEligibility {
  const fallback = readiness.authDefault ?? DEFAULT_MCP_HTTP_AUTH_HANDLER;
  const resolved = mcpDeviceTargetOf(entry, readiness.servers, fallback);
  if (resolved === null) return { available: true, target: null };
  if (resolved.server.configs.length === 0)
    return {
      available: false,
      reason: MCP_ROW_CONNECT_NEEDS_CONFIG_REASON,
    };
  const loading: McpRowConnectEligibility = {
    available: false,
    reason: MCP_MANAGEMENT_REASONS.loadingSettings,
  };
  if (
    readiness.inventoryPending ||
    readiness.inventoryAppliedScope === null ||
    readiness.inventoryAppliedRevisions === null ||
    !readiness.inventoryAppliedRevisions.has(
      mcpServerRevisionKey(resolved.server),
    )
  )
    return loading;
  if (
    resolved.server.type === 'http' &&
    mcpRecordedHandler(resolved.server) === undefined &&
    (readiness.authDefault === null ||
      readiness.inventoryAppliedScope !== readiness.scopeGeneration ||
      mcpMatchedStatusHandler(
        readiness.statusSnapshot,
        readiness.scopeGeneration,
        resolved.server,
      ) === undefined)
  )
    return loading;
  const { target } = resolved;
  const detected = readiness.inventoryServers.find(
    (candidate) =>
      candidate.serverId === target.serverId &&
      candidate.configId === target.configId,
  );
  if (detected === undefined) return loading;
  if (pairedWindow && mcpKeyedRowConfigId(detected, target) !== undefined)
    return { available: false, reason: MCP_MANAGEMENT_REASONS.desktopOnly };
  return { available: true, target, detected };
}

export function mcpKeyedRowConfigId(
  server: DetectedMcpServerInfo,
  target: McpTestTarget,
): string | undefined {
  return server.curatedKey &&
    server.scope !== 'account' &&
    server.enabled &&
    server.type === 'http' &&
    server.httpAuthHandler === 'canopy'
    ? target.configId
    : undefined;
}

export function mcpInventoryLacksTarget(
  servers: readonly McpServerIndexEntry[],
  inventoryServers: readonly DetectedMcpServerInfo[],
): boolean {
  return mcpServerCandidates(servers).some(
    (candidate) =>
      candidate.updatedAt !== '' &&
      candidate.configs.some(
        (config) =>
          !inventoryServers.some(
            (detected) =>
              detected.serverId === candidate.id &&
              detected.configId === config.id,
          ),
      ),
  );
}

export function mcpRowConnectIsCurrent(
  clicked: McpRowReadiness,
  latest: () => McpRowReadiness,
  target: McpTestTarget,
): () => boolean {
  const revisionOf = (servers: readonly McpServerIndexEntry[]): string | null =>
    mcpDeviceServerRevision(servers, target.serverId, target.configId);
  const scope = clicked.scopeGeneration;
  const revision = revisionOf(clicked.servers);
  return (): boolean => {
    if (revision === null) return false;
    const now = latest();
    return (
      now.scopeGeneration === scope && revisionOf(now.servers) === revision
    );
  };
}

export interface McpRowConnectRun {
  readonly entry: UnifiedPluginEntry;
  readonly target: McpTestTarget;
  readonly detected: DetectedMcpServerInfo;
  readonly connect: (
    server: DetectedMcpServerInfo,
    options: { readonly signInRequired: boolean },
  ) => Promise<boolean>;
  readonly runTest: (target: McpTestTarget) => Promise<void>;
  readonly refreshStatuses: () => Promise<void>;
  readonly clearError: () => void;
  readonly onProbeStarted: () => void;
  readonly isCurrent: () => boolean;
}

export async function runMcpRowConnect({
  entry,
  target,
  detected,
  connect,
  runTest,
  refreshStatuses,
  clearError,
  onProbeStarted,
  isCurrent,
}: McpRowConnectRun): Promise<'cancelled' | undefined> {
  clearError();
  const connection = entry.connection ?? entry.aggregateConnection;
  const signInRequired =
    connection?.status === 'auth_required' ||
    connection?.signIn === 'connect' ||
    connection?.signIn === 'reconnect';
  if (
    (detected.canConnect || signInRequired) &&
    !(await connect(detected, { signInRequired }))
  )
    return 'cancelled';
  if (!isCurrent()) return 'cancelled';
  onProbeStarted();
  try {
    await runTest(target);
  } catch (probeError) {
    try {
      await refreshStatuses();
    } catch (refreshError) {
      reportClientAppError(refreshError);
    }
    throw probeError;
  }
  await refreshStatuses();
  return undefined;
}

export function mcpRowTestRun(
  runTest: () => Promise<void>,
  refreshStatuses: () => Promise<void>,
): {
  readonly run: () => Promise<void>;
  readonly refresh: () => Promise<void>;
} {
  let probeFailed = false;
  return {
    run: async (): Promise<void> => {
      probeFailed = false;
      try {
        await runTest();
      } catch (error) {
        probeFailed = true;
        throw error;
      }
    },
    refresh: async (): Promise<void> => {
      try {
        await refreshStatuses();
      } catch (error) {
        if (probeFailed) reportClientAppError(error);
        throw error;
      }
    },
  };
}

export function mcpDeviceServerRevision(
  servers: readonly McpServerIndexEntry[],
  serverId: string | undefined,
  configId: string | undefined,
): string | null {
  if (serverId === undefined) return null;
  const saved = mcpDeviceServerOf(servers, serverId, configId);
  return saved === undefined ? null : mcpServerRevisionKey(saved);
}

export function mcpRevisionStillSaved(
  attempted: string | null,
  current: ReadonlySet<string>,
): boolean {
  return attempted !== null && current.has(attempted);
}

export function mcpDeviceEditTarget(
  entry: UnifiedPluginEntry,
  servers: readonly McpServerIndexEntry[],
  defaultHandler: McpHttpAuthHandler,
): McpTestTarget | null {
  const resolved = mcpDeviceTargetOf(entry, servers, defaultHandler);
  return resolved === null ? null : resolved.target;
}

export function mcpDeviceConnectTarget(
  entry: UnifiedPluginEntry,
  servers: readonly McpServerIndexEntry[],
  defaultHandler: McpHttpAuthHandler,
): McpTestTarget | null {
  const resolved = mcpDeviceTargetOf(entry, servers, defaultHandler);
  return resolved === null || resolved.server.configs.length === 0
    ? null
    : resolved.target;
}

export function createLatestSnapshotReader<T, S>(
  read: () => Promise<T>,
  apply: (snapshot: T, scope: S) => void,
  currentScope: () => S,
): () => Promise<void> {
  let started = 0;
  let appliedSeq = 0;
  return async (): Promise<void> => {
    started += 1;
    const seq = started;
    const scope = currentScope();
    const snapshot = await read();
    if (seq > appliedSeq && Object.is(scope, currentScope())) {
      appliedSeq = seq;
      apply(snapshot, scope);
    }
  };
}

const NO_STATUSES: McpServerStatusEntry[] = [];

export function useMcpScopeGeneration(
  authDefault: McpHttpAuthHandler | null,
): number {
  const [scope, setScope] = useState({ authDefault, generation: 0 });
  if (scope.authDefault === authDefault) return scope.generation;
  const next = { authDefault, generation: scope.generation + 1 };
  setScope(next);
  return next.generation;
}

export function useMcpStatusSnapshot(
  listStatus: () => Promise<McpServerStatusEntry[]>,
  servers: readonly McpServerIndexEntry[],
  scopeGeneration: number,
): {
  readonly statuses: McpServerStatusEntry[];
  readonly snapshot: McpStatusSnapshot | null;
  readonly refresh: () => Promise<void>;
} {
  const [snapshot, setSnapshot] = useState<McpStatusSnapshot | null>(null);
  const scopeRef = useRef(scopeGeneration);
  const serversRef = useRef(servers);
  serversRef.current = servers;
  const [read] = useState(() =>
    createLatestSnapshotReader(
      async (): Promise<{
        readonly entries: McpServerStatusEntry[];
        readonly revisions: ReadonlySet<string>;
      }> => {
        const revisions = mcpServerRevisions(serversRef.current);
        return { entries: await listStatus(), revisions };
      },
      ({ entries, revisions }, scope: number) =>
        setSnapshot({ scope, entries, revisions }),
      () => scopeRef.current,
    ),
  );
  useEffect(() => {
    scopeRef.current = scopeGeneration;
    void (async (): Promise<void> => {
      try {
        await read();
      } catch (error) {
        reportClientAppError(error);
      }
    })();
  }, [scopeGeneration, read, servers]);
  const refresh = useCallback((): Promise<void> => read(), [read]);
  return {
    statuses:
      snapshot !== null && snapshot.scope === scopeGeneration
        ? snapshot.entries
        : NO_STATUSES,
    snapshot,
    refresh,
  };
}

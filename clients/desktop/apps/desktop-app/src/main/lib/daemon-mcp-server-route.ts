import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { DAEMON_LEASE_REQUIRED_MESSAGE } from '@canopy/core-runtime/runtime/errors';
import {
  CATALOG_GRANTS,
  CatalogMcpServerSaveParamsSchema,
  McpServerDataViewSchema,
  McpServerDetectedSelectionsSchema,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CatalogMcpServerDetectedListResult,
  type CatalogMcpServerDetectedSelections,
  type CatalogMcpServerFileView,
  type CatalogMcpServerHealthCheckResult,
  type CatalogMcpServerIndexListResult,
  type CatalogMcpServerSaveParams,
  type CatalogMcpServerStatusEntry,
  type CatalogMcpServerTestConnectionResult,
  type CatalogMcpServerToolsCacheEntry,
} from '@canopy/protocol/canopy-core';
import type {
  McpServerFileView,
  McpServerHealthCheckResult,
  McpServerIndexEntry,
  McpServerStatusEntry,
  McpServerTestConnectionResult,
  McpServerToolsCacheEntry,
  McpServersIndexFile,
  ListDetectedMcpServersResponse,
} from '@canopy/execution-engine/types/mcp-servers';
import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { McpOrdinaryRemovalError } from '../mcp/config-removal-service';
import {
  McpConfigNotFoundError,
  McpCuratedTransitionError,
} from '../mcp/config-repository-format';
import {
  daemonOutageError,
  daemonUnconfirmedWriteError,
} from './daemon-mcp-curated-route';
import { StoredSecretError } from './stored-secrets';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir } from './paths';
import { getSecureStorageFailure } from './secure-storage-policy';

/**
 * Electron main's MCP server lifecycle operations on the daemon (CAN-3166
 * S11a). Device-local registry reads, status list, tools cache reads, and
 * standalone detected-server listing route to the daemon on macOS, Linux, and
 * Windows. Writes (`save`, `delete`) require `core.catalog.write`
 * (`DAEMON_MCP_SERVER_WRITE_CALLER_GRANTS`, granted only to the launching
 * desktop's proven peer) and also route on all three; an attached desktop that
 * is not the proven peer is not offered them and stays in process before the
 * send. Probes (`health.check`, `connection.test`) also route on all three:
 * the daemon reads the user's PATH (on Windows the Machine then User registry
 * PATH, CAN-5920 q-27) and spawns servers with the allowlisted child env and a
 * pinned PATHEXT (CAN-9911). For this computer's own windows (`windowCall`,
 * CAN-9913 7.11ap) a latched or unreachable daemon, or a read's reply lost
 * after the send, refuses as the background service's outage with nothing run
 * in process; an unconfirmed save, delete or probe refuses refresh-first. Remote Control and other unflagged callers keep the in-process
 * fallback for those. A save, delete or probe whose reply is lost after the
 * send, or whose lease expires while it runs, is never replayed in process.
 * For every caller, a data root spelled differently, a lease refused at
 * admission, an older daemon without the operation or a declined call runs in
 * process. Account/OAuth/proxy/harness-install
 * paths (S12) stay in Electron main.
 */

/** Which hosts route MCP server read operations to the daemon. */
export const DAEMON_MCP_SERVER_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * Which hosts route MCP server write operations (`save`, `delete`) to the
 * daemon. CAN-9911: Windows main is the spawned daemon's proven peer (CAN-5771
 * D19), which the daemon grants `DAEMON_MCP_SERVER_WRITE_CALLER_GRANTS`.
 */
export const DAEMON_MCP_SERVER_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * Which hosts route MCP server health-check and connection-test probes to the
 * daemon. CAN-9911: on Windows the daemon looks commands up on the user's
 * registry PATH with the pinned `.COM;.EXE;.BAT;.CMD` (CAN-5920 q-27), and
 * spawns with `shell: false` as main does, so a `.cmd` launch fails or
 * succeeds the same way on both sides.
 */
export const DAEMON_MCP_SERVER_PROBE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

type McpServerPlatforms = Readonly<Record<PlatformOperatingSystem, boolean>>;

function routes(platforms: McpServerPlatforms): boolean {
  const platform = hostPlatform();
  return platform !== null && platforms[platform] === true;
}

function isPlatformSelected(platforms: McpServerPlatforms): boolean {
  return routes(platforms) && !getElectronDaemonHealth().isLatched();
}

export type McpServerFallbackCode =
  | 'data_root_mismatch'
  | 'daemon_unreachable'
  | 'daemon_declined';

function noteFallback(
  operation: string,
  code: McpServerFallbackCode,
  reason: string,
): void {
  logMainProcessWarn('MCP server operation ran in process', {
    operation,
    code,
    reason,
  });
}

/**
 * A daemon outage refused for a window (CAN-9913 7.11ap): code-free and
 * classified, so IPC presents the service's outage, never a defect. Nothing
 * changed: refused before the send, or a read.
 */
const outage = daemonOutageError;

/**
 * A window save, delete or probe whose session dropped after the send and
 * that reconciliation could not confirm (CAN-9913 7.11ap): it may have been
 * applied, so the same code-free unavailable (retry never) presents
 * refresh-first copy, never "try again".
 */
const unconfirmedWrite = daemonUnconfirmedWriteError;

const owner = new AbortController();
const IN_PROCESS = Symbol('in process');

type McpServerRouteGrant = CanopyCallerDescriptor['grants'][number];

async function acquireSession(
  operation: string,
  grants: readonly McpServerRouteGrant[],
): Promise<ElectronDaemonClient | typeof IN_PROCESS> {
  getElectronDaemonHealth().setConsumerEnabled('mcp_servers', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (context.canonicalDataRoot !== getDataDir()) {
    noteFallback(operation, 'data_root_mismatch', 'another data root spelling');
    return IN_PROCESS;
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:mcp-servers',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  if (!session.manifest.has('operations', operation)) {
    noteFallback(operation, 'daemon_declined', 'operation_not_advertised');
    return IN_PROCESS;
  }
  return session;
}

function payloadOf(error: unknown): CanopyErrorPayload | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

/**
 * Refusals that prove the daemon never ran the call: no lease at admission,
 * an older daemon (capability_unavailable), or a missing grant
 * (permission_denied). A lease that expires after admission ("The client lease
 * expired.") may follow a probe or write that already ran, so it is thrown as
 * is and never replayed in process (CAN-9911).
 */
function declinedFallbackReason(error: unknown): string | null {
  const payload = payloadOf(error);
  if (!payload) return null;
  if (payload.kind === 'capability_unavailable') return payload.kind;
  if (payload.kind === 'permission_denied') return payload.kind;
  // Only the pre-admission refusal (a not_found) carries this message.
  if (payload.message === DAEMON_LEASE_REQUIRED_MESSAGE) {
    return 'lease_not_found';
  }
  return null;
}

function translateDomainError(operation: string, error: unknown): unknown {
  const payload = payloadOf(error);
  if (!payload) return error;
  if (payload.code === 'core.catalog.mcpServer.storedSecretUnknown') {
    return new StoredSecretError('stored_secret_unknown', payload.message);
  }
  if (
    payload.code === 'core.catalog.mcpServer.storedSecretDestinationChanged'
  ) {
    return new StoredSecretError(
      'stored_secret_destination_changed',
      payload.message,
    );
  }
  if (payload.code === 'core.catalog.mcpServer.curatedTransitionRefused') {
    return new McpCuratedTransitionError();
  }
  if (payload.code === 'core.catalog.mcpServer.notFound') {
    return new McpConfigNotFoundError('server');
  }
  if (payload.code === 'core.catalog.mcpServer.configNotFound') {
    return new McpConfigNotFoundError('config');
  }
  if (payload.code === 'core.catalog.mcpServer.indexWriteFailed') {
    return new McpOrdinaryRemovalError(
      'indexUpdate',
      'unknown',
      'publication_failed',
    );
  }
  if (
    operation === 'core.catalog.mcpServer.delete' &&
    payload.kind === 'failed_precondition'
  ) {
    return new McpOrdinaryRemovalError(
      'preflight',
      'none',
      'preflight_refused',
    );
  }
  return new Error(payload.message);
}

/**
 * Pure eligibility predicate for routing health/connection probes to the core
 * daemon. Account-managed servers and ANY configuration with a stored local
 * OAuth credential (even under `provider` or `authToken`) stay on Electron so
 * OAuth credentials never leave main and `tools-cache.json` fingerprints
 * always carry the matching `oauthRevision`.
 */
export function isMcpServerDaemonProbeEligible(input: {
  readonly type: 'command' | 'http';
  readonly handler: 'canopy' | 'provider' | 'account' | undefined;
  readonly hasConfig: boolean;
  readonly oauthRevision: string | undefined;
}): boolean {
  if (input.hasConfig && input.oauthRevision !== 'missing') return false;
  if (input.type === 'command') return true;
  if (input.handler === 'account') return false;
  return true;
}

interface RunOnDaemonOptions<T> {
  /**
   * Wraps ONLY the daemon RPC call (never `inProcess`) so daemon disk
   * mutations serialize with Electron's retained `configRepository` queues
   * without reentrancy deadlocks on fallback.
   */
  readonly serializeDaemonCall?: (fn: () => Promise<T>) => Promise<T>;
  /**
   * Invoked when the daemon connection drops AFTER a mutation was sent.
   * Returning a defined value reconciles an already-persisted mutation without
   * replaying `inProcess`.
   */
  readonly reconcileAfterSendFailure?: () => Promise<T | undefined>;
  /**
   * This computer's own window: an outage refuses, nothing runs in process
   * (CAN-9913 7.11ap).
   */
  readonly windowCall?: boolean;
}

/** The IPC caller kind the window ops pass through (CAN-9913 7.11ap). */
export interface McpServerCallOptions {
  readonly windowCall?: boolean;
}

async function runOnDaemon<T>(
  operation: string,
  grants: readonly McpServerRouteGrant[],
  platforms: McpServerPlatforms,
  call: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  options?: RunOnDaemonOptions<T>,
): Promise<{ readonly value: T; readonly servedByDaemon: boolean }> {
  if (!isPlatformSelected(platforms)) {
    if (options?.windowCall && routes(platforms)) {
      // Latched: keep Try again tracked, then refuse.
      getElectronDaemonHealth().setConsumerEnabled('mcp_servers', true);
      throw outage();
    }
    return { value: await inProcess(), servedByDaemon: false };
  }
  let session: ElectronDaemonClient | typeof IN_PROCESS;
  try {
    session = await acquireSession(operation, grants);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('mcp_servers', reason);
      noteFallback(operation, 'daemon_unreachable', reason);
      if (options?.windowCall) throw outage();
      return { value: await inProcess(), servedByDaemon: false };
    }
    throw error;
  }
  if (session === IN_PROCESS) {
    return { value: await inProcess(), servedByDaemon: false };
  }
  try {
    const runCall = (): Promise<T> => call(session);
    const value = options?.serializeDaemonCall
      ? await options.serializeDaemonCall(runCall)
      : await runCall();
    return { value, servedByDaemon: true };
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    const reason = daemonUnreachableReason(wrapped);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('mcp_servers', reason);
      noteFallback(operation, 'daemon_unreachable', reason);
      if (options?.reconcileAfterSendFailure) {
        const reconciled = await options.reconcileAfterSendFailure();
        if (reconciled !== undefined) {
          return { value: reconciled, servedByDaemon: true };
        }
      }
      if (options?.windowCall) {
        throw grants === WRITE_GRANTS ? unconfirmedWrite() : outage();
      }
      // An operation that needs the write grant (save, delete, and the
      // probes, which start servers and write tools-cache.json) may still be
      // running in the daemon after a post-send `daemon_unreachable` /
      // `connection_lost` failure, so it is never replayed in process: unless
      // `reconcileAfterSendFailure` confirms it, throw a retryable error so a
      // late daemon write cannot clobber a replayed save and a probe never
      // runs twice (CAN-9911).
      if (grants === WRITE_GRANTS) {
        throw new Error(
          `Core daemon connection dropped before confirming ${operation}; reload and retry.`,
        );
      }
      return { value: await inProcess(), servedByDaemon: false };
    }
    const declined = declinedFallbackReason(wrapped);
    if (declined !== null) {
      noteFallback(operation, 'daemon_declined', declined);
      return { value: await inProcess(), servedByDaemon: false };
    }
    throw translateDomainError(operation, wrapped);
  }
}

const READ_GRANTS = [CATALOG_GRANTS.read] as const;
const WRITE_GRANTS = [CATALOG_GRANTS.read, CATALOG_GRANTS.write] as const;

export type DesktopMcpServerStatusConfig =
  McpServerStatusEntry['configs'][number] & {
    readonly secureStorageFailure?: SecureStorageFailure;
  };

// LIST_STATUS forwards the 'ipc' projection to the renderer. Reserve 'main'
// for a future main-process consumer of the v1 secureStorageFailure extension.
// No production caller needs that metadata yet.
export function projectDesktopMcpServerStatusConfig(
  config: CatalogMcpServerStatusEntry['configs'][number],
  target: 'main' | 'ipc',
): DesktopMcpServerStatusConfig {
  const secureStorageFailure =
    target === 'main' ? getSecureStorageFailure(config) : null;
  return {
    configId: config.configId,
    authStatus: config.authStatus,
    ...(config.canRefresh !== undefined
      ? { canRefresh: config.canRefresh }
      : {}),
    ...(config.expiresAt !== undefined ? { expiresAt: config.expiresAt } : {}),
    ...(config.authErrorRevision !== undefined
      ? { authErrorRevision: config.authErrorRevision }
      : {}),
    ...(config.lastError !== undefined ? { lastError: config.lastError } : {}),
    ...(secureStorageFailure ? { secureStorageFailure } : {}),
  };
}

export function listMcpServerStatusesInDaemon(
  inProcess: () => Promise<McpServerStatusEntry[]>,
  options?: McpServerCallOptions,
): Promise<{
  readonly value: McpServerStatusEntry[];
  readonly servedByDaemon: boolean;
}> {
  return runOnDaemon<McpServerStatusEntry[]>(
    'core.catalog.mcpServer.status.list',
    READ_GRANTS,
    DAEMON_MCP_SERVER_READ_PLATFORMS,
    async (session) => {
      const result = await session.query(
        'core.catalog.mcpServer.status.list',
        {},
      );
      return result.statuses.map(
        (entry: CatalogMcpServerStatusEntry): McpServerStatusEntry => ({
          serverId: entry.serverId,
          transport: entry.transport,
          connectionStatus: entry.connectionStatus,
          reachability: entry.reachability,
          ...(entry.handler !== undefined ? { handler: entry.handler } : {}),
          ...(entry.handlerSource !== undefined
            ? { handlerSource: entry.handlerSource }
            : {}),
          configs: entry.configs.map((config) =>
            projectDesktopMcpServerStatusConfig(config, 'ipc'),
          ),
          ...(entry.lastCheckedAt !== undefined
            ? { lastCheckedAt: entry.lastCheckedAt }
            : {}),
          ...(typeof entry['probeStartedAt'] === 'string'
            ? { probeStartedAt: entry['probeStartedAt'] }
            : {}),
        }),
      );
    },
    inProcess,
    options,
  );
}

export function loadMcpServerIndexInDaemon(
  inProcess: () => Promise<{
    readonly index: McpServersIndexFile;
    readonly backfilled: boolean;
  }>,
  options?: McpServerCallOptions & {
    readonly serializeDaemonCall?: (
      fn: () => Promise<{
        readonly index: McpServersIndexFile;
        readonly backfilled: boolean;
      }>,
    ) => Promise<{
      readonly index: McpServersIndexFile;
      readonly backfilled: boolean;
    }>;
  },
): Promise<{
  readonly value: {
    readonly index: McpServersIndexFile;
    readonly backfilled: boolean;
  };
  readonly servedByDaemon: boolean;
}> {
  return runOnDaemon(
    'core.catalog.mcpServer.index.list',
    READ_GRANTS,
    DAEMON_MCP_SERVER_READ_PLATFORMS,
    async (session) => {
      const result: CatalogMcpServerIndexListResult = await session.query(
        'core.catalog.mcpServer.index.list',
        {},
      );
      const servers: McpServerIndexEntry[] = result.servers.map((entry) => ({
        id: entry.id,
        name: entry.name,
        description: entry.description,
        type: entry.type,
        configs: entry.configs.map((c) => ({
          id: c.id,
          name: c.name,
          enabled: c.enabled,
        })),
        ...(entry.logoUrl !== undefined ? { logoUrl: entry.logoUrl } : {}),
        ...(entry.curatedKey !== undefined
          ? { curatedKey: entry.curatedKey }
          : {}),
        ...(entry.urlHost !== undefined ? { urlHost: entry.urlHost } : {}),
        ...(entry.urlScheme !== undefined
          ? { urlScheme: entry.urlScheme }
          : {}),
        ...(entry.scope !== undefined ? { scope: entry.scope } : {}),
        ...(entry.authHandler !== undefined
          ? { authHandler: entry.authHandler }
          : {}),
        ...(entry.accountConnectionId !== undefined
          ? { accountConnectionId: entry.accountConnectionId }
          : {}),
        ...(entry.createdAt !== undefined
          ? { createdAt: entry.createdAt }
          : {}),
        updatedAt: entry.updatedAt,
      }));
      return {
        index: { version: 1 as const, servers },
        backfilled: result.backfilled,
      };
    },
    inProcess,
    options,
  );
}

export function loadMcpServerInDaemon(
  serverId: string,
  inProcess: () => Promise<McpServerFileView>,
  options?: McpServerCallOptions,
): Promise<{
  readonly value: McpServerFileView;
  readonly servedByDaemon: boolean;
}> {
  return runOnDaemon<McpServerFileView>(
    'core.catalog.mcpServer.get',
    READ_GRANTS,
    DAEMON_MCP_SERVER_READ_PLATFORMS,
    async (session) => {
      const file: CatalogMcpServerFileView = await session.query(
        'core.catalog.mcpServer.get',
        { serverId },
      );
      return file;
    },
    inProcess,
    options,
  );
}

export function saveMcpServerInDaemon(
  params: unknown,
  inProcess: (assignedId?: string) => Promise<McpServerFileView>,
  options?: McpServerCallOptions & {
    readonly serializeDaemonCall?: (
      assignedId: string,
      fn: () => Promise<McpServerFileView>,
    ) => Promise<McpServerFileView>;
    readonly reconcileAfterSendFailure?: (
      assignedId: string,
    ) => Promise<McpServerFileView | undefined>;
  },
): Promise<{
  readonly value: McpServerFileView;
  readonly servedByDaemon: boolean;
}> {
  const parsed = CatalogMcpServerSaveParamsSchema.safeParse(params);
  if (!parsed.success) {
    // Before falling back, validate definition and configs against the daemon
    // read schema. A successful in-process save with fields that exceed the
    // daemon read schema (e.g. description > 16 384 chars) persists a record
    // the daemon cannot serve via get or index without a fallback for that error.
    const readCheck = McpServerDataViewSchema.safeParse({
      definition:
        typeof params === 'object' && params !== null && 'definition' in params
          ? params.definition
          : undefined,
      configs:
        typeof params === 'object' && params !== null && 'configs' in params
          ? params.configs
          : undefined,
    });
    if (!readCheck.success) {
      return Promise.reject(
        new Error(
          `MCP server save rejected: would create a record the daemon cannot serve (${readCheck.error.issues.map((i) => i.message).join('; ')})`,
        ),
      );
    }
    return inProcess().then((value) => ({ value, servedByDaemon: false }));
  }
  const assignedId = parsed.data.definition.id || randomUUID();
  const request: CatalogMcpServerSaveParams = parsed.data.definition.id
    ? parsed.data
    : {
        ...parsed.data,
        definition: { ...parsed.data.definition, id: assignedId },
      };
  const serializeDaemonCall = options?.serializeDaemonCall;
  const reconcileAfterSendFailure = options?.reconcileAfterSendFailure;
  return runOnDaemon<McpServerFileView>(
    'core.catalog.mcpServer.save',
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    async (session) => {
      const saved: CatalogMcpServerFileView = await session.instruction(
        'core.catalog.mcpServer.save',
        request,
      );
      return saved;
    },
    () => inProcess(assignedId),
    {
      windowCall: options?.windowCall === true,
      ...(serializeDaemonCall
        ? {
            serializeDaemonCall: (
              fn: () => Promise<McpServerFileView>,
            ): Promise<McpServerFileView> =>
              serializeDaemonCall(assignedId, fn),
          }
        : {}),
      ...(reconcileAfterSendFailure
        ? {
            reconcileAfterSendFailure: (): Promise<
              McpServerFileView | undefined
            > => reconcileAfterSendFailure(assignedId),
          }
        : {}),
    },
  );
}

export function deleteMcpServerInDaemon(
  serverId: string,
  inProcess: () => Promise<void>,
  options?: McpServerCallOptions & {
    readonly serializeDaemonCall?: (fn: () => Promise<void>) => Promise<void>;
  },
): Promise<{ readonly value: void; readonly servedByDaemon: boolean }> {
  return runOnDaemon<void>(
    'core.catalog.mcpServer.delete',
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    async (session) => {
      await session.instruction('core.catalog.mcpServer.delete', { serverId });
    },
    inProcess,
    options,
  );
}

export function checkMcpServerHealthInDaemon(
  serverId: string,
  configId: string | undefined,
  inProcess: () => Promise<McpServerHealthCheckResult>,
  options?: McpServerCallOptions,
): Promise<{
  readonly value: McpServerHealthCheckResult;
  readonly servedByDaemon: boolean;
}> {
  return runOnDaemon<McpServerHealthCheckResult>(
    'core.catalog.mcpServer.health.check',
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_PROBE_PLATFORMS,
    async (session) => {
      const result: CatalogMcpServerHealthCheckResult =
        await session.instruction('core.catalog.mcpServer.health.check', {
          serverId,
          ...(configId !== undefined ? { configId } : {}),
        });
      return {
        serverId: result.serverId,
        ...(result.configId !== undefined ? { configId: result.configId } : {}),
        status: result.status,
        ...(result.statusCode !== undefined
          ? { statusCode: result.statusCode }
          : {}),
        message: result.message,
        ...(result.responseTime !== undefined
          ? { responseTime: result.responseTime }
          : {}),
        checkedAt: result.checkedAt,
      };
    },
    inProcess,
    options,
  );
}

export function testMcpServerConnectionInDaemon(
  serverId: string,
  configId: string | undefined,
  inProcess: () => Promise<McpServerTestConnectionResult>,
  options?: McpServerCallOptions,
): Promise<{
  readonly value: McpServerTestConnectionResult;
  readonly servedByDaemon: boolean;
}> {
  return runOnDaemon<McpServerTestConnectionResult>(
    'core.catalog.mcpServer.connection.test',
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_PROBE_PLATFORMS,
    async (session) => {
      const result: CatalogMcpServerTestConnectionResult =
        await session.instruction('core.catalog.mcpServer.connection.test', {
          serverId,
          ...(configId !== undefined ? { configId } : {}),
        });
      return {
        serverId: result.serverId,
        ...(result.configId !== undefined ? { configId: result.configId } : {}),
        success: result.success,
        message: result.message,
        ...(result.error !== undefined ? { error: result.error } : {}),
        ...(result.endpointReachable !== undefined
          ? { endpointReachable: result.endpointReachable }
          : {}),
        ...(result.tools !== undefined ? { tools: result.tools } : {}),
        ...(result.responseTime !== undefined
          ? { responseTime: result.responseTime }
          : {}),
      };
    },
    inProcess,
    options,
  );
}

export function getMcpServerToolsInDaemon(
  serverId: string,
  configId: string | undefined,
  oauthRevision: string | undefined,
  inProcess: () => Promise<McpServerToolsCacheEntry | null>,
  options?: McpServerCallOptions,
): Promise<{
  readonly value: McpServerToolsCacheEntry | null;
  readonly servedByDaemon: boolean;
}> {
  return runOnDaemon<McpServerToolsCacheEntry | null>(
    'core.catalog.mcpServer.tools.get',
    READ_GRANTS,
    DAEMON_MCP_SERVER_READ_PLATFORMS,
    async (session) => {
      const result = await session.query('core.catalog.mcpServer.tools.get', {
        serverId,
        ...(configId !== undefined ? { configId } : {}),
        ...(oauthRevision !== undefined ? { oauthRevision } : {}),
      });
      const entry: CatalogMcpServerToolsCacheEntry | null = result.entry;
      if (!entry) return null;
      return {
        tools: [...entry.tools],
        discoveredAt: entry.discoveredAt,
        ...(entry.sourceFingerprint !== undefined
          ? { sourceFingerprint: entry.sourceFingerprint }
          : {}),
      };
    },
    inProcess,
    options,
  );
}

export function listDetectedMcpServersInDaemon(
  rawSelections: unknown,
  inProcess: () => Promise<ListDetectedMcpServersResponse>,
  options?: McpServerCallOptions,
): Promise<{
  readonly value: ListDetectedMcpServersResponse;
  readonly servedByDaemon: boolean;
}> {
  const parsed = McpServerDetectedSelectionsSchema.safeParse(rawSelections);
  if (!parsed.success) {
    return inProcess().then((value) => ({ value, servedByDaemon: false }));
  }
  const selections: CatalogMcpServerDetectedSelections = parsed.data;
  return runOnDaemon<ListDetectedMcpServersResponse>(
    'core.catalog.mcpServer.detected.list',
    READ_GRANTS,
    DAEMON_MCP_SERVER_READ_PLATFORMS,
    async (session) => {
      const result: CatalogMcpServerDetectedListResult = await session.query(
        'core.catalog.mcpServer.detected.list',
        { selections },
      );
      return {
        servers: result.servers,
        warnings: result.warnings,
      };
    },
    inProcess,
    options,
  );
}

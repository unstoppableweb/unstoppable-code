import { mkdir } from 'node:fs/promises';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import {
  createHostUserEnvironmentIo,
  createUserEnvironmentResolver,
  userEnvironmentMcpProbe,
  writeUserEnvironmentDiagnostic,
} from '@canopy/core-platform/user-environment';
import { withW5ProcessFileLocks } from '@canopy/core-platform/w5-process-file-lock';
import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import {
  createCoreMcpServerHandlers,
  McpServerDiskRepository,
  McpServerProbeService,
  SAFE_MCP_SERVER_ID_RE,
  type FindMcpAccountConnection,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import type { McpServerData } from '@canopy/protocol/mcp-servers';
import {
  CATALOG_GRANTS,
  CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';

/**
 * Grants required by MCP server write and probe operations (CAN-3166 S11a).
 * Granted on the daemon only to the launching desktop's proven peer, never to
 * renderer windows or untrusted peers.
 */
export const DAEMON_MCP_SERVER_WRITE_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CATALOG_GRANTS.write];

/** All S11a MCP server operations, bound to an active client lease. */
export const DAEMON_MCP_SERVER_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS),
];

function daemonProcessFileLock(
  dataRoot: string,
): <T>(paths: readonly string[], work: () => Promise<T>) => Promise<T> {
  return async (paths, work) => {
    await mkdir(dataRoot, { recursive: true });
    return withW5ProcessFileLocks(paths, { dataRoot, timeoutMs: 15_000 }, work);
  };
}

/** The daemon's one MCP server store for a data root (CAN-3166 S11a). */
export function createDaemonMcpServerRepository(
  dataRoot: string,
): McpServerDiskRepository {
  return new McpServerDiskRepository(dataRoot, {
    withProcessFileLock: daemonProcessFileLock(dataRoot),
    rename: renameWithRetry,
  });
}

/**
 * A device server as the daemon stores it, secret values included, read
 * strictly inside its server lease, for copying it to the cloud account
 * (CAN-10237). Null when it is not stored; a malformed file, another
 * server's identity or duplicate configuration ids throw, as main's reader
 * did. Never answered to any caller.
 */
export function readDaemonMcpServerForCopy(
  repository: McpServerDiskRepository,
): (serverId: string) => Promise<McpServerData | null> {
  return async (serverId) => {
    // Not an id the store can hold, as main's reader answered (CAN-6176).
    if (!SAFE_MCP_SERVER_ID_RE.test(serverId)) return null;
    return repository.withServerMutation(
      serverId,
      async () =>
        (await repository.readServerForMutation(serverId))?.server ?? null,
    );
  };
}

export function createDaemonMcpServersModule(options: {
  dataRoot: string;
  findAccountConnection?: FindMcpAccountConnection;
  /** Shared with the account copy's reader, so both use one server lease. */
  repository?: McpServerDiskRepository;
}): RuntimeModule {
  const withProcessFileLock = daemonProcessFileLock(options.dataRoot);
  const repository =
    options.repository ?? createDaemonMcpServerRepository(options.dataRoot);
  const os = hostPlatformOperatingSystem();
  // CAN-9905 (CAN-5920 q-27): the daemon's own PATH is system-only, so
  // probes miss Homebrew/nvm/asdf npx, node and uvx. This module owns the
  // daemon's user-environment resolver: it captures the user's PATH lazily,
  // on the first probe, and only probe spawns use it. The daemon's process
  // env is read, never written, and is no longer spread into MCP servers.
  const daemonEnv = Object.freeze({ ...process.env });
  const userEnvironment = userEnvironmentMcpProbe({
    os,
    daemonEnv,
    environment: createUserEnvironmentResolver({
      os,
      daemonEnv,
      io: createHostUserEnvironmentIo({
        diagnostic: writeUserEnvironmentDiagnostic,
      }),
    }),
  });
  const probe = new McpServerProbeService(repository, {
    platform: os,
    withProcessFileLock,
    userEnvironment,
    ...(options.findAccountConnection
      ? { findAccountConnection: options.findAccountConnection }
      : {}),
  });
  const handlers = createCoreMcpServerHandlers({
    listStatuses: () => probe.listStatuses(),
    loadIndex: () => repository.loadIndexWithUrlBackfill(),
    loadServer: (serverId) => repository.loadServerView(serverId),
    saveServer: (params, signal) => repository.saveServer(params, signal),
    deleteServer: async (serverId, signal) => {
      await repository.deleteServer(serverId, signal);
      probe.clearHealthForServer(serverId);
    },
    checkHealth: (serverId, configId, signal) =>
      probe.checkHealth(serverId, configId, signal),
    testConnection: (serverId, configId, signal) =>
      probe.testConnection(serverId, configId, signal),
    getTools: (serverId, configId, oauthRevision, signal) =>
      probe.getTools(serverId, configId, oauthRevision, signal),
    listDetected: (selections) => probe.listDetected(selections),
  });

  return defineRuntimeModule({
    name: 'core.catalog.mcpServer',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: handlers.queries,
      instructions: handlers.instructions,
      streams: {},
    },
  });
}

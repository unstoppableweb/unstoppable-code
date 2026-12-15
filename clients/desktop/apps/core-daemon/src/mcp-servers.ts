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
  type FindMcpAccountConnection,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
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

export function createDaemonMcpServersModule(options: {
  dataRoot: string;
  findAccountConnection?: FindMcpAccountConnection;
}): RuntimeModule {
  const withProcessFileLock = async <T>(
    paths: readonly string[],
    work: () => Promise<T>,
  ): Promise<T> => {
    await mkdir(options.dataRoot, { recursive: true });
    return withW5ProcessFileLocks(
      paths,
      { dataRoot: options.dataRoot, timeoutMs: 15_000 },
      work,
    );
  };
  const repository = new McpServerDiskRepository(options.dataRoot, {
    withProcessFileLock,
    rename: renameWithRetry,
  });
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

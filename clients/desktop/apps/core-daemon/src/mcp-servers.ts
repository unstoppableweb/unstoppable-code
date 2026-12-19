import { mkdir } from 'node:fs/promises';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import {
  createHostUserEnvironmentIo,
  createUserEnvironmentResolver,
  userEnvironmentMcpProbe,
  writeUserEnvironmentDiagnostic,
  type UserEnvironmentPort,
} from '@canopy/core-platform/user-environment';
import { withW5ProcessFileLocks } from '@canopy/core-platform/w5-process-file-lock';
import {
  defineRuntimeModule,
  type PlatformSecureFileServices,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { CoreMcpCuratedCatalogService } from '@canopy/core-runtime/node/catalog/mcp-curated-catalog';
import { createMcpRemovalEvidenceDiskHost } from '@canopy/core-runtime/node/catalog/mcp-removal-evidence-disk';
import {
  createCoreMcpServerHandlers,
  McpConfigStateError,
  McpRemovalRefusedError,
  McpServerDiskRepository,
  McpServerUnlinkError,
  McpServerProbeService,
  SAFE_MCP_SERVER_ID_RE,
  type FindMcpAccountConnection,
  type McpDeleteScopeGate,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import type {
  DaemonWorkspaceContextHeld,
  DaemonWorkspaceContextStore,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import type { McpServerData } from '@canopy/protocol/mcp-servers';
import {
  CATALOG_GRANTS,
  CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS,
  type CanopyCallerDescriptor,
  type CatalogMcpServerDeleteScopeFence,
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

function daemonWarn(message: string, error: unknown): void {
  process.stderr.write(
    `${JSON.stringify({ level: 'warn', message, error: String(error) })}\n`,
  );
}

/**
 * Logs a delete or plan failure that is not a refusal (CAN-10242): its reply
 * carries a fixed message, so the filesystem error is kept only here.
 */
function logDeleteFailure(message: string): (error: unknown) => never {
  return (error: unknown): never => {
    if (
      !(error instanceof McpRemovalRefusedError) &&
      !(error instanceof McpConfigStateError)
    )
      daemonWarn(
        message,
        error instanceof McpServerUnlinkError ? error.cause : error,
      );
    throw error;
  };
}

/**
 * The daemon's one MCP server store for a data root (CAN-3166 S11a). Its
 * locked repository also serves forced removal (CAN-10223), so removal, save
 * and delete serialize on one instance and one W5 lock.
 */
export function createDaemonMcpServerRepository(
  dataRoot: string,
  options?: {
    /** Private-folder checks for the removal evidence; without it, removal refuses. */
    secureFiles?: PlatformSecureFileServices;
    /**
     * The curated catalog a legacy curated server's provider-auth
     * requirement is read from, refreshed when stale, as main's writer read
     * it (CAN-10242). Without it, only the cached copy is read.
     */
    curatedCatalog?: Pick<CoreMcpCuratedCatalogService, 'list'>;
  },
): McpServerDiskRepository {
  const secureFiles = options?.secureFiles;
  const curatedCatalog = options?.curatedCatalog;
  const repository: McpServerDiskRepository = new McpServerDiskRepository(
    dataRoot,
    {
      withProcessFileLock: daemonProcessFileLock(dataRoot),
      rename: renameWithRetry,
      warn: daemonWarn,
      ...(curatedCatalog && {
        listCuratedCatalog: () => curatedCatalog.list(),
      }),
      ...(secureFiles && {
        removalEvidence: createMcpRemovalEvidenceDiskHost({
          dataRoot,
          serverPath: (serverId) => repository.serverPath(serverId),
          secureFiles,
          rename: renameWithRetry,
        }),
      }),
    },
  );
  return repository;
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

/**
 * Whether a workspace context still holds the scope a delete was admitted
 * under (CAN-10242): the same context instance, account, account epoch and
 * context revision, and the requested scope still current (a membership, or
 * scoping still off).
 */
function fenceHolds(
  current: DaemonWorkspaceContextHeld,
  fence: CatalogMcpServerDeleteScopeFence,
): boolean {
  const { snapshot } = current;
  if (
    current.instanceId !== fence.instanceId ||
    current.accountId !== fence.accountId ||
    snapshot.accountEpoch !== fence.accountEpoch ||
    snapshot.revision !== fence.revision
  )
    return false;
  const requested = fence.context;
  if (requested === null) return !current.organizationProjectsAvailable;
  return (
    current.organizationProjectsAvailable &&
    (requested.kind === 'personal' ||
      snapshot.organizations.some(
        (organization) => organization.id === requested.organizationId,
      ))
  );
}

/**
 * A delete's scope gate over this core's workspace context (CAN-10242): the
 * fence check and the writes run in one turn of the context's queue, so no
 * sync or switch lands between them. Main is the context's only writer and
 * syncs every account or workspace change here. No store holds no scope.
 */
function workspaceScopeGate(
  store: Pick<DaemonWorkspaceContextStore, 'hold'> | undefined,
  fence: CatalogMcpServerDeleteScopeFence,
): McpDeleteScopeGate {
  return (commit) => {
    if (!store)
      return Promise.reject(new McpRemovalRefusedError('scope_changed'));
    return store.hold((current) => {
      if (!fenceHolds(current, fence))
        throw new McpRemovalRefusedError('scope_changed');
      return commit();
    });
  };
}

export interface DaemonMcpServers {
  readonly module: RuntimeModule;
  /** The module's repository, shared with forced removal (CAN-10223). */
  readonly repository: McpServerDiskRepository;
  /** Drops a removed server's cached health and tools. */
  readonly clearHealthForServer: (serverId: string) => void;
}

/**
 * The daemon's one user-environment resolver (resolver.ts: one per daemon
 * process). It captures only the user's PATH and locale ([SEC] capture.ts),
 * lazily on first use; MCP probes and repository Git reads share it
 * (CAN-10348).
 */
export function createDaemonUserEnvironment(): UserEnvironmentPort {
  return createUserEnvironmentResolver({
    os: hostPlatformOperatingSystem(),
    daemonEnv: Object.freeze({ ...process.env }),
    io: createHostUserEnvironmentIo({
      // Only a fallback is worth a stderr line: a resolved capture is the
      // expected outcome of any daemon start, and a stop races it.
      diagnostic: (record) => {
        if (record.level !== 'info') writeUserEnvironmentDiagnostic(record);
      },
    }),
  });
}

export function createDaemonMcpServers(options: {
  dataRoot: string;
  findAccountConnection?: FindMcpAccountConnection;
  /** The daemon's shared resolver; absent, this module creates its own. */
  userEnvironment?: UserEnvironmentPort;
  /**
   * Shared with the account copy's reader and forced removal, so all use one
   * server lease and one disk lock.
   */
  repository?: McpServerDiskRepository;
  /** The scope a delete's `scopeFence` is checked against at its commit. */
  workspaceContext?: DaemonWorkspaceContextStore;
}): DaemonMcpServers {
  const withProcessFileLock = daemonProcessFileLock(options.dataRoot);
  const repository =
    options.repository ?? createDaemonMcpServerRepository(options.dataRoot);
  const os = hostPlatformOperatingSystem();
  // CAN-9905 (CAN-5920 q-27): the daemon's own PATH is system-only, so
  // probes miss Homebrew/nvm/asdf npx, node and uvx. Probe spawns use the
  // daemon's user-environment resolver, which captures the user's PATH
  // lazily. The daemon's process env is read, never written, and is no
  // longer spread into MCP servers.
  const daemonEnv = Object.freeze({ ...process.env });
  const userEnvironment = userEnvironmentMcpProbe({
    os,
    daemonEnv,
    environment: options.userEnvironment ?? createDaemonUserEnvironment(),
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
    deleteServer: async (serverId, signal, precondition, scopeFence) => {
      const workspaceContext = options.workspaceContext;
      await repository
        .deleteServer(
          serverId,
          signal,
          precondition,
          scopeFence && workspaceScopeGate(workspaceContext, scopeFence),
        )
        .catch(logDeleteFailure('MCP server delete failed'));
      probe.clearHealthForServer(serverId);
    },
    planDelete: (serverId, signal) =>
      repository
        .planDelete(serverId, signal)
        .catch(logDeleteFailure('MCP server delete plan failed')),
    setConfigEnabled: (serverId, configId, enabled, signal) =>
      repository.setConfigEnabled(serverId, configId, enabled, signal),
    checkHealth: (serverId, configId, signal) =>
      probe.checkHealth(serverId, configId, signal),
    testConnection: (serverId, configId, signal) =>
      probe.testConnection(serverId, configId, signal),
    getTools: (serverId, configId, oauthRevision, signal) =>
      probe.getTools(serverId, configId, oauthRevision, signal),
    listDetected: (selections) => probe.listDetected(selections),
  });

  const module = defineRuntimeModule({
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
    // Revision 2: `index.list` and `get` carry every stored value (CAN-10371);
    // `delete` takes a precondition and scope fence (CAN-10242).
    schemaRevisions: CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS,
    services: [
      {
        name: 'core.catalog.mcpServer.publicationRecovery',
        plane: 'core',
        required: false,
        // Awaited only while a journal exists; a failure keeps the journal
        // for the next disk turn and never fails startup.
        start: async (signal: AbortSignal): Promise<void> => {
          try {
            await repository.recoverPendingPublication(signal);
          } catch (error) {
            daemonWarn('MCP publication recovery failed at startup', error);
          }
        },
      },
    ],
  });
  return {
    module,
    repository,
    clearHealthForServer: (serverId) => probe.clearHealthForServer(serverId),
  };
}

export function createDaemonMcpServersModule(options: {
  dataRoot: string;
  findAccountConnection?: FindMcpAccountConnection;
  repository?: McpServerDiskRepository;
}): RuntimeModule {
  return createDaemonMcpServers(options).module;
}

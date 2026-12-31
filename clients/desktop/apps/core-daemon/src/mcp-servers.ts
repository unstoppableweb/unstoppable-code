import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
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
import type { McpServerSecretsStore } from '@canopy/core-runtime/node/vault';
import { createMcpRemovalEvidenceDiskHost } from '@canopy/core-runtime/node/catalog/mcp-removal-evidence-disk';
import { standaloneMcpTransportDigest } from '@canopy/core-runtime/node/catalog/mcp-transport-digest';
import {
  createCoreMcpServerHandlers,
  createMcpDeleteProjectOwnerCheck,
  McpConfigNotFoundError,
  McpConfigStateError,
  McpRemovalRefusedError,
  McpServerDiskRepository,
  McpServerUnlinkError,
  McpServerProbeService,
  SAFE_MCP_SERVER_ID_RE,
  type FindMcpAccountConnection,
  type McpAccountProbePort,
  type McpDeleteScopeGate,
  type McpDeleteWriteGuard,
  type McpServerProbeOAuthPort,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import type {
  McpOAuthDaemonCustody,
  McpOAuthDaemonEvent,
  McpOAuthDeviceVerifyOutcome,
} from '@canopy/core-runtime/node/mcp-oauth';
import type {
  DaemonWorkspaceContextHeld,
  DaemonWorkspaceContextStore,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  runInW5CommitQueue,
  type W5CommitLogHostPort,
} from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { McpServerData } from '@canopy/protocol/mcp-servers';
import { readPreferencesEnvelopeRecord } from '@canopy/protocol/preferences';
import {
  CATALOG_GRANTS,
  CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS,
  MCP_OAUTH_DECLARED_SERVER_ID_PATTERN,
  type CanopyCallerDescriptor,
  type CatalogMcpServerDeleteProjectOwner,
  type CatalogMcpServerDeleteScopeFence,
} from '@canopy/protocol/canopy-core';

export const DAEMON_MCP_SERVER_WRITE_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CATALOG_GRANTS.write];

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

function extractPendingUninstallServerIds(raw: string): Set<string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const preferences = readPreferencesEnvelopeRecord(parsed);
  if (preferences === null) return null;
  const serverIds = new Set<string>();
  if (Array.isArray(preferences.pendingInstalledItemUninstalls)) {
    for (const intent of preferences.pendingInstalledItemUninstalls) {
      if (
        isRecord(intent) &&
        isRecord(intent.target) &&
        intent.target.kind === 'mcp-server' &&
        typeof intent.target.serverId === 'string'
      ) {
        serverIds.add(intent.target.serverId);
      }
    }
  }
  return serverIds;
}

export function createDaemonPendingUninstallServerIdsReader(
  dataRoot: string,
): () => Promise<{
  readonly serverIds: ReadonlySet<string>;
  readonly incomplete: boolean;
}> {
  const readLastGoodHints = async (): Promise<{
    readonly serverIds: ReadonlySet<string>;
    readonly absent: boolean;
  }> => {
    try {
      const lastGoodRaw = await readFile(
        join(dataRoot, 'preferences.last-good.json'),
        'utf8',
      );
      return {
        serverIds: extractPendingUninstallServerIds(lastGoodRaw) ?? new Set(),
        absent: false,
      };
    } catch (error) {
      return {
        serverIds: new Set(),
        absent: errorCode(error) === 'ENOENT',
      };
    }
  };
  return async () => {
    let primaryAbsent = false;
    try {
      const raw = await readFile(join(dataRoot, 'preferences.json'), 'utf8');
      const serverIds = extractPendingUninstallServerIds(raw);
      if (serverIds !== null) {
        return { serverIds, incomplete: false };
      }
    } catch (error) {
      primaryAbsent = errorCode(error) === 'ENOENT';
    }
    const lastGood = await readLastGoodHints();
    if (primaryAbsent && lastGood.absent) {
      return { serverIds: lastGood.serverIds, incomplete: false };
    }
    return { serverIds: lastGood.serverIds, incomplete: true };
  };
}

export interface McpDeletedSignInClears {
  clear(serverId: string, configId: string): Promise<unknown>;
  clearServer(serverId: string): Promise<unknown>;
}

export function mcpOAuthDeletedSignInClears(
  custody: Pick<McpOAuthDaemonCustody, 'authority' | 'clearServer'>,
): McpDeletedSignInClears {
  return {
    clear: (serverId, configId) => custody.authority.clear(serverId, configId),
    clearServer: (serverId) => custody.clearServer(serverId),
  };
}

async function clearDeletedSignIns(
  signIns: McpDeletedSignInClears,
  serverId: string,
  configIds: readonly string[],
): Promise<void> {
  try {
    if (MCP_OAUTH_DECLARED_SERVER_ID_PATTERN.test(serverId)) {
      for (const configId of configIds) await signIns.clear(serverId, configId);
    } else {
      await signIns.clearServer(serverId);
    }
  } catch (error) {
    daemonWarn('MCP sign-in clear after a server delete failed', error);
  }
}

export function createDaemonMcpServerRepository(
  dataRoot: string,
  options?: {
    secureFiles?: PlatformSecureFileServices;
    curatedCatalog?: Pick<CoreMcpCuratedCatalogService, 'list'>;
    secrets?: McpServerSecretsStore;
    strip?: boolean;
  },
): McpServerDiskRepository {
  const secureFiles = options?.secureFiles;
  const curatedCatalog = options?.curatedCatalog;
  const secrets = options?.secrets;
  const repository: McpServerDiskRepository = new McpServerDiskRepository(
    dataRoot,
    {
      withProcessFileLock: daemonProcessFileLock(dataRoot),
      rename: renameWithRetry,
      warn: daemonWarn,
      ...(curatedCatalog && {
        listCuratedCatalog: () => curatedCatalog.list(),
      }),
      ...(secrets && { secrets }),
      ...(secrets &&
        options?.strip === true && {
          strip: true,
          pendingRemovalServerIds:
            createDaemonPendingUninstallServerIdsReader(dataRoot),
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

export function readDaemonMcpServerForCopy(
  repository: McpServerDiskRepository,
): (serverId: string) => Promise<McpServerData | null> {
  return async (serverId) => {
    if (!SAFE_MCP_SERVER_ID_RE.test(serverId)) return null;
    return repository.withServerMutation(
      serverId,
      async () =>
        (await repository.readServerWithSecrets(serverId))?.server ?? null,
    );
  };
}

export function fenceHolds(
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

function workspaceScopeGate(
  store: Pick<DaemonWorkspaceContextStore, 'hold'> | undefined,
  fence: CatalogMcpServerDeleteScopeFence,
  checkProjectOwner: (
    project: CatalogMcpServerDeleteProjectOwner,
  ) => Promise<void>,
  manifestCommits: W5CommitLogHostPort | undefined,
): McpDeleteScopeGate {
  return (commit) => {
    if (!store)
      return Promise.reject(new McpRemovalRefusedError('scope_changed'));
    return store.hold(async (current) => {
      if (!fenceHolds(current, fence))
        throw new McpRemovalRefusedError('scope_changed');
      const { project } = fence;
      if (!project) return commit();
      const checkThenWrite: McpDeleteWriteGuard = async (write) => {
        await checkProjectOwner(project);
        await write();
      };
      if (!manifestCommits) return commit(checkThenWrite);
      return commit((write) =>
        runInW5CommitQueue(manifestCommits, async () => {
          await manifestCommits.recoveryReport().catch(() => undefined);
          await checkThenWrite(write);
        }),
      );
    });
  };
}

export interface DaemonMcpServers {
  readonly module: RuntimeModule;
  readonly repository: McpServerDiskRepository;
  readonly clearHealthForServer: (serverId: string) => void;
  readonly noteSignInChange: (event: McpOAuthDaemonEvent) => void;
  readonly healthStatus: (serverId: string) => string | undefined;
  readonly verify: (
    serverId: string,
    configId: string,
    signal: AbortSignal,
    isCurrent: () => Promise<boolean>,
  ) => Promise<McpOAuthDeviceVerifyOutcome>;
}

export function createDaemonUserEnvironment(): UserEnvironmentPort {
  return createUserEnvironmentResolver({
    os: hostPlatformOperatingSystem(),
    daemonEnv: Object.freeze({ ...process.env }),
    io: createHostUserEnvironmentIo({
      diagnostic: (record) => {
        if (record.level !== 'info') writeUserEnvironmentDiagnostic(record);
      },
    }),
  });
}

export function createDaemonMcpServers(options: {
  dataRoot: string;
  findAccountConnection?: FindMcpAccountConnection;
  accountMcpProbe?: McpAccountProbePort;
  userEnvironment?: UserEnvironmentPort;
  repository?: McpServerDiskRepository;
  workspaceContext?: DaemonWorkspaceContextStore;
  manifestCommits?: W5CommitLogHostPort;
  oauth?: McpServerProbeOAuthPort;
  signIns?: McpDeletedSignInClears;
}): DaemonMcpServers {
  const withProcessFileLock = daemonProcessFileLock(options.dataRoot);
  const repository =
    options.repository ?? createDaemonMcpServerRepository(options.dataRoot);
  const os = hostPlatformOperatingSystem();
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
    ...(options.accountMcpProbe
      ? { accountMcpProbe: options.accountMcpProbe }
      : {}),
    ...(options.oauth && { oauth: options.oauth }),
  });
  const checkProjectOwner = createMcpDeleteProjectOwnerCheck(options.dataRoot);
  const handlers = createCoreMcpServerHandlers({
    listStatuses: () => probe.listStatuses(),
    listStatusesForAccount: (statusOptions) =>
      probe.listStatusesForAccount(statusOptions),
    recordReportedHealth: (report, expectedAccountId) =>
      probe.recordReportedHealth(report, expectedAccountId),
    loadIndex: () => repository.loadIndexWithUrlBackfill(),
    loadServer: (serverId) => repository.loadServerView(serverId),
    saveServer: (params, signal) => repository.saveServer(params, signal),
    deleteServer: async (serverId, signal, precondition, scopeFence) => {
      const workspaceContext = options.workspaceContext;
      const signIns = options.signIns;
      await repository
        .deleteServer(
          serverId,
          signal,
          precondition,
          scopeFence &&
            workspaceScopeGate(
              workspaceContext,
              scopeFence,
              checkProjectOwner,
              options.manifestCommits,
            ),
          signIns &&
            ((configIds): Promise<void> =>
              clearDeletedSignIns(signIns, serverId, configIds)),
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
    checkHealth: (serverId, configId, signal, expectedAccountId) =>
      probe.checkHealth(serverId, configId, signal, expectedAccountId),
    testConnection: (serverId, configId, signal, expectedAccountId) =>
      probe.testConnection(serverId, configId, signal, expectedAccountId),
    discoverAccountTools: (connectionId, expectedAccountId, signal) =>
      probe.discoverAccountTools(connectionId, expectedAccountId, signal),
    getTools: (serverId, configId, oauthRevision, signal) =>
      probe.getTools(serverId, configId, oauthRevision, signal),
    listDetected: (selections, signal) =>
      probe.listDetected(selections, signal),
    transportDigest: async (serverId, configId, collation) => {
      const read = await repository.readServerForTransportDigest(serverId);
      if (!read) throw new McpConfigNotFoundError('server');
      const { file, revision } = read;
      const config = file.server.configs.find((entry) => entry.id === configId);
      if (!config) throw new McpConfigNotFoundError('config');
      return {
        digest: standaloneMcpTransportDigest(
          serverId,
          configId,
          file.server.definition,
          config,
          collation,
        ),
        revision,
      };
    },
  });

  let secretsImport: Promise<void> = Promise.resolve();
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
    schemaRevisions: CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS,
    services: [
      {
        name: 'core.catalog.mcpServer.publicationRecovery',
        plane: 'core',
        required: false,
        start: async (signal: AbortSignal): Promise<void> => {
          try {
            await repository.recoverPendingPublication(signal);
          } catch (error) {
            daemonWarn('MCP publication recovery failed at startup', error);
          }
        },
      },
      {
        name: 'core.catalog.mcpServer.secretsImport',
        plane: 'core',
        required: false,
        start: (signal: AbortSignal): Promise<void> => {
          secretsImport = repository
            .importSecrets(signal)
            .catch((error: unknown) => {
              daemonWarn('MCP server secrets import failed', error);
            });
          return Promise.resolve();
        },
        stop: {
          3: async (): Promise<void> => {
            await secretsImport;
            await repository.backgroundStripSettled();
          },
        },
      },
    ],
  });
  return {
    module,
    repository,
    clearHealthForServer: (serverId) => probe.clearHealthForServer(serverId),
    noteSignInChange: (event) => probe.noteSignInChange(event),
    healthStatus: (serverId) => probe.healthStatus(serverId),
    verify: (serverId, configId, signal, isCurrent) =>
      probe.verifyConnection(serverId, configId, signal, isCurrent),
  };
}

export function createDaemonMcpServersModule(options: {
  dataRoot: string;
  findAccountConnection?: FindMcpAccountConnection;
  accountMcpProbe?: McpAccountProbePort;
  repository?: McpServerDiskRepository;
}): RuntimeModule {
  return createDaemonMcpServers(options).module;
}

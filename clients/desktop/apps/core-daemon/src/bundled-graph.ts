import { CANOPY_DAEMON_OWNER_PRINCIPAL_ID } from '@canopy/protocol/canopy-core';
import { createSessionSnapshotModule } from '@canopy/core-runtime/node/session-snapshot';
import { createCoreCompositionRefusalModule } from '@canopy/core-runtime/node/workspace/composition-refusal-module';
import { createCoreWorkspaceImportRefusalModule } from '@canopy/core-runtime/node/workspace/import-refusal-module';
import { canopyPermissionDeniedError } from '@canopy/core-runtime';
import type { AgentSessionEventHub } from '@canopy/core-runtime/node/agent/session-events';
import {
  WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_RESULT_BYTES,
  WORKER_FILESYSTEM_DOCUMENT_BYTES_QUERY_DEFINITIONS,
  WORKER_FILESYSTEM_PATH_PREVIEW_GRANT,
  WORKER_FILESYSTEM_PATH_PREVIEW_QUERY_DEFINITIONS,
  WORKER_GIT_FACT_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { createWorkerGitFactsHandlers } from '@canopy/core-runtime/node/git';
import { createCoreReviewReadModule } from '@canopy/core-runtime/node/review/daemon-review-reads';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  WORKER_GIT_REPOSITORY_CREATION_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  createWorkerGitRepositoryCreationHandlers,
  type WorkerGitRepositoryCreationHost,
  createWorkerGitWorktreeWriteHandlers,
} from '@canopy/core-runtime/node/git';
import {
  createDaemonFilesystemWatch,
  type DaemonBotWatchHomes,
  type DaemonFilesystemWatchOptions,
} from './filesystem-watch';
import { randomBytes } from 'node:crypto';
import {
  createRuntimeProfileGraph,
  daemonDispatchTagsForPrincipal,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
  dispatchTagPoolExcept,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type CanopyRuntimeIdentity,
  type RuntimeInstructionGuard,
  type RuntimeModule,
  type RuntimePrincipal,
  type RuntimeStreamGuard,
  type RuntimeWorkerQueryWrap,
  type RuntimeProfileGraph,
  type RuntimeService,
  type PlatformOperatingSystem,
  type PlatformTrashServices,
  type SupervisedLocalWorker,
  type SupervisedWorkerModule,
} from '@canopy/core-runtime';
import {
  FILESYSTEM_SEARCH_MAX_OWNER_WALKS,
  FILESYSTEM_SEARCH_REMOTE_DEVICE_MAX_WALKS,
  createFilesystemSearchEngine,
  createFilesystemDirectory,
  writeFilesystemFile,
  copyFilesystemEntry,
  deleteFilesystemEntry,
  moveFilesystemEntry,
  listFilesystemScopeDirectory,
  listFilesystemScopeRoots,
  createFilesystemPathPreviewReader,
  readFilesystemScopeDocumentBytes,
  readFilesystemScopeFile,
  resolveFilesystemScopeLink,
  searchFilesystemScope,
  type FilesystemScopeResolver,
  type FilesystemEntryDeleteIo,
  type FilesystemEntryTransferIo,
  type ReadOnlyDirectoryInputs,
} from '@canopy/core-runtime/node';
import {
  createWorkerGitBranchListHandlers,
  createWorkerGitBranchWriteHandlers,
  createWorkerGitCheckoutWriteHandlers,
  createWorkerGitRepoShadowHandlers,
  createCoreRepoShadowPinHandlers,
  type WorkerGitRepoShadowHost,
  createWorkerGitDiffHandlers,
  createWorkerGitExecutableHandlers,
  createWorkerGitRemoteHandlers,
  createWorkerGitSyncWriteHandlers,
  createWorkerGitCommitPushHandlers,
  createWorkerGitMergeHandlers,
  createWorkerGitWorktreeHealthHandlers,
  type RecordedWorkerGitHosts,
} from '@canopy/core-runtime/node/git';
import {
  CANOPY_MAX_MESSAGE_BYTES,
  createInMemoryFramedPair,
  type CanopyFramedPair,
  type CanopyInMemoryFramedPairOptions,
} from '@canopy/core-transport';
import {
  WORKER_FILESYSTEM_DIRECTORY_CREATE_BRIDGE_ORIGIN_REVISION,
  WORKER_FILESYSTEM_FILE_WRITE_BRIDGE_ORIGIN_REVISION,
  WORKER_FILESYSTEM_FILE_READ_MAX_RESULT_BYTES,
  WORKER_FILESYSTEM_QUERY_DEFINITIONS,
  WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
  WORKER_STREAM_DEFINITIONS,
  WORKER_FILESYSTEM_SEARCH_MAX_RESULT_BYTES,
  WORKER_GIT_BRANCH_REF_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_BRANCH_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_CHECKOUT_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS,
  CORE_REPO_SHADOW_PIN_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_DIFF_QUERY_DEFINITIONS,
  WORKER_GIT_EXECUTABLE_QUERY_DEFINITIONS,
  WORKER_AGENT_GRANTS,
  SESSION_EVENTS_OWNER,
  WORKER_AGENT_SESSION_EVENT_STREAM_DEFINITIONS,
  WORKER_AGENT_SUBAGENT_CONTROL_GRANTS,
  WORKER_GIT_GRANTS,
  WORKER_GIT_QUERY_DEFINITIONS,
  WORKER_GIT_REMOTE_QUERY_DEFINITIONS,
  WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_BRANCH_LIST_SCHEMA_REVISION,
  WorkerGitBranchListParamsSchema,
  WorkerFilesystemSearchParamsSchema,
  WORKER_GIT_COMMIT_SCHEMA_REVISION,
  WORKER_GIT_EXECUTABLE_SCHEMA_REVISION,
  WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION,
  WORKER_GIT_CHECKOUT_FILE_REVERT_SCHEMA_REVISION,
  WORKER_GIT_MERGE_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_WORKTREE_HEALTH_QUERY_DEFINITIONS,
  WORKER_CODE_GRAPH_GRANTS,
  WORKER_SCRIPT_GRANTS,
  CORE_SCRIPT_GRANTS,
  WORKER_PIPELINE_GRANTS,
  PIPELINE_DEFINITION_IMPORT_GRANTS,
  OPERATION_LEDGER_OWNER_GRANTS,
  WORKER_TERMINAL_GRANTS,
  WORKER_CATALOG_CACHE_GRANTS,
  WORKER_CATALOG_GRANTS,
  WORKER_OPERATION_RECEIPT_INSTRUCTION_DEFINITIONS,
  ANTIGRAVITY_RUNTIME_GRANT,
  WORKER_AGENT_PROVIDER_USAGE_GRANT,
  WORKER_AGENT_COPILOT_CONNECTION_GRANT,
  WORKER_AGENT_USAGE_LOCK_GRANT,
  WORKER_AGENT_USAGE_LIMITS_PUBLISH_GRANT,
  WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT,
  WORKER_SHARED_ARTIFACT_GRANTS,
  WORKER_OPERATION_RECEIPT_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { createDaemonEntryMutationHost } from './filesystem-entry-host';
import { createDaemonFilesystemWriteHost } from './filesystem-writes';

const DAEMON_FILESYSTEM_STREAM_DEFINITIONS = {
  'worker.filesystem.watch':
    WORKER_STREAM_DEFINITIONS['worker.filesystem.watch'],
};

const NONE = { queries: {}, instructions: {}, streams: {} };

export const WORKER_TERMINAL_CALLER_GRANTS = [
  WORKER_TERMINAL_GRANTS.read,
  WORKER_TERMINAL_GRANTS.write,
] as const;

export const WORKER_TERMINAL_PROFILE_CALLER_GRANTS = [
  WORKER_TERMINAL_GRANTS.read,
] as const;

export const WORKER_CODE_GRAPH_CALLER_GRANTS = [
  WORKER_CODE_GRAPH_GRANTS.read,
  WORKER_CODE_GRAPH_GRANTS.write,
] as const;

export const WORKER_SCRIPT_CALLER_GRANTS = [
  WORKER_SCRIPT_GRANTS.execute,
  WORKER_SCRIPT_GRANTS.read,
  CORE_SCRIPT_GRANTS.read,
  CORE_SCRIPT_GRANTS.write,
] as const;

export const WORKER_PIPELINE_CALLER_GRANTS = [
  WORKER_PIPELINE_GRANTS.read,
  WORKER_PIPELINE_GRANTS.write,
] as const;

export const DAEMON_PEER_SCOPED_IDEMPOTENCY: ReadonlySet<string> = new Set([
  'worker.codeGraph.build',
  'worker.codeGraph.build.cancel',
  'worker.codeGraph.builds.cancel',
  'worker.codeGraph.buildQueue.update',
  'worker.codeGraph.snapshot.import',
  'worker.script.execute',
  'worker.script.execution.cancel',
  'worker.script.execution.clear',
  'worker.script.execution.stop',
  'worker.pipeline.execution.start',
  'worker.pipeline.execution.cancel',
  'worker.terminal.create',
  'worker.terminal.restore',
  'worker.git.commit',
  'worker.git.push',
  'worker.filesystem.file.write',
  'worker.filesystem.directory.create',
  'worker.filesystem.entry.copy',
  'worker.filesystem.entry.move',
  'worker.filesystem.entry.delete',
  'worker.agent.subagent.interrupt',
  'worker.catalog.cache.publish',
  'worker.catalog.cache.publishPair',
  'worker.catalog.materialize',
]);

export const DAEMON_REPLAYED_KEYED_INSTRUCTIONS: ReadonlySet<string> = new Set([
  'worker.filesystem.file.write',
  'worker.filesystem.directory.create',
  'worker.filesystem.entry.copy',
  'worker.filesystem.entry.move',
  'worker.filesystem.entry.delete',
]);

export const DAEMON_OWNER_PRINCIPAL_ID = CANOPY_DAEMON_OWNER_PRINCIPAL_ID;

export const DAEMON_DISPATCH_TAG_BOUNDS = {
  maxDispatchTagsForPrincipal: daemonDispatchTagsForPrincipal,
  pooledDispatchTagPrincipal: dispatchTagPoolExcept([
    DESKTOP_DISPATCH_TAG_PRINCIPAL,
    DAEMON_OWNER_PRINCIPAL_ID,
  ]),
};

export const WORKER_PIPELINE_OWNER_GRANTS = [
  WORKER_PIPELINE_GRANTS.host,
  ...PIPELINE_DEFINITION_IMPORT_GRANTS,
  ...OPERATION_LEDGER_OWNER_GRANTS,
] as const;

export function daemonPrincipalFor(
  context: CanopyHandlerContext,
): RuntimePrincipal {
  return context.caller.principalId === DAEMON_OWNER_PRINCIPAL_ID
    ? 'owning-core'
    : 'interface';
}

export interface CanopyDaemonFilesystemOptions {
  readonly os: PlatformOperatingSystem;
  readonly trash?: PlatformTrashServices;
  readonly entryDeleteIo?: FilesystemEntryDeleteIo;
  readonly entryTransferIo?: FilesystemEntryTransferIo;
  readonly resolveScope: FilesystemScopeResolver;
  readonly fileWriteLockDirectory?: string;
  readonly watch?: DaemonFilesystemWatchOptions;
  readonly bots?: DaemonBotWatchHomes;
  readonly directoryInputs: ReadOnlyDirectoryInputs;
  readonly services?: readonly RuntimeService[];
}

const REMOTE_DEVICE_PRINCIPAL_PREFIX = 'remote-device:';

function searchWalkOwner(caller: CanopyCallerDescriptor): string {
  return caller.principalId.startsWith(REMOTE_DEVICE_PRINCIPAL_PREFIX)
    ? caller.principalId
    : `${caller.principalId}\0${caller.clientInstanceId}`;
}

function prepareSearch(input: unknown, context: CanopyHandlerContext): unknown {
  return {
    ...WorkerFilesystemSearchParamsSchema.parse(input),
    owner: searchWalkOwner(context.caller),
  };
}

export function createDaemonFilesystemModule({
  resolveScope,
  directoryInputs,
  watch,
  bots,
  services = [],
  os,
  trash,
  entryDeleteIo,
  entryTransferIo,
  fileWriteLockDirectory,
}: CanopyDaemonFilesystemOptions): RuntimeModule {
  const searches = createFilesystemSearchEngine();
  const readPathPreview = createFilesystemPathPreviewReader();
  const writeHost = createDaemonFilesystemWriteHost(
    resolveScope,
    fileWriteLockDirectory,
  );
  const host = createDaemonEntryMutationHost({
    resolveScope,
    os,
    ...(trash && { trash }),
  });
  return defineRuntimeModule({
    name: 'worker.filesystem',
    plane: 'worker',
    services,
    definitions: {
      ...NONE,
      queries: {
        ...WORKER_FILESYSTEM_QUERY_DEFINITIONS,
        ...WORKER_FILESYSTEM_DOCUMENT_BYTES_QUERY_DEFINITIONS,
        ...WORKER_FILESYSTEM_PATH_PREVIEW_QUERY_DEFINITIONS,
      },
      instructions: {
        ...WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
        ...WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
      },
      streams: DAEMON_FILESYSTEM_STREAM_DEFINITIONS,
    },
    handlers: {
      ...NONE,
      streams: {
        'worker.filesystem.watch': createDaemonFilesystemWatch(
          resolveScope,
          watch,
          bots,
        ),
      },
      queries: {
        'worker.filesystem.roots.list': async (params) =>
          listFilesystemScopeRoots(
            params,
            await resolveScope(params.scope, 'roots'),
          ),
        'worker.filesystem.directory.list': async (params, { signal }) => {
          const dependencies = await resolveScope(params.scope, 'directory');
          const result = await listFilesystemScopeDirectory(
            params,
            dependencies,
            await directoryInputs.readOptions(signal),
          );
          signal.throwIfAborted();
          return result;
        },
        'worker.filesystem.file.read': async (params) =>
          readFilesystemScopeFile(
            params,
            await resolveScope(params.scope, 'file'),
            { maxResultBytes: WORKER_FILESYSTEM_FILE_READ_MAX_RESULT_BYTES },
          ),
        'worker.filesystem.documentBytes.read': async (params) =>
          readFilesystemScopeDocumentBytes(
            params,
            await resolveScope(params.scope, 'documentBytes'),
            {
              maxResultBytes: WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_RESULT_BYTES,
            },
          ),
        'worker.filesystem.pathPreview.read': (params) =>
          readPathPreview(params),
        'worker.filesystem.search': async (params, { signal, caller }) => {
          const owner = params.owner ?? searchWalkOwner(caller);
          const result = await searchFilesystemScope(
            params,
            await resolveScope(params.scope, 'search'),
            {
              engine: searches,
              inputs: () =>
                directoryInputs.searchOptions(
                  signal,
                  params.purpose ?? 'mentions',
                ),
              maxResultBytes: WORKER_FILESYSTEM_SEARCH_MAX_RESULT_BYTES,
              signal,
              owner,
              maxOwnerWalks: owner.startsWith(REMOTE_DEVICE_PRINCIPAL_PREFIX)
                ? FILESYSTEM_SEARCH_REMOTE_DEVICE_MAX_WALKS
                : FILESYSTEM_SEARCH_MAX_OWNER_WALKS,
            },
          );
          signal.throwIfAborted();
          return result;
        },
        'worker.filesystem.link.resolve': async (params) =>
          resolveFilesystemScopeLink(
            params,
            await resolveScope(params.scope, 'link'),
          ),
      },
      instructions: {
        'worker.filesystem.entry.delete': (params, { signal }) =>
          deleteFilesystemEntry(params, {
            host,
            signal,
            ...(entryDeleteIo && { io: entryDeleteIo }),
          }),
        'worker.filesystem.entry.copy': (params, { signal }) =>
          copyFilesystemEntry(params, {
            host,
            signal,
            ...(entryTransferIo && { io: entryTransferIo }),
          }),
        'worker.filesystem.entry.move': (params, { signal }) =>
          moveFilesystemEntry(params, {
            host,
            signal,
            ...(entryTransferIo && { io: entryTransferIo }),
          }),
        'worker.filesystem.file.write': (params, { signal }) =>
          writeFilesystemFile(params, {
            host: params.createOnly
              ? writeHost
              : createDaemonFilesystemWriteHost(
                  resolveScope,
                  fileWriteLockDirectory,
                  params.scope,
                ),
            signal,
          }),
        'worker.filesystem.directory.create': (params, { signal }) =>
          createFilesystemDirectory(params, { host: writeHost, signal }),
      },
    },
    ...(fileWriteLockDirectory !== undefined && {
      schemaRevisions: {
        'worker.filesystem.file.write':
          WORKER_FILESYSTEM_FILE_WRITE_BRIDGE_ORIGIN_REVISION,
        'worker.filesystem.directory.create':
          WORKER_FILESYSTEM_DIRECTORY_CREATE_BRIDGE_ORIGIN_REVISION,
      },
    }),
  });
}

export const DAEMON_GIT_QUERY_DEFINITIONS = {
  ...WORKER_GIT_FACT_QUERY_DEFINITIONS,
  ...WORKER_GIT_QUERY_DEFINITIONS,
  ...WORKER_GIT_EXECUTABLE_QUERY_DEFINITIONS,
  ...WORKER_GIT_REMOTE_QUERY_DEFINITIONS,
  ...WORKER_GIT_WORKTREE_HEALTH_QUERY_DEFINITIONS,
  ...WORKER_GIT_DIFF_QUERY_DEFINITIONS,
};

export const DAEMON_GIT_INSTRUCTION_DEFINITIONS = {
  ...WORKER_GIT_BRANCH_WRITE_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_BRANCH_REF_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_MERGE_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_REPOSITORY_CREATION_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_CHECKOUT_WRITE_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS,
};

const DAEMON_GIT_SCHEMA_REVISIONS: Readonly<Record<string, number>> =
  Object.freeze({
    'worker.git.commit': WORKER_GIT_COMMIT_SCHEMA_REVISION,
    'worker.git.executable.get': WORKER_GIT_EXECUTABLE_SCHEMA_REVISION,
    'worker.git.worktree.add': WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION,
    'worker.git.checkout.file.revert':
      WORKER_GIT_CHECKOUT_FILE_REVERT_SCHEMA_REVISION,
  });

export function createDaemonGitModule(
  hosts: RecordedWorkerGitHosts,
  creation?: WorkerGitRepositoryCreationHost,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'worker.git',
    plane: 'worker',
    definitions: {
      ...NONE,
      queries: DAEMON_GIT_QUERY_DEFINITIONS,
      instructions: DAEMON_GIT_INSTRUCTION_DEFINITIONS,
    },
    handlers: {
      ...NONE,
      queries: {
        ...createWorkerGitBranchListHandlers(hosts.branchList),
        ...createWorkerGitFactsHandlers(hosts.facts),
        ...createWorkerGitExecutableHandlers(hosts.executable, {
          executableRevision: WORKER_GIT_EXECUTABLE_SCHEMA_REVISION,
        }),
        ...createWorkerGitRemoteHandlers(hosts.remote),
        ...createWorkerGitWorktreeHealthHandlers(hosts.worktreeHealth),
        ...createWorkerGitDiffHandlers(hosts.diff),
      },
      instructions: {
        ...createWorkerGitBranchWriteHandlers(hosts.branchWrite),
        ...createWorkerGitSyncWriteHandlers(hosts.syncWrite),
        ...createWorkerGitCommitPushHandlers(hosts.commitPush, {
          commitRevision: WORKER_GIT_COMMIT_SCHEMA_REVISION,
        }),
        ...createWorkerGitMergeHandlers(hosts.mergeWrite),
        ...createWorkerGitWorktreeWriteHandlers(hosts.worktreeWrite),
        ...createWorkerGitRepositoryCreationHandlers(
          creation ?? {
            consume() {
              throw new CanopyOperationError({
                kind: 'capability_unavailable',
                message: 'Repository creation requires a local worker.',
                retry: { kind: 'never' },
              });
            },
          },
        ),
        ...createWorkerGitCheckoutWriteHandlers(hosts.checkoutWrite),
        ...createWorkerGitRepoShadowHandlers(hosts.repoShadow),
      },
    },
    schemaRevisions: {
      ...DAEMON_GIT_SCHEMA_REVISIONS,
      ...(hosts.branchList.remoteDefaultEffect && {
        'worker.git.branch.list': WORKER_GIT_BRANCH_LIST_SCHEMA_REVISION,
      }),
    },
  });
}

export function createCoreRepoShadowPinModule(
  host: WorkerGitRepoShadowHost,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.repoShadow',
    plane: 'core',
    definitions: {
      ...NONE,
      instructions: CORE_REPO_SHADOW_PIN_INSTRUCTION_DEFINITIONS,
    },
    handlers: {
      ...NONE,
      instructions: createCoreRepoShadowPinHandlers(
        host,
        (context) => daemonPrincipalFor(context) === 'owning-core',
      ),
    },
  });
}

export function createBundledWorkerPair(
  options: CanopyInMemoryFramedPairOptions = {},
): Promise<CanopyFramedPair> {
  return createInMemoryFramedPair({
    secret: randomBytes(32).toString('hex'),
    dataRootHash: randomBytes(32).toString('hex'),
    maxMessageBytes: CANOPY_MAX_MESSAGE_BYTES,
    ...options,
  });
}

export function daemonWorkerCaller(
  authorityId: string,
  options: {
    readonly terminals?: boolean;
    readonly terminalProfiles?: boolean;
    readonly catalogCache?: boolean;
    readonly catalogMaterialization?: boolean;
    readonly codeGraph?: boolean;
    readonly scripts?: boolean;
    readonly pipelines?: boolean;
    readonly agentTurns?: boolean;
    readonly delegationSubagentControl?: boolean;
    readonly antigravityRuntime?: boolean;
    readonly agentProviders?: boolean;
    readonly agentProviderUsage?: boolean;
    readonly agentCopilotConnection?: boolean;
    readonly agentUsageLock?: boolean;
    readonly agentUsageLimits?: boolean;
    readonly agentProviderRegistry?: boolean;
    readonly sharedArtifactSource?: boolean;
    readonly agentHelpers?: boolean;
    readonly agentSignIn?: boolean;
    readonly claudeWorkerRunner?: boolean;
  } = {},
): CanopyCallerDescriptor {
  return {
    principalId: 'core',
    clientInstanceId: 'bundled-core',
    authorityId,
    interfaceKind: 'daemon',
    grants: [
      'worker.filesystem.read',
      'worker.filesystem.write',
      WORKER_FILESYSTEM_PATH_PREVIEW_GRANT,
      WORKER_GIT_GRANTS.read,
      WORKER_GIT_GRANTS.write,
      WORKER_GIT_GRANTS.worktreeWrite,
      ...(options.terminals
        ? WORKER_TERMINAL_CALLER_GRANTS
        : options.terminalProfiles
          ? WORKER_TERMINAL_PROFILE_CALLER_GRANTS
          : []),
      ...(options.catalogCache
        ? [WORKER_CATALOG_CACHE_GRANTS.scan, WORKER_CATALOG_CACHE_GRANTS.write]
        : []),
      ...(options.catalogMaterialization
        ? [WORKER_CATALOG_GRANTS.read, WORKER_CATALOG_GRANTS.write]
        : []),
      ...(options.codeGraph ? WORKER_CODE_GRAPH_CALLER_GRANTS : []),
      ...(options.scripts ? WORKER_SCRIPT_CALLER_GRANTS : []),
      ...(options.pipelines ? WORKER_PIPELINE_CALLER_GRANTS : []),
      ...(options.pipelines ? WORKER_PIPELINE_OWNER_GRANTS : []),
      ...(options.agentTurns || options.claudeWorkerRunner
        ? [WORKER_AGENT_GRANTS.execute]
        : []),
      ...(options.delegationSubagentControl
        ? [WORKER_AGENT_SUBAGENT_CONTROL_GRANTS.interact]
        : []),
      ...(options.antigravityRuntime ? [ANTIGRAVITY_RUNTIME_GRANT] : []),
      ...(options.agentProviders ? [WORKER_AGENT_GRANTS.read] : []),
      ...(options.agentProviderUsage
        ? [WORKER_AGENT_PROVIDER_USAGE_GRANT]
        : []),
      ...(options.agentCopilotConnection
        ? [WORKER_AGENT_COPILOT_CONNECTION_GRANT]
        : []),
      ...(options.agentProviderRegistry
        ? [WORKER_AGENT_GRANTS.read, WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT]
        : []),
      ...(options.agentUsageLock ? [WORKER_AGENT_USAGE_LOCK_GRANT] : []),
      ...(options.agentUsageLimits
        ? [
            WORKER_AGENT_GRANTS.usageRead,
            WORKER_AGENT_USAGE_LIMITS_PUBLISH_GRANT,
          ]
        : []),
      ...(options.sharedArtifactSource
        ? [WORKER_SHARED_ARTIFACT_GRANTS.read]
        : []),
      ...(options.agentHelpers ? [WORKER_AGENT_GRANTS.host] : []),
      ...(options.agentSignIn ? [WORKER_AGENT_GRANTS.auth] : []),
    ],
  };
}

export const DAEMON_WORKER_MODULES: readonly SupervisedWorkerModule[] =
  Object.freeze([
    {
      name: 'worker.filesystem',
      definitions: {
        ...NONE,
        queries: {
          ...WORKER_FILESYSTEM_QUERY_DEFINITIONS,
          ...WORKER_FILESYSTEM_DOCUMENT_BYTES_QUERY_DEFINITIONS,
          ...WORKER_FILESYSTEM_PATH_PREVIEW_QUERY_DEFINITIONS,
        },
        instructions: {
          ...WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
          ...WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
        },
        streams: DAEMON_FILESYSTEM_STREAM_DEFINITIONS,
      },
    },
    {
      name: 'worker.git',
      definitions: {
        ...NONE,
        queries: DAEMON_GIT_QUERY_DEFINITIONS,
        instructions: DAEMON_GIT_INSTRUCTION_DEFINITIONS,
      },
      schemaRevisions: {
        'worker.git.executable.get': WORKER_GIT_EXECUTABLE_SCHEMA_REVISION,
      },
    },
    {
      name: 'worker.operation.receipts',
      definitions: {
        ...NONE,
        queries: WORKER_OPERATION_RECEIPT_QUERY_DEFINITIONS,
        instructions: WORKER_OPERATION_RECEIPT_INSTRUCTION_DEFINITIONS,
      },
    },
  ]);

interface DaemonCoreOptions {
  readonly pipelineExecutionReads?: RuntimeModule;
  readonly vault?: RuntimeModule;
  readonly credentials?: RuntimeModule;
  readonly executionSecrets?: RuntimeModule;
  readonly familySeed?: RuntimeModule;
  readonly copilotImport?: RuntimeModule;
  readonly copilotConnection?: RuntimeModule;
  readonly mutationFence?: RuntimeModule;
  readonly destructiveJournal?: RuntimeModule;
  readonly instructionGuard?: RuntimeInstructionGuard;
  readonly streamGuard?: RuntimeStreamGuard;
  readonly wrapWorkerQuery?: Readonly<Record<string, RuntimeWorkerQueryWrap>>;
  readonly windowAdmission?: RuntimeModule;
  readonly cloudAccount?: RuntimeModule;
  readonly planDetected?: RuntimeModule;
  readonly planReads?: RuntimeModule;
  readonly worktreeReads?: RuntimeModule;
  readonly summaryWrites?: RuntimeModule;
  readonly worktreeActivity?: RuntimeModule;
  readonly activityOutputPolling?: RuntimeModule;
  readonly activityBgTasks?: RuntimeModule;
  readonly cloneJobs?: RuntimeModule;
  readonly panelLayout?: RuntimeModule;
  readonly scriptActions?: RuntimeModule;
  readonly localRepositories?: RuntimeModule;
  readonly memoryMaintenanceReads?: RuntimeModule;
  readonly approvalRules?: RuntimeModule;
  readonly liveShareHost?: RuntimeModule;
  readonly remoteControlHost?: RuntimeModule;
  readonly liveShareComment?: RuntimeModule;
  readonly liveShareTranscript?: RuntimeModule;
  readonly memoryImport?: RuntimeModule;
  readonly configReads?: RuntimeModule;
  readonly memoryExplorer?: RuntimeModule;
  readonly memoryConsolidation?: RuntimeModule;
  readonly memorySnapshotRestore?: RuntimeModule;
  readonly memorySync?: RuntimeModule;
  readonly memoryTools?: RuntimeModule;
  readonly memoryChatsLearn?: RuntimeModule;
  readonly memoryConsolidationRun?: RuntimeModule;
  readonly bots?: RuntimeModule;
  readonly botsMonitorsProposals?: RuntimeModule;
  readonly botsArchive?: RuntimeModule;
  readonly botsLegacyMigration?: RuntimeModule;
  readonly botsGmail?: RuntimeModule;
  readonly botsApprovals?: RuntimeModule;
  readonly botsWork?: RuntimeModule;
  readonly botsDecisions?: RuntimeModule;
  readonly botsSignIns?: RuntimeModule;
  readonly botsShare?: RuntimeModule;
  readonly featureFlags?: RuntimeModule;
  readonly labsExperiments?: RuntimeModule;
  readonly notifications?: RuntimeModule;
  readonly feedback?: RuntimeModule;
  readonly botsShareWrites?: RuntimeModule;
  readonly workspaceInstructions?: RuntimeModule;
  readonly workspaceRepoRules?: RuntimeModule;
  readonly externalProviderPresence?: RuntimeModule;
  readonly externalProjectDiscovery?: RuntimeModule;
  readonly coworkFolderCheck?: RuntimeModule;
  readonly coworkDerivedDir?: RuntimeModule;
  readonly coworkChatProject?: RuntimeModule;
  readonly hookSources?: RuntimeModule;
  readonly hookConfig?: RuntimeModule;
  readonly annotationReads?: RuntimeModule;
  readonly annotationWrites?: RuntimeModule;
  readonly pipelinePackages?: RuntimeModule;
  readonly pipelinePreferences?: RuntimeModule;
  readonly archiveReads?: RuntimeModule;
  readonly archiveChatReads?: RuntimeModule;
  readonly archiveExecutionReads?: RuntimeModule;
  readonly archiveWrites?: RuntimeModule;
  readonly archiveStorage?: RuntimeModule;
  readonly archiveDelete?: RuntimeModule;
  readonly workEntryLifecycleWrites?: RuntimeModule;
  readonly worktreeRecovery?: RuntimeModule;
  readonly catalogSourceList?: RuntimeModule;
  readonly providerCarryover?: RuntimeModule;
  readonly pipelineProjects?: RuntimeModule;
  readonly skillCatalogList?: RuntimeModule;
  readonly skillCatalogWrites?: RuntimeModule;
  readonly skillHost?: RuntimeModule;
  readonly mcpServers?: RuntimeModule;
  readonly mcpServerManagement?: RuntimeModule;
  readonly skillShared?: RuntimeModule;
  readonly pluginShared?: RuntimeModule;
  readonly publicationComments?: RuntimeModule;
  readonly publicationCommentWatch?: RuntimeModule;
  readonly mcpProxyPort?: RuntimeModule;
  readonly liveArtifacts?: RuntimeModule;
  readonly orgProjectCatalog?: RuntimeModule;
  readonly personalUpgradeConversion?: RuntimeModule;
  readonly personalUpgradeHost?: RuntimeModule;
  readonly orgProjectLinks?: RuntimeModule;
  readonly orgMemberMultiRepo?: RuntimeModule;
  readonly sharedMultiRepoCreations?: RuntimeModule;
  readonly sharedMultiRepoPrepare?: RuntimeModule;
  readonly sharedMultiRepoCreate?: RuntimeModule;
  readonly slackInterestBlockList?: RuntimeModule;
  readonly appAdvisorWorkspace?: RuntimeModule;
  readonly workEntryAutoDelete?: RuntimeModule;
  readonly share?: RuntimeModule;
  readonly chatTransfer?: RuntimeModule;
  readonly orgMemoryFeedback?: RuntimeModule;
  readonly pipelineShared?: RuntimeModule;
  readonly pipelineShareTargets?: RuntimeModule;
  readonly automationShared?: RuntimeModule;
  readonly slackInterestTerms?: RuntimeModule;
  readonly pluginReads?: RuntimeModule;
  readonly catalogMcpCurated?: RuntimeModule;
  readonly catalogSelection?: RuntimeModule;
  readonly integrationSharedConnections?: RuntimeModule;
  readonly catalogPluginInstall?: RuntimeModule;
  readonly catalogBlueprints?: RuntimeModule;
  readonly agentDefinitions?: RuntimeModule;
  readonly pluginMutation?: RuntimeModule;
  readonly installedItemUninstall?: RuntimeModule;
  readonly pluginWrites?: RuntimeModule;
  readonly mcpHarnessInstalls?: RuntimeModule;
  readonly invocableInventory?: RuntimeModule;
  readonly catalogCollections?: RuntimeModule;
  readonly collectionShared?: RuntimeModule;
  readonly catalogCollectionEntries?: RuntimeModule;
  readonly collectionReceipts?: RuntimeModule;
  readonly catalogSourceWrites?: RuntimeModule;
  readonly catalogEntryUnpublish?: RuntimeModule;
  readonly packageAnalysis?: RuntimeModule;
  readonly integrationSourceRepository?: RuntimeModule;
  readonly integrationCredentialValidate?: RuntimeModule;
  readonly cloudAccountSignIn?: RuntimeModule;
  readonly cloudAccountDaemonSignIn?: RuntimeModule;
  readonly integrationLinearCredentialSave?: RuntimeModule;
  readonly integrationIssueTracker?: RuntimeModule;
  readonly integrationIssueTrackerCredentialSave?: RuntimeModule;
  readonly integrationIssueTrackerConnections?: RuntimeModule;
  readonly integrationModelGatewayCustody?: RuntimeModule;
  readonly integrationMcpOAuth?: RuntimeModule;
  readonly providerAuth?: RuntimeModule;
  readonly providerSignIn?: RuntimeModule;
  readonly runtimeSetup?: RuntimeModule;
  readonly runtimeStop?: RuntimeModule;
  readonly automationStore?: RuntimeModule;
  readonly watcherStore?: RuntimeModule;
  readonly chatPlugins?: RuntimeModule;
  readonly reviewControl?: RuntimeModule;
  readonly automationRuns?: RuntimeModule;
  readonly automationSchedules?: RuntimeModule;
  readonly modelGatewayCatalog?: RuntimeModule;
  readonly modelHarnessAssignments?: RuntimeModule;
  readonly ollama?: RuntimeModule;
  readonly cursorConnection?: RuntimeModule;
  readonly opencode?: RuntimeModule;
  readonly speechModels?: RuntimeModule;
  readonly claudeMods?: RuntimeModule;
  readonly workspaceItems?: RuntimeModule;
  readonly workspaceContext?: RuntimeModule;
  readonly costReads?: RuntimeModule;
  readonly ledgerStore?: RuntimeModule;
  readonly ledger?: RuntimeModule;
  readonly ledgerLifecycle?: RuntimeModule;
  readonly agentSharing?: RuntimeModule;
  readonly agentDeferredTools?: RuntimeModule;
  readonly agentProcessPids?: RuntimeModule;
  readonly claudeTerminal?: RuntimeModule;
  readonly claudeTerminalHooks?: RuntimeModule;
  readonly agentCodexSeeds?: RuntimeModule;
  readonly codexSpeed?: RuntimeModule;
  readonly agentClaudeWorkerRuntime?: RuntimeModule;
  readonly agentCommandSpools?: RuntimeModule;
  readonly agentUsageLimitedChats?: RuntimeModule;
  readonly agentSecrets?: RuntimeModule;
  readonly skillShareNudges?: RuntimeModule;
  readonly skillSuggestions?: RuntimeModule;
  readonly githubRefreshLedger?: RuntimeModule;
  readonly githubSplitMap?: RuntimeModule;
  readonly githubCommitMessages?: RuntimeModule;
  readonly worktreeBranchNaming?: RuntimeModule;
  readonly chatHandoffSummary?: RuntimeModule;
  readonly chatCodexThreadForks?: RuntimeModule;
  readonly planFileSync?: RuntimeModule;
  readonly githubSplitWorkflow?: RuntimeModule;
  readonly worktreeDiscardDescribe?: RuntimeModule;
  readonly worktreeDiscardExecute?: RuntimeModule;
  readonly accountProxySessionAccounts?: RuntimeModule;
  readonly accountProxyDesktop?: RuntimeModule;
  readonly githubWorktreeStatus?: RuntimeModule;
  readonly worktreeRemovalAdmission?: RuntimeModule;
  readonly externalProjectLedger?: RuntimeModule;
  readonly foreignActivity?: RuntimeModule;
  readonly githubPrPoller?: RuntimeModule;
  readonly mcpAccountOps?: RuntimeModule;
  readonly delegationControl?: RuntimeModule;
  readonly observabilityReads?: RuntimeModule;
  readonly observabilityDiagnostics?: RuntimeModule;
  readonly delegationReads?: RuntimeModule;
  readonly identity: CanopyRuntimeIdentity;
  readonly services?: readonly RuntimeService[];
  readonly w5?: {
    readonly services: readonly RuntimeService[];
    readonly modules?: readonly RuntimeModule[];
  };
  readonly daemonEpoch?: string;
  readonly onServiceStart?: (name: string, durationMs: number) => void;
}

export interface CanopyDaemonGraphOptions extends DaemonCoreOptions {
  readonly filesystem: CanopyDaemonFilesystemOptions;
  readonly git: RecordedWorkerGitHosts;
  readonly gitCreation?: WorkerGitRepositoryCreationHost;
  readonly workspaceReferenceRepo?: RuntimeModule;
  readonly createWorkerPair?: () => Promise<CanopyFramedPair>;
  readonly terminals?: RuntimeModule;
  readonly terminalProfiles?: RuntimeModule;
  readonly catalogCache?: RuntimeModule;
  readonly catalogMaterialization?: RuntimeModule;
  readonly codeGraph?: RuntimeModule;
  readonly scripts?: RuntimeModule;
  readonly worktreeSetup?: RuntimeModule;
  readonly hookRuns?: RuntimeModule;
  readonly hookQueue?: RuntimeModule;
  readonly scriptDefinitions?: RuntimeModule;
  readonly pullRequestReads?: RuntimeModule;
  readonly githubRepositories?: RuntimeModule;
  readonly integrationConnections?: RuntimeModule;
  readonly pipelines?: RuntimeModule;
  readonly execution?: RuntimeModule;
  readonly operations?: RuntimeModule;
  readonly pipelineDefinitions?: RuntimeModule;
  readonly preferences?: readonly RuntimeModule[];
  readonly agentHost?: {
    readonly service: RuntimeService;
    readonly modules: readonly RuntimeModule[];
  };
  readonly agentWorker?: RuntimeService;
  readonly approvalPending?: RuntimeModule;
  readonly agentTurns?: RuntimeModule;
  readonly delegationSubagentControl?: RuntimeModule;
  readonly agentProviders?: RuntimeModule;
  readonly agentProviderUsage?: RuntimeModule;
  readonly agentCopilotConnection?: RuntimeModule;
  readonly agentUsageLock?: RuntimeModule;
  readonly agentUsageLimits?: RuntimeModule;
  readonly agentProviderRegistry?: RuntimeModule;
  readonly sharedArtifactSource?: RuntimeModule;
  readonly antigravityRuntime?: RuntimeModule;
  readonly agentHelpers?: RuntimeModule;
  readonly agentSignIn?: {
    readonly coreModule: RuntimeModule;
    readonly workerModule: RuntimeModule;
  };
  readonly claudeWorkerRunner?: {
    readonly coreModule: RuntimeModule;
    readonly workerModule: RuntimeModule;
  };
  readonly agentSessionEvents?: AgentSessionEventHub;
}

function authorityOf({ authorityId }: CanopyRuntimeIdentity): string {
  if (authorityId === null || authorityId.trim() === '')
    throw new Error('Daemon core authority required.');
  return authorityId;
}

function coreModules(options: DaemonCoreOptions): RuntimeModule[] {
  return [
    {
      name: 'core.daemon',
      plane: 'core',
      services: [...(options.services ?? []), ...(options.w5?.services ?? [])],
      definitions: NONE,
      handlers: NONE,
    },
    ...(options.w5?.modules ?? []),
    ...(options.pipelineExecutionReads ? [options.pipelineExecutionReads] : []),
    ...(options.vault ? [options.vault] : []),
    ...(options.credentials ? [options.credentials] : []),
    ...(options.executionSecrets ? [options.executionSecrets] : []),
    ...(options.familySeed ? [options.familySeed] : []),
    ...(options.copilotImport ? [options.copilotImport] : []),
    ...(options.copilotConnection ? [options.copilotConnection] : []),
    ...(options.mutationFence ? [options.mutationFence] : []),
    ...(options.destructiveJournal ? [options.destructiveJournal] : []),
    ...(options.windowAdmission ? [options.windowAdmission] : []),
    ...(options.cloudAccount ? [options.cloudAccount] : []),
    ...(options.planDetected ? [options.planDetected] : []),
    ...(options.planReads ? [options.planReads] : []),
    ...(options.worktreeReads ? [options.worktreeReads] : []),
    ...(options.summaryWrites ? [options.summaryWrites] : []),
    ...(options.worktreeActivity ? [options.worktreeActivity] : []),
    ...(options.activityOutputPolling ? [options.activityOutputPolling] : []),
    ...(options.activityBgTasks ? [options.activityBgTasks] : []),
    ...(options.cloneJobs ? [options.cloneJobs] : []),
    ...(options.panelLayout ? [options.panelLayout] : []),
    ...(options.scriptActions ? [options.scriptActions] : []),
    ...(options.localRepositories ? [options.localRepositories] : []),
    ...(options.memoryMaintenanceReads ? [options.memoryMaintenanceReads] : []),
    ...(options.approvalRules ? [options.approvalRules] : []),
    ...(options.liveShareHost ? [options.liveShareHost] : []),
    ...(options.liveShareComment ? [options.liveShareComment] : []),
    ...(options.liveShareTranscript ? [options.liveShareTranscript] : []),
    ...(options.remoteControlHost ? [options.remoteControlHost] : []),
    ...(options.memoryImport ? [options.memoryImport] : []),
    ...(options.configReads ? [options.configReads] : []),
    ...(options.memoryExplorer ? [options.memoryExplorer] : []),
    ...(options.memoryConsolidation ? [options.memoryConsolidation] : []),
    ...(options.memorySnapshotRestore ? [options.memorySnapshotRestore] : []),
    ...(options.memorySync ? [options.memorySync] : []),
    ...(options.memoryTools ? [options.memoryTools] : []),
    ...(options.memoryChatsLearn ? [options.memoryChatsLearn] : []),
    ...(options.memoryConsolidationRun ? [options.memoryConsolidationRun] : []),
    ...(options.bots ? [options.bots] : []),
    ...(options.botsMonitorsProposals ? [options.botsMonitorsProposals] : []),
    ...(options.botsArchive ? [options.botsArchive] : []),
    ...(options.botsLegacyMigration ? [options.botsLegacyMigration] : []),
    ...(options.botsGmail ? [options.botsGmail] : []),
    ...(options.botsApprovals ? [options.botsApprovals] : []),
    ...(options.botsWork ? [options.botsWork] : []),
    ...(options.botsDecisions ? [options.botsDecisions] : []),
    ...(options.botsSignIns ? [options.botsSignIns] : []),
    ...(options.botsShare ? [options.botsShare] : []),
    ...(options.botsShareWrites ? [options.botsShareWrites] : []),
    ...(options.featureFlags ? [options.featureFlags] : []),
    ...(options.labsExperiments ? [options.labsExperiments] : []),
    ...(options.notifications ? [options.notifications] : []),
    ...(options.feedback ? [options.feedback] : []),
    ...(options.workspaceInstructions ? [options.workspaceInstructions] : []),
    ...(options.workspaceRepoRules ? [options.workspaceRepoRules] : []),
    ...(options.coworkFolderCheck ? [options.coworkFolderCheck] : []),
    ...(options.coworkDerivedDir ? [options.coworkDerivedDir] : []),
    ...(options.coworkChatProject ? [options.coworkChatProject] : []),
    ...(options.externalProviderPresence
      ? [options.externalProviderPresence]
      : []),
    ...(options.externalProjectDiscovery
      ? [options.externalProjectDiscovery]
      : []),
    ...(options.hookSources ? [options.hookSources] : []),
    ...(options.hookConfig ? [options.hookConfig] : []),
    ...(options.annotationReads ? [options.annotationReads] : []),
    ...(options.annotationWrites ? [options.annotationWrites] : []),
    ...(options.pipelinePackages ? [options.pipelinePackages] : []),
    ...(options.pipelinePreferences ? [options.pipelinePreferences] : []),
    ...(options.archiveReads ? [options.archiveReads] : []),
    ...(options.archiveChatReads ? [options.archiveChatReads] : []),
    ...(options.archiveExecutionReads ? [options.archiveExecutionReads] : []),
    ...(options.archiveWrites ? [options.archiveWrites] : []),
    ...(options.archiveStorage ? [options.archiveStorage] : []),
    ...(options.archiveDelete ? [options.archiveDelete] : []),
    ...(options.workEntryLifecycleWrites
      ? [options.workEntryLifecycleWrites]
      : []),
    ...(options.worktreeRecovery ? [options.worktreeRecovery] : []),
    ...(options.catalogSourceList ? [options.catalogSourceList] : []),
    ...(options.providerCarryover ? [options.providerCarryover] : []),
    ...(options.pipelineProjects ? [options.pipelineProjects] : []),
    ...(options.skillCatalogList ? [options.skillCatalogList] : []),
    ...(options.skillCatalogWrites ? [options.skillCatalogWrites] : []),
    ...(options.skillHost ? [options.skillHost] : []),
    ...(options.mcpServers ? [options.mcpServers] : []),
    ...(options.mcpServerManagement ? [options.mcpServerManagement] : []),
    ...(options.pluginShared ? [options.pluginShared] : []),
    ...(options.publicationComments ? [options.publicationComments] : []),
    ...(options.publicationCommentWatch
      ? [options.publicationCommentWatch]
      : []),
    ...(options.mcpProxyPort ? [options.mcpProxyPort] : []),
    ...(options.liveArtifacts ? [options.liveArtifacts] : []),
    ...(options.skillShared ? [options.skillShared] : []),
    ...(options.orgProjectCatalog ? [options.orgProjectCatalog] : []),
    ...(options.orgProjectLinks ? [options.orgProjectLinks] : []),
    ...(options.orgMemberMultiRepo ? [options.orgMemberMultiRepo] : []),
    ...(options.sharedMultiRepoCreations
      ? [options.sharedMultiRepoCreations]
      : []),
    ...(options.sharedMultiRepoPrepare ? [options.sharedMultiRepoPrepare] : []),
    ...(options.sharedMultiRepoCreate ? [options.sharedMultiRepoCreate] : []),
    ...(options.personalUpgradeConversion
      ? [options.personalUpgradeConversion]
      : []),
    ...(options.personalUpgradeHost ? [options.personalUpgradeHost] : []),
    ...(options.slackInterestBlockList ? [options.slackInterestBlockList] : []),
    ...(options.appAdvisorWorkspace ? [options.appAdvisorWorkspace] : []),
    ...(options.workEntryAutoDelete ? [options.workEntryAutoDelete] : []),
    createCoreCompositionRefusalModule(),
    createSessionSnapshotModule(),
    createCoreWorkspaceImportRefusalModule({
      authorityId: authorityOf(options.identity),
    }),
    ...(options.share ? [options.share] : []),
    ...(options.chatTransfer ? [options.chatTransfer] : []),
    ...(options.orgMemoryFeedback ? [options.orgMemoryFeedback] : []),
    ...(options.pipelineShared ? [options.pipelineShared] : []),
    ...(options.pipelineShareTargets ? [options.pipelineShareTargets] : []),
    ...(options.automationShared ? [options.automationShared] : []),
    ...(options.slackInterestTerms ? [options.slackInterestTerms] : []),
    ...(options.pluginReads ? [options.pluginReads] : []),
    ...(options.catalogMcpCurated ? [options.catalogMcpCurated] : []),
    ...(options.catalogSelection ? [options.catalogSelection] : []),
    ...(options.integrationSharedConnections
      ? [options.integrationSharedConnections]
      : []),
    ...(options.catalogPluginInstall ? [options.catalogPluginInstall] : []),
    ...(options.catalogBlueprints ? [options.catalogBlueprints] : []),
    ...(options.agentDefinitions ? [options.agentDefinitions] : []),
    ...(options.pluginMutation ? [options.pluginMutation] : []),
    ...(options.installedItemUninstall ? [options.installedItemUninstall] : []),
    ...(options.pluginWrites ? [options.pluginWrites] : []),
    ...(options.mcpHarnessInstalls ? [options.mcpHarnessInstalls] : []),
    ...(options.invocableInventory ? [options.invocableInventory] : []),
    ...(options.claudeMods ? [options.claudeMods] : []),
    ...(options.catalogCollections ? [options.catalogCollections] : []),
    ...(options.collectionShared ? [options.collectionShared] : []),
    ...(options.collectionReceipts ? [options.collectionReceipts] : []),
    ...(options.catalogCollectionEntries
      ? [options.catalogCollectionEntries]
      : []),
    ...(options.catalogSourceWrites ? [options.catalogSourceWrites] : []),
    ...(options.catalogEntryUnpublish ? [options.catalogEntryUnpublish] : []),
    ...(options.packageAnalysis ? [options.packageAnalysis] : []),
    ...(options.integrationSourceRepository
      ? [options.integrationSourceRepository]
      : []),
    ...(options.integrationCredentialValidate
      ? [options.integrationCredentialValidate]
      : []),
    ...(options.cloudAccountSignIn ? [options.cloudAccountSignIn] : []),
    ...(options.cloudAccountDaemonSignIn
      ? [options.cloudAccountDaemonSignIn]
      : []),
    ...(options.integrationLinearCredentialSave
      ? [options.integrationLinearCredentialSave]
      : []),
    ...(options.integrationIssueTracker
      ? [options.integrationIssueTracker]
      : []),
    ...(options.integrationIssueTrackerCredentialSave
      ? [options.integrationIssueTrackerCredentialSave]
      : []),
    ...(options.integrationIssueTrackerConnections
      ? [options.integrationIssueTrackerConnections]
      : []),
    ...(options.integrationModelGatewayCustody
      ? [options.integrationModelGatewayCustody]
      : []),
    ...(options.integrationMcpOAuth ? [options.integrationMcpOAuth] : []),
    ...(options.providerAuth ? [options.providerAuth] : []),
    ...(options.providerSignIn ? [options.providerSignIn] : []),
    ...(options.runtimeSetup ? [options.runtimeSetup] : []),
    ...(options.runtimeStop ? [options.runtimeStop] : []),
    ...(options.automationStore ? [options.automationStore] : []),
    ...(options.watcherStore ? [options.watcherStore] : []),
    ...(options.chatPlugins ? [options.chatPlugins] : []),
    ...(options.reviewControl ? [options.reviewControl] : []),
    ...(options.automationRuns ? [options.automationRuns] : []),
    ...(options.automationSchedules ? [options.automationSchedules] : []),
    ...(options.modelHarnessAssignments
      ? [options.modelHarnessAssignments]
      : []),
    ...(options.modelGatewayCatalog ? [options.modelGatewayCatalog] : []),
    ...(options.ollama ? [options.ollama] : []),
    ...(options.cursorConnection ? [options.cursorConnection] : []),
    ...(options.opencode ? [options.opencode] : []),
    ...(options.speechModels ? [options.speechModels] : []),
    ...(options.workspaceItems ? [options.workspaceItems] : []),
    ...(options.workspaceContext ? [options.workspaceContext] : []),
    ...(options.costReads ? [options.costReads] : []),
    ...(options.ledgerStore ? [options.ledgerStore] : []),
    ...(options.ledger ? [options.ledger] : []),
    ...(options.ledgerLifecycle ? [options.ledgerLifecycle] : []),
    ...(options.agentSharing ? [options.agentSharing] : []),
    ...(options.agentDeferredTools ? [options.agentDeferredTools] : []),
    ...(options.agentProcessPids ? [options.agentProcessPids] : []),
    ...(options.claudeTerminal ? [options.claudeTerminal] : []),
    ...(options.codexSpeed ? [options.codexSpeed] : []),
    ...(options.claudeTerminalHooks ? [options.claudeTerminalHooks] : []),
    ...(options.agentCodexSeeds ? [options.agentCodexSeeds] : []),
    ...(options.agentClaudeWorkerRuntime
      ? [options.agentClaudeWorkerRuntime]
      : []),
    ...(options.agentCommandSpools ? [options.agentCommandSpools] : []),
    ...(options.agentSecrets ? [options.agentSecrets] : []),
    ...(options.agentUsageLimitedChats ? [options.agentUsageLimitedChats] : []),
    ...(options.skillShareNudges ? [options.skillShareNudges] : []),
    ...(options.skillSuggestions ? [options.skillSuggestions] : []),
    ...(options.githubRefreshLedger ? [options.githubRefreshLedger] : []),
    ...(options.githubSplitMap ? [options.githubSplitMap] : []),
    ...(options.githubCommitMessages ? [options.githubCommitMessages] : []),
    ...(options.worktreeBranchNaming ? [options.worktreeBranchNaming] : []),
    ...(options.chatHandoffSummary ? [options.chatHandoffSummary] : []),
    ...(options.chatCodexThreadForks ? [options.chatCodexThreadForks] : []),
    ...(options.planFileSync ? [options.planFileSync] : []),
    ...(options.githubSplitWorkflow ? [options.githubSplitWorkflow] : []),
    ...(options.worktreeDiscardDescribe
      ? [options.worktreeDiscardDescribe]
      : []),
    ...(options.worktreeDiscardExecute ? [options.worktreeDiscardExecute] : []),
    ...(options.accountProxyDesktop ? [options.accountProxyDesktop] : []),
    ...(options.accountProxySessionAccounts
      ? [options.accountProxySessionAccounts]
      : []),
    ...(options.githubWorktreeStatus ? [options.githubWorktreeStatus] : []),
    ...(options.worktreeRemovalAdmission
      ? [options.worktreeRemovalAdmission]
      : []),
    ...(options.externalProjectLedger ? [options.externalProjectLedger] : []),
    ...(options.foreignActivity ? [options.foreignActivity] : []),
    ...(options.githubPrPoller ? [options.githubPrPoller] : []),
    ...(options.mcpAccountOps ? [options.mcpAccountOps] : []),
    ...(options.delegationControl ? [options.delegationControl] : []),
    ...(options.observabilityReads ? [options.observabilityReads] : []),
    ...(options.observabilityDiagnostics
      ? [options.observabilityDiagnostics]
      : []),
    ...(options.delegationReads ? [options.delegationReads] : []),
  ];
}

const GRAPH_TIMING = { phaseDeadlineMs: 5_000, shutdownTimeoutMs: 2_000 };
const DAEMON_DRAINED_QUERIES: { drainedQueries: ReadonlySet<string> } = {
  drainedQueries: new Set([
    'worker.git.branch.list',
    'core.worktree.recovery.journal.read',
    'core.workspace.item.rollbackPromoted',
  ]),
};

export async function createCanopyDaemonGraph(
  options: CanopyDaemonGraphOptions,
): Promise<RuntimeProfileGraph> {
  const workerCaller = daemonWorkerCaller(authorityOf(options.identity), {
    terminals: options.terminals !== undefined,
    terminalProfiles: options.terminalProfiles !== undefined,
    catalogCache: options.catalogCache !== undefined,
    catalogMaterialization: options.catalogMaterialization !== undefined,
    codeGraph: options.codeGraph !== undefined,
    scripts: options.scripts !== undefined,
    pipelines: options.pipelines !== undefined,
    agentTurns: options.agentTurns !== undefined,
    delegationSubagentControl: options.delegationSubagentControl !== undefined,
    antigravityRuntime: options.antigravityRuntime !== undefined,
    agentProviders: options.agentProviders !== undefined,
    agentProviderUsage: options.agentProviderUsage !== undefined,
    agentCopilotConnection: options.agentCopilotConnection !== undefined,
    agentUsageLock: options.agentUsageLock !== undefined,
    agentUsageLimits: options.agentUsageLimits !== undefined,
    agentProviderRegistry: options.agentProviderRegistry !== undefined,
    sharedArtifactSource: options.sharedArtifactSource !== undefined,
    agentHelpers: options.agentHelpers !== undefined,
    agentSignIn: options.agentSignIn !== undefined,
    claudeWorkerRunner: options.claudeWorkerRunner !== undefined,
  });
  const workerBinding = await (
    options.createWorkerPair ?? createBundledWorkerPair
  )();
  return createRuntimeProfileGraph({
    profile: 'core+worker',
    identity: options.identity,
    modules: [
      createDaemonFilesystemModule(options.filesystem),
      createDaemonGitModule(options.git, options.gitCreation),
      createCoreReviewReadModule(options.git.review),
      createCoreRepoShadowPinModule(options.git.repoShadow),
      ...(options.workspaceReferenceRepo
        ? [options.workspaceReferenceRepo]
        : []),
      ...(options.terminals ? [options.terminals] : []),
      ...(options.terminalProfiles ? [options.terminalProfiles] : []),
      ...(options.catalogCache ? [options.catalogCache] : []),
      ...(options.catalogMaterialization
        ? [options.catalogMaterialization]
        : []),
      ...(options.codeGraph ? [options.codeGraph] : []),
      ...(options.scripts ? [options.scripts] : []),
      ...(options.worktreeSetup ? [options.worktreeSetup] : []),
      ...(options.hookRuns ? [options.hookRuns] : []),
      ...(options.hookQueue ? [options.hookQueue] : []),
      ...(options.scriptDefinitions ? [options.scriptDefinitions] : []),
      ...(options.pullRequestReads ? [options.pullRequestReads] : []),
      ...(options.githubRepositories ? [options.githubRepositories] : []),
      ...(options.integrationConnections
        ? [options.integrationConnections]
        : []),
      ...(options.pipelines ? [options.pipelines] : []),
      ...(options.execution ? [options.execution] : []),
      ...(options.operations ? [options.operations] : []),
      ...(options.pipelineDefinitions ? [options.pipelineDefinitions] : []),
      ...(options.preferences ?? []),
      ...(options.agentHost
        ? [
            {
              name: 'core.daemon.agent-host',
              plane: 'core' as const,
              services: [options.agentHost.service],
              definitions: NONE,
              handlers: NONE,
            },
            ...options.agentHost.modules,
          ]
        : []),
      ...(options.agentWorker
        ? [
            {
              name: 'worker.daemon.agent-host',
              plane: 'worker' as const,
              services: [options.agentWorker],
              definitions: NONE,
              handlers: NONE,
            },
            ...(options.agentTurns ? [options.agentTurns] : []),
          ]
        : []),
      ...(options.delegationSubagentControl
        ? [options.delegationSubagentControl]
        : []),
      ...(options.antigravityRuntime ? [options.antigravityRuntime] : []),
      ...(options.agentProviders ? [options.agentProviders] : []),
      ...(options.agentProviderUsage ? [options.agentProviderUsage] : []),
      ...(options.agentCopilotConnection
        ? [options.agentCopilotConnection]
        : []),
      ...(options.agentUsageLock ? [options.agentUsageLock] : []),
      ...(options.agentUsageLimits ? [options.agentUsageLimits] : []),
      ...(options.agentProviderRegistry ? [options.agentProviderRegistry] : []),
      ...(options.sharedArtifactSource ? [options.sharedArtifactSource] : []),
      ...(options.agentHelpers ? [options.agentHelpers] : []),
      ...(options.claudeWorkerRunner
        ? [
            options.claudeWorkerRunner.coreModule,
            options.claudeWorkerRunner.workerModule,
          ]
        : []),
      ...(options.agentSignIn
        ? [options.agentSignIn.coreModule, options.agentSignIn.workerModule]
        : []),
      ...(options.agentSessionEvents
        ? [
            defineRuntimeModule({
              name: 'worker.agent.session.events',
              plane: 'worker',
              definitions: {
                queries: {},
                instructions: {},
                streams: WORKER_AGENT_SESSION_EVENT_STREAM_DEFINITIONS,
              },
              handlers: {
                queries: {},
                instructions: {},
                streams: options.agentSessionEvents.handlers(),
              },
            }),
          ]
        : []),
      ...(options.approvalPending ? [options.approvalPending] : []),
      ...coreModules(options),
    ],
    daemonEpoch: options.daemonEpoch,
    ...(options.onServiceStart && { onServiceStart: options.onServiceStart }),
    principalFor: daemonPrincipalFor,
    workerCaller: options.agentSessionEvents
      ? {
          ...workerCaller,
          grants: [...workerCaller.grants, SESSION_EVENTS_OWNER],
        }
      : workerCaller,
    workerBinding,
    prepareWorkerQuery: {
      'worker.filesystem.search': prepareSearch,
      'worker.git.branch.list': (input, { caller }) => {
        const { recordRemoteDefault, ...read } =
          WorkerGitBranchListParamsSchema.parse(input);
        return recordRemoteDefault &&
          caller.grants.includes(WORKER_GIT_GRANTS.write)
          ? input
          : read;
      },
      ...(options.claudeWorkerRunner && {
        'worker.agent.claudeWorker.result': (
          input: unknown,
          context: CanopyHandlerContext,
        ): unknown => {
          if (daemonPrincipalFor(context) !== 'owning-core')
            throw canopyPermissionDeniedError();
          return input;
        },
      }),
    },
    ...(options.wrapWorkerQuery && {
      wrapWorkerQuery: options.wrapWorkerQuery,
    }),
    peerScopedIdempotency: DAEMON_PEER_SCOPED_IDEMPOTENCY,
    replayedKeyedInstructions: DAEMON_REPLAYED_KEYED_INSTRUCTIONS,
    instructionGuard(operation, params, context) {
      if (
        operation === 'worker.agent.claudeWorker.run' &&
        daemonPrincipalFor(context) !== 'owning-core'
      ) {
        throw canopyPermissionDeniedError();
      }
      if (
        (operation === 'worker.catalog.materialize' ||
          operation === 'worker.catalog.materialization.release') &&
        (daemonPrincipalFor(context) !== 'owning-core' ||
          context.caller.interfaceKind !== 'desktop')
      ) {
        throw canopyPermissionDeniedError();
      }
      return options.instructionGuard?.(operation, params, context);
    },
    streamGuard(operation, params, context, sink) {
      if (
        operation === 'worker.agent.session.events' &&
        (daemonPrincipalFor(context) !== 'owning-core' ||
          context.caller.interfaceKind !== 'desktop')
      )
        throw canopyPermissionDeniedError();
      return options.streamGuard?.(operation, params, context, sink);
    },
    operationReceipts: true,
    ...DAEMON_DISPATCH_TAG_BOUNDS,
    ...GRAPH_TIMING,
    ...DAEMON_DRAINED_QUERIES,
  });
}

export interface CanopyDaemonSplitGraphOptions extends DaemonCoreOptions {
  readonly worker: SupervisedLocalWorker;
}

export function createCanopyDaemonSplitGraph(
  options: CanopyDaemonSplitGraphOptions,
): RuntimeProfileGraph {
  authorityOf(options.identity);
  return createRuntimeProfileGraph({
    profile: 'core+worker',
    identity: options.identity,
    modules: coreModules(options),
    supervisedWorker: {
      modules: DAEMON_WORKER_MODULES,
      worker: options.worker,
    },
    daemonEpoch: options.daemonEpoch,
    ...(options.onServiceStart && { onServiceStart: options.onServiceStart }),
    principalFor: daemonPrincipalFor,
    prepareWorkerQuery: { 'worker.filesystem.search': prepareSearch },
    ...(options.wrapWorkerQuery && {
      wrapWorkerQuery: options.wrapWorkerQuery,
    }),
    peerScopedIdempotency: DAEMON_PEER_SCOPED_IDEMPOTENCY,
    instructionGuard(operation, params, context) {
      if (
        (operation === 'worker.catalog.materialize' ||
          operation === 'worker.catalog.materialization.release') &&
        (daemonPrincipalFor(context) !== 'owning-core' ||
          context.caller.interfaceKind !== 'desktop')
      ) {
        throw canopyPermissionDeniedError();
      }
      return options.instructionGuard?.(operation, params, context);
    },
    ...(options.streamGuard && { streamGuard: options.streamGuard }),
    operationReceipts: true,
    ...GRAPH_TIMING,
    ...DAEMON_DRAINED_QUERIES,
  });
}

export interface CanopyDaemonWorkerGraphOptions {
  readonly identity: CanopyRuntimeIdentity;
  readonly filesystem: CanopyDaemonFilesystemOptions;
  readonly git: RecordedWorkerGitHosts;
}

export function createCanopyDaemonWorkerGraph(
  options: CanopyDaemonWorkerGraphOptions,
): RuntimeProfileGraph {
  return createRuntimeProfileGraph({
    profile: 'worker',
    identity: options.identity,
    modules: [
      createDaemonFilesystemModule(options.filesystem),
      createDaemonGitModule(options.git),
    ],
    replayedKeyedInstructions: DAEMON_REPLAYED_KEYED_INSTRUCTIONS,
    operationReceipts: true,
    ...DAEMON_DISPATCH_TAG_BOUNDS,
    ...GRAPH_TIMING,
    ...DAEMON_DRAINED_QUERIES,
  });
}

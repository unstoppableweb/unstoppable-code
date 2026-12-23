import { CANOPY_DAEMON_OWNER_PRINCIPAL_ID } from '@canopy/protocol/canopy-core';
import { createSessionSnapshotModule } from '@canopy/core-runtime/node/session-snapshot';
import { createCoreCompositionRefusalModule } from '@canopy/core-runtime/node/workspace/composition-refusal-module';
import { createCoreWorkspaceImportRefusalModule } from '@canopy/core-runtime/node/workspace/import-refusal-module';
import { canopyPermissionDeniedError } from '@canopy/core-runtime';
import type { AgentSessionEventHub } from '@canopy/core-runtime/node/agent/session-events';
import {
  WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_RESULT_BYTES,
  WORKER_FILESYSTEM_DOCUMENT_BYTES_QUERY_DEFINITIONS,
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

/** The grants terminal clients hold where the daemon serves terminals. */
export const WORKER_TERMINAL_CALLER_GRANTS = [
  WORKER_TERMINAL_GRANTS.read,
  WORKER_TERMINAL_GRANTS.write,
] as const;

/** The read-only grant clients hold for `worker.terminal.profile.list` without a PTY host. */
export const WORKER_TERMINAL_PROFILE_CALLER_GRANTS = [
  WORKER_TERMINAL_GRANTS.read,
] as const;

/** The grants code-graph clients hold where the daemon serves the code graph. */
export const WORKER_CODE_GRAPH_CALLER_GRANTS = [
  WORKER_CODE_GRAPH_GRANTS.read,
  WORKER_CODE_GRAPH_GRANTS.write,
] as const;

/**
 * The grants script clients hold where the daemon serves scripts (CAN-5087),
 * with the script definition reads and writes (CAN-7973).
 */
export const WORKER_SCRIPT_CALLER_GRANTS = [
  WORKER_SCRIPT_GRANTS.execute,
  WORKER_SCRIPT_GRANTS.read,
  CORE_SCRIPT_GRANTS.read,
  CORE_SCRIPT_GRANTS.write,
] as const;

/** The grants workflow clients hold where the daemon serves workflows (CAN-5086). */
export const WORKER_PIPELINE_CALLER_GRANTS = [
  WORKER_PIPELINE_GRANTS.read,
  WORKER_PIPELINE_GRANTS.write,
] as const;

/**
 * The keyed instructions each daemon peer replays alone: code graph
 * (CAN-5629), scripts (CAN-5087, CAN-6482), workflows (CAN-5090), terminals (CAN-5093),
 * and Git commit and push and the filesystem writes (CAN-6172). The bundled
 * worker sees every peer as the owning core, so the core keys them first.
 */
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

/**
 * Keyed worker instructions whose repeated key replays the first request's
 * settlement instead of running again (CAN-4733, Phase 3 q-22(d)). The
 * worker keeps that settlement in memory for this daemon epoch only.
 */
export const DAEMON_REPLAYED_KEYED_INSTRUCTIONS: ReadonlySet<string> = new Set([
  'worker.filesystem.file.write',
  'worker.filesystem.directory.create',
  'worker.filesystem.entry.copy',
  'worker.filesystem.entry.move',
  'worker.filesystem.entry.delete',
]);

/** The caller principal id only a proven owner connection gets (CAN-5771). */
export const DAEMON_OWNER_PRINCIPAL_ID = CANOPY_DAEMON_OWNER_PRINCIPAL_ID;

/**
 * The dispatch tag bounds of the daemon's worker receipts: every tag principal
 * but the launching desktop's has its own bound, and every one but the
 * desktop's and the owner's draws on the pool, so token clients can't take the
 * desktop's half however many windows or peers they open.
 */
export const DAEMON_DISPATCH_TAG_BOUNDS = {
  maxDispatchTagsForPrincipal: daemonDispatchTagsForPrincipal,
  pooledDispatchTagPrincipal: dispatchTagPoolExcept([
    DESKTOP_DISPATCH_TAG_PRINCIPAL,
    DAEMON_OWNER_PRINCIPAL_ID,
  ]),
};

/**
 * The grants the daemon's owner holds where it serves workflows (CAN-5771), and
 * the definitions import (CAN-7523). Owner proof alone grants the import: a
 * deliberate, approved exception to the rule that owner proof does not
 * establish trust, until E1 (CAN-4729) designates trusted connections and this
 * grant moves to that designation. Sent only over Electron main's owner
 * connection; Portal and remote installs go through main.
 */
export const WORKER_PIPELINE_OWNER_GRANTS = [
  WORKER_PIPELINE_GRANTS.host,
  ...PIPELINE_DEFINITION_IMPORT_GRANTS,
  // CAN-6986 L3: the operation ledger's internal operations, under the same
  // interim exception, where the daemon holds the ledger.
  ...OPERATION_LEDGER_OWNER_GRANTS,
] as const;

/**
 * The runtime principal of a control-plane caller: `owning-core` for the
 * proven owner, `interface` for everyone else. Resolved from the trusted
 * caller the control plane built, never from a payload.
 */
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
  /** Fault injection around effects; production uses Node filesystem I/O. */
  readonly entryDeleteIo?: FilesystemEntryDeleteIo;
  readonly entryTransferIo?: FilesystemEntryTransferIo;
  /** Resolves the selected scope and its trusted owner on every request. */
  readonly resolveScope: FilesystemScopeResolver;
  /** The data root's `file.write` lock folder, shared with desktop main. */
  readonly fileWriteLockDirectory?: string;
  readonly watch?: DaemonFilesystemWatchOptions;
  /** Per-request indexing policy and Git ignore inputs for directory reads and searches. */
  readonly directoryInputs: ReadOnlyDirectoryInputs;
  /** Worker-plane services behind those inputs, such as the Git read host. */
  readonly services?: readonly RuntimeService[];
}

const REMOTE_DEVICE_PRINCIPAL_PREFIX = 'remote-device:';

/**
 * Whose paused search walks a caller's search joins (CAN-10850): a paired
 * device's, across its sessions, or else its own client instance's, since
 * every leased caller shares one principal.
 */
function searchWalkOwner(caller: CanopyCallerDescriptor): string {
  return caller.principalId.startsWith(REMOTE_DEVICE_PRINCIPAL_PREFIX)
    ? caller.principalId
    : `${caller.principalId}\0${caller.clientInstanceId}`;
}

/**
 * Runs on the core before a search crosses to the worker, which sees only
 * the core's caller: the walk's owner is always the interface caller's,
 * never a value it sent.
 */
function prepareSearch(input: unknown, context: CanopyHandlerContext): unknown {
  return {
    ...WorkerFilesystemSearchParamsSchema.parse(input),
    owner: searchWalkOwner(context.caller),
  };
}

// Declares only the `worker.filesystem.*` partition; other worker domains,
// such as `worker.git.*`, join through their own modules.
export function createDaemonFilesystemModule({
  resolveScope,
  directoryInputs,
  watch,
  services = [],
  os,
  trash,
  entryDeleteIo,
  entryTransferIo,
  fileWriteLockDirectory,
}: CanopyDaemonFilesystemOptions): RuntimeModule {
  // Paused search walks behind this module's cursors, for every peer.
  const searches = createFilesystemSearchEngine();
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
          // An aborted ignore check reads as "nothing ignored" (CAN-4341).
          signal.throwIfAborted();
          return result;
        },
        // Served to leased peers; Electron's Files route never selects it
        // before CAN-4729. Results cross the framed worker hop and the
        // connection, so the encoded result is bounded below one frame.
        'worker.filesystem.file.read': async (params) =>
          readFilesystemScopeFile(
            params,
            await resolveScope(params.scope, 'file'),
            { maxResultBytes: WORKER_FILESYSTEM_FILE_READ_MAX_RESULT_BYTES },
          ),
        // CAN-9912 L6: chunked document/media preview bytes read; each chunk
        // stays below one frame and verifies catalog revision and file version.
        'worker.filesystem.documentBytes.read': async (params) =>
          readFilesystemScopeDocumentBytes(
            params,
            await resolveScope(params.scope, 'documentBytes'),
            {
              maxResultBytes: WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_RESULT_BYTES,
            },
          ),
        // Served to leased peers and never selected by Electron's Files route
        // before CAN-4729. Each page is bounded below one frame.
        'worker.filesystem.search': async (params, { signal, caller }) => {
          // The core set the owner (prepareSearch); a direct worker call owns
          // its walks as the worker's caller.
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
              // Every owner is capped, so none evicts another's walks.
              owner,
              maxOwnerWalks: owner.startsWith(REMOTE_DEVICE_PRINCIPAL_PREFIX)
                ? FILESYSTEM_SEARCH_REMOTE_DEVICE_MAX_WALKS
                : FILESYSTEM_SEARCH_MAX_OWNER_WALKS,
            },
          );
          // An aborted ignored listing reads as "nothing ignored".
          signal.throwIfAborted();
          return result;
        },
        // Served to leased peers under `worker.filesystem.read`; never
        // route-selected before CAN-4729. Results are ids, never host paths.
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
    // CAN-9912: replaces take the data root's lock that desktop main shares,
    // so main may route its text saves here. Without the lock, main keeps
    // them. Revision 3 adds the paired-device origin the instruction guard
    // admits (git-bridge-admission.ts), so main may send a paired
    // controller's saves and creates here too; without the lock it sends
    // none of them.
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

/** Every `worker.git.*` query the daemon declares. */
export const DAEMON_GIT_QUERY_DEFINITIONS = {
  ...WORKER_GIT_FACT_QUERY_DEFINITIONS,
  ...WORKER_GIT_QUERY_DEFINITIONS,
  ...WORKER_GIT_EXECUTABLE_QUERY_DEFINITIONS,
  ...WORKER_GIT_REMOTE_QUERY_DEFINITIONS,
  ...WORKER_GIT_WORKTREE_HEALTH_QUERY_DEFINITIONS,
  ...WORKER_GIT_DIFF_QUERY_DEFINITIONS,
};

/** Every `worker.git.*` instruction the daemon declares (CAN-4108, CAN-5516, CAN-5517, CAN-5882, CAN-5884). */
export const DAEMON_GIT_INSTRUCTION_DEFINITIONS = {
  ...WORKER_GIT_BRANCH_WRITE_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_BRANCH_REF_INSTRUCTION_DEFINITIONS,
  // CAN-5517: fetch and pull, granted with the other writes (CAN-4731).
  ...WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_MERGE_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_REPOSITORY_CREATION_INSTRUCTION_DEFINITIONS,
  ...WORKER_GIT_CHECKOUT_WRITE_INSTRUCTION_DEFINITIONS,
  // CAN-9912: the repository shadow single writer and its leases.
  ...WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS,
};

/** The `worker.git` revisions above version 1 the bundled module serves (protocol rule 5). */
const DAEMON_GIT_SCHEMA_REVISIONS: Readonly<Record<string, number>> =
  Object.freeze({
    // CAN-4731: a routed commit returns its new head.
    'worker.git.commit': WORKER_GIT_COMMIT_SCHEMA_REVISION,
    // CAN-9905: executable status carries the selected Git's path and message.
    'worker.git.executable.get': WORKER_GIT_EXECUTABLE_SCHEMA_REVISION,
    // CAN-9221: the recorded host serves worktree create's add modes.
    'worker.git.worktree.add': WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION,
    // CAN-9912: a file revert may name the paired device it was sent for.
    'worker.git.checkout.file.revert':
      WORKER_GIT_CHECKOUT_FILE_REVERT_SCHEMA_REVISION,
  });

/**
 * The `worker.git.*` partition over the Files module's Git read and write
 * hosts. It owns no service: those hosts' lifecycles and phase-5 stops stay
 * with the Files module. Production callers hold `worker.git.read` (CAN-4729)
 * and `worker.git.write` (CAN-4731), each write admitted by the core's
 * mutation fence first; `worker.git.diff.get` serves changed files only
 * (CAN-4103).
 * The worktree add/remove/prune instructions need
 * `worker.git.worktree.write` instead (CAN-7197), which only the desktop's
 * proven peer holds for create and source-change cleanup.
 */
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

/**
 * CAN-9912: the owner-only repository shadow pins. Bundled only: a pin is the
 * repository lock of the same manager the Git module's shadow writes take,
 * reached in process, never by re-entering dispatch.
 */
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

/**
 * The worker binding: the real L0 codec and nonce handshake over an in-process
 * duplex (doc 18 bundled discipline 1). The secret never leaves this process.
 * Both ends reassemble message parts, so a result larger than one frame
 * crosses as in-process callers get it (CAN-5630).
 */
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

/** The trusted owning core every worker request runs as, bundled or split. */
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
      // CAN-4730 E2-4: and the fenced writes its interface callers hold.
      'worker.filesystem.write',
      // CAN-4729: and the Git reads its interface callers hold.
      WORKER_GIT_GRANTS.read,
      // CAN-4731: and the fenced Git writes they hold.
      WORKER_GIT_GRANTS.write,
      // CAN-9221: and worktree create's checkout add, which only the
      // desktop's proven peer holds; the core refuses remove and prune.
      WORKER_GIT_GRANTS.worktreeWrite,
      // CAN-5088: the owning core forwards interface terminal calls.
      // CAN-9905: shell profile listing needs `worker.terminal.read` even
      // when PTY hosting is not composed (for example on Windows).
      ...(options.terminals
        ? WORKER_TERMINAL_CALLER_GRANTS
        : options.terminalProfiles
          ? WORKER_TERMINAL_PROFILE_CALLER_GRANTS
          : []),
      // CAN-9911 T03: and the plugin catalog publications its proven peer sends.
      ...(options.catalogCache
        ? [WORKER_CATALOG_CACHE_GRANTS.scan, WORKER_CATALOG_CACHE_GRANTS.write]
        : []),
      // CAN-9911: and worker catalog materialization sent by the proven owner.
      ...(options.catalogMaterialization
        ? [WORKER_CATALOG_GRANTS.read, WORKER_CATALOG_GRANTS.write]
        : []),
      // CAN-5089: and its code-graph builds and reads.
      ...(options.codeGraph ? WORKER_CODE_GRAPH_CALLER_GRANTS : []),
      // CAN-5087: and its script runs, reads and output streams.
      ...(options.scripts ? WORKER_SCRIPT_CALLER_GRANTS : []),
      // CAN-5086: and its workflow starts, reads and cancels.
      ...(options.pipelines ? WORKER_PIPELINE_CALLER_GRANTS : []),
      // CAN-5771: and the owner's host request settlement.
      ...(options.pipelines ? WORKER_PIPELINE_OWNER_GRANTS : []),
      // CAN-6995 S5c-1 & CAN-9909 B4: agent turn runs and daemon Claude worker runner.
      ...(options.agentTurns || options.claudeWorkerRunner
        ? [WORKER_AGENT_GRANTS.execute]
        : []),
      // CAN-9909: and worker-plane native subagent interruption.
      ...(options.delegationSubagentControl
        ? [WORKER_AGENT_SUBAGENT_CONTROL_GRANTS.interact]
        : []),
      // CAN-9909: and worker-plane provider platform support.
      ...(options.antigravityRuntime ? [ANTIGRAVITY_RUNTIME_GRANT] : []),
      ...(options.agentProviders ? [WORKER_AGENT_GRANTS.read] : []),
      // CAN-9909: and the provider usage snapshot its proven peer publishes.
      ...(options.agentProviderUsage
        ? [WORKER_AGENT_PROVIDER_USAGE_GRANT]
        : []),
      // CAN-9909: and the Copilot connection's attempt admission.
      ...(options.agentCopilotConnection
        ? [WORKER_AGENT_COPILOT_CONNECTION_GRANT]
        : []),
      // CAN-9909: and the provider facts its proven peer publishes.
      ...(options.agentProviderRegistry
        ? [WORKER_AGENT_GRANTS.read, WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT]
        : []),
      // CAN-9909: and the passive usage-limits snapshot its proven peer publishes.
      ...(options.agentUsageLock ? [WORKER_AGENT_USAGE_LOCK_GRANT] : []),
      ...(options.agentUsageLimits
        ? [
            WORKER_AGENT_GRANTS.usageRead,
            WORKER_AGENT_USAGE_LIMITS_PUBLISH_GRANT,
          ]
        : []),
      // CAN-9907: and the shared artifact source reads its proven peer sends.
      ...(options.sharedArtifactSource
        ? [WORKER_SHARED_ARTIFACT_GRANTS.read]
        : []),
      // CAN-9909 H: and the owner's agent host requests and portable helper
      // requests, where the helper host is composed. The core admits only
      // callers that hold worker.agent.host (the owner) before forwarding.
      ...(options.agentHelpers ? [WORKER_AGENT_GRANTS.host] : []),
      // CAN-9909: and the owner's sign-in verification retries, where the
      // sign-in attempts are composed (the host channel is core-plane).
      ...(options.agentSignIn ? [WORKER_AGENT_GRANTS.auth] : []),
    ],
  };
}

/**
 * The worker modules' operations, as a split core declares them for its
 * supervised worker process (CAN-5073). The worker graph declares exactly these.
 */
export const DAEMON_WORKER_MODULES: readonly SupervisedWorkerModule[] =
  Object.freeze([
    {
      name: 'worker.filesystem',
      definitions: {
        ...NONE,
        queries: {
          ...WORKER_FILESYSTEM_QUERY_DEFINITIONS,
          ...WORKER_FILESYSTEM_DOCUMENT_BYTES_QUERY_DEFINITIONS,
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
      // Split qualification has no worker-side access to the core's fence.
      // It keeps read-only v1 branch lists and cannot accept routed lists.
      // A split core advertises the executable revision (CAN-9905); the
      // write revisions stay bundled-only, so split write routing is unchanged.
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
  /** S4 pipeline execution reads and light writes in either daemon composition (CAN-3166). */
  readonly pipelineExecutionReads?: RuntimeModule;
  /** Daemon-only vault; never part of the Electron in-process graph. */
  readonly vault?: RuntimeModule;
  readonly credentials?: RuntimeModule;
  /** CAN-10238 CF-0r: the inert execution read; daemon-only, like the vault. */
  readonly executionSecrets?: RuntimeModule;
  /** CAN-10293: the peer-only family seed; daemon-only, like the vault. */
  readonly familySeed?: RuntimeModule;
  /**
   * CAN-4513 P9-S1b: the sealed Copilot import, peer-only; present only where
   * the compiled per-OS switch is on.
   */
  readonly copilotImport?: RuntimeModule;
  /** The owner's mutation fence (CAN-4730 E2-G): its publish operation. */
  readonly mutationFence?: RuntimeModule;
  /** The destructive lifecycle journal writer (CAN-9912 D3-3a), owner only. */
  readonly destructiveJournal?: RuntimeModule;
  /** Runs on the core before any forwarded worker instruction. */
  readonly instructionGuard?: RuntimeInstructionGuard;
  /** Runs on the core before any forwarded worker stream opens (CAN-8039). */
  readonly streamGuard?: RuntimeStreamGuard;
  /** Window tickets and terminal grants (CAN-8039): `core.client.window.*`. */
  readonly windowAdmission?: RuntimeModule;
  /** `core.integration.cloudAccount.*` once account authority is selected (CAN-6997). */
  readonly cloudAccount?: RuntimeModule;
  /** `core.plan.detected.list` over the data root, bundled or split. */
  readonly planDetected?: RuntimeModule;
  /** `core.plan.list` and `core.plan.get` over the data root, bundled or split. */
  readonly planReads?: RuntimeModule;
  /** `core.summary.get` and `core.worktree.*` reads over the data root (CAN-9912), bundled or split. */
  readonly worktreeReads?: RuntimeModule;
  /** `core.summary.regenerate` and `core.worktree.summary.refresh` on the daemon's summary schedule (CAN-9910). */
  readonly summaryWrites?: RuntimeModule;
  /** `core.worktree.activityEntities.list` over the data root (CAN-9912), bundled or split. */
  readonly worktreeActivity?: RuntimeModule;
  /** `core.activity.outputPolling.*` confined background output polling (CAN-9912). */
  readonly activityOutputPolling?: RuntimeModule;
  /** `core.activity.{bgProcess.stop,liveBgTasks.list,taskOutput.read}` (CAN-9912; wiring follows #12932). */
  readonly activityBgTasks?: RuntimeModule;
  /** `core.cloneJob.*` interactive clone job registry (CAN-9912; wiring follows #14696/#14443). */
  readonly cloneJobs?: RuntimeModule;
  /** `core.panelLayout.*` default templates and layout modes over the data root (CAN-9905). */
  readonly panelLayout?: RuntimeModule;
  /** `core.scriptActions.*` sole writer & scanner over the data root (CAN-9910). */
  readonly scriptActions?: RuntimeModule;
  /** `core.workspace.localRepository.*` add-repository reads (CAN-9912), bundled or split. */
  readonly localRepositories?: RuntimeModule;
  /** `core.memory.snapshot.list` over the data root's device-local memory. */
  readonly memoryMaintenanceReads?: RuntimeModule;
  /** `core.approval.*` rules, default-mode resolution and mode transitions (CAN-3166). */
  readonly approvalRules?: RuntimeModule;
  /**
   * `core.liveShareHost.*` (CAN-10120): the live-share host's grant list,
   * viewer admission and scoped viewer file reads. Bundled graph only: it
   * reads through this daemon's own filesystem scope readers.
   */
  readonly liveShareHost?: RuntimeModule;
  /**
   * `core.remoteControl.host.*` (CAN-10761): Remote Control set up through
   * the CLI: the host key, the on/off setting, pairing and paired devices.
   */
  readonly remoteControlHost?: RuntimeModule;
  /**
   * `core.liveShareComment.*` (CAN-10119): live share viewers' comments,
   * admitted with the host's grant list.
   */
  readonly liveShareComment?: RuntimeModule;
  /**
   * `core.liveShareTranscript.*` (CAN-10172): a viewer's read-only chats,
   * admitted with the host's grant list, where this daemon hosts the chat
   * storage (the agent-host rows, CAN-6995).
   */
  readonly liveShareTranscript?: RuntimeModule;
  /** CAN-9905: the one writer of external memory imports. */
  readonly memoryImport?: RuntimeModule;
  /** Read-only `core.config.*` queries over the data root (CAN-3166). */
  readonly configReads?: RuntimeModule;
  /** `core.memory.document.*` and `core.memory.item.*` Explorer CRUD (CAN-9910 M1a). */
  readonly memoryExplorer?: RuntimeModule;
  /** `core.memory.consolidation.status.get` over device-local memory (CAN-9910 M2a). */
  readonly memoryConsolidation?: RuntimeModule;
  /** `core.memory.snapshot.restore` over device-local memory (CAN-9910 M2a). */
  readonly memorySnapshotRestore?: RuntimeModule;
  /** `core.memory.{search,entry.get,entry.append,scopes.list,scope.events}` (CAN-9910 M1b). */
  readonly memorySync?: RuntimeModule;
  readonly memoryTools?: RuntimeModule;
  /** `core.memory.chats.learn` chat transcript learning (CAN-9910 M2c). */
  readonly memoryChatsLearn?: RuntimeModule;
  /** `core.memory.consolidation.{run,rebuild}` over device-local memory (CAN-9910 M2b). */
  readonly memoryConsolidationRun?: RuntimeModule;
  /** `core.bots.*` B1 registry, placement, settings, and event stream (CAN-9910). */
  readonly bots?: RuntimeModule;
  /** `core.bots.*` B2 monitors, proposals, and task-result delivery (CAN-9910). */
  readonly botsMonitorsProposals?: RuntimeModule;
  /** `core.bots.archive`, `.unarchive`, `.archive.progress`, `.delete` (CAN-9910 B3b). */
  readonly botsArchive?: RuntimeModule;
  /** `core.bots.legacyMigration.*` B3a legacy Orchestrator task migration (CAN-9910). */
  readonly botsLegacyMigration?: RuntimeModule;
  readonly botsGmail?: RuntimeModule;
  /** `core.bots.approvals.*` Bot-mode approvals and their notices (CAN-10157). */
  readonly botsApprovals?: RuntimeModule;
  /** `core.bots.work.*`, a Bot's work record and its check-ins. */
  readonly botsWork?: RuntimeModule;
  /** `core.bots.sharedUpdates.*` check, review and dismiss, shared Bots (CAN-9910 B4). */
  readonly botsShare?: RuntimeModule;
  /** `core.featureFlag.*`, the one feature flag evaluator (CAN-9905). */
  readonly featureFlags?: RuntimeModule;
  /** `core.featureFlag.labs.*`, Labs experiments over that evaluator (CAN-9905). */
  readonly labsExperiments?: RuntimeModule;
  /** CAN-9905: space notification policy + served campaign config. */
  readonly notifications?: RuntimeModule;
  /** CAN-9905: `core.feedback.*` turn ratings, outbox and org memory feedback. */
  readonly feedback?: RuntimeModule;
  /**
   * `core.bots.share.*` Share, Publish update, Stop sharing and a delete's
   * share steps (CAN-9910): only where the daemon's Cloud-account authority
   * is composed; the daemon is then the share record's one writer.
   */
  readonly botsShareWrites?: RuntimeModule;
  /**
   * `core.workspace.instructions.*` over the data root (CAN-8801, CAN-9912):
   * the bundled graph serves `.get` and `.update`; the split graph serves `.get`.
   */
  readonly workspaceInstructions?: RuntimeModule;
  /**
   * `core.workspace.repoRules.*` over the data root and the daemon's Git
   * reader (CAN-9912): the daemon is the workspace_repo_rules writer.
   */
  readonly workspaceRepoRules?: RuntimeModule;
  /** `core.workspace.externalProviderPresence.get` (CAN-9912 L6). */
  readonly externalProviderPresence?: RuntimeModule;
  /** `core.workspace.cowork.folder.check` (CAN-9912 L6). */
  readonly coworkFolderCheck?: RuntimeModule;
  /** `core.workspace.cowork.derived.ensure`: the workspace_derived writer (CAN-9912 L6). */
  readonly coworkDerivedDir?: RuntimeModule;
  /** Cowork (chat project) instructions, template share, and provisioning (CAN-9912 L6). */
  readonly coworkChatProject?: RuntimeModule;
  /**
   * `core.initiatedWork.source.get` and `core.initiatedWork.source.list` over
   * the data root (CAN-9076, CAN-9910), bundled or split; binding an
   * organization's hooks stays with Electron main.
   */
  readonly hookSources?: RuntimeModule;
  /**
   * `core.hookConfig.*` over the data root and W5 host (CAN-9909), bundled or
   * split.
   */
  readonly hookConfig?: RuntimeModule;
  /**
   * The annotation document and thread reads over the data root (CAN-4735),
   * bundled or split.
   */
  readonly annotationReads?: RuntimeModule;
  /**
   * The annotation writes (CAN-4735), composed only where the ownership rows
   * name the daemon file_annotations' writer; no production build's do.
   */
  readonly annotationWrites?: RuntimeModule;
  /** Pipeline package installs/readiness reads and dismissals store (CAN-9910 S6). */
  readonly pipelinePackages?: RuntimeModule;
  /** Pipeline model alias choices (CAN-9910 P1a). */
  readonly pipelinePreferences?: RuntimeModule;
  /**
   * `core.archive.container.list` over the data root (CAN-4098), bundled or
   * split.
   */
  readonly archiveReads?: RuntimeModule;
  /** An archived container's chat list and viewer tab (CAN-9912), read-only. */
  readonly archiveChatReads?: RuntimeModule;
  /**
   * An archived container's pipeline execution reads (CAN-9910 s20v2), on
   * the list's grant.
   */
  readonly archiveExecutionReads?: RuntimeModule;
  /** Archived container lock update and restore (CAN-9912), gated on archived_containers ownership. */
  readonly archiveWrites?: RuntimeModule;
  /** Peer-only lock and purge commits under the desktop archive locks. */
  readonly archiveStorage?: RuntimeModule;
  /** Archived container permanent deletion (CAN-9912), gated on archived_containers ownership. */
  readonly archiveDelete?: RuntimeModule;
  /** Work Entry create and delete (CAN-9912), gated on work_entries ownership. */
  readonly workEntryLifecycleWrites?: RuntimeModule;
  /** Worktree archive recovery operations (CAN-9912), gated on recovery namespace ownership. */
  readonly worktreeRecovery?: RuntimeModule;
  /** The plugin cache's source list, read-only (CAN-9057); the writes stay with Electron main. */
  readonly catalogSourceList?: RuntimeModule;
  /** `core.config.providerCarryover.get`, read-only (CAN-9909). */
  readonly providerCarryover?: RuntimeModule;
  /** Project workflow discovery and its share-link catalog (CAN-9910 S1). */
  readonly pipelineProjects?: RuntimeModule;
  /** The skill list, read-only, for the launching desktop's peer (CAN-4483). */
  readonly skillCatalogList?: RuntimeModule;
  /** CAN-9911: sole `<data>/skills` writer instructions and peer host channel. */
  readonly skillCatalogWrites?: RuntimeModule;
  readonly skillHost?: RuntimeModule;
  /** Local MCP server lifecycle & probes (CAN-3166 S11a). */
  readonly mcpServers?: RuntimeModule;
  readonly mcpServerManagement?: RuntimeModule;
  /** `core.catalog.skill.shared.*` cloud reads and public links (CAN-9911 S2). */
  readonly skillShared?: RuntimeModule;
  /** `core.catalog.plugin.shared.*` cloud CRUD ops (CAN-9911). */
  readonly pluginShared?: RuntimeModule;
  /** `core.publication.comment.{create,reply,update}` cloud writes (CAN-10301). */
  readonly publicationComments?: RuntimeModule;
  /** The comments registry, its poller, list, markSeen and watch (CAN-10301 A2). */
  readonly publicationCommentWatch?: RuntimeModule;
  /** `core.catalog.mcpServer.proxy.*` and the proxy host channel (CAN-9911). */
  readonly mcpProxyPort?: RuntimeModule;
  /** `core.orgProject.catalog.*` catalog owner (CAN-9912 L6 A1). */
  readonly orgProjectCatalog?: RuntimeModule;
  /** `core.workspace.personalUpgrade.{status,convert}` (CAN-9912 L6), gated on personal_organization_upgrade ownership. */
  readonly personalUpgradeConversion?: RuntimeModule;
  /** `core.workspace.personalUpgrade.{hostRequests,hostRespond}` peer callback channel (CAN-9912 L6). */
  readonly personalUpgradeHost?: RuntimeModule;
  /** `core.orgProject.links.*` device-private links (CAN-10302). */
  readonly orgProjectLinks?: RuntimeModule;
  /** `core.orgProject.memberMultiRepo.create` (CAN-9912 Path C). */
  readonly orgMemberMultiRepo?: RuntimeModule;
  /** `core.workspace.sharedMultiRepo.{getCreation,listCreations}` read-only journal reads (CAN-9912). */
  readonly sharedMultiRepoCreations?: RuntimeModule;
  /** `core.workspace.sharedMultiRepo.prepare` (CAN-9912 L6). */
  readonly sharedMultiRepoPrepare?: RuntimeModule;
  /** `core.workspace.sharedMultiRepo.create` (CAN-9912 L6). */
  readonly sharedMultiRepoCreate?: RuntimeModule;
  /** `core.slack.interestBlockList.*`, the Slack interest block list (CAN-9910). */
  readonly slackInterestBlockList?: RuntimeModule;
  /** `core.appAdvisor.{instructions,settings}.*`, Orchestrator instructions and settings (CAN-9910). */
  readonly appAdvisorWorkspace?: RuntimeModule;
  /** `core.workEntry.autoDelete.*`, work entry auto-delete arm store (CAN-9905). */
  readonly workEntryAutoDelete?: RuntimeModule;
  /** `core.share.resolve`, the deep-link landing's share read (CAN-9913 L7). */
  readonly share?: RuntimeModule;
  /** `core.chat.transfer.list`, Cloud only (CAN-9199 L2 T1). */
  readonly chatTransfer?: RuntimeModule;
  /** `core.memory.orgFeedback.get`, Cloud only (CAN-9910). */
  readonly orgMemoryFeedback?: RuntimeModule;
  readonly pipelineShared?: RuntimeModule;
  /**
   * The share pickers' organization and team lists and the cloud runs
   * availability, Cloud only (CAN-9910).
   */
  readonly pipelineShareTargets?: RuntimeModule;
  /** `core.automation.shared.*` cloud reads, writes and public links (CAN-9910). */
  readonly automationShared?: RuntimeModule;
  /** `core.slack.interestTerms.*`, the Slack interest profile sync and tab (CAN-9910). */
  readonly slackInterestTerms?: RuntimeModule;
  /** Plugin and marketplace reads and operation-progress stream (CAN-3166 S8). */
  readonly pluginReads?: RuntimeModule;
  /** MCP curated catalog, remote image cache, read-only removal candidates and inspection, and recommended connectors (CAN-3166 S11b). */
  readonly catalogMcpCurated?: RuntimeModule;
  /** The catalog snapshot and selections, with main's interim facts (CAN-9911 T05). */
  readonly catalogSelection?: RuntimeModule;
  /** The org shared connections relay, `core.integration.sharedConnection.*` (CAN-9911). */
  readonly integrationSharedConnections?: RuntimeModule;
  /** The catalog install alias on the T08 install service (CAN-9911 I3). */
  readonly catalogPluginInstall?: RuntimeModule;
  /** Curated Cowork blueprint catalog (CAN-9199 S38). */
  readonly catalogBlueprints?: RuntimeModule;
  /** Local Agent definitions (`core.agentDefinitions.*`), bundled or split (CAN-3166). */
  readonly agentDefinitions?: RuntimeModule;
  /** Local plugin and marketplace writes for the launching desktop peer (CAN-3166 S9). */
  readonly pluginMutation?: RuntimeModule;
  /** Installed-item uninstall and its host channel (CAN-9911 L5). */
  readonly installedItemUninstall?: RuntimeModule;
  readonly pluginWrites?: RuntimeModule;
  /**
   * MCP harness install records and the provider connector read (CAN-3166
   * S14); the daemon is the record file's one writer.
   */
  readonly mcpHarnessInstalls?: RuntimeModule;
  /** Desktop invocable inventory cache reads, rebuilds and selection resolution (CAN-9911). */
  readonly invocableInventory?: RuntimeModule;
  /** The local Collection store (CAN-9911 T02); the daemon is its one writer. */
  readonly catalogCollections?: RuntimeModule;
  /**
   * Hosted Collection sharing (CAN-9911 T04), under the daemon's cloud
   * account; its share links go through catalogCollections' store.
   */
  readonly collectionShared?: RuntimeModule;
  /**
   * Collection entry delete and the management read (CAN-9911 S-E1), over
   * catalogCollections' store and the daemon's operation ledger.
   */
  readonly catalogCollectionEntries?: RuntimeModule;
  /** Pre-publication receipts on the Collection installer's desktop lease. */
  readonly collectionReceipts?: RuntimeModule;
  /** Catalog source upsert and delete for main's peer (CAN-9911 L5). */
  readonly catalogSourceWrites?: RuntimeModule;
  /** Removing a published custom skill's private cloud copy (CAN-9911). */
  readonly catalogEntryUnpublish?: RuntimeModule;
  /** Sole-owner capability & pipeline package analysis registry (CAN-9911). */
  readonly packageAnalysis?: RuntimeModule;
  /** Stars the build brand's repository with the bundled `gh` (CAN-9907). */
  readonly integrationSourceRepository?: RuntimeModule;
  /** Probes candidate Linear API tokens; stores nothing (CAN-9905). */
  readonly integrationCredentialValidate?: RuntimeModule;
  /** Every Cloud request of the desktop's sign-in (CAN-9905). */
  readonly cloudAccountSignIn?: RuntimeModule;
  /** Searches Linear issues over the mirrored Linear token (CAN-9905). */
  readonly integrationLinearIssuesSearch?: RuntimeModule;
  /** Whether the Linear family holds a copy, without it (CAN-10593). */
  readonly integrationLinearCredentialPresence?: RuntimeModule;
  readonly integrationLinearCredentialSave?: RuntimeModule;
  /** The AI gateway key custody, inert while its rows are reserved (CAN-10597). */
  readonly integrationModelGatewayCustody?: RuntimeModule;
  /**
   * `core.providerAuth.*` (CAN-9909 A3); the daemon is the one writer of the
   * native Claude and Codex auth state.
   */
  readonly providerAuth?: RuntimeModule;
  /** `core.runtime.setup.get`, the setup report `daemon status` prints (CAN-10778). */
  readonly runtimeSetup?: RuntimeModule;
  readonly automationStore?: RuntimeModule;
  /** Sole writer of App Advisor watcher stores (CAN-9910 advwatch S2). */
  readonly watcherStore?: RuntimeModule;
  /** CAN-9911: sole writer of `<data>/chat-plugins` (`chat_plugins`). */
  readonly chatPlugins?: RuntimeModule;
  /** Code-review manual generation and open-view poll clock (CAN-9910). */
  readonly reviewControl?: RuntimeModule;
  /** Automation run archive reads (CAN-9910 S8). */
  readonly automationRuns?: RuntimeModule;
  /** AI Gateway model catalog refresh (CAN-9909); the daemon owns the cache. */
  readonly modelGatewayCatalog?: RuntimeModule;
  /**
   * Model harness assignments over main's published catalog (CAN-9905,
   * CAN-5092); the overrides file's one writer.
   */
  readonly modelHarnessAssignments?: RuntimeModule;
  /**
   * `core.ollama.*` (CAN-9909 P1); the daemon is the one writer of the
   * managed Ollama server, its port and model cache.
   */
  readonly ollama?: RuntimeModule;
  /**
   * `core.cursor.connection.*` (CAN-9909); the daemon is the one writer of
   * `cursorEnabled` and Cursor setup admission.
   */
  readonly cursorConnection?: RuntimeModule;
  /**
   * `core.opencode.*` (CAN-9909); the daemon is the one writer of
   * `opencodeEnabled` and owns setup admission, enable, disable and status.
   */
  readonly opencode?: RuntimeModule;
  /**
   * `core.dictation.model.*` and `core.voice.model.*` (CAN-9909); the daemon
   * is the single writer of `<dataRoot>/dictation/models` and `.staging/`.
   */
  readonly speechModels?: RuntimeModule;
  /**
   * Claude Mod admission reads and preference-backed updates (CAN-9911).
   * Composed alongside `preferences` for the launching desktop's proven peer.
   */
  readonly claudeMods?: RuntimeModule;
  /**
   * `core.workspace.item.{get,list,import,delete}` for code-workspace
   * attachments over the data root (CAN-9912), bundled or split; notes and
   * prompts stay with Electron main (CAN-4735).
   */
  readonly workspaceItems?: RuntimeModule;
  /**
   * `core.workspace.context.{get,set,syncAccount,events}` over the data root
   * (CAN-9912), bundled or split.
   */
  readonly workspaceContext?: RuntimeModule;
  /**
   * `core.cost.scope.get` and `core.cost.chat.get` over the data root
   * (CAN-9231), bundled or split; Electron main keeps every cost index write.
   */
  readonly costReads?: RuntimeModule;
  /**
   * The Agent Ledger store and its journals (CAN-9905 LG-2a), whose only
   * writer is this daemon, bundled or split.
   */
  readonly ledgerStore?: RuntimeModule;
  /** The Agent Ledger service and host channel (CAN-9905 LG-3a). */
  readonly ledger?: RuntimeModule;
  /** The Agent Ledger lifecycle and session-end sweep (CAN-9905 LG-3b1). */
  readonly ledgerLifecycle?: RuntimeModule;
  /** Shared custom Agent operations (`core.agentSharing.*`), bundled or split (CAN-9909). */
  readonly agentSharing?: RuntimeModule;
  /** Deferred tools search/load and host bridge (`core.agent.deferredTools.*`), bundled or split (CAN-9909). */
  readonly agentDeferredTools?: RuntimeModule;
  /** Electron main's Claude CLI and Codex app-server PID records (CAN-9909). */
  readonly agentProcessPids?: RuntimeModule;
  readonly claudeTerminal?: RuntimeModule;
  /** CAN-9905: daemon-owned Claude terminal sessions and their forwarded hooks. */
  readonly claudeTerminalHooks?: RuntimeModule;
  /** CAN-9909 P4a: Codex reconstruction seeds, their single writer. */
  readonly agentCodexSeeds?: RuntimeModule;
  readonly codexSpeed?: RuntimeModule;
  /** CAN-9909 W-a1': Claude worker runtime folders, their single writer. */
  readonly agentClaudeWorkerRuntime?: RuntimeModule;
  /** CAN-9909: delegated command output spools, their single writer. */
  readonly agentCommandSpools?: RuntimeModule;
  /** CAN-9909: the usage-limited chats registry, its single writer. */
  readonly agentUsageLimitedChats?: RuntimeModule;
  readonly agentSecrets?: RuntimeModule;
  /** CAN-9911: skill share nudges and skill use counts, their single writer. */
  readonly skillShareNudges?: RuntimeModule;
  /** CAN-9911: repeat-task skill suggestions, their single writer. */
  readonly skillSuggestions?: RuntimeModule;
  /** Electron main's PR watcher refresh ledger (CAN-9912). */
  readonly githubRefreshLedger?: RuntimeModule;
  /** The legacy PR split map read; main stays its writer (CAN-9912 row 21). */
  readonly githubSplitMap?: RuntimeModule;
  /** Commit message generation over worktree Git + daemon helper host (CAN-9912 L6). */
  readonly githubCommitMessages?: RuntimeModule;
  /** Automatic task branch naming over W5 + Git + daemon helper host (CAN-9912 L6). */
  readonly worktreeBranchNaming?: RuntimeModule;
  /** PR split workflow lock & lifecycle coordination (CAN-9912 L6). */
  readonly githubSplitWorkflow?: RuntimeModule;
  /** CAN-9912 L6: user-only worktree discard describe & project deletion discard describe. */
  readonly worktreeDiscardDescribe?: RuntimeModule;
  /** CAN-9912 L6: user-only worktree discard execute (storage-ownership gated). */
  readonly worktreeDiscardExecute?: RuntimeModule;
  /** Account proxy session attribution registry (CAN-9912 L6 row 33). */
  readonly accountProxySessionAccounts?: RuntimeModule;
  readonly accountProxyDesktop?: RuntimeModule;
  /** Live read-only worktree PR status (CAN-9912 row 16, github:get-pr-state). */
  readonly githubWorktreeStatus?: RuntimeModule;
  /** Read-only worktree removal source admission (CAN-9912 L6 row 67). */
  readonly worktreeRemovalAdmission?: RuntimeModule;
  /** External project imports ledger (CAN-9912 L6). */
  readonly externalProjectLedger?: RuntimeModule;
  /** Foreign activity carryover ledger and projection (CAN-9912 L6). */
  readonly foreignActivity?: RuntimeModule;
  /** CAN-9912 S3f: the PR poller, inert until the S4 cutover. */
  readonly githubPrPoller?: RuntimeModule;
  /**
   * `core.catalog.mcpAccount.*` daemon-served cloud operations (CAN-3166 S12):
   * read queries (`get`, `list`, `tools.listUpstream`) and narrow-grant writes
   * (`remove`, `disconnect`, `tools.set`) backed by the daemon's vault API key.
   * Credential-bearing writes (`start`, `update`), account-bound polling
   * (`await`), and `refs.rewrite` stay in Electron main.
   */
  readonly mcpAccountOps?: RuntimeModule;
  /** Delegation control instructions and proven-owner host requests (CAN-9909). */
  readonly delegationControl?: RuntimeModule;
  /**
   * `core.observability.audit.list`, `core.observability.usage.query` and
   * `core.observability.summary.get` (tab summaries) over the data root
   * (CAN-9905), bundled or split; Electron main keeps every observability
   * write, live overview reads and the audit list's enrichment.
   */
  readonly observabilityReads?: RuntimeModule;
  /** The diagnostics log's one writer (CAN-9905). */
  readonly observabilityDiagnostics?: RuntimeModule;
  /** `core.managedDelegation.*` read queries and change streams over the data root (CAN-3166). */
  readonly delegationReads?: RuntimeModule;
  readonly identity: CanopyRuntimeIdentity;
  /** Extra core services; tests use one to drive health-change events. */
  readonly services?: readonly RuntimeService[];
  /**
   * The W5 qualification host's core services (W5b) and modules, such as the
   * trusted record port (W6g), W5e's `core.events` (CAN-5497) and the
   * `core.workspace.*` metadata commands over W5d1's command cores (W7a-3,
   * CAN-5548). Production composes none.
   */
  readonly w5?: {
    readonly services: readonly RuntimeService[];
    readonly modules?: readonly RuntimeModule[];
  };
  /** The runtime's epoch when a composed journal shares it (W5e). */
  readonly daemonEpoch?: string;
  /** Each core service's start time, for the startup timing log (CAN-9855). */
  readonly onServiceStart?: (name: string, durationMs: number) => void;
}

export interface CanopyDaemonGraphOptions extends DaemonCoreOptions {
  readonly filesystem: CanopyDaemonFilesystemOptions;
  /** Hosts over the Files module's Git read and write hosts; never a second host. */
  readonly git: RecordedWorkerGitHosts;
  readonly gitCreation?: WorkerGitRepositoryCreationHost;
  /** The settings read and reference repository status owner (CAN-9912). */
  readonly workspaceReferenceRepo?: RuntimeModule;
  /** Test seam for observing the binding; production uses the default. */
  readonly createWorkerPair?: () => Promise<CanopyFramedPair>;
  /**
   * `worker.terminal.*` over the supervised terminal host (CAN-5088; on
   * Windows CAN-5091). The bundled composition only.
   */
  readonly terminals?: RuntimeModule;
  /**
   * `worker.terminal.profile.list`: shell profile discovery on macOS, Linux,
   * and Windows without requiring a PTY host (CAN-9905). Bundled composition.
   */
  readonly terminalProfiles?: RuntimeModule;
  /**
   * `worker.catalog.cache.*`: the daemon's single writer of the plugin
   * catalog and cache index (CAN-9911 T03). The bundled composition only.
   */
  readonly catalogCache?: RuntimeModule;
  /**
   * `worker.catalog.{materialize,materialization.get,materialization.release}`:
   * the daemon's sole owner of catalog materializations and in-process MCP
   * secret grant redemption (CAN-9911). The bundled composition only.
   */
  readonly catalogMaterialization?: RuntimeModule;
  /**
   * `worker.codeGraph.*` over budgeted graph hosts (CAN-5089; on Windows
   * CAN-5091). The bundled composition only.
   */
  readonly codeGraph?: RuntimeModule;
  /**
   * `worker.script.*` over a script worker in the daemon (CAN-5087; on
   * Windows CAN-5091). The bundled composition only.
   */
  readonly scripts?: RuntimeModule;
  /**
   * `core.worktree.setup.cancel` over the scripts module's worker, where the
   * desktop peer holds `core.worktree.write` (CAN-4737). The bundled
   * composition only.
   */
  readonly worktreeSetup?: RuntimeModule;
  /**
   * `core.initiatedWork.hookRun.*` over the daemon's own execution processes
   * (CAN-3166). The bundled composition only.
   */
  readonly hookRuns?: RuntimeModule;
  /** The hook queue and hook chat claims over the ledger (CAN-9909 H2 A). */
  readonly hookQueue?: RuntimeModule;
  /**
   * `core.script.definition.list` and `.get` with the scripts module
   * (CAN-7973). The bundled composition only.
   */
  readonly scriptDefinitions?: RuntimeModule;
  /**
   * `core.pullRequest.get`, `.list` and `.mergeQueue.get` over the daemon's
   * GitHub read broker (CAN-4109). The bundled composition only.
   */
  readonly pullRequestReads?: RuntimeModule;
  /** `core.integration.github.repositories.read` (CAN-9912 L6), peer only. */
  readonly githubRepositories?: RuntimeModule;
  /**
   * `core.integration.get`, `list`, `resource.list` and `resource.get`
   * (CAN-9907 L0). The bundled composition only.
   */
  readonly integrationConnections?: RuntimeModule;
  /**
   * `worker.pipeline.execution.*` over a supervised pipeline host
   * (CAN-5086; on Windows CAN-5091). The bundled composition only.
   */
  readonly pipelines?: RuntimeModule;
  /**
   * `core.execution.status.*` over the daemon's execution accounting
   * (CAN-5627). The bundled composition only.
   */
  readonly execution?: RuntimeModule;
  /**
   * `core.operation.*` over the daemon's operation ledger (CAN-5092), only
   * where compiled ownership makes the daemon its writer. The bundled
   * composition only; production composes none.
   */
  readonly operations?: RuntimeModule;
  /**
   * `core.pipeline.definition.*` over the local store (CAN-5092 S1b), only
   * where the trusted seam makes the daemon the definitions' writer. The
   * bundled composition only; production composes none.
   */
  readonly pipelineDefinitions?: RuntimeModule;
  /**
   * The preferences document and its `core.events` (CAN-8106), only where the
   * rows make the daemon the preferences writer. The bundled composition
   * only; production composes none.
   */
  readonly preferences?: readonly RuntimeModule[];
  /**
   * The agent host (CAN-6995 S6c), only where the ownership rows hand the
   * daemon every agent namespace. The bundled composition only; production
   * composes none.
   */
  readonly agentHost?: {
    readonly service: RuntimeService;
    readonly modules: readonly RuntimeModule[];
  };
  /**
   * The agent worker (CAN-6995 S5b), only where the ownership rows hand the
   * daemon every agent namespace and the trusted seam composes it. The
   * bundled composition only; production composes none.
   */
  readonly agentWorker?: RuntimeService;
  /**
   * The approval-pending broker (CAN-6995 S4), only where the daemon is the
   * agent host. The bundled composition only; production composes none.
   */
  readonly approvalPending?: RuntimeModule;
  /**
   * The agent worker's turn runs (CAN-6995 S5c-1), composed with it and
   * only with it. The owning core then holds `worker.agent.execute`.
   */
  readonly agentTurns?: RuntimeModule;
  /**
   * Worker-plane native subagent interrupt (`worker.agent.subagent.interrupt`,
   * CAN-9909). Bundled composition only.
   */
  readonly delegationSubagentControl?: RuntimeModule;
  /**
   * Worker-plane provider platform support
   * (`worker.agent.provider.platform.get`, CAN-9909). Bundled composition only.
   */
  readonly agentProviders?: RuntimeModule;
  /**
   * The provider usage snapshot (`worker.agent.providerUsage.*`, CAN-9909)
   * Electron main publishes. Bundled composition only.
   */
  readonly agentProviderUsage?: RuntimeModule;
  /**
   * The Copilot connection's attempt admission
   * (`worker.agent.copilotConnection.*`, CAN-9909). Bundled composition only.
   */
  readonly agentCopilotConnection?: RuntimeModule;
  readonly agentUsageLock?: RuntimeModule;
  /**
   * The passive usage-limits snapshot (`worker.agent.usageLimits.*`, CAN-9909)
   * Electron main publishes. Bundled composition only.
   */
  readonly agentUsageLimits?: RuntimeModule;
  /**
   * The provider registry (`worker.agent.provider.list` and
   * `worker.agent.provider.facts.publish`, CAN-9909) serving the facts
   * Electron main publishes. Bundled composition only.
   */
  readonly agentProviderRegistry?: RuntimeModule;
  /**
   * Shared artifact source reads (`worker.sharedArtifact.source.*`, CAN-9907).
   * Bundled composition only.
   */
  readonly sharedArtifactSource?: RuntimeModule;
  readonly antigravityRuntime?: RuntimeModule;
  /**
   * The helper owner channel (CAN-9909 B1): `worker.agent.hostRequests` and
   * its respond, composed with the operation ledger. Only the owner holds
   * `worker.agent.host`.
   */
  readonly agentHelpers?: RuntimeModule;
  /**
   * Provider sign-in attempts (CAN-9909): the worker plane's
   * `worker.agent.signIn.run` and `.retryVerification`, and the core plane's
   * sign-in host channel (`core.agent.signInHost.*`) the owner answers under
   * its own connection and lease.
   */
  readonly agentSignIn?: {
    readonly coreModule: RuntimeModule;
    readonly workerModule: RuntimeModule;
  };
  /**
   * The daemon Claude worker runner (CAN-9909 B4 Batch 1): core control plane
   * (`core.agent.claudeWorker.{stage,cancel,get}`) and worker execution plane
   * (`worker.agent.claudeWorker.{run,result}`), owner only.
   */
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
    // CAN-9912: combine, retry and split, refused as on the desktop host.
    createCoreCompositionRefusalModule(),
    createSessionSnapshotModule(),
    // CAN-9912: wire workspace imports, refused as on the desktop host.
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
    ...(options.integrationLinearIssuesSearch
      ? [options.integrationLinearIssuesSearch]
      : []),
    ...(options.integrationLinearCredentialSave
      ? [options.integrationLinearCredentialSave]
      : []),
    ...(options.integrationLinearCredentialPresence
      ? [options.integrationLinearCredentialPresence]
      : []),
    ...(options.integrationModelGatewayCustody
      ? [options.integrationModelGatewayCustody]
      : []),
    ...(options.providerAuth ? [options.providerAuth] : []),
    ...(options.runtimeSetup ? [options.runtimeSetup] : []),
    ...(options.automationStore ? [options.automationStore] : []),
    ...(options.watcherStore ? [options.watcherStore] : []),
    ...(options.chatPlugins ? [options.chatPlugins] : []),
    ...(options.reviewControl ? [options.reviewControl] : []),
    ...(options.automationRuns ? [options.automationRuns] : []),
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
// CAN-9912: a cancelled branch list or destructive journal inspection answers
// only once its handler, and any probe or write it started, has settled; a
// cancelled Cowork rollback only once its restore and store-lock release have
// finished.
const DAEMON_DRAINED_QUERIES: { drainedQueries: ReadonlySet<string> } = {
  drainedQueries: new Set([
    'worker.git.branch.list',
    'core.worktree.recovery.journal.read',
    'core.workspace.item.rollbackPromoted',
  ]),
};

/**
 * The bundled `core+worker` graph the daemon serves. Its `localWorker` is the
 * transport dispatch records use once core execution is placed here (CAN-5092).
 */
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
      // CAN-8939: core.review.get over the recorded Git hosts' review host.
      // Bundled only: the split daemon has no Git reader of its own.
      createCoreReviewReadModule(options.git.review),
      createCoreRepoShadowPinModule(options.git.repoShadow),
      // CAN-9912: its probes send the health shadow ensure above, outside W5.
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
    // Control-plane connections are interfaces, except the proven owner (CAN-5771); the host resolves this, never the caller.
    principalFor: daemonPrincipalFor,
    // The second dispatcher re-checks the same definition after forwarding.
    // Only its private transport gets this grant. The public worker caller
    // remains unprivileged and streamGuard checks the original principal.
    workerCaller: options.agentSessionEvents
      ? {
          ...workerCaller,
          grants: [...workerCaller.grants, SESSION_EVENTS_OWNER],
        }
      : workerCaller,
    workerBinding,
    // Check the original principal. Every call inside the binding carries
    // the core's Git grants, including calls from read-only clients.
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
      // CAN-9909 B4: only the proven desktop owner reaches worker.agent.claudeWorker.result.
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
  /** The route to the supervised worker process; its supervisor attaches each start. */
  readonly worker: SupervisedLocalWorker;
}

/**
 * The split composition (CAN-5073): the same `core+worker` graph and
 * manifest, with the worker modules in a supervised `--profile worker`
 * process behind a socket or pipe binding instead of the in-process pair.
 */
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

/** The `--profile worker` graph a split daemon supervises: the worker modules only. */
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

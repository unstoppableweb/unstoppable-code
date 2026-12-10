import {
  dataDirectoryOverride,
  isDevelopmentOrTestBuild,
} from '@canopy/core-runtime/node/build-identity';
import {
  createLegacyPatGenerationReader,
  createIntegrationCredentialModule,
} from '@canopy/core-runtime/node/vault';
import {
  acquireW5RootPresence,
  listW5RootPresencePeerRecords,
  type W5RootPresence,
} from '@canopy/core-platform/w5-root-presence';
import {
  createDaemonVault,
  createGitHubCredentialAuthority,
  createGitHubCredentialFenceStore,
  type GitHubCredentialAuthority,
  type GitHubCredentialIdentity,
  createVaultModule,
  type DaemonVault,
} from '@canopy/core-runtime/node/vault';
import type { PlatformSecretProtectionServices } from '@canopy/core-runtime';
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createExecutionProcessServices,
  createPlatformEndpointServices,
  deriveLocalAuthorityIdentity,
  type GitReadSelections,
  hostLocalAuthorityObservation,
  hostPlatformOperatingSystem,
  hostPlatformServices,
  LocalAuthorityIdentityError,
  loadWindowsPipeSecurity,
  windowsPrincipalObserver,
  type LocalAuthorityIdentity,
  type NativeSecretProtectionOwner,
} from '@canopy/core-platform';
import {
  CanopyOperationError,
  createSupervisedLocalWorker,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
  type CanopyDispatcher,
  type CanopyRuntime,
  type PlatformOperatingSystem,
  type PlatformServices,
  type RuntimeInstructionGuard,
  type RuntimeModule,
  type RuntimeProfileGraph,
  type RuntimeService,
  type ShutdownReport,
  type WorkerBindingDefinitions,
} from '@canopy/core-runtime';
import {
  composeCanopyControlReplyFits,
  createCanopyOwnerProofVerifier,
  createCanopyOwnerHandover,
  createFilesystemScopeResolver,
  prepareCanopyDaemonRuntimeDirectory,
  type CanopyDaemonHeldClaim,
  publishCanopyDaemon,
  readNativeRootIdentity,
  readRecordedWorktreeIds,
  serveCanopyDaemonControlPlane,
  type CanopyControlConnectionIdentity,
  type CanopyControlStreamSession,
  type CanopyObligationRegistry,
  worktreeFenceKey,
} from '@canopy/core-runtime/node';
import {
  createRecordedWorkerGitHosts,
  createGitHubCredentialLeasePort,
  type GitHubCredentialLeasePort,
  type GitRepositoryReader,
} from '@canopy/core-runtime/node/git';
import {
  CORE_OPERATION_CALLER_GRANTS,
  CORE_OPERATION_OPERATIONS,
  createCoreOperationModule,
  createDaemonOperationService,
  DAEMON_OPERATION_LEDGER_PLATFORMS,
  isDaemonOperationLedgerOwner,
} from '@canopy/core-runtime/node/operations/daemon';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import {
  CORE_PIPELINE_DEFINITION_CALLER_GRANTS,
  CORE_PIPELINE_DEFINITION_OPERATIONS,
  createCorePipelineDefinitionModule,
  createDaemonPipelineDefinitionHost,
  isDaemonPipelineDefinitionOwner,
  type DaemonPipelineDefinitionHostOptions,
} from '@canopy/core-runtime/node/pipeline/daemon';
import { createPipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { isDaemonPreferencesWriter } from '@canopy/core-runtime/node/preferences/daemon-writer-row';
import type { PreferenceMigrationLedger } from '@canopy/core-runtime/node/preferences/domain';
import { isAgentDaemonHostingRequired } from '@canopy/core-runtime/node/agent/hosting';
import {
  createW5RecordPortModule,
  W5_RECORD_PORT_GRANTS,
  W5_RECORD_PORT_OPERATIONS,
} from '@canopy/core-runtime/node/w5/record-port';
import type { W5CommitLogHostPort } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import { createWorktreeResidueModule } from '@canopy/core-runtime/node/worktree/residue';
import {
  CORE_PLAN_DETECTED_CALLER_GRANTS,
  createCorePlanDetectedModule,
  createCorePlanReadModule,
  createDaemonDetectedPlansPathResolver,
  installDetectedPlansPathResolver,
} from '@canopy/core-runtime/node/plans';
import {
  CORE_WORKSPACE_READ_OPERATIONS,
  createCoreWorkspaceReadModule,
  createCoreWorkspaceReadsLoader,
  type CoreWorkspaceReadsLoader,
  type CoreWorkspaceReadsOptions,
} from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import { isW5DaemonHostingRequired } from '@canopy/core-runtime/node/w5/storage-binding';
import { W5CommitLogError } from '@canopy/core-runtime/node/w5/commit-log/errors';
import { installDaemonWorktreeRowSource } from './worktree-row-source';
import {
  createW5HostedMetadataModule,
  type W5HostedMetadataModuleOptions,
  W5_HOSTED_METADATA_OPERATIONS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/module';
import {
  createW5HostedHookPauseModule,
  W5_HOSTED_HOOK_PAUSE_OPERATIONS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/hook-pause-module';
import {
  createW5HostedHookSettingsModule,
  DAEMON_HOOK_SETTINGS_CALLER_GRANTS,
  W5_HOSTED_HOOK_SETTINGS_OPERATIONS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/hook-settings-module';
import {
  createCanopyStartupClaimPort,
  type CanopyStartupClaimPort,
} from '@canopy/core-transport/node';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  CATALOG_GRANTS,
  CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
  CORE_CLIENT_WINDOW_GRANTS,
  CORE_CLIENT_WINDOW_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_EVENT_FAMILY,
  CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_GRANTS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  CORE_WORKSPACE_METADATA_GRANTS,
  WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyRuntimeDescriptor,
  MUTATION_FENCE_GRANTS,
} from '@canopy/protocol/canopy-core';
import type { CanopyDaemonArguments } from './arguments';
import type { DaemonMigrationHook } from './migration';
import {
  awaitingOwnerLogLine,
  createMutationFenceGuard,
  createMutationFenceModule,
  createMutationFenceRegistry,
  daemonWorktreeRootLookup,
} from './mutation-fence';
import type { DaemonFilesystemWatchOptions } from './filesystem-watch';
import {
  flushDirectory,
  flushDirectorySync,
} from '@canopy/core-platform/directory-flush';
import type { ExecutionHostShellCommand } from '@canopy/core-platform/execution-host';
import {
  createCanopyDaemonGraph,
  createCanopyDaemonSplitGraph,
  DAEMON_WORKER_MODULES,
  type CanopyDaemonGraphOptions,
  DAEMON_OWNER_PRINCIPAL_ID,
  WORKER_CODE_GRAPH_CALLER_GRANTS,
  WORKER_SCRIPT_CALLER_GRANTS,
  WORKER_PIPELINE_CALLER_GRANTS,
  WORKER_PIPELINE_OWNER_GRANTS,
  WORKER_TERMINAL_CALLER_GRANTS,
} from './bundled-graph';
import {
  daemonCodexMcpLauncher,
  createDaemonExecutionHostPort,
  daemonCodeGraphResourcesDir,
} from './execution-hosts';
import {
  createDaemonPullRequestReads,
  createGitHubCredentialEpoch,
} from './github-pr-reads-source';
import { daemonOwnedChildAddon } from './companion-paths';
import {
  CORE_MEMORY_MAINTENANCE_READ_CALLER_GRANTS,
  createDaemonMemoryMaintenanceReadModule,
  workspaceListedBy,
} from './memory-maintenance-reads';
import { daemonSocketPeerAddon, loadDaemonSocketPeer } from './socket-peer';
import { createDaemonScriptProcessServices } from './script-processes';
import { createDaemonScriptModule } from './scripts';
import {
  createCoreScriptDefinitionModule,
  createDaemonScriptDefinitionsHost,
} from '@canopy/core-runtime/node/script/daemon-script-definitions';
import type { CoreWorkspaceMetadataHost } from '@canopy/core-runtime/node/workspace/metadata-commands';
import {
  desktopSharedCanopyJsonSource,
  desktopSharedHookNormalizer,
  desktopSharedWorkspaceConfigNormalizer,
} from './canopy-json-source';
import {
  CORE_WORKSPACE_INSTRUCTIONS_CALLER_GRANTS,
  createCoreWorkspaceInstructionsReadModule,
  createDaemonWorkspaceInstructionsHost,
  gitReferenceRepoRoot,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';
import {
  CORE_ARCHIVE_LIST_CALLER_GRANTS,
  createCoreArchiveListReadModule,
} from '@canopy/core-runtime/node/archive/daemon-archive-reads';
import { createDaemonArchiveListHost } from './archive-reads-source';
import {
  CORE_INITIATED_WORK_SOURCE_CALLER_GRANTS,
  createCoreInitiatedWorkSourceReadModule,
  createDaemonHookSourceHost,
} from '@canopy/core-runtime/node/initiated-work/daemon-hook-sources';
import {
  activateFileAnnotationsOwnerFlip,
  CORE_ANNOTATION_READ_CALLER_GRANTS,
  CORE_ANNOTATION_WRITE_CALLER_GRANTS,
  createCoreAnnotationReadModule,
  createCoreAnnotationWriteModule,
  createDaemonAnnotationReadHost,
  isDaemonAnnotationsWriter,
  opensFileAnnotationWrites,
} from '@canopy/core-runtime/node/annotations/daemon-annotation-reads';
import { createDaemonCatalogSourceList } from './catalog-source-list';
import { createDaemonTerminalModule } from './terminals';
import { createDaemonPipelineModule } from './pipelines';
import { productionPipelineDefinitions } from './pipeline-definition-production';
import {
  codeGraphGenerationReportFit,
  codeGraphReadReportFit,
  createCodeGraphPreferenceSource,
} from '@canopy/core-runtime/node/code-graph';
import { createDaemonCodeGraphModule } from './code-graph';
import {
  createDaemonExecutionAccounting,
  createDaemonExecutionModule,
  DAEMON_EXECUTION_CALLER_GRANTS,
} from './execution';
import { createClosureGate, type ClosureGate } from './closure-gate';
import {
  createDaemonWindowAdmission,
  windowConnectionCaller,
  WINDOW_OPERATIONS,
} from './window-admission';
import {
  createDaemonWakeLock,
  createKeepAwakePreferenceSource,
} from './wake-lock';
import {
  createDaemonPreferenceDocument,
  DAEMON_PREFERENCE_CALLER_GRANTS,
  DAEMON_PREFERENCE_OWNER_GRANTS,
  PREFERENCE_ACTIVATION_READINESS_MS,
  type DaemonPreferenceDocument,
  type DaemonPreferenceLog,
  type DaemonPreferencePeer,
} from './preferences';
import { sealClosure } from './seal-closure';
import { createDaemonTrashServices } from './native-trash';
import {
  createDaemonDirectoryInputs,
  type DaemonDirectoryInputs,
  type DaemonDirectoryInputsOptions,
} from './directory-inputs';
import {
  CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED,
  createDaemonCloudAccountServices,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type { CreateDaemonW5Host, DaemonW5Host } from './w5-host';
import {
  createDaemonWorkerSupervisor,
  daemonWorkerCommand,
  type DaemonWorkerCommand,
  type DaemonWorkerRestartPolicy,
  type DaemonWorkerStatus,
} from './worker-supervisor';
import {
  DAEMON_W5_HOST_SERVICE,
  type DaemonW5HostUnavailableReason,
  unavailableDaemonW5HostService,
} from './w5-host-health';
import {
  DAEMON_AGENT_HOST_SERVICE,
  type DaemonAgentHostUnavailableReason,
  unavailableDaemonAgentHostService,
} from './agent-host-health';
import type { CreateDaemonAgentHost, DaemonAgentHost } from './agent-host';
import { createDaemonAgentWorker } from './agent-host-worker';
import { createDaemonOperationLedgerFailures } from './operation-ledger-health';
import { createDaemonExecutionSampleFailures } from './execution-health';

const HEALTH = 'core.runtime.health.get';
// Rides out a launcher briefly holding the startup claim (about 1.5 s in all).
const CLOSE_ATTEMPTS = 5;
const CLOSE_BACKOFF_MS = 100;
// Bounds a code-graph worktree's `git-dir` probe.
const GIT_PROBE_TIMEOUT_MS = 30_000;

// Bounds the hosted repository add's `git-dir` probe.
const REPOSITORY_PROBE_TIMEOUT_MS = 30_000;

/**
 * Every authenticated peer proved the owner-only token, so it is the same OS
 * user. Clients get runtime reads, their own lease, filesystem reads and Git
 * reads (`worker.git.read`, CAN-4729: a same-user peer can already run Git as
 * that user); the control plane serves the reads only while the connection
 * holds its lease. No peer gets `worker.git.write`.
 * Where the daemon serves terminals (CAN-5088), they also get
 * `worker.terminal.read` and `.write`, lease-bound the same way: a same-user
 * peer can already start any process as that user. Where it serves the code
 * graph (CAN-5089), they get `worker.codeGraph.read` and `.write` the same
 * way: a same-user peer can already read and write the graph files. With
 * either they also get `core.execution.read` (CAN-5627, CAN-5690): the
 * daemon's process sample, pressure and family counts, which a same-user
 * peer can already read from the process table.
 * Where it serves scripts (CAN-5087), they get `worker.script.execute` and
 * `.read` the same way: a same-user peer can already start any process as
 * that user, with any environment, and read the run logs under the data
 * root. With scripts alone they also get `core.execution.read`.
 * Where it serves workflows (CAN-5086), they get `worker.pipeline.read` and
 * `.write` the same way: a same-user peer can already run any command as
 * that user, and the daemon runs only launches whose paths lie in the
 * worktree and data roots it serves. No peer gets `worker.pipeline.host`
 * here: only `ownerConnectionCaller` does, for the connection that proved
 * the owner secret (CAN-5771).
 * Where compiled ownership makes the daemon the operation ledger's writer
 * (CAN-5092), they get `core.operation.read` and `.cancel` the same way, as
 * every Electron main client holds them: a same-user peer can already read
 * and write the ledger file. A first read is not read-only: it opens the
 * ledger, runs compaction and reconciles interrupted work. `requestedBy`
 * names the principal, so a cancel cannot yet be attributed to one client.
 * No production build composes it.
 * Where the trusted seam makes the daemon the definitions' writer (CAN-5092
 * S1b), they get `core.pipeline.read` and `.write` the same way, as the
 * desktop window and the CLI hold them: a same-user peer can already read
 * and write the definition files. Never `core.pipeline.ownerRead`. No
 * production build composes it.
 * Every peer gets `core.client.window.issue` (CAN-8039): a ticket admits a
 * window narrower than the peer that issued it, so it escalates nothing.
 */
export function connectionCaller(
  { connectionId, lease, peer, window }: CanopyControlConnectionIdentity,
  authorityId: string,
  /**
   * W5 host only: W6g's record port, W5e's `core.events`, the
   * `core.workspace.*` metadata commands' `core.workspace.write` (W7a-3) and
   * the workspace and worktree list and get reads (CAN-8350). Any same-user
   * peer gets them (tracked debt before W15).
   */
  w5Grants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where this daemon serves terminals (CAN-5088). */
  terminalGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where this daemon serves the code graph (CAN-5089). */
  codeGraphGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where this daemon serves scripts (CAN-5087). */
  scriptGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where this daemon serves workflows (CAN-5086). */
  pipelineGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where this daemon accounts terminal or graph hosts (CAN-5627, CAN-5690). */
  executionGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where compiled ownership makes this daemon the operation ledger's writer (CAN-5092). */
  operationGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where the trusted seam makes this daemon the definitions' writer (CAN-5092). */
  definitionGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Trusted-connection Cloud grants; never inferred from interfaceKind. */
  cloudAccountGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where the rows make this daemon the preferences writer (CAN-8106). */
  preferenceGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where the W5 host serves the worktree hook pause (CAN-8885). */
  hookPauseGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where the W5 host serves the hook settings save (CAN-4413). */
  hookSettingsGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where the rows make this daemon file_annotations' writer (CAN-4735). */
  annotationWriteGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
): CanopyCallerDescriptor {
  return {
    principalId: 'local-user',
    clientInstanceId: lease?.clientInstanceId ?? connectionId,
    authorityId,
    // Informational only; an unleased connection has not declared its kind.
    interfaceKind: lease?.interfaceKind ?? 'daemon',
    grants: [
      'core.runtime.read',
      'core.client.manage',
      CORE_CLIENT_WINDOW_GRANTS.issue,
      // D-V6-3: every token holder gets metadata reads, never vault writes.
      'core.vault.read',
      // q-20: every daemon token holder may save integration credentials.
      'core.integration.write',
      'worker.filesystem.read',
      // CAN-4730 E2-4: writes still pass the owner's mutation fence first.
      'worker.filesystem.write',
      // CAN-4729: Git reads, lease-bound like the filesystem reads.
      WORKER_GIT_GRANTS.read,
      // CAN-4731: the Git writes, each past the owner's mutation fence, only
      // for the launching desktop's proven peer. The worker sees every caller
      // as the core, so this grant is the only place CAN-4108 Q8's
      // desktop-only rule holds: the bridge, Portal, the CLI and renderer
      // windows get none. The worktree lifecycle stays ungranted (CAN-7197).
      ...(peer && window === null ? [WORKER_GIT_GRANTS.write] : []),
      // CAN-8885: the worktree hook pause, past the same mutation fence, only
      // for the launching desktop's proven peer. The instruction guard keeps
      // the grant to DAEMON_PEER_WORKTREE_WRITE_OPERATIONS.
      ...(peer && window === null ? hookPauseGrants : []),
      // CAN-4413: the hook settings save takes a context main captured, so
      // only the launching desktop's proven peer gets the marker the hosted
      // module requires; core.workspace.write alone does not reach it.
      ...(peer && window === null ? hookSettingsGrants : []),
      // Detected-plan list reads, served from this root's files.
      ...CORE_PLAN_DETECTED_CALLER_GRANTS,
      // CAN-4109: pull request get, list and mergeQueue.get, read from GitHub
      // under the daemon's own github-api lease, limited to those reads'
      // documents. Unlike the file reads, this lets a same-user peer use the
      // stored GitHub credential for those reads (security read).
      CORE_PULL_REQUEST_GRANTS.read,
      // CAN-4109 E1: pull request create, update and merge under the
      // daemon's github-api-write lease, only for the launching desktop's
      // proven peer, as the Git writes above. The narrow grant admits only
      // those three; review publishing keeps core.pullRequest.write.
      ...(peer && window === null
        ? [CORE_PULL_REQUEST_GRANTS.lifecycleWrite]
        : []),
      ...terminalGrants,
      ...codeGraphGrants,
      ...scriptGrants,
      // Workspace instruction reads, served from this root's files (CAN-8801).
      ...CORE_WORKSPACE_INSTRUCTIONS_CALLER_GRANTS,
      // Hook source reads, served from this root's files (CAN-9076).
      ...CORE_INITIATED_WORK_SOURCE_CALLER_GRANTS,
      // Annotation reads, served from this root's files (CAN-4735).
      ...CORE_ANNOTATION_READ_CALLER_GRANTS,
      // CAN-4098: archived container lists, served from this root's files,
      // only for the launching desktop's proven peer, as Electron main routes
      // them; other peers, windows included, are refused.
      ...(peer && window === null ? CORE_ARCHIVE_LIST_CALLER_GRANTS : []),
      // CAN-4735: annotation writes, likewise only for that proven peer,
      // which Electron main writes through.
      ...(peer && window === null ? annotationWriteGrants : []),
      // The plugin cache's source list, read without a reader lease (CAN-9057).
      CATALOG_GRANTS.read,
      // CAN-9056: the memory snapshot list, from this root's device-local
      // memory, only for the launching desktop's proven peer. core.memory.read
      // admits only that one operation here; windows never get it.
      ...(peer && window === null
        ? [...CORE_MEMORY_MAINTENANCE_READ_CALLER_GRANTS]
        : []),
      ...pipelineGrants,
      ...executionGrants,
      ...operationGrants,
      ...definitionGrants,
      ...cloudAccountGrants,
      ...preferenceGrants,
      ...w5Grants,
    ],
  };
}

/**
 * The daemon owner's caller (CAN-5771): only a connection that proved the
 * owner secret its launcher handed this daemon on stdin. It settles host
 * requests and nothing else, so it holds only runtime reads, its own lease
 * and, where the daemon serves workflows, `worker.pipeline.host`.
 */
function ownerConnectionCaller(
  { connectionId, lease }: CanopyControlConnectionIdentity,
  authorityId: string,
  pipelineOwnerGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** The preferences document's owner path, where the daemon serves it (CAN-8106). */
  preferenceOwnerGrants: Readonly<CanopyCallerDescriptor['grants']>,
): CanopyCallerDescriptor {
  return {
    principalId: DAEMON_OWNER_PRINCIPAL_ID,
    clientInstanceId: lease?.clientInstanceId ?? connectionId,
    authorityId,
    interfaceKind: 'desktop',
    grants: [
      'core.runtime.read',
      'core.client.manage',
      // CAN-4730 E2-G: only the proven owner publishes its split-lock fences.
      MUTATION_FENCE_GRANTS.publish,
      ...pipelineOwnerGrants,
      ...preferenceOwnerGrants,
    ],
  };
}

/** The launching desktop's tag principal for a proven desktop peer that is not a window. */
export function daemonDispatchTagPrincipal(
  identity: CanopyControlConnectionIdentity,
): string | undefined {
  return identity.peer && !identity.window
    ? DESKTOP_DISPATCH_TAG_PRINCIPAL
    : undefined;
}

/** The worktree writes the launching desktop's peer may send (CAN-8885). */
export const DAEMON_PEER_WORKTREE_WRITE_OPERATIONS: readonly string[] =
  W5_HOSTED_HOOK_PAUSE_OPERATIONS;
const DAEMON_HOOK_PAUSE_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = ['core.worktree.write'];

/** Startup composed `core.worktree.*` writes the peer allow-list omits. */
export class DaemonWorktreeWriteAllowListError extends Error {
  override readonly name = 'DaemonWorktreeWriteAllowListError';

  constructor(readonly operations: readonly string[]) {
    super(
      `The daemon composes worktree writes outside the peer allow-list: ${operations.join(', ')}`,
    );
  }
}

/**
 * The graph guards only forwarded worker instructions, so a core-plane
 * `core.worktree.*` instruction would hold the peer's `core.worktree.write`
 * unguarded: startup refuses any the allow-list does not name (CAN-8885).
 * This fails closed on purpose, so a new one joins the allow-list in the PR
 * that composes it.
 */
export function assertWorktreeWritesAllowListed(
  operations: readonly { readonly name: string; readonly kind: string }[],
): void {
  const unlisted = operations
    .filter(
      ({ name, kind }) =>
        kind === 'instruction' &&
        name.startsWith('core.worktree.') &&
        !DAEMON_PEER_WORKTREE_WRITE_OPERATIONS.includes(name),
    )
    .map(({ name }) => name);
  if (unlisted.length > 0)
    throw new DaemonWorktreeWriteAllowListError(unlisted);
}

/**
 * Every `core.worktree.*` instruction is a write, so a future one is refused
 * by default: `core.worktree.write` reaches only the allow-listed ones.
 */
export function refuseUnlistedWorktreeWrite(operation: string): void {
  if (
    operation.startsWith('core.worktree.') &&
    !DAEMON_PEER_WORKTREE_WRITE_OPERATIONS.includes(operation)
  )
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'This worktree change is unavailable on this host.',
      retry: { kind: 'never' },
    });
}

function w5Grants(
  w5: DaemonW5Host | undefined,
): Readonly<CanopyCallerDescriptor['grants']> {
  if (!w5) return [];
  // W5e: commit events, and so the metadata commands, exist only when the
  // host composes them.
  return w5.events
    ? [
        ...W5_RECORD_PORT_GRANTS,
        'core.workspace.read',
        'core.worktree.read',
        'core.events.read',
        CORE_WORKSPACE_METADATA_GRANTS.write,
      ]
    : [...W5_RECORD_PORT_GRANTS, 'core.worktree.read'];
}

/** The workspace reads' options and the one loader every reader shares. */
interface DaemonWorkspaceReads {
  readonly options: CoreWorkspaceReadsOptions;
  readonly loader: CoreWorkspaceReadsLoader;
}

/**
 * The workspace and worktree list and get's W5 read model (CAN-8350), built
 * once: the memory snapshot list checks a project against the same listing
 * (CAN-9056), so no second read model runs.
 */
function daemonWorkspaceReads(
  events: NonNullable<DaemonW5Host['events']>,
  authorityId: string,
  dataRoot: string,
  git: GitRepositoryReader,
): DaemonWorkspaceReads {
  const options: CoreWorkspaceReadsOptions = {
    events,
    authorityId,
    normalizer: desktopSharedWorkspaceConfigNormalizer,
    // CAN-8809: the source overlay and checkout reads the desktop
    // makes for a listing, read-only.
    checkout: {
      dataRoot,
      canopyJson: desktopSharedCanopyJsonSource,
      repoRoot: gitReferenceRepoRoot(git, GIT_PROBE_TIMEOUT_MS),
    },
    log: (message, { reason }): void => {
      process.stderr.write(
        `${JSON.stringify({ level: 'warn', message, reason })}\n`,
      );
    },
  };
  return { options, loader: createCoreWorkspaceReadsLoader(options) };
}

/**
 * W6g's record port over the W5 host, then the host's own modules. With W5e
 * events, each caller's commits carry its client instance as `publishedBy`,
 * so that client's own subscriber skips them. The authority's other calls go
 * through the plain view, so a replacement worker that any of them starts
 * publishes what it recovered at once; every view keeps the host's queue.
 * The `core.workspace.*` metadata commands (W7a-3, over W5d1's binding) exist
 * only with events (hosting rule (d)): they commit through the plain view,
 * since no process ran post-commit work for them, so every subscriber, the
 * caller's own included, applies them. No repository selection projection is
 * composed, so a repository add is `capability_unavailable` until a selection
 * mint and redeem service exists. With events the daemon also serves the
 * workspace and worktree list and get from its W5 read model (CAN-8350),
 * which sees every view's decisions through the source's observer.
 */
function daemonW5Modules(
  w5: DaemonW5Host,
  dataRoot: string,
  git: GitRepositoryReader,
  os: PlatformOperatingSystem,
  authorityId: string,
  /** The core's instruction guard; the hook pause runs it itself (CAN-8885). */
  guard: RuntimeInstructionGuard,
  onUpdateScripts?: W5HostedMetadataModuleOptions['onUpdateScripts'],
  workspaceReads?: DaemonWorkspaceReads,
): RuntimeModule[] {
  const { events } = w5;
  return [
    createWorktreeResidueModule({ dataRoot, platform: os, rows: w5.port }),
    createW5RecordPortModule(
      events
        ? {
            host: events.port(),
            portFor: (caller): W5CommitLogHostPort =>
              events.port({ publishedBy: caller.clientInstanceId }),
          }
        : { host: w5.port },
    ),
    ...(events
      ? [
          createW5HostedMetadataModule({
            host: events.port(),
            getReceiptStore: w5.getReceiptStore,
            pathFlavor: os === 'win32' ? 'win32' : 'posix',
            onUpdateScripts,
            // The worker plane's probe, as Electron's `rev-parse --git-dir`.
            isRepository: (repoPath) =>
              git
                .read({ kind: 'git-dir' }, repoPath, {
                  signal: AbortSignal.timeout(REPOSITORY_PROBE_TIMEOUT_MS),
                  environment: undefined,
                })
                .then(
                  () => true,
                  () => false,
                ),
          }),
          createW5HostedHookPauseModule({
            host: events.port(),
            getReceiptStore: w5.getReceiptStore,
            pathFlavor: os === 'win32' ? 'win32' : 'posix',
            guard,
          }),
          createW5HostedHookSettingsModule({
            host: events.port(),
            getReceiptStore: w5.getReceiptStore,
            pathFlavor: os === 'win32' ? 'win32' : 'posix',
            guard,
            // The desktop read's hook normalizer and stored hook reader, under
            // canopy-json-source's exception.
            normalizeHookInputMap: desktopSharedHookNormalizer,
            readStoredHooks:
              desktopSharedWorkspaceConfigNormalizer.readStoredHooks,
            isStoredHookAction:
              desktopSharedWorkspaceConfigNormalizer.isStoredHookAction,
          }),
          ...(workspaceReads
            ? [
                createCoreWorkspaceReadModule(
                  workspaceReads.options,
                  workspaceReads.loader,
                ),
              ]
            : []),
        ]
      : []),
    ...(w5.modules ?? []),
  ];
}

export interface StartCanopyDaemonOptions extends CanopyDaemonArguments {
  readonly buildVersion: string;
  /**
   * Trusted composition only: the device key's copy (CAN-9055) or a
   * qualification. Passing it opens the vault's migration slot for it.
   */
  readonly migration?: DaemonMigrationHook;
  /** Trusted build brand, supplied by packaged composition, never a peer. */
  readonly brandId: string;
  /** Resolved by daemon main from its compiled brand and build, never a peer. */
  readonly secureDataRoot: string;
  /** The build brand's managed Cowork folder name; an invalid one refuses startup. */
  readonly coworkManagedDirName: string;
  /**
   * The daemon's own environment, snapshot after the claim marker is consumed.
   * Only the Git read host uses it; a peer never changes it. A peer's
   * per-request `_execution` environment replaces it for that request's
   * `worker.git.*` repository reads only, and is never kept (CAN-5496).
   */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Extra core services; tests use one to drive health-change events. */
  readonly services?: readonly RuntimeService[];
  /** Test seam for the worker's native watch and attachment lifecycle. */
  readonly filesystemWatch?: DaemonFilesystemWatchOptions;
  /** Test seam for observing the bundled worker binding. */
  readonly createWorkerPair?: CanopyDaemonGraphOptions['createWorkerPair'];
  /** Test seam: decorates the host platform before the closure gate holds it. */
  readonly platformFor?: (platform: PlatformServices) => PlatformServices;
  /** Trusted compatibility seam for injected protection services. */
  readonly secretProtectionFor?: (
    platform: PlatformServices,
    identity: LocalAuthorityIdentity & {
      readonly windowsPrincipalSid?: string;
    },
  ) =>
    | PlatformSecretProtectionServices
    | null
    | Promise<PlatformSecretProtectionServices | null>;
  /** Owns preparation, adapters and submitted native work for this invocation. */
  readonly nativeProtectionFor?: (
    platform: PlatformServices,
    identity: LocalAuthorityIdentity & {
      readonly windowsPrincipalSid?: string;
    },
  ) => NativeSecretProtectionOwner;
  readonly startupSignal?: AbortSignal;
  readonly recordStartupSeal?: (sealed: boolean) => void;
  /** Trusted composition only; CAN-5783 supplies the compiled identity later. */
  readonly githubCredentialIdentity?: GitHubCredentialIdentity;
  readonly legacyPatPaths?: readonly string[];
  /** A1 test seam; A2 supplies the real generation reader, never a peer. */
  readonly githubCredentials?: {
    readonly legacyGeneration?: (
      source: GitHubCredentialIdentity,
    ) => Promise<string | null>;
    readonly seed?: (
      authority: GitHubCredentialAuthority,
      leases: GitHubCredentialLeasePort,
    ) => Promise<void>;
  };
  /** Test seam for the Git read host factory. */
  readonly createGitHost?: DaemonDirectoryInputsOptions['createGitHost'];
  /** Lease-free time before an idle stop; the control plane defaults to 30 s. */
  readonly idleGraceMs?: number;
  /** Windows only: the staged pipe-security addon. Absent or unloadable fails closed. */
  readonly pipeSecurityModule?: string;
  readonly windowsProcessPath?: string;
  /**
   * Windows only: the owned-child addon every execution process tree starts
   * suspended inside a job object with (CAN-5140); defaults to the one staged
   * beside the daemon. Without it Windows execution refuses to start.
   */
  readonly ownedChildAddon?: string;
  /** A trusted launcher's startup claim to adopt; absent means a standalone start. */
  readonly claimHandle?: object;
  /** The owner secret from the launcher's stdin handoff (CAN-5771); copied into the verifier only. */
  readonly ownerSecret?: Uint8Array;
  /** The launcher holding the owner secret, from a `stdin-owner-v2` handoff (CAN-6986). */
  readonly ownerProcess?: {
    readonly pid: number;
    readonly startIdentity: string;
  };
  /**
   * Test seam: the owned-child addon for socket peer credentials (CAN-6986).
   * Production loads the copy staged beside the daemon.
   */
  readonly socketPeerAddon?: string;
  /** Test seam for the W5 host factory, honored for qualification or activated ownership. */
  readonly createW5Host?: CreateDaemonW5Host;
  /**
   * Trusted test composition only: ownership rows that replace the compiled
   * ones for the operation ledger's gate and its open (CAN-5092). Main never
   * supplies them, so production keeps the compiled rows, which leave the
   * ledger with Electron main, and the default retry window.
   */
  readonly operationLedger?: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly retryAfterMs?: number;
  };
  /**
   * Trusted test composition only (CAN-5092 S1b): ownership rows that replace
   * the compiled ones for the definitions' gate, and the store's sources.
   * Main never supplies them, so production takes its own composition
   * (CAN-7522), whose compiled rows leave the definitions with Electron main
   * and the CLI, and composes nothing.
   */
  readonly pipelineDefinitions?: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly sources: DaemonPipelineDefinitionHostOptions['sources'];
    readonly writeReplays?: DaemonPipelineDefinitionHostOptions['writeReplays'];
  };
  /**
   * Trusted test composition only (CAN-6995): ownership rows that replace the
   * compiled ones for the agent host's gate. Main never supplies them, so
   * production keeps the compiled rows, which leave every chat with Electron
   * main.
   */
  readonly agentHost?: {
    readonly ownership: readonly StorageOwnershipRow[];
  };
  /**
   * Test seam for the agent host factory (CAN-6995 S6c), as `createW5Host` is
   * for W5. Called only when the ownership rows hand the daemon every agent
   * namespace, in the bundled composition. No build supplies a factory of its
   * own yet, so a selection without one stays `not_composed`.
   */
  readonly createAgentHost?: CreateDaemonAgentHost;
  /**
   * Trusted test composition only (CAN-6995 S5b): the agent worker, whose
   * host reaps at start, composed only when the ownership rows hand the
   * daemon every agent namespace. `shell` relaunches the host as
   * `terminals.shell` does. No build supplies it yet.
   */
  readonly agentWorker?: {
    readonly shell?: ExecutionHostShellCommand;
    readonly reapTimeoutMs?: number;
  };
  /**
   * Trusted test composition only (CAN-4735 7b-1): ownership rows that
   * replace the compiled ones for the file_annotations gate and every
   * annotation write. Main never supplies them, so production keeps the
   * compiled rows, which leave file_annotations with Electron main, and
   * composes no annotation write. `peers` replaces the presence records the
   * owner-flip activation defers on (7b-2), and `readinessMs` how long the
   * start waits for that activation; production uses
   * PREFERENCE_ACTIVATION_READINESS_MS. `os` replaces the host platform for
   * the annotation writer row; main never supplies it. `activationRetryMs`
   * replaces the least time between retries of a deferred flip.
   */
  readonly annotations?: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly peers?: () => Promise<readonly string[]>;
    readonly readinessMs?: number;
    readonly os?: PlatformOperatingSystem;
    readonly activationRetryMs?: number;
  };
  /**
   * Trusted test composition only (CAN-8106): ownership rows that replace the
   * compiled ones for the preferences row's gate and every write, and a
   * ledger for the format migrations the daemon runs at load in place of the
   * app's migration record (CAN-8140). Main never supplies them, so
   * production keeps the compiled rows, which leave preferences with
   * Electron main, and composes nothing. `peers` replaces the presence
   * records the owner-flip activation defers on, and `activationRetryMs` the
   * least time between its retries (CAN-8139). `stopSettleMs` replaces how
   * long a stop waits for preference writes to settle (CAN-8592).
   */
  readonly preferences?: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly migrationLedger?: PreferenceMigrationLedger;
    readonly peers?: () => Promise<readonly DaemonPreferencePeer[]>;
    readonly activationRetryMs?: number;
    readonly stopSettleMs?: number;
  };
  /**
   * Serve `worker.terminal.*` from a supervised terminal host (CAN-5088; on
   * Windows CAN-5091), in the bundled composition. `shell` replaces this
   * executable's entry mode, for a source run.
   */
  readonly terminals?: { readonly shell?: ExecutionHostShellCommand };
  /**
   * Serve `worker.codeGraph.*` from budgeted graph hosts (CAN-5089; on Windows
   * CAN-5091), in the bundled composition. `shell` replaces this
   * executable's entry mode and `resourcesDir` its staged graph runtime, for
   * a source run.
   */
  readonly codeGraph?: {
    readonly shell?: ExecutionHostShellCommand;
    readonly resourcesDir?: string;
  };
  /** Serve worker.script.* in this process (CAN-5087; on Windows CAN-5091), in the bundled composition. */
  readonly scripts?: boolean;
  /** Serve worker.pipeline.* from a supervised pipeline host (CAN-5086; on Windows CAN-5091). */
  readonly pipelines?: {
    readonly shell?: ExecutionHostShellCommand;
    /** Test seam for automatic launcher-root propagation without an explicit override. */
    readonly dataDirectoryOverrides?: boolean;
  };
  /**
   * Compose the Cloud account services on the vault's `cloud-account` family
   * (CAN-6997). Inert unless activation is selected: construction does no I/O.
   */
  readonly cloudAccount?: {
    readonly cloud: DaemonCloudEndpoint | null;
    /** Trusted test composition only; production uses the code selection. */
    readonly activationSelected?: boolean;
  };
  /** Split only: how to relaunch this daemon as its worker; defaults to itself. */
  readonly workerCommand?: DaemonWorkerCommand;
  /** Split only: test seam for the worker restart budget. */
  readonly workerRestart?: DaemonWorkerRestartPolicy;
  /** Test seam for how long a window ticket can be presented (CAN-8039). */
  readonly windowTicketTtlMs?: number;
}

export interface RunningCanopyDaemon {
  readonly descriptor: CanopyRuntimeDescriptor;
  readonly runtime: CanopyRuntime<CanopyDispatcher>;
  /**
   * Resolves with the reason when the control plane asks for a stop: `idle`
   * once the idle grace elapses, `accept loop failed` once no new client can
   * connect (CAN-7116).
   */
  readonly idle: Promise<string>;
  /**
   * Kernel phases 1–7, then endpoint close and descriptor removal. Concurrent
   * calls share one attempt; after a rejection a later call retries.
   */
  stop(reason: string): Promise<ShutdownReport>;
  /**
   * Ends every creation-capable owner: stops the Git read host unless phase 5
   * did, then refuses identity and permission helpers. Idempotent, bounded,
   * and never rejects; `false` means closure is unconfirmed.
   */
  seal(): Promise<boolean>;
  /** The Gits the daemon ran `check-ignore` with, for the Git receipt. */
  gitSelections(): GitReadSelections;
  /** Split only: the supervised worker's state; absent when bundled. */
  readonly worker?: () => DaemonWorkerStatus;
}

/** Every operation the split core routes to its worker, as the worker declares them. */
function daemonWorkerDefinitions(): WorkerBindingDefinitions {
  const definitions: WorkerBindingDefinitions = {
    queries: {},
    instructions: {},
    streams: {},
  };
  for (const module of DAEMON_WORKER_MODULES) {
    Object.assign(definitions.queries, module.definitions.queries);
    Object.assign(definitions.instructions, module.definitions.instructions);
    Object.assign(definitions.streams, module.definitions.streams);
  }
  return definitions;
}

const uncertainRootPresence = new Set<W5RootPresence>();

const NO_GIT_SELECTIONS: GitReadSelections = Object.freeze({
  selections: Object.freeze([]),
  overflow: false,
});

/**
 * Activated ownership hosts W5 except in manual split-worker qualification.
 * The flag retains the legacy qualification composition until activation.
 */
async function selectW5Host(
  options: StartCanopyDaemonOptions,
): Promise<CreateDaemonW5Host | undefined> {
  if (options.splitWorker) return undefined;
  if (options.w5Host !== true && !isW5DaemonHostingRequired()) return undefined;
  if (options.createW5Host) return options.createW5Host;
  const { createDaemonW5Host } = await import('./w5-host');
  return createDaemonW5Host;
}

/**
 * The ownership rows that let this daemon serve `core.operation.*`, or
 * undefined: compiled ownership, never a runtime opt-in, as for W5. The
 * compiled rows name the daemon (CAN-6986 L5), but production composes the
 * ledger only where Electron main reaches it over an owner session, so not
 * on Windows yet. Split mode serves none.
 */
function selectOperationLedger(options: StartCanopyDaemonOptions):
  | {
      readonly ownership?: readonly StorageOwnershipRow[];
      readonly retryAfterMs?: number;
    }
  | undefined {
  if (options.splitWorker) return undefined;
  const ownership = options.operationLedger?.ownership;
  if (
    ownership === undefined &&
    !DAEMON_OPERATION_LEDGER_PLATFORMS[hostPlatformOperatingSystem()]
  )
    return undefined;
  if (!isDaemonOperationLedgerOwner(ownership)) return undefined;
  const retryAfterMs = options.operationLedger?.retryAfterMs;
  return {
    ...(ownership && { ownership }),
    ...(retryAfterMs !== undefined && { retryAfterMs }),
  };
}

/**
 * What lets this daemon serve `core.pipeline.definition.*`, or undefined:
 * compiled ownership, never a runtime opt-in. Without a trusted test
 * composition, the daemon's production composition (CAN-7522): the compiled
 * rows keep pipeline_definitions legacy, so production composes nothing and
 * never touches the store or its replay receipts. Split mode serves none.
 */
function selectPipelineDefinitions(
  options: StartCanopyDaemonOptions,
): StartCanopyDaemonOptions['pipelineDefinitions'] {
  if (options.splitWorker) return undefined;
  const seam =
    options.pipelineDefinitions ??
    productionPipelineDefinitions({ dataRoot: options.dataRoot });
  if (!isDaemonPipelineDefinitionOwner(seam.ownership)) return undefined;
  return seam;
}

/**
 * What lets this daemon serve the preferences document (CAN-8106), or
 * undefined: compiled ownership, never a runtime opt-in. The compiled rows
 * keep preferences legacy, so production composes nothing and never reads
 * the document; the keep-awake reader stays the read-only file projection.
 * Split mode serves none.
 */
function selectPreferences(options: StartCanopyDaemonOptions):
  | {
      readonly ownership: readonly StorageOwnershipRow[];
      readonly migrationLedger: PreferenceMigrationLedger | undefined;
      readonly peers:
        | (() => Promise<readonly DaemonPreferencePeer[]>)
        | undefined;
      readonly activationRetryMs: number | undefined;
    }
  | undefined {
  if (options.splitWorker) return undefined;
  const ownership = options.preferences?.ownership ?? STORAGE_OWNERSHIP;
  if (!isDaemonPreferencesWriter(ownership)) return undefined;
  return {
    ownership,
    migrationLedger: options.preferences?.migrationLedger,
    peers: options.preferences?.peers,
    activationRetryMs: options.preferences?.activationRetryMs,
  };
}

/**
 * The other live processes on the data root, from their presence records. A
 * peer is a flip build when its record carries CAN-8141's
 * `preferencesOwner: 'daemon'`; an earlier build's, or an `unknown` one, is not.
 */
function presencePreferencePeers(
  dataRoot: string,
  platform: Pick<PlatformServices, 'supervision'>,
): () => Promise<readonly DaemonPreferencePeer[]> {
  return async () =>
    (
      await listW5RootPresencePeerRecords({
        dataRoot,
        inspect: (pid) => platform.supervision.inspectProcess({ pid }),
      })
    ).map(({ hostKind, daemonPreferencesOwner }) => ({
      hostKind,
      flipBuild: daemonPreferencesOwner,
    }));
}

/** Error causes as text; everything else as given. */
function logDetails(details: unknown): unknown {
  return details instanceof Error ? String(details) : details;
}

/** The preference document's log: one JSON line per entry on stderr. */
const DAEMON_PREFERENCE_LOG: DaemonPreferenceLog = {
  error: (message, error): void => {
    process.stderr.write(
      `${JSON.stringify({ level: 'error', message, error: String(error) })}\n`,
    );
  },
  warn: (message, details): void => {
    process.stderr.write(
      `${JSON.stringify({ level: 'warn', message, details: logDetails(details) })}\n`,
    );
  },
  info: (message, details): void => {
    process.stderr.write(
      `${JSON.stringify({ level: 'info', message, details: logDetails(details) })}\n`,
    );
  },
};

type AgentHostSelection =
  | {
      readonly kind: 'composed';
      readonly create: CreateDaemonAgentHost;
      readonly ownership: readonly StorageOwnershipRow[];
    }
  | {
      readonly kind: 'not_composed';
      readonly reason: DaemonAgentHostUnavailableReason;
    };

/**
 * The agent host when the ownership rows hand it to this daemon: compiled
 * ownership, never a runtime opt-in, as for W5. The compiled rows keep every
 * agent namespace with Electron main, so production selects nothing. Split
 * mode hosts none.
 */
function selectAgentHost(
  options: StartCanopyDaemonOptions,
): AgentHostSelection | undefined {
  if (options.splitWorker) return undefined;
  const ownership = options.agentHost?.ownership ?? STORAGE_OWNERSHIP;
  if (!isAgentDaemonHostingRequired(ownership)) return undefined;
  if (!selectOperationLedger(options))
    return { kind: 'not_composed', reason: 'no_operation_ledger' };
  return options.createAgentHost
    ? { kind: 'composed', create: options.createAgentHost, ownership }
    : { kind: 'not_composed', reason: 'not_composed' };
}

/**
 * The eager open, under the startup claim and before the graph. Only a log
 * another process holds (`WRITER_UNAVAILABLE`, such as an older desktop's
 * in-process host or a backup) degrades the daemon, once that host's worker
 * has exited; every other open failure refuses startup, fail-closed. A
 * maintenance-held root never gets here: maintenance holds the startup claim
 * for its whole run, so the claim refuses first, with or without the flag.
 * A maintenance record without the claim is the host cohort's (CAN-3795 B7).
 */
async function openW5Host(
  w5: DaemonW5Host,
): Promise<DaemonW5HostUnavailableReason | undefined> {
  try {
    await w5.open();
    return undefined;
  } catch (error) {
    if (
      error instanceof W5CommitLogError &&
      error.code === 'WRITER_UNAVAILABLE' &&
      (await w5Exited(w5))
    )
      return 'writer_unavailable';
    const message = error instanceof Error ? error.message : String(error);
    throw Object.assign(
      new Error(
        `Service ${DAEMON_W5_HOST_SERVICE} failed to start: ${message}`,
      ),
      { cause: error },
    );
  }
}

/** Disposes the core-owned vault before sealing the platform closure gate. */
export function sealDaemonClosure(
  gate: ClosureGate,
  directory: DaemonDirectoryInputs | undefined,
  w5?: DaemonW5Host,
  vault?: DaemonVault,
  native?: NativeSecretProtectionOwner,
): Promise<boolean> {
  native?.closeAdmission();
  return sealClosure(gate, directory, w5, async (signal) => {
    const disposal = vault?.dispose();
    const drained = native?.drain(signal) ?? Promise.resolve(true);
    const [, confirmed] = await Promise.all([disposal, drained]);
    return confirmed;
  });
}

/** Past phase 7's 5 s; CAN-8314's 60 s wait still covers the stop. */
const PREFERENCE_STOP_SETTLE_MS = 10_000;

/** The least time between file_annotations owner flip retries, as preferences'. */
const ANNOTATION_FLIP_RETRY_MS = 10_000;

/**
 * Waits for `work`, at most `ms` or until `signal` aborts; past either the
 * work goes on in the background (CAN-8592).
 */
async function withinReadiness(
  work: Promise<void>,
  signal: AbortSignal | undefined,
  ms: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = (): void => undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        onAbort = resolve;
        if (signal?.aborted) resolve();
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Whether `work` settles within `ms`; the timer never outlives the race. */
async function settlesWithin(
  work: Promise<void>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Stops the W5 host, if any; whether no W5 worker can still hold the log. */
async function w5Exited(w5: DaemonW5Host | undefined): Promise<boolean> {
  if (!w5) return true;
  return (await w5.stop().catch(() => 'unconfirmed')) === 'stopped';
}

/** Composes the host platform, startup claim, bundled graph, and publication. */
export async function startCanopyDaemon(
  options: StartCanopyDaemonOptions,
): Promise<RunningCanopyDaemon> {
  const signal = options.startupSignal;
  let cancel = (): Promise<boolean> => Promise.resolve(false);
  let rejectStop: (error: Error) => void = (): void => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    rejectStop = reject;
  });
  const onAbort = (): void => {
    void cancel().then((sealed) => {
      options.recordStartupSeal?.(sealed);
      rejectStop(new Error('Daemon startup stopped.'));
    });
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const starting = startOwnedDaemon(options, (cleanup) => {
    cancel = cleanup;
  });
  if (signal?.aborted) onAbort();
  try {
    return await Promise.race([starting, stopped]);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

async function startOwnedDaemon(
  options: StartCanopyDaemonOptions,
  ownCancellation: (cleanup: () => Promise<boolean>) => void,
): Promise<RunningCanopyDaemon> {
  let startupComplete = false;
  let publicationAdmitted = false;
  let startupExpired = false;
  const publicationLifetime = new AbortController();
  const checkStartup = (): void => {
    if ((!startupComplete && !publicationAdmitted) || startupExpired)
      options.startupSignal?.throwIfAborted();
  };
  checkStartup();
  // First: a W5 host that fails to load starts no helper and writes nothing.
  const createW5Host = await selectW5Host(options);
  checkStartup();
  // The endpoint family verifies claims the port below issues.
  const claimPort: { current?: CanopyStartupClaimPort } = {};
  const os = hostPlatformOperatingSystem();
  // Windows execution trees start suspended inside their job object, and the
  // wake lock sets the thread execution state, through this addon (CAN-5140,
  // CAN-5091).
  const nativePath =
    os === 'win32'
      ? (options.ownedChildAddon ?? daemonOwnedChildAddon(os))
      : undefined;
  // Windows split mode is out of CAN-5091; the parser already refuses W5 with it.
  if (options.splitWorker && (os === 'win32' || createW5Host))
    throw new Error('Split worker unavailable.');
  const decorate =
    options.platformFor ?? ((raw: PlatformServices): PlatformServices => raw);
  const gate = createClosureGate(
    decorate(
      hostPlatformServices(
        createPlatformEndpointServices(os, {
          validateStartupClaim: (claim) =>
            claimPort.current?.verify(claim) ?? Promise.resolve(false),
          // Loaded before anything else so a missing resource fails closed early.
          ...(os === 'win32' && {
            namedPipeSecurity: loadWindowsPipeSecurity(
              options.pipeSecurityModule ?? '',
            ),
          }),
        }),
        {
          windowsProcessPath: options.windowsProcessPath,
          ...(nativePath !== undefined && { ownedChildPath: nativePath }),
          trash: createDaemonTrashServices(os),
        },
      ),
    ),
    // The same selected helper as process inspection; absent refuses authority.
    os === 'win32' && options.windowsProcessPath
      ? {
          windowsPrincipal: windowsPrincipalObserver(
            options.windowsProcessPath,
            nativePath,
          ),
        }
      : {},
  );
  const { platform } = gate;
  // Before any helper or undo step, and before a W5 start adopts the claim to
  // publish under as held, which publication accepts on a pipe.
  if (
    options.claimHandle !== undefined &&
    platform.endpoints.semantics === 'first-instance-pipe'
  )
    throw new Error('Windows launcher claim unsupported.');
  let vault: DaemonVault | undefined;
  let cloudAccount: DaemonCloudAccountServices | undefined;
  let cloudAccountModule: RuntimeModule | undefined;
  let native: NativeSecretProtectionOwner | undefined;
  let directory: DaemonDirectoryInputs | undefined;
  let w5: DaemonW5Host | undefined;
  let rootPresence: W5RootPresence | undefined;
  let w5Unavailable: DaemonW5HostUnavailableReason | undefined;
  // W5e: the runtime and the W5 commit journal issue cursors in one epoch.
  let daemonEpoch: string | undefined;
  // Q8(a): the startup claim a W5 start holds from before the W5 host exists
  // until publication succeeds, or until a failed start's W5 worker exits.
  let held: CanopyDaemonHeldClaim | undefined;
  // Publication releases the held claim only once the endpoint is bound; the
  // endpoint then protects the root until the daemon withdraws it.
  const endpoint = { withdrawn: false };
  let sealing: Promise<boolean> | undefined;
  let startupFailed = false;
  let cancellingStartup = false;
  let stopAfterStartup: (() => Promise<ShutdownReport>) | undefined;
  // Set once the annotation flip runs: a failed or cancelled start switches
  // its retries off before it awaits anything.
  let haltAnnotationRetries = (): void => undefined;
  let startupQuiet = (): void => undefined;
  const quiet = new Promise<void>((resolve) => {
    startupQuiet = resolve;
  });
  const undo: (() => Promise<unknown>)[] = [];
  let startupRollback: Promise<void> | undefined;
  const rollbackStartup = (): Promise<void> =>
    (startupRollback ??= (async (): Promise<void> => {
      for (const step of undo)
        await Promise.resolve()
          .then(step)
          .catch(() => undefined);
      if (held && !held.released && (await w5Exited(w5))) {
        await claimPort.current?.release(held.current).catch(() => undefined);
        held.released = true;
      }
    })());
  const seal = (): Promise<boolean> => {
    native?.closeAdmission();
    // Runtime shutdown drains account refresh in phase 4 and releases broker
    // routes in phase 6; this covers a startup that never reached them.
    // Disposal is idempotent.
    const accountDisposal = cloudAccount?.dispose();
    // Abort opening synchronously; disposal keeps submitted initialization alive.
    if (!cloudAccount) void vault?.dispose();
    return (sealing ??= sealClosure(gate, directory, w5, async (signal) => {
      signal.addEventListener('abort', () => publicationLifetime.abort(), {
        once: true,
      });
      const drained = native?.drain(signal) ?? Promise.resolve(true);
      await quiet;
      if (startupFailed) await rollbackStartup();
      else if (cancellingStartup) await stopAfterStartup?.();
      native?.closeAdmission();
      await accountDisposal;
      const disposal = vault?.dispose();
      const [, confirmed] = await Promise.all([disposal, drained]);
      return confirmed;
    }).then((confirmed) => {
      if (!confirmed) {
        startupExpired = true;
        publicationLifetime.abort();
      }
      return confirmed;
    }));
  };
  ownCancellation(() => {
    haltAnnotationRetries();
    cancellingStartup = true;
    endpoint.withdrawn = true;
    return seal();
  });

  try {
    // On Windows the gated principal is the first helper the daemon starts.
    let principal: Promise<string> | undefined;
    const observePrincipal = gate.windowsPrincipal;
    const windowsPrincipal =
      observePrincipal &&
      ((): Promise<string> => (principal ??= observePrincipal()));
    const { authorityId, canonicalDataRoot } =
      await deriveLocalAuthorityIdentity(
        { brandId: options.brandId, dataRoot: options.dataRoot },
        hostLocalAuthorityObservation(windowsPrincipal),
      );
    checkStartup();
    if (canonicalDataRoot !== options.dataRoot)
      throw new LocalAuthorityIdentityError('invalid_root');
    checkStartup();
    // Worktree key seams read this root's lists until this daemon stops.
    const uninstallRowSource = installDaemonWorktreeRowSource(options.dataRoot);
    undo.push(() => Promise.resolve(uninstallRowSource()));
    // Detected-plan lists read this root's files, as Electron main resolves them.
    const uninstallDetectedPlans = installDetectedPlansPathResolver(
      createDaemonDetectedPlansPathResolver(options.dataRoot),
    );
    undo.push(() => Promise.resolve(uninstallDetectedPlans()));
    const resolveScope = await createFilesystemScopeResolver({
      canonicalDataRoot,
      authorityId,
      targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
      coworkManagedDirName: options.coworkManagedDirName,
      paths: { join, resolve, isAbsolute, sep, basename },
      rootIdentity: readNativeRootIdentity,
    });
    // CAN-4730 E2-G: one fence key per worktree, checked on the core before
    // any write reaches a bundled or split worker.
    const lookupWorktreeRoot = daemonWorktreeRootLookup(resolveScope);
    const mutationFence = createMutationFenceRegistry(
      (target) =>
        worktreeFenceKey(
          target.workspaceId,
          target.worktreeId,
          lookupWorktreeRoot,
        ),
      {
        // No native UI in the daemon: a lost owner shows in the log.
        onAwaitingOwnerOverdue: (waitedMs) =>
          process.stderr.write(awaitingOwnerLogLine('overdue', waitedMs)),
        onAwaitingOwnerRecovered: (waitedMs) =>
          process.stderr.write(awaitingOwnerLogLine('recovered', waitedMs)),
      },
    );
    const mutationFenceGuard = createMutationFenceGuard({
      registry: mutationFence,
      lookupWorktreeRoot,
      // CAN-4731: a merge or branch delete is fenced by every worktree.
      listRecordedWorktrees: async (workspaceId) =>
        readRecordedWorktreeIds(
          workspaceId,
          await resolveScope({ workspaceId }, 'roots'),
        ),
    });
    const mutationFenceModule = createMutationFenceModule(mutationFence);
    // CAN-8039: window tickets and grants; the guard checks window callers only.
    const windowAdmission = createDaemonWindowAdmission({
      ...(options.windowTicketTtlMs !== undefined && {
        ticketTtlMs: options.windowTicketTtlMs,
      }),
    });
    const instructionGuard: RuntimeInstructionGuard = (
      operation,
      params,
      context,
    ) => {
      windowAdmission.instructionGuard(operation, params, context);
      refuseUnlistedWorktreeWrite(operation);
      return mutationFenceGuard(operation, params, context);
    };
    checkStartup();
    await prepareCanopyDaemonRuntimeDirectory(canonicalDataRoot, platform);
    checkStartup();
    rootPresence = await acquireW5RootPresence(
      canonicalDataRoot,
      'host',
      'daemon',
      () => platform.supervision.inspectProcess({ pid: process.pid }),
    );
    checkStartup();
    const identityContext = {
      authorityId,
      canonicalDataRoot,
      ...(windowsPrincipal && {
        windowsPrincipalSid: await windowsPrincipal(),
      }),
    };
    checkStartup();
    native = options.nativeProtectionFor?.(platform, identityContext);
    const slots = native
      ? await native.services
      : ((await options.secretProtectionFor?.(platform, identityContext)) ??
        null);
    const loadFailure = native ? await native.failure : null;
    checkStartup();
    vault = createDaemonVault({
      cloudAccountSelected:
        options.cloudAccount !== undefined &&
        (options.cloudAccount.activationSelected ??
          CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED),
      secureDataRoot: options.secureDataRoot,
      platform,
      slots,
      loadFailure,
      ...(options.migration && {
        migrationSlots: ['remote-control-device-key'],
      }),
    });
    const ownedVault = vault;
    const credentialIdentity = options.githubCredentialIdentity ?? {
      brandId: options.brandId,
      build: '',
    };
    const legacyGeneration =
      options.githubCredentials?.legacyGeneration ??
      createLegacyPatGenerationReader({
        identity: credentialIdentity,
        paths: options.legacyPatPaths ?? [],
      });
    const githubCredentials = createGitHubCredentialAuthority({
      identity: credentialIdentity,
      repository: () => ownedVault.repository(),
      probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
      writer: () => ownedVault.writer('github-pat'),
      fences: createGitHubCredentialFenceStore({
        secureDataRoot: options.secureDataRoot,
        secureFiles: platform.secureFiles,
      }),
      legacyGeneration,
    });
    // CAN-4109: daemon credential writes, like desktop saves, end the
    // daemon's cached pull request reads.
    const githubCredentialEpoch = createGitHubCredentialEpoch({
      authority: githubCredentials,
      legacyGeneration: () => legacyGeneration(credentialIdentity),
    });
    const githubLeases = createGitHubCredentialLeasePort({
      source: githubCredentials,
      signal: ownedVault.signal,
    });
    await options.githubCredentials?.seed?.(githubCredentials, githubLeases);
    checkStartup();
    if (
      options.cloudAccount &&
      (options.cloudAccount.activationSelected ??
        CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED)
    ) {
      const composed = createDaemonCloudAccountServices({
        repository: () => ownedVault.repository(),
        probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
        writer: () => ownedVault.writer('cloud-account'),
        cloud: options.cloudAccount.cloud,
      });
      cloudAccount = composed;
      // Independent client sign-in stays local; only selected composition
      // constructs daemon custody and serves the account operations.
      cloudAccountModule = composed.module;
    }
    const vaultModule = createVaultModule(vault);
    const credentialsModule = createIntegrationCredentialModule({
      authority: githubCredentialEpoch.authority,
      identity: credentialIdentity,
      legacyGeneration,
    });
    const hostCaller: CanopyCallerDescriptor = {
      principalId: 'core',
      clientInstanceId: 'daemon-host',
      authorityId,
      interfaceKind: 'daemon',
      grants: ['core.runtime.read'],
    };
    const self = await platform.supervision.inspectProcess({
      pid: process.pid,
    });
    checkStartup();
    if (self.state !== 'running')
      throw new Error('Daemon process identity is unverifiable.');
    const { startIdentity } = self;
    const claims = createCanopyStartupClaimPort({
      dataRoot: options.dataRoot,
      owner: { pid: process.pid, startIdentity },
      inspectProcess: async (pid, signal) => {
        const found = await platform.supervision.inspectProcess({
          pid,
          signal,
        });
        if (found.state === 'running')
          return { kind: 'alive', startIdentity: found.startIdentity };
        return { kind: found.state === 'absent' ? 'dead' : 'unknown' };
      },
      // CAN-8679: no PostHog in the daemon; the reclaim shows in its log.
      onGuardRecovered: (recovery) => {
        process.stderr.write(
          `${JSON.stringify({ level: 'warn', message: 'Removed a startup guard left by a stopped process', details: recovery })}\n`,
        );
      },
    });
    claimPort.current = claims;

    const preferenceSelection = selectPreferences(options);
    // Q8(a): a W5 writer exists only under the startup claim, acquired or
    // adopted here, before the graph, and handed to publication as held.
    if (createW5Host) {
      checkStartup();
      await prepareCanopyDaemonRuntimeDirectory(canonicalDataRoot, platform);
      checkStartup();
      const startup = options.claimHandle
        ? await claims.adopt(options.claimHandle)
        : await claims.tryAcquire(undefined, {
            recoverDeparted:
              platform.endpoints.semantics === 'filesystem-socket',
          });
      if (startup.kind !== 'acquired')
        throw new Error('Startup claim unavailable.');
      const claim: CanopyDaemonHeldClaim = {
        current: startup.handle,
        released: false,
        ...(startup.recovered && { recovered: startup.recovered }),
      };
      held = claim;
      checkStartup();
      daemonEpoch = `runtime:${randomUUID()}`;
      const endpointProtects = (): boolean =>
        claim.released && !endpoint.withdrawn;
      checkStartup();
      w5 = createW5Host({
        canonicalDataRoot,
        os: platform.os,
        daemonEpoch,
        // CAN-8106: one core.events, so the preference commits share W5e's journal.
        ...(preferenceSelection && {
          eventFamilies: [CORE_CONFIG_EVENT_FAMILY],
        }),
        // Every worker start, including a relaunch, needs live protection.
        // Rechecked after the claim check: publication may release it then.
        admission: async () => {
          checkStartup();
          if (endpointProtects()) return;
          const claimHeld =
            !claim.released && (await claims.identity(claim.current));
          checkStartup();
          if (claimHeld || endpointProtects()) return;
          throw new Error('W5 host protection lapsed.');
        },
      });
      w5Unavailable = await openW5Host(w5);
      // Degraded: no W5 host, so no record port, events or their grants.
      if (w5Unavailable) w5 = undefined;
    }

    checkStartup();
    let runtime: RuntimeProfileGraph;
    let worker: (() => DaemonWorkerStatus) | undefined;
    // The daemon's hosted settings command, handed out with its W5 modules.
    let hostedUpdateScripts:
      | CoreWorkspaceMetadataHost['updateScripts']
      | undefined;
    const receiveHostedUpdateScripts = (
      update: CoreWorkspaceMetadataHost['updateScripts'],
    ): void => {
      hostedUpdateScripts = update;
    };
    // CAN-5088: the bundled composition's terminals; split serves none yet.
    let terminals: ReturnType<typeof createDaemonTerminalModule> | undefined;
    // CAN-5089: the bundled composition's code graph; split serves none yet.
    let codeGraph: RuntimeModule | undefined;
    // CAN-5087: the bundled composition's scripts; split serves none yet.
    let scripts: RuntimeModule | undefined;
    // CAN-7973: script definition list and get, with the scripts module.
    let scriptDefinitions: RuntimeModule | undefined;
    // CAN-4109: pull request get, list and mergeQueue.get.
    let pullRequestReads:
      | ReturnType<typeof createDaemonPullRequestReads>
      | undefined;
    // CAN-8801: workspace instruction reads with the daemon's Git reader.
    let workspaceInstructions: RuntimeModule | undefined;
    // CAN-4098: the archived container list, read-only over main's archive.
    const archiveReads = createCoreArchiveListReadModule(
      createDaemonArchiveListHost({ dataRoot: canonicalDataRoot }),
    );
    // CAN-9076: hook source reads with the daemon's Git reader.
    let hookSources: RuntimeModule | undefined;
    // CAN-4735: the annotation reads, for scopes this root tracks, and the
    // writes only where the rows name the daemon file_annotations' writer.
    // Those stay closed until its owner flip (7b-2), run once this daemon
    // has published, opens them.
    const annotationOwnership =
      options.annotations?.ownership ?? STORAGE_OWNERSHIP;
    const annotationWriter = isDaemonAnnotationsWriter(
      annotationOwnership,
      options.annotations?.os ?? os,
    );
    let annotationWritesOpen = false;
    // Set where the flip first runs; a refused write retries a deferred one.
    let retryAnnotationFlip = (): void => undefined;
    const annotationHost = createDaemonAnnotationReadHost({
      dataRoot: canonicalDataRoot,
      resolveScope,
      ...(annotationWriter && {
        writeOwnership: annotationOwnership,
        writesOpen: (): boolean => {
          if (!annotationWritesOpen) retryAnnotationFlip();
          return annotationWritesOpen;
        },
      }),
    });
    const annotationReads = createCoreAnnotationReadModule(annotationHost);
    const annotationWrites = annotationWriter
      ? createCoreAnnotationWriteModule(annotationHost)
      : undefined;
    // CAN-9057: the plugin cache's source list, read-only.
    const catalogSourceList = createDaemonCatalogSourceList({
      dataRoot: canonicalDataRoot,
    });
    // CAN-5086: the bundled composition's workflows; split serves none yet.
    let pipelines: RuntimeModule | undefined;
    const pipelineObligations: {
      current?: Pick<CanopyObligationRegistry, 'hold'>;
    } = {};
    let execution: RuntimeModule | undefined;
    // CAN-5092: only where compiled ownership makes the daemon its writer.
    let operations: RuntimeModule | undefined;
    // CAN-6995 S6c: the same service, handed to the agent host.
    let operationService: OperationServicePort | undefined;
    // CAN-5092 S1b: only where the trusted seam makes the daemon the writer.
    let pipelineDefinitions: RuntimeModule | undefined;
    // CAN-8106: only where the rows make the daemon the preferences writer.
    let preferenceDocument: DaemonPreferenceDocument | undefined;
    const identity = { runtimeId: randomUUID(), hostId: 'local', authorityId };
    const agentHostSelection = selectAgentHost(options);
    // CAN-6995 S6c: only where the rows hand the daemon every agent namespace.
    let agentHost: DaemonAgentHost | undefined;
    // CAN-6995 S5b: the same selection, composed only through its trusted seam.
    let agentWorker: RuntimeService | undefined;
    const services = [
      ...(options.services ?? []),
      ...(w5Unavailable ? [unavailableDaemonW5HostService(w5Unavailable)] : []),
      // A selection the daemon can't compose (no factory, or no operation ledger) is degraded.
      ...(agentHostSelection?.kind === 'not_composed'
        ? [unavailableDaemonAgentHostService(agentHostSelection.reason)]
        : []),
    ];
    if (options.splitWorker) {
      // The worker binds its private endpoint here, beside the daemon's own.
      checkStartup();
      await prepareCanopyDaemonRuntimeDirectory(canonicalDataRoot, platform);
      checkStartup();
      const definitions = daemonWorkerDefinitions();
      const route = createSupervisedLocalWorker({ definitions });
      const supervisor = createDaemonWorkerSupervisor({
        services: createExecutionProcessServices({ os }),
        command: options.workerCommand ?? daemonWorkerCommand(),
        dataRoot: canonicalDataRoot,
        runtimeMode: options.runtimeMode,
        authorityId,
        coworkManagedDirName: options.coworkManagedDirName,
        environment: options.environment,
        endpoints: platform.endpoints,
        worker: route,
        definitions,
        ...(options.workerRestart && { restart: options.workerRestart }),
      });
      worker = (): DaemonWorkerStatus => supervisor.status();
      runtime = createCanopyDaemonSplitGraph({
        identity,
        worker: route,
        vault: vaultModule,
        credentials: credentialsModule,
        mutationFence: mutationFenceModule,
        windowAdmission: windowAdmission.module,
        instructionGuard,
        streamGuard: windowAdmission.streamGuard,
        ...(cloudAccountModule && { cloudAccount: cloudAccountModule }),
        planDetected: createCorePlanDetectedModule({
          dataRoot: options.dataRoot,
        }),
        planReads: createCorePlanReadModule({ dataRoot: options.dataRoot }),
        memoryMaintenanceReads: createDaemonMemoryMaintenanceReadModule({
          dataRoot: options.dataRoot,
        }),
        // CAN-8801: the split daemon has no Git reader of its own, so a
        // source path is read as configured.
        workspaceInstructions: createCoreWorkspaceInstructionsReadModule(
          createDaemonWorkspaceInstructionsHost({
            dataRoot: canonicalDataRoot,
          }),
        ),
        hookSources: createCoreInitiatedWorkSourceReadModule(
          createDaemonHookSourceHost({
            dataRoot: canonicalDataRoot,
            canopyJson: desktopSharedCanopyJsonSource,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
          }),
        ),
        annotationReads,
        ...(annotationWrites && { annotationWrites }),
        archiveReads,
        catalogSourceList,
        services: [...services, supervisor.service],
      });
    } else {
      const inputs = createDaemonDirectoryInputs({
        os,
        githubLeases,
        canonicalDataRoot,
        environment: options.environment,
        ...(options.createGitHost && { createGitHost: options.createGitHost }),
      });
      directory = inputs;
      if (preferenceSelection) {
        daemonEpoch ??= `runtime:${randomUUID()}`;
        preferenceDocument = createDaemonPreferenceDocument({
          dataRoot: canonicalDataRoot,
          daemonEpoch,
          ...(w5?.events && { journal: w5.events.journal }),
          platform: os,
          syncDirectory: (folder) => flushDirectory(folder, { os }),
          flushRequiresWriteHandle: os === 'win32',
          ownership: preferenceSelection.ownership,
          // Without a trusted test ledger, the app's migration record.
          ...(preferenceSelection.migrationLedger && {
            migrationLedger: preferenceSelection.migrationLedger,
          }),
          peers:
            preferenceSelection.peers ??
            presencePreferencePeers(canonicalDataRoot, platform),
          ...(preferenceSelection.activationRetryMs !== undefined && {
            activationRetryMs: preferenceSelection.activationRetryMs,
          }),
          log: DAEMON_PREFERENCE_LOG,
        });
      }
      // Terminal, graph and pipeline hosts and script processes hold
      // execution leases (CAN-5627, CAN-5690, CAN-5087, CAN-5086), which
      // clients read through `core.execution.status.*`.
      // Running workflows keep the computer awake while the desktop's
      // keep-awake preference is on (CAN-5872). Where the daemon owns the
      // document it reads its own; otherwise main's files, read only.
      const wakeLock = options.pipelines
        ? createDaemonWakeLock({
            os,
            power: platform.power,
            preference:
              preferenceDocument?.keepAwake ??
              createKeepAwakePreferenceSource({ canonicalDataRoot }),
          })
        : undefined;
      const executionServices = (): ReturnType<
        typeof createExecutionProcessServices
      > =>
        createExecutionProcessServices({
          os,
          ...(nativePath !== undefined && { nativePath }),
        });
      const sampleFailures = createDaemonExecutionSampleFailures();
      const accounting =
        options.terminals ||
        options.codeGraph ||
        options.scripts ||
        options.pipelines
          ? createDaemonExecutionAccounting({
              supervision: platform.supervision,
              ...(wakeLock && { wakeLock }),
              onSampleFailure: sampleFailures.record,
            })
          : undefined;
      if (accounting)
        execution = createDaemonExecutionModule(accounting, {
          ...(wakeLock && { wakeLock }),
          health: sampleFailures.health,
        });
      if (options.terminals) {
        const processes = executionServices();
        terminals = createDaemonTerminalModule({
          accounting,
          hosts: createDaemonExecutionHostPort({
            services: processes,
            cwd: canonicalDataRoot,
            environment: () => options.environment,
            ...(options.terminals.shell && { shell: options.terminals.shell }),
          }),
          shutdown: () => processes.shutdown(),
          resolveScope,
          dataRoot: canonicalDataRoot,
          flushDirectorySync: (directory) =>
            flushDirectorySync(directory, { os }),
          log: (message, details): void => {
            process.stderr.write(
              `${JSON.stringify({ level: 'warn', message, name: details.name })}\n`,
            );
          },
        });
      }
      if (options.codeGraph) {
        const processes = executionServices();
        codeGraph = await createDaemonCodeGraphModule({
          accounting,
          hosts: createDaemonExecutionHostPort({
            services: processes,
            cwd: canonicalDataRoot,
            environment: () => options.environment,
            ...(options.codeGraph.shell && { shell: options.codeGraph.shell }),
          }),
          shutdown: () => processes.shutdown(),
          resolveScope,
          dataRoot: canonicalDataRoot,
          resourcesDir:
            options.codeGraph.resourcesDir ?? daemonCodeGraphResourcesDir(),
          gitExecutable: (signal) => inputs.selectGitExecutable(signal),
          isGitRepo: async (directory) => {
            try {
              await inputs.git.read({ kind: 'git-dir' }, directory, {
                signal: AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS),
                environment: undefined,
              });
              return true;
            } catch {
              return false;
            }
          },
          canonicalRepoRoot: (configured, signal) =>
            gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS)(
              configured,
              signal,
            ).catch(() => configured),
          preferences: createCodeGraphPreferenceSource({
            canonicalDataRoot,
            paths: { join, isAbsolute },
          }),
        });
      }
      checkStartup();
      const operationLedger = selectOperationLedger(options);
      if (operationLedger) {
        const failures = createDaemonOperationLedgerFailures();
        const service = createDaemonOperationService({
          dataRoot: canonicalDataRoot,
          syncDirectory: (folder) => flushDirectory(folder, { os }),
          ...operationLedger,
          onError: failures.record,
          // CAN-8606: a set-aside failure reference, by operation id and a
          // fixed code, never the stored value.
          onDiagnostic: (diagnostic): void => {
            process.stderr.write(
              `${JSON.stringify({ level: 'warn', message: 'operation ledger diagnostic', details: diagnostic })}\n`,
            );
          },
        });
        operationService = service;
        operations = createCoreOperationModule(service, {
          health: failures.health,
        });
      }
      const definitions = selectPipelineDefinitions(options);
      // The daemon keeps one owner subscription: where pipelines and the
      // definitions both compose, they share its channel (CAN-7522).
      const owner =
        definitions && options.pipelines
          ? createPipelineOwnerChannel()
          : undefined;
      if (definitions)
        pipelineDefinitions = createCorePipelineDefinitionModule(
          createDaemonPipelineDefinitionHost({
            dataRoot: canonicalDataRoot,
            authorityId,
            flushDirectory: (folder) => flushDirectory(folder, { os }),
            ...definitions,
            ...(owner && { owner }),
          }),
        );
      if (options.scripts)
        scripts = createDaemonScriptModule({
          os,
          authorityId,
          canonicalDataRoot,
          environment: options.environment,
          resolveScope,
          processes: createDaemonScriptProcessServices(os, nativePath),
          supervision: platform.supervision,
          accounting,
        });
      if (options.scripts)
        scriptDefinitions = createCoreScriptDefinitionModule(
          createDaemonScriptDefinitionsHost({
            dataRoot: canonicalDataRoot,
            canopyJson: desktopSharedCanopyJsonSource,
            repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
            updateScripts: () => hostedUpdateScripts,
          }),
          { writes: w5?.events !== undefined },
        );
      pullRequestReads = createDaemonPullRequestReads({
        leases: githubLeases,
        dataRoot: canonicalDataRoot,
        credentialEpoch: githubCredentialEpoch.epoch,
        readOriginUrl: async (repoPath) =>
          (
            await inputs.git.read({ kind: 'origin-url' }, repoPath, {
              signal: AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS),
              environment: undefined,
            })
          ).trim(),
        log: (message) => {
          process.stderr.write(
            `${JSON.stringify({ level: 'info', message })}\n`,
          );
        },
      });
      // CAN-8801: the instructions read, resolved as Electron main resolves it.
      workspaceInstructions = createCoreWorkspaceInstructionsReadModule(
        createDaemonWorkspaceInstructionsHost({
          dataRoot: canonicalDataRoot,
          repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
        }),
      );
      // CAN-9076: the hook source read, layered as Electron main layers it.
      hookSources = createCoreInitiatedWorkSourceReadModule(
        createDaemonHookSourceHost({
          dataRoot: canonicalDataRoot,
          canopyJson: desktopSharedCanopyJsonSource,
          normalizer: desktopSharedWorkspaceConfigNormalizer,
          repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
        }),
      );
      if (options.pipelines) {
        const processes = executionServices();
        const account = cloudAccountModule ? cloudAccount : undefined;
        pipelines = createDaemonPipelineModule({
          accounting,
          // CAN-6997: governed-native and AI Credits survival, only with
          // selected account authority. Older launch evidence defaults to
          // union; current evidence records the desktop's enforcement scope.
          ...(account && {
            managed: {
              authority: account.authority,
              availability: account.availability,
              broker: account.broker,
              brokerReady: (): boolean => true,
              policyScope: 'union',
            },
          }),
          hosts: createDaemonExecutionHostPort({
            services: processes,
            cwd: canonicalDataRoot,
            // Explicit overrides follow the launcher's canonical root in every
            // build. Without one, release hosts retain their default routing.
            environment: () => {
              const automaticRootPropagation =
                options.pipelines?.dataDirectoryOverrides ??
                isDevelopmentOrTestBuild();
              const explicitDataRoot = dataDirectoryOverride(
                options.environment,
                'CANOPY_DATA_DIR',
              );
              return {
                ...options.environment,
                ...((automaticRootPropagation || explicitDataRoot) && {
                  CANOPY_DATA_DIR: canonicalDataRoot,
                }),
              };
            },
            ...(options.pipelines.shell && { shell: options.pipelines.shell }),
          }),
          shutdown: () => processes.shutdown(),
          resolveScope,
          dataRoot: canonicalDataRoot,
          codexMcpLauncher: daemonCodexMcpLauncher(options.pipelines.shell),
          obligations: pipelineObligations,
          ...(owner && { owner }),
        });
      }
      if (agentHostSelection?.kind === 'composed') {
        if (!operationService)
          throw new Error(
            `Service ${DAEMON_AGENT_HOST_SERVICE} failed to start: the daemon holds no operation ledger.`,
          );
        agentHost = agentHostSelection.create({
          canonicalDataRoot,
          ownership: agentHostSelection.ownership,
          operations: operationService,
        });
      }
      if (agentHostSelection && options.agentWorker) {
        const processes = executionServices();
        agentWorker = createDaemonAgentWorker({
          hosts: createDaemonExecutionHostPort({
            services: processes,
            cwd: canonicalDataRoot,
            environment: () => options.environment,
            ...(options.agentWorker.shell && {
              shell: options.agentWorker.shell,
            }),
          }),
          dataRoot: canonicalDataRoot,
          ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
          ...(options.agentWorker.reapTimeoutMs !== undefined && {
            reapTimeoutMs: options.agentWorker.reapTimeoutMs,
          }),
          shutdown: () => processes.shutdown(),
        });
      }
      const workspaceReads = w5?.events
        ? daemonWorkspaceReads(
            w5.events,
            authorityId,
            canonicalDataRoot,
            inputs.git,
          )
        : undefined;
      runtime = await createCanopyDaemonGraph({
        identity,
        vault: vaultModule,
        credentials: credentialsModule,
        mutationFence: mutationFenceModule,
        windowAdmission: windowAdmission.module,
        instructionGuard,
        streamGuard: windowAdmission.streamGuard,
        ...(cloudAccountModule && { cloudAccount: cloudAccountModule }),
        filesystem: {
          os,
          ...(platform.trash && { trash: platform.trash }),
          resolveScope,
          directoryInputs: inputs.directoryInputs,
          watch: options.filesystemWatch,
          services: inputs.services,
        },
        git: createRecordedWorkerGitHosts({
          dataRoot: canonicalDataRoot,
          authorityId,
          recordsTargetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
          os,
          arch: process.arch,
          git: inputs.git,
          writes: inputs.writes,
        }),
        services,
        ...(w5 && {
          w5: {
            services: [w5.service],
            modules: daemonW5Modules(
              w5,
              canonicalDataRoot,
              inputs.git,
              os,
              authorityId,
              instructionGuard,
              receiveHostedUpdateScripts,
              workspaceReads,
            ),
          },
          daemonEpoch,
        }),
        ...(options.createWorkerPair && {
          createWorkerPair: options.createWorkerPair,
        }),
        ...(terminals && { terminals }),
        ...(codeGraph && { codeGraph }),
        ...(scripts && { scripts }),
        ...(scriptDefinitions && { scriptDefinitions }),
        ...(pullRequestReads && { pullRequestReads: pullRequestReads.module }),
        ...(workspaceInstructions && { workspaceInstructions }),
        ...(hookSources && { hookSources }),
        annotationReads,
        ...(annotationWrites && { annotationWrites }),
        archiveReads,
        catalogSourceList,
        ...(pipelines && { pipelines }),
        ...(execution && { execution }),
        ...(operations && { operations }),
        ...(pipelineDefinitions && { pipelineDefinitions }),
        planDetected: createCorePlanDetectedModule({
          dataRoot: options.dataRoot,
        }),
        planReads: createCorePlanReadModule({ dataRoot: options.dataRoot }),
        memoryMaintenanceReads: createDaemonMemoryMaintenanceReadModule({
          dataRoot: options.dataRoot,
          ...(workspaceReads && {
            workspaceKnown: workspaceListedBy(workspaceReads.loader),
          }),
        }),
        ...(preferenceDocument && {
          preferences: [
            preferenceDocument.module,
            ...preferenceDocument.events,
          ],
          daemonEpoch,
        }),
        ...(agentWorker && { agentWorker }),
        ...(agentHost && {
          agentHost: {
            service: agentHost.service,
            modules: agentHost.modules ?? [],
          },
        }),
      });
    }
    undo.push(() => runtime.shutdown('startup failed'));
    checkStartup();
    await runtime.start(options.startupSignal);
    checkStartup();
    const health = CORE_TRANSPORT_QUERY_DEFINITIONS[HEALTH].result.parse(
      await runtime.dispatcher.query(HEALTH, {}, { caller: hostCaller }),
    );
    const versions = health.runtime.protocolVersions;
    checkStartup();
    const publication = await publishCanopyDaemon({
      signal: options.startupSignal,
      admitPublication: () => {
        checkStartup();
        publicationAdmitted = true;
        return publicationLifetime.signal;
      },
      dataRoot: options.dataRoot,
      runtimeMode: options.runtimeMode,
      platform,
      claims,
      ...(held
        ? { heldClaim: held }
        : options.claimHandle && { claimHandle: options.claimHandle }),
      pid: process.pid,
      startIdentity,
      buildVersion: options.buildVersion,
      protocolRange: { min: Math.min(...versions), max: Math.max(...versions) },
    });

    // publication.close() needs the startup claim and stays retryable when it is held.
    const closePublication = async (): Promise<void> => {
      endpoint.withdrawn = true;
      for (let attempt = 1; ; attempt += 1) {
        try {
          await publication.close();
          return;
        } catch (error) {
          if (attempt === CLOSE_ATTEMPTS) throw error;
          await delay(CLOSE_BACKOFF_MS * attempt);
        }
      }
    };
    // The endpoint keeps protecting the root while a W5 worker or a
    // preferences write may run. Undo runs the runtime's shutdown first, and
    // `quiesce` is shared with its stop hook, so a rollback waits too.
    const settleMs =
      options.preferences?.stopSettleMs ?? PREFERENCE_STOP_SETTLE_MS;
    const preferencesSettled = async (): Promise<boolean> =>
      !preferenceDocument ||
      (await settlesWithin(preferenceDocument.quiesce(), settleMs));
    // The file_annotations flip writes the root too, so the endpoint stays
    // until it has settled as well.
    let annotationActivation: Promise<void> | undefined;
    let annotationRetriesStopped = false;
    let annotationRetryTimer: ReturnType<typeof setTimeout> | undefined;
    // Every retry trigger (lease change, refused write, interval timer, an
    // attempt's queued rerun) asks this flag first.
    const stopAnnotationRetries = (): void => {
      annotationRetriesStopped = true;
      clearTimeout(annotationRetryTimer);
    };
    haltAnnotationRetries = stopAnnotationRetries;
    // Stops retries first, so no attempt starts after the one it waits for.
    const annotationsSettled = async (): Promise<boolean> => {
      stopAnnotationRetries();
      return (
        !annotationActivation ||
        (await settlesWithin(annotationActivation, settleMs))
      );
    };
    // Past a bound the endpoint stays: a failed start exits like a crash.
    undo.push(async () => {
      if (
        !(await w5Exited(w5)) ||
        !(await preferencesSettled()) ||
        !(await annotationsSettled())
      )
        return;
      await closePublication();
    });
    // CAN-8592: the activation, migrations and stamp write the preferences
    // family, so only the daemon that published runs them; one that lost the
    // endpoint threw above. Past the bound it finishes in the background and
    // the write latch refuses saves meanwhile. Never rejects; the runtime's
    // stop waits for it, and the endpoint stays until it has settled.
    if (preferenceDocument)
      await withinReadiness(
        preferenceDocument.load(),
        options.startupSignal,
        PREFERENCE_ACTIVATION_READINESS_MS,
      );
    // CAN-4735 7b-2: as the preferences activation (CAN-8592), only the
    // daemon that published flips file_annotations; one that lost the
    // endpoint threw above. Writes are refused until it opens them, and past
    // the readiness bound it finishes in the background. Never rejects.
    // A deferred flip retries as preferences' does (CAN-8139): on a new or
    // ended connection and a refused write, one attempt at a time, at most
    // once per interval; a trigger held back runs once later.
    if (annotationWriter) {
      const retryMs =
        options.annotations?.activationRetryMs ?? ANNOTATION_FLIP_RETRY_MS;
      let deferred = false;
      let attempting = false;
      let triggeredDuringAttempt = false;
      let lastAttemptAt = Number.NEGATIVE_INFINITY;
      const flipAnnotations = (): Promise<void> => {
        attempting = true;
        deferred = false;
        lastAttemptAt = performance.now();
        annotationActivation = activateFileAnnotationsOwnerFlip({
          dataRoot: canonicalDataRoot,
          ownership: annotationOwnership,
          // A peer whose presence says it writes annotations through the
          // daemon is no pre-flip writer; every other live peer but a daemon
          // defers the flip.
          preFlipWriters: async () =>
            options.annotations?.peers
              ? options.annotations.peers()
              : (
                  await listW5RootPresencePeerRecords({
                    dataRoot: canonicalDataRoot,
                    inspect: (pid) =>
                      platform.supervision.inspectProcess({ pid }),
                  })
                )
                  .filter(
                    ({ hostKind, daemonAnnotationsOwner }) =>
                      hostKind !== 'daemon' && !daemonAnnotationsOwner,
                  )
                  .map(({ hostKind }) => hostKind),
          syncDirectory: (folder) => flushDirectory(folder, { os }),
          flushRequiresWriteHandle: os === 'win32',
          log: DAEMON_PREFERENCE_LOG,
        })
          .then(
            (outcome) => {
              annotationWritesOpen = opensFileAnnotationWrites(outcome);
              deferred = outcome.kind === 'deferred';
            },
            (error: unknown) => {
              DAEMON_PREFERENCE_LOG.error(
                'The file annotations owner flip failed; writes stay closed and the next launch retries.',
                error,
              );
            },
          )
          .finally(() => {
            attempting = false;
            if (!triggeredDuringAttempt) return;
            triggeredDuringAttempt = false;
            retryAnnotationFlip();
          });
        return annotationActivation;
      };
      retryAnnotationFlip = (): void => {
        if (annotationRetriesStopped) return;
        if (attempting) {
          triggeredDuringAttempt = true;
          return;
        }
        if (!deferred) return;
        const wait = lastAttemptAt + retryMs - performance.now();
        if (wait > 0) {
          annotationRetryTimer ??= setTimeout(() => {
            annotationRetryTimer = undefined;
            retryAnnotationFlip();
          }, wait);
          annotationRetryTimer.unref?.();
          return;
        }
        clearTimeout(annotationRetryTimer);
        annotationRetryTimer = undefined;
        DAEMON_PREFERENCE_LOG.info(
          'The file annotations owner flip is retried.',
          {},
        );
        void flipAnnotations();
      };
      await withinReadiness(
        flipAnnotations(),
        options.startupSignal,
        options.annotations?.readinessMs ?? PREFERENCE_ACTIVATION_READINESS_MS,
      );
    }
    checkStartup();
    let requestStop: (reason: string) => void = () => undefined;
    const idle = new Promise<string>((resolve) => {
      requestStop = resolve;
    });
    const ownerProof = options.ownerSecret
      ? createCanopyOwnerProofVerifier({
          secret: options.ownerSecret,
          dataRootHash: publication.auth.dataRootHash,
        })
      : undefined;
    undo.push(() => Promise.resolve(ownerProof?.dispose()));
    // CAN-6986: a same-user desktop may take over only from a dead owner, on
    // POSIX, and only where the kernel's socket peer credentials are readable.
    const peerAddon =
      os !== 'win32' && options.ownerProcess
        ? loadDaemonSocketPeer(
            os,
            options.socketPeerAddon ?? daemonSocketPeerAddon(os),
          )
        : undefined;
    const socketPeer =
      peerAddon && 'read' in peerAddon ? peerAddon.read : undefined;
    // Logged once, with fixed text and the loader's reason, path redacted.
    if (peerAddon && 'unavailable' in peerAddon)
      process.stderr.write(
        `${JSON.stringify({
          level: 'warn',
          message:
            'Owner handover unavailable: the socket peer addon did not load.',
          reason: peerAddon.unavailable,
        })}\n`,
      );
    const daemonUid = process.getuid?.();
    const ownerHandover =
      socketPeer &&
      options.ownerSecret &&
      options.ownerProcess &&
      daemonUid !== undefined
        ? createCanopyOwnerHandover({
            secret: options.ownerSecret,
            dataRootHash: publication.auth.dataRootHash,
            owner: options.ownerProcess,
            uid: daemonUid,
            inspectProcess: async (pid) => {
              const observed = await platform.supervision.inspectProcess({
                pid,
              });
              return observed.state === 'unverifiable'
                ? { state: 'unknown' }
                : observed;
            },
          })
        : undefined;
    undo.push(() => Promise.resolve(ownerHandover?.dispose()));
    // One fixed-text line per accepted takeover; never the secret or a pid.
    ownerHandover?.onSwap((ownerGeneration) =>
      process.stderr.write(
        `${JSON.stringify({ level: 'info', message: 'Owner handover accepted.', ownerGeneration })}\n`,
      ),
    );
    // q-43 B: every authenticated same-user local connection is trusted today.
    // E1 (CAN-4729) will designate trusted local/remote connections here;
    // owner proof and a caller-declared interface kind do not define trust.
    const cloudAccountGrants: CanopyCallerDescriptor['grants'] =
      cloudAccountModule
        ? ['core.integration.read', CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT]
        : [];
    assertWorktreeWritesAllowListed(runtime.operations);
    const controlPlane = serveCanopyDaemonControlPlane({
      binding: publication,
      dispatcher: runtime.dispatcher,
      operations: runtime.operations,
      // Owner > window > peer > ordinary. A window is its peer or ordinary
      // caller narrowed, never widened (CAN-8039).
      callerFor: (identity) => {
        if (identity.owner)
          return ownerConnectionCaller(
            identity,
            authorityId,
            pipelines ? WORKER_PIPELINE_OWNER_GRANTS : [],
            preferenceDocument ? DAEMON_PREFERENCE_OWNER_GRANTS : [],
          );
        const caller = connectionCaller(
          identity,
          authorityId,
          w5Grants(w5),
          terminals ? WORKER_TERMINAL_CALLER_GRANTS : [],
          codeGraph ? WORKER_CODE_GRAPH_CALLER_GRANTS : [],
          scripts ? WORKER_SCRIPT_CALLER_GRANTS : [],
          pipelines ? WORKER_PIPELINE_CALLER_GRANTS : [],
          execution ? DAEMON_EXECUTION_CALLER_GRANTS : [],
          operations ? CORE_OPERATION_CALLER_GRANTS : [],
          pipelineDefinitions ? CORE_PIPELINE_DEFINITION_CALLER_GRANTS : [],
          cloudAccountGrants,
          preferenceDocument ? DAEMON_PREFERENCE_CALLER_GRANTS : [],
          w5?.events ? DAEMON_HOOK_PAUSE_CALLER_GRANTS : [],
          w5?.events ? DAEMON_HOOK_SETTINGS_CALLER_GRANTS : [],
          annotationWrites ? CORE_ANNOTATION_WRITE_CALLER_GRANTS : [],
        );
        return identity.window
          ? windowConnectionCaller(caller, identity.window)
          : caller;
      },
      operationsFor: (identity) =>
        identity.window ? WINDOW_OPERATIONS : undefined,
      windowTickets: windowAdmission.tickets,
      dispatchTagPrincipalFor: daemonDispatchTagPrincipal,
      ...(ownerProof && { ownerProof }),
      ...(ownerHandover && {
        ownerProof: ownerHandover.verifier,
        ownerHandover,
        socketPeer,
      }),
      // Generation and read reports reach only clients that decode them
      // (CAN-5627, CAN-5691).
      fitReply: composeCanopyControlReplyFits(
        codeGraphGenerationReportFit,
        codeGraphReadReportFit,
      ),
      // Failure references on every refusal, for clients that decode them
      // (CAN-8606).
      errorReferences: true,
      // The bundled worker sees one fixed trusted caller, so the interface
      // lease is enforced here, at the outer boundary, for every worker read.
      // The W5 record port (W6g), the metadata commands, the workspace and
      // worktree reads (CAN-8350) and, where served, the operation records
      // and the workflow definitions (CAN-5092) are bound to a lease too.
      leaseBoundOperations: runtime.operations
        .filter(
          ({ plane, name }) =>
            plane === 'worker' ||
            name === 'core.worktree.residue.get' ||
            name === 'core.workspace.instructions.get' ||
            name === 'core.archive.container.list' ||
            name === 'core.initiatedWork.source.get' ||
            name === 'core.annotation.document.get' ||
            name === 'core.annotation.thread.get' ||
            name === 'core.annotation.thread.list' ||
            name === 'core.annotation.document.save' ||
            name === 'core.annotation.document.append' ||
            name === 'core.annotation.document.dismiss' ||
            name === 'core.annotation.thread.reply' ||
            name === 'core.catalog.source.list' ||
            name === 'core.plan.detected.list' ||
            name === 'core.plan.list' ||
            name === 'core.plan.get' ||
            name === 'core.memory.snapshot.list' ||
            name === 'core.script.definition.upsert' ||
            name === 'core.script.definition.delete' ||
            W5_RECORD_PORT_OPERATIONS.includes(name) ||
            W5_HOSTED_METADATA_OPERATIONS.includes(name) ||
            W5_HOSTED_HOOK_PAUSE_OPERATIONS.includes(name) ||
            W5_HOSTED_HOOK_SETTINGS_OPERATIONS.includes(name) ||
            CORE_WORKSPACE_READ_OPERATIONS.includes(name) ||
            CORE_OPERATION_OPERATIONS.includes(name) ||
            // CAN-4730 E2-G: each fence set belongs to its publishing lease.
            Object.prototype.hasOwnProperty.call(
              CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
              name,
            ) ||
            // CAN-8039: tickets and grants belong to the issuing lease.
            Object.prototype.hasOwnProperty.call(
              CORE_CLIENT_WINDOW_INSTRUCTION_DEFINITIONS,
              name,
            ) ||
            CORE_PIPELINE_DEFINITION_OPERATIONS.includes(name),
        )
        .map(({ name }) => name),
      // W5 receipts name the principal (DM-5 #4). Entry outcome replay still
      // needs CAN-4733 before E2; q-22(d) requires the same-key directive now.
      sameKeyFencedOperations: runtime.operations
        .filter(
          ({ name }) =>
            W5_HOSTED_METADATA_OPERATIONS.includes(name) ||
            W5_HOSTED_HOOK_PAUSE_OPERATIONS.includes(name) ||
            W5_HOSTED_HOOK_SETTINGS_OPERATIONS.includes(name) ||
            name === 'core.script.definition.upsert' ||
            name === 'core.script.definition.delete' ||
            Object.prototype.hasOwnProperty.call(
              WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
              name,
            ),
        )
        .map(({ name }) => name),
      buildVersion: options.buildVersion,
      idleGrace: { graceMs: options.idleGraceMs },
      onIdle: () => requestStop('idle'),
      onAcceptFailed: () => requestStop('accept loop failed'),
    });
    pipelineObligations.current = controlPlane.obligations;
    let migration: CanopyControlStreamSession | undefined;
    undo.push(() => controlPlane.close());
    // An ended owner lease keeps its fences until a live owner publishes;
    // only the lease that published a set ends it.
    const offFenceOwners = controlPlane.leases.onEnd((lease) => {
      mutationFence.ownerLeaseEnded(lease.leaseId);
      // CAN-8039: a lease's tickets and the windows it issued end with it.
      windowAdmission.leaseEnded(lease.leaseId);
    });
    undo.push(() => Promise.resolve(offFenceOwners()));
    // CAN-8139: a deferred preferences owner flip retries on a new connection.
    const preferenceRetry = preferenceDocument;
    const offPreferenceRetry = preferenceRetry
      ? controlPlane.leases.onChange(() => preferenceRetry.retryActivation())
      : undefined;
    undo.push(() => Promise.resolve(offPreferenceRetry?.()));
    // CAN-4735: so does a deferred file_annotations owner flip.
    const offAnnotationRetry = annotationWriter
      ? controlPlane.leases.onChange(() => retryAnnotationFlip())
      : undefined;
    undo.push(() => Promise.resolve(offAnnotationRetry?.()));
    if (options.migration) {
      migration = await options.migration({
        obligations: controlPlane.obligations,
        migrationSlot: (family) => ownedVault.migrationSlot(family),
        identity,
      });
      undo.push(() => migration?.close() ?? Promise.resolve());
    }
    let stopping: Promise<ShutdownReport> | undefined;
    const stop = async (reason: string): Promise<ShutdownReport> => {
      // Before any await: no annotation flip starts while the daemon stops.
      stopAnnotationRetries();
      native?.closeAdmission();
      await migration?.close();
      const report = await runtime.shutdown(reason);
      pullRequestReads?.shutdown();
      await controlPlane.close();
      // Phase 7 stopped W5; until its worker exits the endpoint stays.
      if (!(await w5Exited(w5)))
        throw new Error('The W5 commit log worker has not exited.');
      // Phase 7's deadline can end its wait for the preferences activation;
      // this one waits on, bounded, before the endpoint goes.
      if (!(await preferencesSettled()))
        throw new Error('The preferences activation has not settled.');
      if (!(await annotationsSettled()))
        throw new Error('The file annotations owner flip has not settled.');
      await closePublication();
      uninstallRowSource();
      uninstallDetectedPlans();
      rootPresence?.close();
      return report;
    };
    const running: RunningCanopyDaemon = {
      descriptor: publication.descriptor,
      runtime,
      idle,
      stop: (reason) =>
        (stopping ??= stop(reason).catch((error: unknown) => {
          stopping = undefined;
          throw error;
        })),
      seal,
      gitSelections: () => directory?.gitSelections() ?? NO_GIT_SELECTIONS,
      ...(worker && { worker }),
    };
    stopAfterStartup = (): Promise<ShutdownReport> =>
      running.stop('startup stop after publication admission');
    checkStartup();
    startupComplete = true;
    startupQuiet();
    // Custody reads and the first refresh are not readiness dependencies. The
    // account authority still fences every use; start() checks disposal too.
    const account = cloudAccountModule ? cloudAccount : undefined;
    if (account)
      setImmediate(() => {
        void account.start().catch(() => false);
      });
    return running;
  } catch (error) {
    haltAnnotationRetries();
    endpoint.withdrawn = true;
    startupFailed = true;
    startupQuiet();
    const confirmed = await seal();
    // The outer stop race is bounded; its late continuation still owns undo.
    if (options.startupSignal?.aborted) await rollbackStartup();
    options.recordStartupSeal?.(confirmed);
    if (confirmed || !w5) rootPresence?.close();
    else if (rootPresence) uncertainRootPresence.add(rootPresence);
    throw error;
  }
}

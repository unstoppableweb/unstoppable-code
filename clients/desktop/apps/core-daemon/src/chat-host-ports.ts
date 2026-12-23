import { lstat, mkdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import '@canopy/core-runtime/node/chat/storage/document-types';
import type { RuntimeService } from '@canopy/core-runtime';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { readDesktopLocalSandboxEnabled } from '@canopy/core-platform/local-sandbox/labs-choice';
import { resolveLocalSandboxDisposition } from '@canopy/core-platform/local-sandbox/settings';
import {
  createLocalSandboxStore,
  LocalSandboxStateError,
} from '@canopy/core-platform/local-sandbox/store';
import { recordChatStorageDirectorySync } from '@canopy/core-runtime/node/chat/chat-storage-activity';
import {
  DelegationHostPortsConflictError,
  installDelegationHostPorts,
} from '@canopy/core-runtime/node/chat/delegation/delegation-host-ports';
import { readMetadataOfRecord } from '@canopy/core-runtime/node/chat/delegation/record-v3';
import {
  installChatHostDiagnosticsPort,
  type ChatHostDiagnosticsPort,
} from '@canopy/core-runtime/node/chat/host/diagnostics';
import {
  installRepositoryPort,
  type RepositoryPort,
} from '@canopy/core-runtime/node/chat/host/repository';
import {
  installWorkspacePort,
  type WorkspacePort,
} from '@canopy/core-runtime/node/chat/host/workspace';
import {
  ChatScopeRootResolverConflictError,
  installChatScopeRootResolver,
  setChatScopeSealedStorageProvider,
  type ChatScopeSealedStorage,
} from '@canopy/core-runtime/node/chat/storage/chat-scope-file-codec';
import type { DaemonWorkflowRecordSealerFactory } from '@canopy/core-runtime/node/vault/workflow-vault-keys';
import {
  readChatArchiveIndexFromPaths,
  readChatArchivedEntryOfDirectory,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { ChildStreamUnsupportedFormatError } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-backend';
import { chatStorageDirectoryOfLegacyPaths } from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
import {
  createCommandOutputSpools,
  type DelegationCommandSpools,
} from '@canopy/core-runtime/node/chat/storage/command-output-spools';
import { ChatTranscriptIntegrityError } from '@canopy/core-runtime/node/chat/storage/chat-transcript-log';
import { DelegationRegistryOperationError } from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/delegation-registry-error';
import { ChatScopeWriterLockError } from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer-lock';
import {
  ChatStorageDirectorySyncConflictError,
  installChatStorageDirectorySync,
} from '@canopy/core-runtime/node/chat/storage/directory-sync';
import {
  ChatTranscriptProjectionConflictError,
  installChatTranscriptProjection,
  type ChatTranscriptProjection,
} from '@canopy/core-runtime/node/chat/storage/transcript-projection';
import {
  isErrnoException,
  isRecord,
} from '@canopy/core-runtime/node/type-guards';
import {
  assertDaemonStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { reorderMessagesForDisplay } from '@canopy/execution-engine/lib/message-transforms';
import { collectTurnFiles } from '@canopy/execution-engine/lib/turn-files';
import {
  computeTurnSummary,
  countTurnRecoveredFailures,
  getTurnOutcomeStepStates,
  getTurnSafetyDeniedToolUseIds,
  getTurnStepCalls,
  groupIntoTurns,
  splitFinalMessages,
} from '@canopy/execution-engine/lib/turn-utils';
import {
  buildTrustedArtifactDispatchToolNames,
  KNOWN_APP_TOOL_NAMESPACES,
} from '@canopy/protocol/agent-artifacts';
import { WORKFLOW_ASSISTANT_CHAT_ROOT_NAME } from '@canopy/protocol/chat-targets';
import {
  createDaemonChatHostDiagnosticsPort,
  createDaemonDelegationActivity,
  type DaemonDelegationActivity,
} from './chat-host-diagnostics';
import {
  createDaemonRepositoryPortS4Members,
  daemonBotStorageAuthority,
  getProviderForModel,
} from './chat-repository-port';
import { createDaemonWorkspacePortS3Members } from './chat-workspace-port';
import { createDaemonWorkspacePortS2Members } from './chat-workspace-port-s2';

// The daemon installs the delegation host ports through this installer
// (CAN-9909: delegation control storage runs without a chat host too).
export { DelegationHostPortsConflictError, installDelegationHostPorts };
// CAN-9909 B1: the transcript port's stopped-host refusal is the same class
// the delegation routes recognize, reached through this installer.
export { DelegationRegistryOperationError };
// CAN-9199 S31a: the messaging module's retired-scope refusal reaches the
// moved store only through this installer, like every daemon chat module.
export { retiredChatScopeReason } from '@canopy/core-runtime/node/chat/storage/retired-chat-scope-guard';
// CAN-9912 S27b: the scope module's archive capture writer claims the
// desktop's reservation through this installer, never around it.
export {
  CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  withArchiveCaptureWriter,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer-lock';
// CAN-9909 8-C D2: the launch module's attempt ledger reaches the moved
// store the same way.
export {
  isChatTurnAgentSend,
  ChatTurnLaunchAttemptsSaturatedError,
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
  type ChatTurnRunOutcome,
} from '@canopy/core-runtime/node/chat/storage/chat-turn-launch-attempts';

const RESTORE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The flush every daemon in this process installs: the platform flush plus
 * the chat storage work counter, as Electron main's `fsyncDirectory`. One
 * module-level function, so a second daemon joins the installation instead
 * of conflicting with it.
 */
async function flushChatStorageDirectory(directoryPath: string): Promise<void> {
  await flushDirectory(directoryPath);
  recordChatStorageDirectorySync(directoryPath);
}

/**
 * A daemon whose chat seams another daemon in this process already holds
 * with a different data root or tool namespace. One chat host per process
 * (S6b closure plan Q4): this daemon installs none of them and serves no chat.
 */
export class DaemonChatPortsInUseError extends Error {
  readonly code = 'chat_ports_in_use';

  /** The seam's own conflict error. */
  readonly conflict: Error;

  constructor(conflict: Error) {
    super('Another daemon in this process holds the chat host ports');
    this.name = 'DaemonChatPortsInUseError';
    this.conflict = conflict;
  }
}

/** A tool namespace that is not a brand's lower-kebab namespace refuses startup. */
export class DaemonToolsNamespaceError extends Error {
  readonly code = 'invalid_tools_namespace';

  constructor() {
    super('The build brand tool namespace is not a lower-kebab namespace');
    this.name = 'DaemonToolsNamespaceError';
  }
}

/** The same rule brand validation applies to `tools.namespace`. */
const TOOLS_NAMESPACE = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;

export interface DaemonChatHostPortsOptions {
  readonly markChatApprovalStateChanged?: RepositoryPort['markChatApprovalStateChanged'];
  /** The daemon's canonical data root. */
  readonly dataRoot: string;
  /** The build brand's tool namespace; without one, no delegation ports. */
  readonly toolsNamespace?: string;
}

type WorkspaceArchiveEntry = Parameters<
  WorkspacePort['toArchivedChatSummary']
>[0];
type WorkspaceArchiveSummary = ReturnType<
  WorkspacePort['toArchivedChatSummary']
>;
type WorkspaceArchivesFile = Awaited<
  ReturnType<WorkspacePort['readChatArchivesFileForIndex']>
>;

function lastTabActivityAt(tab: WorkspaceArchiveEntry['tab']): number {
  const createdAt = Date.parse(tab.createdAt);
  let latest = Number.isFinite(createdAt) ? createdAt : 0;
  if (tab.transcript)
    return Math.max(latest, tab.transcript.lastMessageAt ?? 0);
  for (let index = tab.messages.length - 1; index >= 0; index -= 1) {
    const timestamp = tab.messages[index]?.timestamp;
    if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
      latest = Math.max(latest, timestamp);
      break;
    }
  }
  return latest;
}

/** Projects a persisted archive entry to its summary, matching desktop's archive window. */
export function daemonToArchivedChatSummary(
  entry: WorkspaceArchiveEntry,
  now: number,
): WorkspaceArchiveSummary {
  const lastActivityAt = lastTabActivityAt(entry.tab);
  const restorable =
    lastActivityAt > 0 && now - lastActivityAt <= RESTORE_WINDOW_MS;
  const providerType =
    entry.tab.providerType ??
    (entry.tab.model ? getProviderForModel(entry.tab.model) : undefined);
  return {
    chatId: entry.tab.id,
    title: entry.tab.title,
    ...(entry.tab.customTitle !== undefined
      ? { customTitle: entry.tab.customTitle }
      : {}),
    ...(entry.tab.description ? { description: entry.tab.description } : {}),
    ...(providerType ? { providerType } : {}),
    ...(entry.tab.model ? { model: entry.tab.model } : {}),
    turnCount: entry.turnCount,
    archivedAt: entry.archivedAt,
    createdAt: entry.tab.createdAt,
    restorable,
    unread: entry.unread === true,
  };
}

function isLegacyArchiveEntry(value: unknown): value is WorkspaceArchiveEntry {
  return (
    isRecord(value) &&
    typeof value.archivedAt === 'string' &&
    typeof value.turnCount === 'number' &&
    isRecord(value.tab) &&
    typeof value.tab.id === 'string' &&
    typeof value.tab.title === 'string' &&
    typeof value.tab.createdAt === 'string' &&
    Array.isArray(value.tab.messages)
  );
}

async function readLegacyArchivesReadOnly(
  filePath: string,
): Promise<WorkspaceArchivesFile> {
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.archived) ||
      !parsed.archived.every(isLegacyArchiveEntry)
    ) {
      throw new Error('Invalid legacy chat archives file.');
    }
    return { version: 1, archived: parsed.archived };
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return { version: 1, archived: [] };
    }
    throw error;
  }
}

function createDaemonTranscriptProjection(
  toolsNamespace?: string,
): ChatTranscriptProjection {
  const namespaces = toolsNamespace
    ? Array.from(new Set([toolsNamespace, ...KNOWN_APP_TOOL_NAMESPACES]))
    : KNOWN_APP_TOOL_NAMESPACES;
  const trustedToolNames = buildTrustedArtifactDispatchToolNames(namespaces);
  return {
    isArtifactDispatchTool: (toolName: string) =>
      trustedToolNames.has(toolName),
    groupIntoTurns,
    splitFinalMessages,
    computeTurnSummary,
    getTurnOutcomeStepStates,
    getTurnSafetyDeniedToolUseIds,
    getTurnStepCalls,
    countTurnRecoveredFailures,
    reorderMessagesForDisplay,
    collectTurnFiles,
  };
}

function createDaemonWorkspacePort(dataRoot: string): WorkspacePort {
  const s2 = createDaemonWorkspacePortS2Members({ dataRoot });
  const s3 = createDaemonWorkspacePortS3Members({ dataRoot });
  return {
    ...s2,
    ...s3,
    toArchivedChatSummary: daemonToArchivedChatSummary,
    readChatArchivesFileForIndex: (projectId, worktreeId) =>
      readChatArchiveIndexFromPaths(
        {
          tabs: s3.resolveChatTabsFilePath(projectId, worktreeId),
          archives: s3.resolveChatArchivesFilePath(projectId, worktreeId),
          journal: s3.resolveChatJournalFilePath(projectId, worktreeId),
        },
        readLegacyArchivesReadOnly,
      ),
  };
}

function createDaemonRepositoryPort(
  dataRoot: string,
  markChatApprovalStateChanged: RepositoryPort['markChatApprovalStateChanged'] = () =>
    undefined,
): RepositoryPort {
  // CAN-9909 8a-H SC-1: Bot storage answers from the daemon's own registry.
  const s4 = createDaemonRepositoryPortS4Members({
    bots: daemonBotStorageAuthority(dataRoot),
  });
  return {
    ...s4,
    readDesktopLocalSandboxEnabled,
    resolveLocalSandboxDisposition,
    createDesktopLocalSandboxStore: (dataRoot: string) =>
      createLocalSandboxStore({
        dataRoot,
        admitWrite: () =>
          assertDaemonStorageWriteAllowed(
            'local_sandbox_state',
            STORAGE_OWNERSHIP,
            hostOperatingSystem(),
          ),
      }),
    LocalSandboxStateError,
    markChatApprovalStateChanged,
  };
}

interface DaemonChatPortBundle {
  readonly dataRoot: string;
  readonly toolsNamespace: string | undefined;
  readonly resolveScopeRoot: () => string;
  readonly transcriptProjection: ChatTranscriptProjection;
  readonly workspacePort: WorkspacePort;
  readonly repositoryPort: RepositoryPort;
  readonly diagnosticsPort: ChatHostDiagnosticsPort;
  readonly delegations: DaemonDelegationActivity;
  holders: number;
}

/**
 * The active bundle of port identities for this process, so the daemon startup
 * and the chat host's `start` on the same `(dataRoot, toolsNamespace)` join
 * every `installIntoChatSlot` installation cleanly with ref-counting while a
 * different root or tool namespace builds fresh identities and fails closed.
 */
let activeBundle: DaemonChatPortBundle | undefined;

function buildBundle(
  canonicalDataRoot: string,
  toolsNamespace: string | undefined,
  markChatApprovalStateChanged: DaemonChatHostPortsOptions['markChatApprovalStateChanged'],
): DaemonChatPortBundle {
  const scopeRoot = join(canonicalDataRoot, WORKFLOW_ASSISTANT_CHAT_ROOT_NAME);
  const delegations = createDaemonDelegationActivity();
  return {
    dataRoot: canonicalDataRoot,
    toolsNamespace,
    resolveScopeRoot: () => scopeRoot,
    transcriptProjection: createDaemonTranscriptProjection(toolsNamespace),
    workspacePort: createDaemonWorkspacePort(canonicalDataRoot),
    repositoryPort: createDaemonRepositoryPort(
      canonicalDataRoot,
      markChatApprovalStateChanged,
    ),
    diagnosticsPort: createDaemonChatHostDiagnosticsPort({ delegations }),
    delegations,
    holders: 0,
  };
}

const PORT_CONFLICT_CODES: ReadonlySet<unknown> = new Set([
  'chat_host_workspace_port_conflict',
  'chat_host_repository_port_conflict',
  'chat_host_diagnostics_port_conflict',
]);

function isChatPortConflict(error: unknown): error is Error {
  return (
    error instanceof ChatStorageDirectorySyncConflictError ||
    error instanceof ChatScopeRootResolverConflictError ||
    error instanceof DelegationHostPortsConflictError ||
    error instanceof ChatTranscriptProjectionConflictError ||
    (error instanceof Error &&
      PORT_CONFLICT_CODES.has(Reflect.get(error, 'code')))
  );
}

/**
 * Installs all seven chat host ports and storage seams for the daemon:
 * directory flush, workflow assistant scope root under `dataRoot`, delegation
 * host ports (when `toolsNamespace` is supplied), transcript projection,
 * workspace port (S2 + S3 + S11a + archive helpers), repository port (S4 +
 * local-sandbox), and chat host diagnostics port.
 *
 * Returns one composite uninstall handle. All or nothing: on any conflict it
 * releases what it installed and throws `DaemonChatPortsInUseError`, never
 * replacing another daemon's seams. Repeated installs for the same
 * `(dataRoot, toolsNamespace)` join the live installation and are ref-counted.
 * An invalid tool namespace throws `DaemonToolsNamespaceError`.
 */
export function installDaemonChatHostPorts(
  options: DaemonChatHostPortsOptions,
): () => void {
  const { toolsNamespace } = options;
  if (toolsNamespace !== undefined && !TOOLS_NAMESPACE.test(toolsNamespace))
    throw new DaemonToolsNamespaceError();
  const canonicalDataRoot = isAbsolute(options.dataRoot)
    ? resolve(options.dataRoot)
    : options.dataRoot;
  const bundle: DaemonChatPortBundle =
    activeBundle !== undefined &&
    activeBundle.dataRoot === canonicalDataRoot &&
    activeBundle.toolsNamespace === toolsNamespace
      ? activeBundle
      : buildBundle(
          canonicalDataRoot,
          toolsNamespace,
          options.markChatApprovalStateChanged,
        );

  const handles: (() => void)[] = [];
  const releaseSlots = (): void => {
    for (const release of handles.splice(0).reverse()) release();
  };
  try {
    handles.push(installChatStorageDirectorySync(flushChatStorageDirectory));
    handles.push(installChatScopeRootResolver(bundle.resolveScopeRoot));
    if (toolsNamespace !== undefined)
      handles.push(
        installDelegationHostPorts({
          operatingSystem: hostOperatingSystem,
          toolsNamespace,
        }),
      );
    handles.push(installChatTranscriptProjection(bundle.transcriptProjection));
    handles.push(installWorkspacePort(bundle.workspacePort));
    handles.push(installRepositoryPort(bundle.repositoryPort));
    handles.push(installChatHostDiagnosticsPort(bundle.diagnosticsPort));
  } catch (error) {
    releaseSlots();
    if (isChatPortConflict(error)) throw new DaemonChatPortsInUseError(error);
    throw error;
  }

  activeBundle = bundle;
  bundle.holders += 1;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    outstandingReleases.delete(release);
    releaseSlots();
    if (activeBundle === bundle) {
      bundle.holders -= 1;
      if (bundle.holders <= 0) activeBundle = undefined;
    }
  };
  outstandingReleases.add(release);
  return release;
}

/** Every install's release that has not run yet. */
const outstandingReleases = new Set<() => void>();

/**
 * Test seam: releases every chat host port install still outstanding, so a
 * chat host a timed-out test never stopped can't hold the process-global
 * ports and refuse every later host with `DaemonChatPortsInUseError`. The
 * number released.
 */
export function releaseDaemonChatHostPortsForTests(): number {
  const pending = [...outstandingReleases];
  for (const release of pending) release();
  return pending.length;
}

/** Whether `error` is a cross-process chat scope writer lock refusal. */
export function isChatScopeWriterLockError(
  error: unknown,
): error is ChatScopeWriterLockError {
  return error instanceof ChatScopeWriterLockError;
}

/** Whether `error` is a delegation registry operation error from chat storage. */
export function isDelegationRegistryOperationError(
  error: unknown,
): error is DelegationRegistryOperationError {
  return error instanceof DelegationRegistryOperationError;
}

/** Whether `error` reports that child stream reads require format-v4 chat storage. */
export function isChildStreamUnsupportedFormatError(
  error: unknown,
): error is ChildStreamUnsupportedFormatError {
  return error instanceof ChildStreamUnsupportedFormatError;
}

/**
 * The chat storage directory a scope's chats live in, as
 * ChatStateV2Repository keys its scope entry: its legacy paths resolved
 * through the installed daemon workspace port (served-scope gate and path
 * confinement), then the moved store's directory for them. Throws while the
 * ports are not installed or when the scope does not resolve.
 */
export function resolveDaemonChatStorageDirectory(
  projectId: string,
  worktreeId: string,
): string {
  return chatStorageDirectoryOfLegacyPaths(
    resolveDaemonChatLegacyPaths(projectId, worktreeId),
  );
}

/**
 * A scope's legacy tabs, archives and journal paths through the installed
 * daemon workspace port (served-scope gate and path confinement), as
 * `readCommittedChatIndexes` takes them. Throws while the ports are not
 * installed or when the scope does not resolve.
 */
export function resolveDaemonChatLegacyPaths(
  projectId: string,
  worktreeId: string,
): { tabs: string; archives: string; journal: string } {
  if (!activeBundle) {
    throw new Error('Daemon chat host ports are not installed');
  }
  const port = activeBundle.workspacePort;
  return {
    tabs: port.resolveChatTabsFilePath(projectId, worktreeId),
    archives: port.resolveChatArchivesFilePath(projectId, worktreeId),
    journal: port.resolveChatJournalFilePath(projectId, worktreeId),
  };
}

/**
 * The installed daemon RepositoryPort's Bot storage guard (CAN-9909 8a-H
 * SC-1), so a scope check outside the repository answers as it does. Rejects
 * while the ports are not installed.
 */
export function guardDaemonChatBotStorage(
  projectId: string,
  targets: readonly string[],
): Promise<void> {
  if (!activeBundle)
    return Promise.reject(
      new Error('Daemon chat host ports are not installed'),
    );
  return activeBundle.repositoryPort.guardBotStorage(projectId, targets);
}

/** Reads delegation record metadata through the daemon's delegation host-port boundary. */
export const readDaemonDelegationRecordMetadata = readMetadataOfRecord;

/**
 * Reads one archived chat's committed V2 entry from its own storage directory
 * through the daemon's storage boundary. Undefined when the directory is not
 * V2-authoritative or holds no archived entry for the chat.
 */
export const readDaemonArchivedChatEntry = readChatArchivedEntryOfDirectory;

/** Classifies moved-storage errors through the host's storage boundary. */
export function isChatTranscriptInvalidStateError(error: unknown): boolean {
  return (
    error instanceof ChatTranscriptIntegrityError ||
    error instanceof ChildStreamUnsupportedFormatError
  );
}

/**
 * Resolves the canonical legacy tabs path through the active daemon workspace
 * port (enforcing the v1 served-scope gate and path confinement).
 */
export function resolveDaemonChatTabsFilePath(
  projectId: string,
  worktreeId: string,
): string {
  if (!activeBundle) {
    throw new Error('Daemon chat host ports are not installed');
  }
  return activeBundle.workspacePort.resolveChatTabsFilePath(
    projectId,
    worktreeId,
  );
}

/** The health check a daemon refused its chat seams reports under. */
export const DAEMON_CHAT_HOST_PORTS_SERVICE = 'core.daemon.chat-host-ports';

/**
 * Optional, so the runtime reports `degraded` with the typed reason instead
 * of refusing startup; the daemon composes no agent host behind it.
 */
export function chatPortsInUseService(): RuntimeService {
  return {
    name: DAEMON_CHAT_HOST_PORTS_SERVICE,
    plane: 'core',
    required: false,
    health: () => ({
      name: DAEMON_CHAT_HOST_PORTS_SERVICE,
      status: 'warn',
      message:
        'Another daemon in this process holds the chat host ports, so this one serves no chat.',
      reason: 'chat_ports_in_use',
    }),
  };
}

/** The daemon supplies its trusted, canonical data root, never a command key. */
async function resolveCommandSpoolRoot(dataRoot: string): Promise<string> {
  if (!isAbsolute(dataRoot)) throw new Error('Expected an absolute data root');
  const root = join(dataRoot, 'delegation-transcript-spools');
  try {
    await mkdir(root, { mode: 0o700 });
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'EEXIST') throw error;
  }
  // An existing link or junction must never redirect staging or cleanup.
  if (!(await lstat(root)).isDirectory())
    throw new Error('Expected a real command spool directory');
  return root;
}

/**
 * One lazy owner per delegated generation, writing as the daemon: the
 * compiled rows refuse it before the root is made. The harness binds it at
 * cutover; tests inject the rows.
 */
export function createDaemonCommandOutputSpools(
  dataRoot: string,
  ownership?: readonly StorageOwnershipRow[],
): DelegationCommandSpools {
  return createCommandOutputSpools({
    root: () => resolveCommandSpoolRoot(dataRoot),
    principal: 'daemon',
    ownership,
  });
}

// The daemon's startup stream repair reaches private storage through this
// installer, never around the moved module's old path (CAN-9909 S4 R1).
export {
  renameWithRetry,
  WINDOWS_RENAME_ATTEMPTS,
} from '@canopy/core-runtime/node/chat/delegation/private-storage';

/**
 * CAN-9909 SO-1: peer-only grant allowing `core.chat.message.send` to carry
 * `agentSend` facts. Composed into `DAEMON_CHAT_EVENTS_PEER_GRANTS` so only
 * the launching desktop's proven peer (`peer && window === null`) holds it.
 */
export const DAEMON_CHAT_AGENT_SEND_GRANT = 'core.chat.agentSend';

// CAN-6995: the bundle, scope and catalog hosts reach the bundle staging,
// import staging, portable transfer and scope deletion record stores (and the
// chat document types) through this installer, never around the moved
// store's host ports.
export {
  bundleStagingFolder,
  isBundleStagingId,
  openBundleStaging,
  removeBundleStaging,
  sweepBundleStaging,
} from '@canopy/core-runtime/node/chat/storage/bundle-staging';
export {
  assertChatStagingWriter,
  chatImportStaging,
  confineDaemonChatStagingParent,
} from '@canopy/core-runtime/node/chat/storage/import-staging';
export {
  assertBundleTreeHasNoLinks,
  assertRawBundleStorageFormats,
  captureScopeForBundle,
  copyPortableHistory,
  installPreparedHistory,
  openStagedPortableScope,
  stageRawBundleScope,
  UnsafeBundleError,
  type PortableTransferAdmission,
} from '@canopy/core-runtime/node/chat/storage/portable-chat-transfer';
export {
  readChatScopeDeletionRecord,
  readChatScopeDeletionRecords,
  removeChatScopeDeletionRecord,
  writeChatScopeDeletionRecord,
  type ChatScopeDeletionRecord,
} from '@canopy/core-runtime/node/chat/storage/scope-deletion-records';
export type { PersistedChatTab } from '@canopy/core-runtime/node/chat/storage/documents';

/**
 * CAN-6995: the daemon's sealed storage for workflow assistant chat records,
 * over its vault copy of the workflow data keys (CAN-10549), so it opens what
 * Electron main sealed and the reverse. Only the transcript key is used, as
 * main's chat storage uses it; the keys stay in this process and never cross
 * the wire. Trusted composition only (daemon.ts); the release removes it.
 */
export function installDaemonWorkflowChatSealing(
  sealer: DaemonWorkflowRecordSealerFactory,
): () => void {
  const storage: ChatScopeSealedStorage = Object.freeze({
    seal: async (purpose, aad, plaintext) =>
      (await sealer()).seal(purpose, aad, plaintext),
    open: async (purpose, aad, envelope) =>
      (await sealer()).open(purpose, aad, envelope),
  } satisfies ChatScopeSealedStorage);
  setChatScopeSealedStorageProvider(() => storage);
  let installed = true;
  return (): void => {
    if (!installed) return;
    installed = false;
    setChatScopeSealedStorageProvider(null);
  };
}

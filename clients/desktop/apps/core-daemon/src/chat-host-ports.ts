import type { PersistedChatTab } from '@canopy/core-runtime/node/chat/storage/documents';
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
import {
  isCustomBotProject,
  WORKFLOW_ASSISTANT_CHAT_ROOT_NAME,
} from '@canopy/protocol/chat-targets';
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
import { readCoworkMigrationWorkspaceId } from '@canopy/core-runtime/node/workspace/cowork-migration-lookup';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { createDaemonWorkspacePortS2Members } from './chat-workspace-port-s2';

export { DelegationHostPortsConflictError, installDelegationHostPorts };
export { DelegationRegistryOperationError };
export { retiredChatScopeReason } from '@canopy/core-runtime/node/chat/storage/retired-chat-scope-guard';
export { isSealedChatScope } from '@canopy/core-runtime/node/chat/storage/chat-scope-file-codec';
export { ChatStorageNewerFormatError } from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/format';
export {
  chatStorageScopeIds,
  readChatStorageDiscoveryIndex,
} from '@canopy/core-runtime/node/chat/storage/chat-storage-discovery';
export { chatsHeldInProject } from '@canopy/core-runtime/node/chat/storage/chats-held-in-project';
export { rootMayHoldSharedRun } from '@canopy/core-runtime/node/chat/storage/shared-run-chats';
export {
  CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  ensureChatWriterLockDirectory,
  withArchiveCaptureWriter,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer-lock';
export { StreamClosureCopyRefusalError } from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/stream-closure-copy';
export {
  CHAT_TURN_LAUNCH_ATTEMPTS_PER_SCOPE,
  CHAT_UNCLAIMED_ANSWERS_PER_SCOPE,
  isChatTurnAgentSend,
  isChatTurnWakeNamespace,
  isChatTurnRun,
  neverHadItsPrompt,
  newestChatTurnRun,
  ranAfter,
  readChatTurnLaunchAttemptLedger,
  isUnclaimedAnswerAttempt,
  limitsRules,
  ChatTurnLaunchAttemptsSaturatedError,
  ChatTurnLaunchAttemptsUnreadableError,
  ChatTurnLaunchAttemptsView,
  chatTurnPromptAcceptedKey,
  type ChatTurnLaunchAttemptGiven,
  type ChatTurnLaunchAttemptRecord,
  type ChatTurnRunOutcome,
} from '@canopy/core-runtime/node/chat/storage/chat-turn-launch-attempts';

const RESTORE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

async function flushChatStorageDirectory(directoryPath: string): Promise<void> {
  await flushDirectory(directoryPath);
  recordChatStorageDirectorySync(directoryPath);
}

export class DaemonChatPortsInUseError extends Error {
  readonly code = 'chat_ports_in_use';

  readonly conflict: Error;

  constructor(conflict: Error) {
    super('Another daemon in this process holds the chat host ports');
    this.name = 'DaemonChatPortsInUseError';
    this.conflict = conflict;
  }
}

export class DaemonToolsNamespaceError extends Error {
  readonly code = 'invalid_tools_namespace';

  constructor() {
    super('The build brand tool namespace is not a lower-kebab namespace');
    this.name = 'DaemonToolsNamespaceError';
  }
}

const TOOLS_NAMESPACE = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;

export interface DaemonChatHostPortsOptions {
  readonly markChatApprovalStateChanged?: RepositoryPort['markChatApprovalStateChanged'];
  readonly dataRoot: string;
  readonly toolsNamespace?: string;
}

const END_OF_TIME = Date.UTC(10_000, 0);

type WorkspaceArchiveEntry = Parameters<
  WorkspacePort['toArchivedChatSummary']
>[0];
type WorkspaceArchiveSummary = ReturnType<
  WorkspacePort['toArchivedChatSummary']
>;
type WorkspaceArchivesFile = Awaited<
  ReturnType<WorkspacePort['readChatArchivesFileForIndex']>
>;

export function lastTabActivityAt(tab: WorkspaceArchiveEntry['tab']): number {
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

export function activeAt(tab: WorkspaceArchiveEntry['tab']): {
  updatedAt?: string;
} {
  const at = lastTabActivityAt(tab);
  return at > 0 && at < END_OF_TIME
    ? { updatedAt: new Date(at).toISOString() }
    : {};
}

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

type DaemonWorkspacePort = WorkspacePort &
  Required<Pick<WorkspacePort, 'chatScopeWithoutWorktreeRows'>>;

function createDaemonWorkspacePort(dataRoot: string): DaemonWorkspacePort {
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
  readonly workspacePort: DaemonWorkspacePort;
  readonly repositoryPort: RepositoryPort;
  readonly diagnosticsPort: ChatHostDiagnosticsPort;
  readonly delegations: DaemonDelegationActivity;
  holders: number;
}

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

const outstandingReleases = new Set<() => void>();

export function releaseDaemonChatHostPortsForTests(): number {
  const pending = [...outstandingReleases];
  for (const release of pending) release();
  return pending.length;
}

export function isChatScopeWriterLockError(
  error: unknown,
): error is ChatScopeWriterLockError {
  return error instanceof ChatScopeWriterLockError;
}

export function isDelegationRegistryOperationError(
  error: unknown,
): error is DelegationRegistryOperationError {
  return error instanceof DelegationRegistryOperationError;
}

export function isChildStreamUnsupportedFormatError(
  error: unknown,
): error is ChildStreamUnsupportedFormatError {
  return error instanceof ChildStreamUnsupportedFormatError;
}

export function resolveDaemonChatStorageDirectory(
  projectId: string,
  worktreeId: string,
): string {
  return chatStorageDirectoryOfLegacyPaths(
    resolveDaemonChatLegacyPaths(projectId, worktreeId),
  );
}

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

export async function daemonChatDataDirectory(scope: {
  readonly workspaceId: string;
  readonly worktreeId: string;
}): Promise<string> {
  if (!activeBundle)
    throw new Error('Daemon chat host ports are not installed');
  const { dataRoot } = activeBundle;
  const folders = createDaemonWorkspacePortS2Members({ dataRoot });
  return scope.workspaceId === STANDALONE_CHAT_PROJECT_ID
    ? folders.getCoworkHomeDataDir(
        await readCoworkMigrationWorkspaceId(dataRoot, scope.worktreeId),
      )
    : folders.getWorktreeDataDir(scope.workspaceId, scope.worktreeId);
}

export const daemonChatScopeWithoutWorktreeRows: DaemonWorkspacePort['chatScopeWithoutWorktreeRows'] =
  (projectId, worktreeId) => {
    if (!activeBundle)
      throw new Error('Daemon chat host ports are not installed');
    return activeBundle.workspacePort.chatScopeWithoutWorktreeRows(
      projectId,
      worktreeId,
    );
  };

export const resolveDaemonRegisteredChatWorktree: WorkspacePort['resolveRegisteredChatWorktree'] =
  (projectId, worktreeId) => {
    if (!activeBundle)
      throw new Error('Daemon chat host ports are not installed');
    return activeBundle.workspacePort.resolveRegisteredChatWorktree(
      projectId,
      worktreeId,
    );
  };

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

export async function guardDaemonChatBotEntry(
  projectId: string,
  targets: readonly string[],
): Promise<void> {
  await guardDaemonChatBotStorage(projectId, targets);
  if (activeBundle && isCustomBotProject(projectId))
    await daemonBotStorageAuthority(activeBundle.dataRoot).guardEntry(
      projectId,
    );
}

export const inferDaemonLegacyExecutionHarness: RepositoryPort['inferLegacyExecutionHarness'] =
  (input) => {
    if (!activeBundle)
      throw new Error('Daemon chat host ports are not installed');
    return activeBundle.repositoryPort.inferLegacyExecutionHarness(input);
  };

export const readDaemonDelegationRecordMetadata = readMetadataOfRecord;

export const readDaemonArchivedChatEntry = readChatArchivedEntryOfDirectory;

export function isChatTranscriptInvalidStateError(error: unknown): boolean {
  return (
    error instanceof ChatTranscriptIntegrityError ||
    error instanceof ChildStreamUnsupportedFormatError
  );
}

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

export const DAEMON_CHAT_HOST_PORTS_SERVICE = 'core.daemon.chat-host-ports';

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

async function resolveCommandSpoolRoot(dataRoot: string): Promise<string> {
  if (!isAbsolute(dataRoot)) throw new Error('Expected an absolute data root');
  const root = join(dataRoot, 'delegation-transcript-spools');
  try {
    await mkdir(root, { mode: 0o700 });
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'EEXIST') throw error;
  }
  if (!(await lstat(root)).isDirectory())
    throw new Error('Expected a real command spool directory');
  return root;
}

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

export {
  renameWithRetry,
  WINDOWS_RENAME_ATTEMPTS,
} from '@canopy/core-runtime/node/chat/delegation/private-storage';

export const DAEMON_CHAT_AGENT_SEND_GRANT = 'core.chat.agentSend';

export {
  getToolCategory,
  parseMcpToolName,
} from '@canopy/execution-engine/lib/turn-utils';

export {
  bundleStagingFolder,
  isBundleStagingId,
  openBundleStaging,
  removeBundleStaging,
  sweepBundleStaging,
} from '@canopy/core-runtime/node/chat/storage/bundle-staging';
export {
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

export type { PersistedChatTab };

export function isEmptyStarterTab(tab: PersistedChatTab): boolean {
  if ((tab.kind ?? 'chat') !== 'chat') return false;
  const transcript = tab.transcript;
  if (!transcript) return tab.messages.length === 0;
  if (transcript.hasActiveSidecar) return false;
  return (transcript.messageCount ?? transcript.committedMessageCount) === 0;
}

import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  hasDelegationRecoveryRecords,
  loadDelegationRecoveryRecords,
  loadDelegationRecoveryMutations,
} from '../../delegation/recovery';
import {
  admitChatStorageWriter,
  releaseChatScopeWriterLock,
  removeChatScopeWriterLock,
} from '../../storage/chat-delta-journal/writer';
import type {
  ChildStreamCompatibilityPageReply,
  ChildStreamCompatibilityPageRequest,
} from '../agents/delegation/record-reader-contract';
import { DELEGATION_COMPATIBILITY_PAGE_LIMITS } from '../agents/delegation/record-reader-contract';
import type { DelegationReadMetadataSource } from '../../delegation/record-read-metadata';
import { isChatScopeSecureStorageUnavailable } from '../../storage/chat-scope-file-codec';
import { isReadOnlyWorkflowArchiveScope } from '../../storage/retired-chat-scope-guard';
import { DelegationRegistryOperationError } from '../../storage/chat-delta-journal/delegation-registry-error';
import type {
  DelegationRegistryOperations,
  DelegationRegistryCursorContext,
} from '../../storage/chat-delta-journal/delegation-registry-api';
import { isMcpActivationMessage } from './mcp-activation-message';
import type { AgentDelegationTranscriptItem } from '@canopy/protocol/delegation';
import type { DelegationChildRow } from '@canopy/agent-transcript';
import type { ChildSearchDocumentIdentity } from '../../search/child-text';
import {
  TranscriptTargetSchema,
  type TranscriptContentField,
  type TranscriptTarget,
  type TranscriptStreamDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  DelegationRun,
  DelegationRunItems,
} from '../../storage/chat-delegation-log';
import type {
  TranscriptDescriptor,
  TranscriptViewRequest,
} from '@canopy/agent-transcript/transcript-storage';
import type { CapturedTranscriptPreview } from '../../storage/chat-transcript-log';
import type { ChatRecoveryIndex } from '../../storage/chat-storage-v2';
import type {
  ChatTranscriptBlocksPage,
  ChatTranscriptBlocksRequest,
  ChatTranscriptContentRequest,
  ChatTranscriptPageRequest,
  ChatTranscriptSearchRequest,
  ChatTranscriptSearchResult,
  ChatToolOutputRequest,
  ChatToolOutputResponse,
  ChatVisualReadResponse,
} from '@canopy/agent-transcript/chat-state/types';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type {
  ChatStorageImportOptions,
  ChatStorageTransactionCheckpoint,
  TranscriptConsumeOptions,
  V2Commit,
} from './chat-state-v2-backend';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  capturedStreamIdentity,
  type StreamCopyParent,
} from '../../storage/chat-delta-journal/stream-closure-copy';
import type {
  ChatCoreMutation,
  ChatJournalRecord,
  ChatTabsFile,
  PersistedChatMessage,
  PersistedChatTab,
  PersistedCommandReceipt,
} from '@canopy/agent-transcript/chat-state/types';
import type {
  PersistedToolOutputReference,
  PersistedVisualReference,
} from '@canopy/agent-transcript/types';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import {
  ChatStorageV2,
  hasUnsettledArchiveRuntime,
  hasUnsettledCaptureRuntime,
} from '../../storage/chat-storage-v2';
import {
  type CodeReviewNamespaceEffect,
  ensureCodeReviewNamespaceQualification,
  noteCodeReviewNamespaceEffect,
} from '../../host/workspace/code-review-storage-admission';
import {
  chatScopeWithoutWorktreeRows,
  refreshWorkEntrySummaryStamp,
} from '../../host/workspace/cowork-work-entries';
import {
  type DeltaJournalDiagnostic,
  type ChatDeltaJournalWriterOptions,
} from '../../storage/chat-delta-journal/writer';
import { getDataDir, getWorktreeDir } from '../../host/workspace/paths';
import {
  createDesktopLocalSandboxStore,
  guardBotStorage,
  isRegistryPrimaryChat,
  isTombstonedBotPrimaryScope,
  LocalSandboxStateError,
  markChatApprovalStateChanged,
  readDesktopLocalSandboxEnabled,
  resolveLocalSandboxDisposition,
} from '../../host/repository/port';
import { isWorkEntryWorkspace } from '../../../workspace/workspace-registry';
import { getWorkspaceType } from '../../../workspace/workspace-registry';
import { isWorkspaceTargetRemovalPending } from '../../../workspace/workspace-target-exclusion';
import {
  isWorkspaceWorktreeRecentlyRemoved,
  readWorkspaceWorktreesDetailed,
} from '../../host/workspace/workspace-persistence';
import {
  worktreeIdForStorageKey,
  worktreeRowFor,
  worktreeStorageKeyOfRow,
} from '../../../w5/worktree-storage-keys';
import { isErrnoException } from '../../../type-guards';
import { PrimaryChatProtectedError } from '../../host/messaging/primary-chat-protected-error';
import {
  isBotProjectId,
  isCustomBotProject,
} from '@canopy/protocol/chat-targets';
import { VisualStagingStoreImpl } from '../lib/visual-staging';
import { ChatVisualStagingSweep } from '../lib/chat-visual-staging-sweep';
import {
  chatVisualStagingPublicationGeneration,
  chatVisualStagingScopesMarkerExists,
  removeChatVisualStagingScopesMarker,
  withChatVisualStagingScopesMarker,
} from '../lib/visual-staging-scopes-marker';
import type {
  PromotedVisual,
  ProviderVisualAdmission,
  StageVisualDocument,
  VisualStagingSidecar,
  VisualStagingStore,
  VisualStagingTarget,
  VisualToolIdentityResolver,
} from '../../storage/chat-visual-contracts';
import {
  deltaJournalBackendOptions,
  deltaJournalLifecycleDiagnostic,
  deltaJournalWriterDiagnostic,
} from './repository-support';
import type { ActiveTurnDelta } from '../../storage/chat-delta-journal/active-turn';
import { registerChatStorageScope } from '../../chat-storage-activity';
import { ArtifactMaintenanceCapacityError } from '../lib/chat-artifact-maintenance';
import {
  emptyChatMigrationSource,
  migrateLegacyChatScope,
  type LegacyChatScopePaths,
} from '../lib/legacy-chat-migration';
import {
  resolveChatArchivesFilePath,
  resolveChatJournalFilePath,
  resolveChatTabsFilePath,
  resolveRegisteredChatWorktree,
} from '../../host/workspace/chat-paths';
import {
  fsyncDirectory,
  type ChatJournalDiagnostic,
} from '../lib/chat-state-journal';
import type { CanonicalChatState } from './chat-state-reducer';
import {
  type TerminalPromptLatch,
  withRemoteTurnLatch,
} from '../lib/remote-turn-input';
import {
  ChatStateV2Backend,
  DEFAULT_CHAT_BACKEND_WRITER_PRINCIPAL,
  type ChildStreamContentRange,
  type ChildStreamRowsPage,
  type ChatReadSelection,
  type V2MutationOptions,
  settledLease,
} from './chat-state-v2-backend';
import { ChatStorageNewerFormatError } from '../../storage/chat-delta-journal/format';
import { ChatScopeWriterLockError } from '../../storage/chat-delta-journal/writer-lock';
import {
  assertChatStorageWriteAllowed,
  type ChatStorageWriterPrincipal,
} from '../../../agent/hosting';
import type { StorageOwnershipRow } from '../../../../storage';
import {
  summarizeDeltaJournal,
  type DeltaJournalSummary,
} from '../../storage/chat-delta-journal/reader';
import {
  ChatStateRepositoryLoadError,
  ChatStateRevisionConflictError,
  type ChatStateRepositoryOptions,
  type ChatScopeKey,
  type PinnedChatScopeKey,
  type ChatScopeLifecycle,
  type ChatStateCommit,
  type ChatStateCommitListener,
  type ChatStateCommitWaitStarter,
  type ChatStateStorageDiagnostic,
  type ChatStateTransactionContext,
  type ChatWaitOperation,
  type ChildStreamWritePreparation,
  type PreparedChildStreamCommit,
} from './chat-state-contracts';
import type { ChatFormat4Outcome } from './chat-state-contracts';
import {
  hasSetAsideFiles,
  setAsideLostRecords,
} from '../lib/legacy-chat-quarantine';
import type { ChatStorageFailure } from './chat-state-contracts';

/** Code Review namespace guardrail: reports, never refuses (q-34). */
function noteReviewNamespaceEffect(
  scope: ChatScopeKey,
  effect: CodeReviewNamespaceEffect,
): void {
  if (scope.projectId === CODE_REVIEW_CHAT_PROJECT_ID)
    noteCodeReviewNamespaceEffect(effect);
}

/** Options of one repository transaction. */
export type ChatStateTransactionOptions = V2MutationOptions & {
  /** Wait for pending journal writes before the builder observes scope state. */
  requireDurableState?: boolean;
  /** Only trusted Primary-role helpers may set or clear the mirror role. */
  trustedPrimaryRoleChange?: true;
  /** Only whole-scope deletion may remove protected Primary chats. */
  allowPrimaryScopeDeletion?: true;
  /**
   * Only the Claude terminal session, for a prompt it just submitted, decides
   * the remote-turn latch this way (CAN-8335): it is the one way besides a
   * turn's bind to clear it.
   */
  terminalPrompt?: TerminalPromptLatch;
  /**
   * A refused remote prompt that only the queue's cancel writes (CAN-8775):
   * it never ran, so it doesn't set the remote-turn latch.
   */
  unsentRemoteInputId?: string;
  /**
   * Called synchronously once the transaction holds its place in the scope's
   * commit order (its turn of the scope lease is queued). A producer that
   * must keep its own order may submit its next transaction from then on,
   * without waiting for this one to be durable.
   */
  onQueued?: () => void;
};

/**
 * An import or copy that refuses to overwrite (CAN-9176 S15) named a chat or
 * archive entry the destination scope already holds. Checked under the
 * destination's scope lease, so the check and the write are one step.
 */
export class ChatScopeChatExistsError extends Error {
  public constructor(public readonly chatIds: readonly string[]) {
    super('The chat scope already holds a chat the operation names');
    this.name = 'ChatScopeChatExistsError';
  }
}

/** Incoming ids the destination indexes already hold, sorted. */
function heldChatIds(
  indexes: Pick<
    Awaited<ReturnType<ChatStateV2Backend['load']>>,
    'live' | 'archive'
  >,
  metadata: Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'>,
): string[] {
  const held = new Set([
    ...indexes.live.tabs.map((tab) => tab.id),
    ...indexes.archive.archived.map((entry) => entry.tab.id),
  ]);
  return [
    ...metadata.tabsFile.tabs.map((tab) => tab.id),
    ...metadata.archivesFile.archived.map((entry) => entry.tab.id),
  ]
    .filter((id) => held.has(id))
    .sort();
}

/**
 * A merging import or copy that opted in (CAN-9176 S15) keeps the
 * destination's own activation where the incoming file names none: an
 * incoming file that activates no chat (`''`) keeps the destination's active
 * chat and provider, and one without a last active editable chat keeps the
 * destination's. Read under the destination's scope lease, so the kept ids
 * are live in the merged scope.
 */
function withDestinationActivation(
  metadata: Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'>,
  live: Awaited<ReturnType<ChatStateV2Backend['load']>>['live'],
): Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'> {
  const incoming = metadata.tabsFile;
  const tabsFile = { ...incoming };
  if (incoming.activeTabId === '') {
    tabsFile.activeTabId = live.activeTabId;
    delete tabsFile.lastActiveChatProvider;
    if (live.lastActiveChatProvider !== undefined)
      tabsFile.lastActiveChatProvider = live.lastActiveChatProvider;
  }
  if (
    incoming.lastActiveEditableChatId === undefined &&
    live.lastActiveEditableChatId !== undefined
  )
    tabsFile.lastActiveEditableChatId = live.lastActiveEditableChatId;
  return { ...metadata, tabsFile };
}

function isPrimaryProtectedTab(
  scope: ChatScopeKey,
  tab: Pick<PersistedChatTab, 'id' | 'role'>,
): boolean {
  return (
    tab.role === 'primary' ||
    isRegistryPrimaryChat(scope.projectId, scope.worktreeId, tab.id)
  );
}

function mutationRemovesTab(
  mutations: readonly ChatCoreMutation[],
  tabId: string,
): boolean {
  return mutations.some(
    (mutation) =>
      (mutation.type === 'tab.removed' && mutation.tabId === tabId) ||
      (mutation.type === 'archive.removed' &&
        (mutation.chatId === tabId || mutation.archiveEntryId === tabId)),
  );
}

function isWholeScopeRemoval(
  current: CanonicalChatState,
  mutations: readonly ChatCoreMutation[],
): boolean {
  if (
    mutations.some(
      (mutation) =>
        mutation.type === 'tab.created' || mutation.type === 'archive.upserted',
    )
  )
    return false;
  return (
    current.tabsFile.tabs.every((tab) =>
      mutations.some(
        (mutation) =>
          mutation.type === 'tab.removed' && mutation.tabId === tab.id,
      ),
    ) &&
    current.archivesFile.archived.every((entry) =>
      mutationRemovesTab(mutations, entry.tab.id),
    )
  );
}

function withoutPrimaryRole(tab: PersistedChatTab): PersistedChatTab {
  const copy = { ...tab };
  delete copy.role;
  return copy;
}

function preparePrimaryRoleMutations(
  current: CanonicalChatState,
  mutations: readonly ChatCoreMutation[],
  trustedPrimaryRoleChange: true | undefined,
): ChatCoreMutation[] {
  return mutations.map((mutation) => {
    if (mutation.type === 'tab.created') {
      const alreadyExists = current.tabsFile.tabs.some(
        (tab) => tab.id === mutation.tab.id,
      );
      if (trustedPrimaryRoleChange === true && !alreadyExists) {
        if (
          Object.prototype.hasOwnProperty.call(mutation.tab, 'role') &&
          mutation.tab.role !== 'primary'
        )
          throw new Error('A trusted Primary tab must use the primary role');
        return mutation;
      }
      if (!Object.prototype.hasOwnProperty.call(mutation.tab, 'role'))
        return mutation;
      return { ...mutation, tab: withoutPrimaryRole(mutation.tab) };
    }
    if (mutation.type === 'archive.upserted')
      return {
        ...mutation,
        entry: {
          ...mutation.entry,
          tab: withoutPrimaryRole(mutation.entry.tab),
        },
      };
    if (
      mutation.type === 'tab.metadata_patched' &&
      Object.prototype.hasOwnProperty.call(mutation.patch, 'role')
    ) {
      if (trustedPrimaryRoleChange !== true)
        throw new Error(
          'Chat tab role can only change through a trusted Primary operation',
        );
      const role: unknown = Reflect.get(mutation.patch, 'role');
      if (role !== 'primary' && role !== null)
        throw new Error('A trusted Primary role patch must set or clear role');
    }
    return mutation;
  });
}

export interface ChatStateV2RepositoryOptions extends Omit<
  ChatStateRepositoryOptions,
  'hasLiveDependency'
> {
  /**
   * The principal for backend writes and scope-deletion admission. Defaults
   * to `electron_main`. Legacy migration keeps its existing writer path;
   * S11b must admit it under this principal before composing daemon writes.
   */
  writerPrincipal?: ChatStorageWriterPrincipal;
  /** Ownership rows used to admit writes under `writerPrincipal`; defaults to compiled rows. */
  ownershipRows?: readonly StorageOwnershipRow[];
  enableFormat4?: boolean;
  /** A published retirement may outlive both its service fence and its client. */
  isRetiringWorkEntry?: (scope: ChatScopeKey) => Promise<boolean>;
  /**
   * Whether a writable format 3 scope may promote to format 4 now, asked at
   * each promotion attempt. Absent means yes. Never demotes a format 4 scope.
   */
  format4Promotion?: (scope: ChatScopeKey) => boolean;
  /** Read-only capsule injection; absent until broker record-v3 adoption. */
  delegationReadMetadata?: DelegationReadMetadataSource;
  /** Test-only journal durability fault observation; absent in production. */
  deltaJournalOnBoundary?: ChatDeltaJournalWriterOptions['onBoundary'];
  hasLiveDependency?: (scope: ChatScopeKey) => boolean | Promise<boolean>;
  /** Delta-journal idle checkpoint delay (P1 §A: about one second). */
  deltaJournalIdleCheckpointMs?: number;
  /** Delta-journal size checkpoint threshold; defaults to 4 MiB. */
  deltaJournalCheckpointBytes?: number;
  /**
   * Format 4 checkpoints restage only changed stream metadata. Off until a
   * stable release carries the relaxed stream metadata readers.
   */
  deltaJournalIncrementalStreamMetadata?: boolean;
  /**
   * Receives each content-free format 4 outcome (CAN-6217) after its local
   * session diagnostic: promotion attempts, newer-format refusals and format 4
   * checkpoint durations. Never changes the storage work.
   */
  format4Telemetry?: (outcome: ChatFormat4Outcome) => void;
  /** Host diagnostics only; a reporter failure never changes storage. */
  storageFailure?: (failure: ChatStorageFailure) => void;
  /** Records estimated above this take the version 2 path (tests). */
  deltaJournalLargeRecordBytes?: number;
  /** First retry delay of a failed promotion (doubles); default 30 s. */
  deltaJournalPromotionRetryMs?: number;
  /** Retries of a failed promotion; default 5. */
  deltaJournalPromotionRetryLimit?: number;
  /** Unload idle resident scopes after this delay; 0 disables unloading. */
  idleScopeUnloadMs?: number;
  /** Dynamic scope pin checked before an idle unload. */
  isScopePinned?: (scope: ChatScopeKey) => boolean;
  /**
   * The host has admitted an operation for the scope. Checked only before an
   * idle unload: a v1 migration must not wait on its own caller's admission.
   */
  hasAdmittedOperation?: (scope: ChatScopeKey) => boolean;
  /** Deterministic storage interruption seams used by V2 recovery tests. */
  testHooks?: {
    storageCheckpoint?: (
      point: ChatStorageTransactionCheckpoint,
    ) => Promise<void>;
  };
}

/**
 * Node file-system errors carry a string errno `code`; storage integrity and
 * migration failures do not. Only the former can clear without intervention.
 */
/**
 * A read or write that reaches a scope while it is drained or deleted, as
 * archiving a standalone chat deletes its scope while the renderer and the
 * search index still reach it (CAN-6556). The caller's state changed under
 * it; that is no defect.
 */
function scopeDrainingError(): Error {
  return classifyError(
    new Error('Chat scope is draining'),
    'external.state_changed',
    { source: 'chat-state' },
  );
}

async function anyPathExists(paths: readonly string[]): Promise<boolean> {
  for (const path of paths) {
    try {
      await stat(path);
      return true;
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
    }
  }
  return false;
}

async function syncDeletionParent(path: string): Promise<void> {
  let directory = dirname(path);
  // A never-initialized scope has no storage folders. Sync its surviving
  // ancestor so a retry also persists any earlier directory removal.
  while (!(await anyPathExists([directory]))) {
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  await fsyncDirectory(directory);
}

function isOperatingSystemFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    const code: unknown = Reflect.get(current, 'code');
    if (typeof code === 'string' && /^E[A-Z0-9]+$/.test(code)) return true;
    current = Reflect.get(current, 'cause');
  }
  return false;
}

function isChatScopeWriterUnavailable(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (
      current instanceof ChatScopeWriterLockError &&
      current.code === 'WRITER_UNAVAILABLE'
    )
      return true;
    current = Reflect.get(current, 'cause');
  }
  return false;
}

function aggregateFailure(errors: unknown[], message: string): Error {
  return Object.assign(new Error(message), { name: 'AggregateError', errors });
}

function errorFromUnknown(value: unknown): Error {
  return value instanceof Error
    ? value
    : Object.assign(new Error(String(value)), { cause: value });
}

export interface ChildSearchDirtyNotification {
  scope: ChatScopeKey;
  parentChatId: string;
  target: Extract<TranscriptTarget, { kind: 'delegation' }>;
}

/**
 * Cleanup is needed only when a mutation can remove a reachability root.
 * An upsert is a replacement unless write preparation proves the whole
 * chat write append-only; absence from a bounded view is not such proof.
 */
export function mutationCanDropArtifactReference(
  mutation: ChatCoreMutation,
  appendOnly = false,
): boolean {
  switch (mutation.type) {
    case 'message.upserted':
      return !appendOnly;
    case 'tab.created':
    case 'tab.removed':
    case 'message.removed':
    case 'messages.replaced':
    case 'archive.upserted':
    case 'archive.removed':
      return true;
    case 'tab.metadata_patched':
    case 'tab.order_changed':
    case 'tab.active_changed':
    case 'pending_question.upserted':
    case 'pending_question.removed':
    case 'runtime.patched':
    case 'archive.read_state_changed':
      return false;
    default: {
      const unclassified: never = mutation;
      return unclassified;
    }
  }
}

type DelegationStreamTarget = Extract<TranscriptTarget, { kind: 'delegation' }>;

export class ChatArchiveAppendPublishedError extends Error {
  public readonly published: boolean;
  public readonly durable: boolean;
  public readonly underlying: unknown;
  public readonly counts?: {
    readonly chatCount: number;
    readonly archivedChatCount: number;
  };
  public constructor(
    underlying: unknown,
    counts?: {
      readonly chatCount: number;
      readonly archivedChatCount: number;
    },
    durable = true,
  ) {
    super(
      durable
        ? 'The archived chat append journal was durably published before finalization completed.'
        : 'The archived chat append journal reached the rename boundary before directory sync failed.',
    );
    this.name = 'ChatArchiveAppendPublishedError';
    this.published = durable;
    this.durable = durable;
    this.underlying = underlying;
    if (counts) this.counts = counts;
  }
}

interface ArchiveCaptureGuard {
  /** Refuses once the caller's fence no longer holds. */
  readonly check: () => void;
  /** The same check, synchronously before a rename that selects a write. */
  readonly beforePublish: () => void;
  /** Synchronous notification once the pending journal rename succeeds. */
  readonly onPublished?: () => void;
  /** Synchronous notification once the pending journal directory sync succeeds. */
  readonly onJournalDurable?: () => void;
  checkCount(count: number): void;
}

interface ScopeEntry {
  scope: ChatScopeKey;
  store: ChatStorageV2;
  paths: LegacyChatScopePaths;
  backend: ChatStateV2Backend;
  /** True once this backend has loaded canonical state or a checkpoint-only read. */
  backendResident: boolean;
  /** Rechecked on every load; a later reservation may admit this UUID. */
  absent?: boolean;
  visualStaging?: VisualStagingStore;
  lifecycle: ChatScopeLifecycle;
  loading?: Promise<void>;
  /** A cached non-transient recovery failure; only releaseScope retries it. */
  loadError?: ChatStateRepositoryLoadError;
  deleting: number;
  /**
   * A lease covers admission through completion, including reads/exports.
   * Like the backend's own chain, it settles without the operation's result.
   */
  tail: Promise<void>;
  /** Includes queued and running serialized/admission turns. */
  inFlightTurns: number;
  /** Delegate-log writes that continue after their scope lease is released. */
  outOfLeaseReservations: number;
  mutationGuards?: Set<ChatMutationGuard>;
  /** The one-shot idle unload timer. */
  idleUnloadTimer?: ReturnType<typeof setTimeout>;
  /** Observers see applied commits strictly in revision order per scope. */
  publishTail: Promise<void>;
  /**
   * Entries on `publishTail` not yet finished, including those not yet
   * released: commit publications and child search notifications. A commit's
   * queue depth is the count ahead of it.
   */
  pendingPublications: number;
  /** The commit publication at the head of `publishTail`, when one is. */
  publishingWait?: ChatWaitOperation;
  previewReaders: Set<CapturedTranscriptPreview>;
  previewCloseFailure?: boolean;
  maintenanceChats: Set<string>;
  /** Cleanup intent survives active turns and records awaiting checkpoint. */
  maintenanceDirtyChats: Set<string>;
  maintenanceDeferred: Set<string>;
  maintenanceCapacityChats: Set<string>;
  maintenanceImmediate?: ReturnType<typeof setImmediate>;
  maintenanceCapacityWake?: () => void;
  maintenanceFailure?: string;
  maintenanceFailedChatId?: string;
  /** The delta journal's idle checkpoint (P1 §A). */
  journalIdleTimer?: ReturnType<typeof setTimeout>;
  journalCheckpointQueued?: boolean;
  formatReconcileQueued?: boolean;
  /** This residency found no legacy file left to remove. */
  legacyCleanupSettled?: boolean;
  /** The background sweep is loading or promoting this scope (CAN-7178). */
  sweepLoading?: boolean;
  /** This residency reported the scope's set-aside legacy files (CAN-8009). */
  setAsideReported?: boolean;
}

type ChatMutationGuard = (
  current: CanonicalChatState,
  mutations: readonly ChatCoreMutation[],
) => void;

function hasVisualOwner(
  recovery: ChatRecoveryIndex,
  chatId: string,
  visualId: string,
): boolean {
  // The ledger is read from disk; a malformed entry is not an owner.
  const owners: unknown = recovery.visualOwnersByChatId?.[chatId];
  return (
    typeof owners === 'object' &&
    owners !== null &&
    Object.prototype.hasOwnProperty.call(owners, visualId)
  );
}

async function childDirectories(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(directory, entry.name));
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return [];
    throw error;
  }
}

function stateHasChat(state: CanonicalChatState, chatId: string): boolean {
  return (
    state.tabsFile.tabs.some((tab) => tab.id === chatId) ||
    state.archivesFile.archived.some((entry) => entry.tab.id === chatId)
  );
}

function removedVisualChats(
  mutations: readonly ChatCoreMutation[],
  state: CanonicalChatState,
): string[] {
  const candidates = new Set<string>();
  for (const mutation of mutations) {
    if (mutation.type === 'tab.removed') candidates.add(mutation.tabId);
    else if (mutation.type === 'archive.removed') {
      candidates.add(mutation.chatId);
      candidates.add(mutation.archiveEntryId);
    }
  }
  return Array.from(candidates).filter(
    (chatId) => !stateHasChat(state, chatId),
  );
}

/** A value as JSON with object keys sorted, so key order never matters. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested: unknown) =>
    nested !== null && typeof nested === 'object' && !Array.isArray(nested)
      ? Object.fromEntries(
          Object.entries(nested).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        )
      : nested,
  );
}

function approvalStateOf(tab: PersistedChatTab | undefined): string {
  return canonicalJson([
    tab?.approvalMode ?? null,
    tab?.sessionApprovalRules ?? [],
    tab?.selectedRepoId ?? null,
  ]);
}

const APPROVAL_STATE_PATCH_KEYS = [
  'approvalMode',
  'sessionApprovalRules',
  'selectedRepoId',
] as const;

async function bindNewChatTabs(
  scope: ChatScopeKey,
  tabs: readonly Pick<PersistedChatTab, 'id' | 'kind'>[],
  hasChat: (id: string) => boolean,
): Promise<void> {
  const created = new Set(
    tabs
      .filter((tab) => tab.kind !== 'file' && !hasChat(tab.id))
      .map((tab) => tab.id),
  );
  if (!created.size) return;
  if (scope.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID) return;
  // The installed port answers cowork: core-daemon types it from the W5
  // manifest, as its shared workspace registry is empty (CAN-9909 8a-H SC-2).
  const kind =
    scope.projectId === PIPELINE_EDITOR_PROJECT_ID
      ? 'pipeline-assistant'
      : chatScopeWithoutWorktreeRows(scope.projectId, scope.worktreeId) ===
          'cowork'
        ? 'cowork'
        : isWorkEntryWorkspace(scope.projectId)
          ? 'orchestrator'
          : 'worktree';
  if (resolveLocalSandboxDisposition(true, kind) === 'unbound') return;
  const dataRoot = getDataDir();
  if (
    resolveLocalSandboxDisposition(
      await readDesktopLocalSandboxEnabled(dataRoot),
      kind,
    ) !== 'bound'
  )
    return;
  const target = resolveRegisteredChatWorktree(
    scope.projectId,
    scope.worktreeId,
  );
  const { worktrees } = await readWorkspaceWorktreesDetailed(target.projectId, {
    persistRemovalCleanup: false,
  });
  const worktree = worktrees.find((row) => row.uuid === target.worktreeId);
  if (!worktree)
    throw new LocalSandboxStateError(
      'sandbox_worktree_required',
      'The chat worktree is not registered.',
    );
  const store = createDesktopLocalSandboxStore(dataRoot);
  for (const ownerId of created) {
    await store.trusted.bindOwner(
      {
        ...target,
        kind: 'chat',
        ownerId,
        worktreeCreatedAt: worktree.createdAt,
      },
      getWorktreeDir(target.projectId, target.worktreeId),
    );
  }
}

/** Marks each chat whose approval state these mutations change. */
function noteApprovalStateChanges(
  scope: ChatScopeKey,
  current: CanonicalChatState,
  mutations: readonly ChatCoreMutation[],
): void {
  const tabOf = (chatId: string): PersistedChatTab | undefined =>
    current.tabsFile.tabs.find((tab) => tab.id === chatId) ??
    current.archivesFile.archived.find((entry) => entry.tab.id === chatId)?.tab;
  const mark = (chatId: string): void =>
    markChatApprovalStateChanged({ ...scope, chatId });
  for (const mutation of mutations) {
    if (mutation.type === 'tab.created') {
      if (
        approvalStateOf(tabOf(mutation.tab.id)) !==
        approvalStateOf(mutation.tab)
      )
        mark(mutation.tab.id);
    } else if (mutation.type === 'tab.metadata_patched') {
      const tab = tabOf(mutation.tabId);
      if (
        APPROVAL_STATE_PATCH_KEYS.some(
          (key) =>
            key in mutation.patch &&
            canonicalJson(mutation.patch[key] ?? null) !==
              canonicalJson(tab?.[key] ?? null),
        )
      )
        mark(mutation.tabId);
    } else if (mutation.type === 'tab.removed') {
      mark(mutation.tabId);
    } else if (mutation.type === 'archive.upserted') {
      mark(mutation.entry.tab.id);
    }
  }
}

function markImportedApprovalState(
  scope: ChatScopeKey,
  metadata: Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'>,
): void {
  for (const tab of [
    ...metadata.tabsFile.tabs,
    ...metadata.archivesFile.archived.map((entry) => entry.tab),
  ])
    markChatApprovalStateChanged({ ...scope, chatId: tab.id });
}

/** V2-only scope ownership. Legacy access is confined to first-load migration;
 * no method writes an aggregate snapshot or transcript-bearing scope journal.
 */
/** How a transcript preview was streamed to its consumer. */
export interface TranscriptPreviewRead {
  /**
   * False when only the active sidecar rows were streamed because the
   * consumer already holds a projection of this exact committed prefix.
   */
  committedIncluded: boolean;
  /**
   * The active rows came from a delta journal's in-memory projection: the
   * chat's later updates can be read as deltas (`activeTurnDelta`).
   */
  journalProjected?: boolean;
}

export interface TranscriptPreviewOptions {
  /**
   * Receives the captured descriptor. Returning true streams only the active
   * sidecar rows; the committed prefix is identified, not re-read.
   */
  reuseCommittedPrefix?: (descriptor: TranscriptDescriptor) => boolean;
}

export class ChatStateV2Repository {
  private readonly scopes = new Map<string, ScopeEntry>();
  /**
   * Storage directories a deletion fence found without selected storage. While
   * one is held, no read initializes that scope (CAN-9912 S27b).
   */
  private readonly missingStorageHolds = new Map<string, number>();
  private readonly childTargetTails = new Map<string, Promise<void>>();
  private readonly delegationTails = new Map<string, Promise<void>>();
  private accepting = true;
  private readonly diagnosticListeners = new Set<
    (diagnostic: ChatStateStorageDiagnostic) => void
  >();
  private readonly diagnostics = new Map<
    string,
    ChatStateStorageDiagnostic[]
  >();
  private onCommit?: ChatStateRepositoryOptions['onCommit'];
  private startCommitWait?: ChatStateCommitWaitStarter;
  private readonly childSearchListeners = new Set<
    (event: ChildSearchDirtyNotification) => void
  >();

  public subscribeChildSearchDirty(
    listener: (event: ChildSearchDirtyNotification) => void,
  ): () => void {
    this.childSearchListeners.add(listener);
    return (): void => {
      this.childSearchListeners.delete(listener);
    };
  }

  private async notifyChildSearchDirty(
    scope: ChatScopeKey,
    target: TranscriptTarget,
  ): Promise<void> {
    if (target.kind !== 'delegation') return;
    const entry = this.entry(scope);
    const event: ChildSearchDirtyNotification = {
      scope: { ...scope },
      parentChatId: target.chatId,
      target: { ...target },
    };
    const publication = this.trackPublication(
      entry,
      entry.publishTail.then((): void => {
        for (const listener of Array.from(this.childSearchListeners)) {
          try {
            listener(event);
          } catch {
            /* A projection cannot reject durable admission. */
          }
        }
      }),
    );
    entry.publishTail = publication;
    await publication;
  }

  /**
   * A child stream write. The operation calls `noteBase` once the scope is
   * loaded. If the write then advanced the scope revision, the advance is
   * published (`reserveStreamAdvance`): when the delegation's card has V2
   * state, as a card change with the unchanged card state and the new stream
   * revision. Subscribers that apply events in revision order (the renderer)
   * then see no gap, so they do not resync the scope, and mounted readers
   * learn of the new rows.
   *
   * A group-committed write calls `noteDurable` with its record's durability.
   * The scope lease is released at admission, so other scope operations do
   * not wait for the sync, and concurrent writes share one; the write is
   * published, announced to search and answered only once it is durable.
   * With `turn: 'admission'` the write does not first wait for the syncs of
   * records admitted before it, as a transaction admission does not.
   */
  private async childSearchWrite<T>(
    scope: ChatScopeKey,
    target: TranscriptTarget,
    operation: (
      noteBase: () => Promise<void>,
      noteDurable: (durable: Promise<void>) => void,
    ) => Promise<T>,
    turn: 'serialized' | 'admission' = 'serialized',
  ): Promise<T> {
    const capturedScope = { ...scope };
    const capturedTarget = { ...target };
    const entry = this.entry(capturedScope);
    const admitted = await this.leaseTurn(
      entry,
      turn === 'admission',
      async () => {
        let baseRevision: number | undefined;
        let durable: Promise<void> | undefined;
        const result = await operation(
          async (): Promise<void> => {
            baseRevision ??= await entry.backend.revision();
          },
          (pending): void => {
            durable = pending;
          },
        );
        const advance = await this.reserveStreamAdvance(
          entry,
          capturedScope,
          capturedTarget,
          baseRevision,
          durable,
        );
        return {
          result,
          durable,
          publication: advance?.publication,
          dirty: this.reserveChildSearchDirty(
            entry,
            capturedScope,
            capturedTarget,
          ),
        };
      },
    );
    try {
      await admitted.durable;
    } finally {
      // Always released: later publications queue behind it.
      admitted.dirty.release();
    }
    await admitted.publication;
    await admitted.dirty.publication;
    return admitted.result;
  }

  /**
   * Publishes a delegation write that advanced the scope revision: as a card
   * change when the card has V2 state, otherwise as its chat's unchanged
   * transcript descriptor (`advancedChatIds`). Every advance is published,
   * so subscribers that chain events by revision never see a gap.
   */
  private async reserveStreamAdvance(
    entry: ScopeEntry,
    scope: ChatScopeKey,
    target: Pick<DelegationStreamTarget, 'chatId'> &
      Partial<Pick<DelegationStreamTarget, 'delegationId' | 'runGeneration'>>,
    baseRevision: number | undefined,
    durable?: Promise<void>,
  ): Promise<{ publication: Promise<void> } | undefined> {
    if (baseRevision === undefined) return undefined;
    const revision = await entry.backend.revision();
    if (revision === baseRevision) return undefined;
    const delegation =
      target.delegationId !== undefined && target.runGeneration !== undefined
        ? {
            kind: 'delegation' as const,
            chatId: target.chatId,
            delegationId: target.delegationId,
            runGeneration: target.runGeneration,
          }
        : undefined;
    const descriptor = delegation
      ? await entry.backend.childStreamDescriptor(delegation)
      : undefined;
    // Reserved under the lease and wrapped, so an async return does not adopt
    // it; the caller awaits it after leaving the lease.
    const publication = this.reservePublication(
      entry,
      {
        ...scope,
        baseRevision,
        revision,
        applied: true,
        state: await entry.backend.state({ chatIds: [] }),
        record: {
          v: 1,
          revision,
          mutationId: randomUUID(),
          source: 'automation',
          occurredAt: new Date().toISOString(),
          mutations: [],
        },
        ...(delegation && descriptor?.cardState?.version === 2
          ? {
              cardChanges: [
                {
                  type: 'delegation.card_state_updated' as const,
                  chatId: delegation.chatId,
                  delegationId: delegation.delegationId,
                  runGeneration: delegation.runGeneration,
                  cardRevision: descriptor.cardState.cardRevision,
                  streamRevision: descriptor.streamRevision,
                  cardState: descriptor.cardState,
                },
              ],
            }
          : { advancedChatIds: [target.chatId] }),
      },
      durable,
    );
    return { publication };
  }

  /** Reserve durability order inside the lease, but invoke observers outside it. */
  private reserveChildSearchDirty(
    entry: ScopeEntry,
    scope: ChatScopeKey,
    target: TranscriptTarget,
  ): { release: () => void; publication: Promise<void> } {
    let release: () => void = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const event =
      target.kind === 'delegation'
        ? {
            scope: { ...scope },
            parentChatId: target.chatId,
            target: { ...target },
          }
        : undefined;
    const publication = this.trackPublication(
      entry,
      entry.publishTail.then(async (): Promise<void> => {
        await released;
        if (!event) return;
        for (const listener of Array.from(this.childSearchListeners)) {
          try {
            listener(event);
          } catch {
            /* Durable state cannot be rolled back by a projection. */
          }
        }
      }),
    );
    entry.publishTail = publication;
    return { release, publication };
  }
  /** Visual staging sweeps of unloaded scopes; a load of the same directory waits. */
  private readonly sweepLocks = new Map<string, Promise<void>>();
  /** Visual staging sweeps in flight; a drain stops them and waits for them. */
  private readonly sweeps = new Set<Promise<void>>();
  private readonly visualStagingSweep: ChatVisualStagingSweep;
  private visualStagingSweepStarted = false;
  /** The writer this repository and its backends admit as. */
  private readonly writer: {
    readonly writerPrincipal: ChatStorageWriterPrincipal;
    readonly ownershipRows?: readonly StorageOwnershipRow[];
  };
  /** Whether `this.writer` is admitted to write chat storage under its ownership rows. */
  private readonly storageWritesAllowed: boolean;
  public constructor(
    private readonly options: ChatStateV2RepositoryOptions = {},
  ) {
    this.writer = {
      writerPrincipal:
        options.writerPrincipal ?? DEFAULT_CHAT_BACKEND_WRITER_PRINCIPAL,
      ...(options.ownershipRows
        ? { ownershipRows: options.ownershipRows }
        : {}),
    };
    let writesAllowed = false;
    try {
      assertChatStorageWriteAllowed(
        this.writer.writerPrincipal,
        this.writer.ownershipRows,
      );
      writesAllowed = true;
    } catch {
      writesAllowed = false;
    }
    this.storageWritesAllowed = writesAllowed;
    this.onCommit = options.onCommit;
    this.visualStagingSweep = new ChatVisualStagingSweep(() =>
      this.runVisualStagingSweep(),
    );
    if (options.onStorageDiagnostic)
      this.diagnosticListeners.add(options.onStorageDiagnostic);
  }

  /**
   * Shared-container viewer scopes are read-only projections of a replica
   * and never promote; every other repository scope (worktrees, cowork Work
   * Entries, App Advisor, Code Review, Pipeline Editor, plan-explore, and
   * legacy scopes once migrated) does.
   */
  private promotable(scope: ChatScopeKey): boolean {
    return scope.projectId !== SHARED_CONTAINER_VIEWER_PROJECT_ID;
  }

  /**
   * A format 4 outcome: its own local session diagnostic (never the format 3
   * `delta_journal_*` kinds), then the content-free telemetry.
   */
  private recordFormat4Outcome(
    directory: string,
    scope: ChatScopeKey,
    outcome: ChatFormat4Outcome,
  ): void {
    const kind =
      outcome.event === 'promoted'
        ? 'format4_promoted'
        : outcome.event === 'promotion_failed'
          ? 'format4_promotion_failed'
          : outcome.event === 'retries_exhausted'
            ? 'format4_promotion_exhausted'
            : undefined;
    const entry = this.scopes.get(directory);
    if (kind !== undefined)
      this.recordDeltaJournalLifecycle(entry, scope, kind);
    this.sendFormat4Telemetry({
      ...outcome,
      trigger: entry?.sweepLoading === true ? 'sweep' : 'load',
    });
  }

  private reportStorageFailure(failure: ChatStorageFailure): void {
    try {
      this.options.storageFailure?.(failure);
    } catch {
      // Host diagnostics must not change storage results or cleanup.
    }
  }

  private sendFormat4Telemetry(outcome: ChatFormat4Outcome): void {
    try {
      this.options.format4Telemetry?.(outcome);
    } catch {
      // Telemetry never changes the storage outcome.
    }
  }

  private recordDeltaJournalLifecycle(
    entry: ScopeEntry | undefined,
    scope: ChatScopeKey,
    kind: ChatStateStorageDiagnostic['kind'],
  ): void {
    const diagnostic = deltaJournalLifecycleDiagnostic(scope, kind);
    if (entry) this.recordStorageDiagnostic(entry, diagnostic);
    else
      for (const listener of Array.from(this.diagnosticListeners))
        try {
          listener(diagnostic);
        } catch {
          // Diagnostics never change the storage outcome.
        }
  }

  private recordDeltaJournalDiagnostic(
    directory: string,
    diagnostic: DeltaJournalDiagnostic,
    fallbackScope?: ChatScopeKey,
  ): void {
    const entry = this.scopes.get(directory);
    const scope = entry?.scope ?? fallbackScope;
    if (!scope) return;
    const record = deltaJournalWriterDiagnostic(scope, diagnostic);
    if (entry) this.recordStorageDiagnostic(entry, record);
    else
      for (const listener of Array.from(this.diagnosticListeners))
        try {
          listener(record);
        } catch {
          // Diagnostics never change the storage outcome.
        }
  }

  private recordVisualOwnerLedgerInvalid(
    directory: string,
    scope: ChatScopeKey,
    reason: string,
  ): void {
    const diagnostic: ChatStateStorageDiagnostic = {
      kind: 'artifact_maintenance_failed',
      occurredAt: new Date().toISOString(),
      storageAuthority: 'v2',
      ...scope,
      journalBytes: 0,
      maintenanceReason: reason === 'io' ? 'io' : 'unknown',
    };
    const entry = this.scopes.get(directory);
    if (entry) {
      this.recordStorageDiagnostic(entry, diagnostic);
      return;
    }
    for (const listener of Array.from(this.diagnosticListeners))
      try {
        listener(diagnostic);
      } catch {
        // Invalid recovery metadata must not change repository admission.
      }
  }

  private async tryPromote(
    entry: ScopeEntry,
    { includeViewer = false }: { includeViewer?: boolean } = {},
  ): Promise<void> {
    if (!this.allowsStorageWrites()) return;
    if (!includeViewer && !this.promotable(entry.scope)) return;
    // Re-entering a checkpointed format 4 journal is handling, not promotion,
    // so it never waits on the option.
    if (!entry.backend.isDeltaJournal()) {
      try {
        noteReviewNamespaceEffect(entry.scope, 'promotion');
        if (await entry.backend.promoteToDeltaJournal())
          this.recordDeltaJournalLifecycle(
            entry,
            entry.scope,
            'delta_journal_promoted',
          );
      } catch (error) {
        // Version 2 remains selected; later activity may trigger a bounded retry.
        this.recordDeltaJournalLifecycle(
          entry,
          entry.scope,
          'delta_journal_promotion_failed',
        );
        this.reportStorageFailure({ kind: 'promotion', error });
      }
    }
    if (
      entry.backend.isDeltaJournal() &&
      entry.backend.wantsFormat4Promotion() &&
      (await entry.store.format()) === 'v3'
    ) {
      // False is a recovered promotion fault; a failed reopen must escape
      // and become a repository load/storage error, never a ready scope.
      // The backend reports the outcome, under the format 4 kinds.
      noteReviewNamespaceEffect(entry.scope, 'promotion');
      await entry.backend.promoteToFormat4();
    }
    await this.completeLegacyCleanup(entry);
  }

  /**
   * Remove a format 4 scope's legacy files once this residency has read its
   * copy back. Failure only leaves them for the next load to try again. A
   * scope whose unreadable legacy files were set aside is reported first,
   * with the journal records its migration skipped (CAN-8009): the legacy
   * files still on disk are what says it hasn't been, whether the sweep or an
   * open promoted it, at the first attempt or a retry.
   */
  private async completeLegacyCleanup(entry: ScopeEntry): Promise<void> {
    if (entry.legacyCleanupSettled || !this.allowsStorageWrites()) return;
    try {
      if (
        !entry.setAsideReported &&
        (await hasSetAsideFiles(entry.paths)) &&
        (await entry.store.format()) === 'v4'
      ) {
        const lostRecords = await setAsideLostRecords(entry.paths);
        if (lostRecords !== undefined) {
          entry.setAsideReported = true;
          this.sendFormat4Telemetry({
            event: 'sweep_scope_quarantined',
            lostRecords,
            trigger: entry.sweepLoading === true ? 'sweep' : 'load',
          });
        }
      }
      const { format4, refused } = await entry.store.completeLegacyCleanup();
      if (format4) entry.legacyCleanupSettled = refused === 0;
    } catch {
      // The files stay; authority never reads them again.
    }
  }

  /** Promote a writable scope between operations, under its scope lease. */
  private async reconcileFormat(
    entry: ScopeEntry,
    { includeViewer = false }: { includeViewer?: boolean } = {},
  ): Promise<void> {
    entry.formatReconcileQueued = false;
    if (entry.lifecycle !== 'ready' || entry.deleting || !this.accepting)
      return;
    try {
      await this.tryPromote(entry, { includeViewer });
    } catch (cause) {
      // A promotion fault is recoverable only if the backend reopened the
      // selected authority. Failed reopen/recovery is a load error, including
      // when reconciliation was queued after an acknowledged commit.
      entry.lifecycle = 'recovery_error';
      if (cause instanceof ChatStorageNewerFormatError) {
        try {
          await this.recordNewerFormat(entry, entry.scope);
        } catch {
          // Refusal diagnostics must not replace the load failure.
        }
      }
      this.reportStorageFailure({
        kind: 'load',
        error: cause,
        newerFormat: cause instanceof ChatStorageNewerFormatError,
      });
      const error = new ChatStateRepositoryLoadError(
        `Unable to load chat scope ${entry.scope.projectId}/${entry.scope.worktreeId}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
      if (!isOperatingSystemFailure(cause)) entry.loadError = error;
      throw error;
    }
    this.scheduleJournalWork(entry);
  }

  private queueFormatReconcile(entry: ScopeEntry): void {
    if (entry.formatReconcileQueued) return;
    entry.formatReconcileQueued = true;
    void this.serialized(entry, () => this.reconcileFormat(entry)).catch(() => {
      entry.formatReconcileQueued = false;
    });
  }

  private clearIdleUnloadTimer(entry: ScopeEntry): void {
    if (entry.idleUnloadTimer) clearTimeout(entry.idleUnloadTimer);
    entry.idleUnloadTimer = undefined;
  }

  private restartIdleUnloadTimer(entry: ScopeEntry): void {
    this.clearIdleUnloadTimer(entry);
    this.armIdleUnloadTimer(entry);
  }

  private armIdleUnloadTimer(entry: ScopeEntry): void {
    const delay = this.options.idleScopeUnloadMs ?? 300_000;
    // Eligibility checks transient blockers when the interval actually fires.
    if (
      delay <= 0 ||
      entry.idleUnloadTimer ||
      !this.accepting ||
      this.scopes.get(entry.store.directory) !== entry ||
      entry.inFlightTurns !== 0 ||
      !entry.backendResident ||
      (entry.lifecycle !== 'ready' && entry.lifecycle !== 'unloaded')
    )
      return;

    entry.idleUnloadTimer = setTimeout(() => {
      entry.idleUnloadTimer = undefined;
      void this.serialized(entry, async (): Promise<void> => {
        try {
          await this.unloadIdleScope(entry);
        } catch (error: unknown) {
          this.recordIdleUnloadFailure(entry, error);
        }
      }).catch((error: unknown) => {
        this.recordIdleUnloadFailure(entry, error);
        this.armIdleUnloadTimer(entry);
      });
    }, delay);
    entry.idleUnloadTimer.unref?.();
  }

  private hasRegistryLockForDirectory(directory: string): boolean {
    const prefix = `[${JSON.stringify(directory)},`;
    return (
      Array.from(this.childTargetTails.keys()).some((key) =>
        key.startsWith(prefix),
      ) ||
      Array.from(this.delegationTails.keys()).some((key) =>
        key.startsWith(prefix),
      )
    );
  }

  /** Names each reason the scope cannot unload now; empty means eligible. */
  private idleUnloadBlockers(entry: ScopeEntry, ownTurns: number): string[] {
    const blockers: Array<[boolean, string]> = [
      [!this.accepting, 'repository-draining'],
      [this.scopes.get(entry.store.directory) !== entry, 'replaced'],
      [
        entry.lifecycle !== 'ready' &&
          !(entry.lifecycle === 'unloaded' && entry.backendResident),
        `lifecycle-${entry.lifecycle}`,
      ],
      [entry.loading !== undefined, 'loading'],
      [entry.deleting !== 0, 'deleting'],
      [entry.inFlightTurns !== ownTurns, 'turns'],
      [entry.pendingPublications !== 0, 'publications'],
      [entry.outOfLeaseReservations !== 0, 'delegate-log-appends'],
      [(entry.mutationGuards?.size ?? 0) !== 0, 'mutation-guard'],
      [
        this.hasRegistryLockForDirectory(entry.store.directory),
        'registry-lock',
      ],
      [entry.maintenanceChats.size !== 0, 'maintenance'],
      [entry.maintenanceDirtyChats.size !== 0, 'maintenance-dirty'],
      [entry.maintenanceDeferred.size !== 0, 'maintenance-deferred'],
      [entry.maintenanceCapacityChats.size !== 0, 'maintenance-capacity'],
      [entry.maintenanceImmediate !== undefined, 'maintenance-scheduled'],
      [entry.maintenanceCapacityWake !== undefined, 'maintenance-wake'],
      [entry.journalCheckpointQueued === true, 'journal-checkpoint'],
      [entry.formatReconcileQueued === true, 'format-reconcile'],
      [
        entry.backend.pendingJournalDurability() !== undefined,
        'journal-durability',
      ],
      [entry.previewReaders.size !== 0, 'preview-readers'],
      [this.sweepLocks.has(entry.store.directory), 'visual-sweep'],
    ];
    return blockers.filter(([blocked]) => blocked).map(([, name]) => name);
  }

  private idleUnloadSynchronousEligible(entry: ScopeEntry): boolean {
    return this.idleUnloadBlockers(entry, 1).length === 0;
  }

  /**
   * Diagnostic view of every admitted scope and what keeps it resident. It
   * reports the synchronous blockers, the pin and admitted host operations,
   * not the host's asynchronous live check.
   */
  public residencySnapshot(): Array<{
    scope: ChatScopeKey;
    lifecycle: ChatScopeLifecycle;
    backendResident: boolean;
    blockers: string[];
  }> {
    return Array.from(this.scopes.values()).map((entry) => {
      const blockers = this.idleUnloadBlockers(entry, 0);
      if (this.isScopePinned(entry)) blockers.push('pinned');
      if (this.hasAdmittedOperation(entry)) blockers.push('admitted-operation');
      return {
        scope: { ...entry.scope },
        lifecycle: entry.lifecycle,
        backendResident: entry.backendResident,
        blockers,
      };
    });
  }

  private isScopePinned(entry: ScopeEntry): boolean {
    try {
      return this.options.isScopePinned?.({ ...entry.scope }) === true;
    } catch {
      return true;
    }
  }

  private hasAdmittedOperation(entry: ScopeEntry): boolean {
    try {
      return this.options.hasAdmittedOperation?.({ ...entry.scope }) === true;
    } catch {
      return true;
    }
  }

  private async idleUnloadEligible(entry: ScopeEntry): Promise<boolean> {
    if (!this.idleUnloadSynchronousEligible(entry)) return false;

    let hasLiveDependency = false;
    try {
      hasLiveDependency =
        (await this.options.hasLiveDependency?.({ ...entry.scope })) ?? false;
    } catch {
      return false;
    }
    if (!this.idleUnloadSynchronousEligible(entry) || hasLiveDependency)
      return false;
    if (this.isScopePinned(entry) || this.hasAdmittedOperation(entry))
      return false;
    if (!this.idleUnloadSynchronousEligible(entry)) return false;

    const checkpointOnlyRead =
      entry.lifecycle === 'unloaded' &&
      (await this.checkpointOnlyChildScope(entry));
    if (!this.idleUnloadSynchronousEligible(entry)) return false;
    const indexes = checkpointOnlyRead
      ? await entry.store.indexes()
      : await entry.backend.load();
    if (!this.idleUnloadSynchronousEligible(entry)) return false;
    if (
      indexes.live.pendingQuestions?.length ||
      Object.values(indexes.live.runtimeByChatId).some((runtime) =>
        [
          'queued',
          'starting',
          'streaming',
          'awaiting_input',
          'completing',
        ].includes(runtime.status),
      )
    )
      return false;

    try {
      hasLiveDependency =
        (await this.options.hasLiveDependency?.({ ...entry.scope })) ?? false;
    } catch {
      return false;
    }
    if (!this.idleUnloadSynchronousEligible(entry) || hasLiveDependency)
      return false;
    return (
      !this.isScopePinned(entry) &&
      !this.hasAdmittedOperation(entry) &&
      this.idleUnloadSynchronousEligible(entry)
    );
  }

  private async unloadIdleScope(entry: ScopeEntry): Promise<void> {
    if (!(await this.idleUnloadEligible(entry))) return;

    this.cancelArtifactMaintenance(entry);
    this.clearJournalIdleTimer(entry);
    await this.closePreviewReaders(entry);
    if (!(await this.idleUnloadEligible(entry))) return;

    await entry.backend.disposeArtifactMaintenance();
    if (!(await this.idleUnloadEligible(entry))) return;

    await entry.backend.flush();
    if (!(await this.idleUnloadEligible(entry))) return;

    entry.backend = this.createBackend(entry.store, entry.scope);
    entry.backendResident = false;
    entry.visualStaging = undefined;
    entry.maintenanceChats.clear();
    entry.maintenanceDirtyChats.clear();
    entry.maintenanceDeferred.clear();
    entry.maintenanceCapacityChats.clear();
    entry.maintenanceFailure = undefined;
    entry.maintenanceFailedChatId = undefined;
    entry.previewCloseFailure = false;
    entry.lifecycle = 'unloaded';
  }

  private recordIdleUnloadFailure(entry: ScopeEntry, error: unknown): void {
    this.recordArtifactMaintenanceFailure(entry, '', error);
    // This was not a maintenance failure. Keep its diagnostic but do not let
    // the reporting fields permanently block a later idle retry.
    entry.maintenanceFailure = undefined;
    entry.maintenanceFailedChatId = undefined;
  }

  private clearJournalIdleTimer(entry: ScopeEntry): void {
    if (entry.journalIdleTimer) clearTimeout(entry.journalIdleTimer);
    entry.journalIdleTimer = undefined;
  }

  /** Queue a checkpoint of pending journal records under the scope lease. */
  private queueJournalCheckpoint(entry: ScopeEntry): void {
    this.clearJournalIdleTimer(entry);
    if (entry.journalCheckpointQueued) return;
    entry.journalCheckpointQueued = true;
    void this.serialized(entry, async () => {
      entry.journalCheckpointQueued = false;
      if (entry.lifecycle !== 'ready' || entry.deleting || !this.accepting)
        return;
      if (await entry.backend.checkpointPendingJournal('timer'))
        await this.requestDirtyArtifactMaintenance(entry);
    }).catch((error) => {
      // A failed checkpoint leaves the records journaled; the next commit
      // re-arms the triggers and a reload recovers the writer.
      entry.journalCheckpointQueued = false;
      // The queued task also includes maintenance after a successful write.
      this.reportStorageFailure({ kind: 'checkpoint', error });
    });
  }

  /**
   * After a commit: the size trigger checkpoints right away, otherwise the
   * idle trigger is (re)armed; a scope demoted for one large transaction,
   * or whose failed promotion's retry is due, is offered promotion again.
   */
  private scheduleJournalWork(entry: ScopeEntry): void {
    if (
      !this.accepting ||
      entry.lifecycle !== 'ready' ||
      entry.deleting ||
      !this.allowsStorageWrites()
    ) {
      this.clearJournalIdleTimer(entry);
      return;
    }
    if (entry.backend.wantsRepromotion()) this.queueFormatReconcile(entry);
    if (entry.backend.pendingJournalRecords() === 0) {
      this.clearJournalIdleTimer(entry);
      return;
    }
    if (entry.backend.journalCheckpointDue()) {
      this.queueJournalCheckpoint(entry);
      return;
    }
    this.clearJournalIdleTimer(entry);
    if (
      entry.backend.pendingPrimaryRecordCount() === 0 &&
      entry.maintenanceDirtyChats.size === 0
    )
      return;
    if (!entry.backend.journalIdleCheckpointWanted()) return;
    entry.journalIdleTimer = setTimeout(() => {
      entry.journalIdleTimer = undefined;
      this.queueJournalCheckpoint(entry);
    }, this.options.deltaJournalIdleCheckpointMs ?? 1000);
    entry.journalIdleTimer.unref?.();
  }

  private async runVisualStagingSweep(): Promise<void> {
    if (!this.accepting) return;
    const sweep = this.sweepVisualStagingScopes();
    this.sweeps.add(sweep);
    try {
      await sweep;
    } finally {
      this.sweeps.delete(sweep);
    }
  }

  private async sweepVisualStagingScopes(): Promise<void> {
    if (this.writer.writerPrincipal === 'daemon' || !this.allowsStorageWrites())
      return;
    const dataDir = getDataDir();
    if (!(await chatVisualStagingScopesMarkerExists(dataDir))) return;
    if (!this.accepting) return;
    const generation = chatVisualStagingPublicationGeneration();
    let roots: string[];
    try {
      roots = [
        dataDir,
        ...(await childDirectories(join(dataDir, 'workspaces'))),
        ...(await childDirectories(join(dataDir, 'app-workspaces'))),
      ];
    } catch {
      return;
    }
    let clean = true;
    for (const root of roots) {
      if (!this.accepting) return;
      let scopeDirectories: string[];
      try {
        scopeDirectories = await childDirectories(
          join(root, 'chat-storage-v2'),
        );
      } catch {
        clean = false;
        continue;
      }
      for (const directory of scopeDirectories) {
        if (!this.accepting) return;
        try {
          const result = await this.sweepVisualStagingDirectory(directory);
          if (result.remaining > 0) clean = false;
        } catch {
          clean = false;
        }
      }
    }
    if (clean && this.accepting)
      await removeChatVisualStagingScopesMarker(generation, dataDir).catch(
        () => false,
      );
  }

  private async sweepVisualStagingDirectory(
    scopeDirectory: string,
  ): Promise<{ removed: number; remaining: number }> {
    const loaded = this.scopes.get(scopeDirectory);
    if (loaded && ['ready', 'loading', 'draining'].includes(loaded.lifecycle)) {
      return this.serialized(loaded, async () => {
        if (
          this.scopes.get(scopeDirectory) !== loaded ||
          loaded.lifecycle === 'disposed'
        )
          return this.sweepLockedVisualStagingDirectory(scopeDirectory);
        if (loaded.lifecycle === 'ready') {
          if (!loaded.visualStaging)
            throw new Error('Visual staging is not initialized');
          if (!(await this.hasVisualStagingDirectory(scopeDirectory)))
            return { removed: 0, remaining: 0 };
          await admitChatStorageWriter(scopeDirectory, this.writer);
          return loaded.visualStaging.sweep(this.visualNow());
        }
        if (
          ['unloaded', 'recovery_error', 'disposed'].includes(loaded.lifecycle)
        )
          return this.sweepLockedVisualStagingDirectory(scopeDirectory);
        return this.sweepUnloadedVisualStaging(scopeDirectory);
      });
    }
    return this.sweepLockedVisualStagingDirectory(scopeDirectory);
  }

  private async sweepLockedVisualStagingDirectory(
    scopeDirectory: string,
  ): Promise<{ removed: number; remaining: number }> {
    const run = (this.sweepLocks.get(scopeDirectory) ?? Promise.resolve())
      .catch(() => undefined)
      .then(
        (): Promise<{ removed: number; remaining: number }> =>
          this.sweepUnloadedVisualStaging(scopeDirectory),
      );
    const lock = run.then(() => undefined);
    this.sweepLocks.set(scopeDirectory, lock);
    try {
      return await run;
    } finally {
      if (this.sweepLocks.get(scopeDirectory) === lock)
        this.sweepLocks.delete(scopeDirectory);
      const entry = this.scopes.get(scopeDirectory);
      if (entry) this.restartIdleUnloadTimer(entry);
    }
  }

  private async hasVisualStagingDirectory(
    scopeDirectory: string,
  ): Promise<boolean> {
    try {
      await lstat(join(scopeDirectory, 'visual-staging'));
      return true;
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return false;
      throw error;
    }
  }

  private async sweepUnloadedVisualStaging(
    scopeDirectory: string,
  ): Promise<{ removed: number; remaining: number }> {
    if (!(await this.hasVisualStagingDirectory(scopeDirectory)))
      return { removed: 0, remaining: 0 };
    await admitChatStorageWriter(scopeDirectory, this.writer);
    const staging = new VisualStagingStoreImpl(
      join(scopeDirectory, 'visual-staging'),
      { now: (): number => this.visualNow() },
    );
    const now = this.visualNow();
    return staging.sweep(now);
  }

  private resolve(scope: ChatScopeKey): LegacyChatScopePaths {
    return (
      this.options.resolvePaths?.(scope) ?? {
        tabs: resolveChatTabsFilePath(scope.projectId, scope.worktreeId),
        archives: resolveChatArchivesFilePath(
          scope.projectId,
          scope.worktreeId,
        ),
        journal: resolveChatJournalFilePath(scope.projectId, scope.worktreeId),
      }
    );
  }

  private createBackend(
    store: ChatStorageV2,
    scope: ChatScopeKey,
  ): ChatStateV2Backend {
    const format4Promotion = this.options.format4Promotion;
    return new ChatStateV2Backend(store, {
      ...this.writer,
      enableFormat4: this.options.enableFormat4,
      trackActiveTabRevision: scope.projectId === PIPELINE_EDITOR_PROJECT_ID,
      assertImportKeepsPrimary: (entries, incomingIds, merge): void => {
        const protectedTab = entries.find(
          (tab) =>
            isPrimaryProtectedTab(scope, tab) &&
            (!merge || incomingIds.has(tab.id)),
        );
        if (protectedTab) throw new PrimaryChatProtectedError('delete');
      },
      onFormat4Outcome: (outcome): void =>
        this.recordFormat4Outcome(store.directory, scope, outcome),
      ...(format4Promotion
        ? { format4Promotion: (): boolean => format4Promotion(scope) }
        : {}),
      deltaJournal: {
        onBoundary: this.options.deltaJournalOnBoundary,
        ...deltaJournalBackendOptions(this.options, (diagnostic): void =>
          this.recordDeltaJournalDiagnostic(store.directory, diagnostic),
        ),
        onCheckpointed: (rotation): void => {
          // A Work Entry summary is fingerprinted by its journal's
          // modification time, which a checkpoint changes.
          void refreshWorkEntrySummaryStamp(
            scope.projectId,
            scope.worktreeId,
            rotation,
          ).catch(() => undefined);
        },
      },
      onVisualOwnerLedgerInvalid: ({ reason }): void =>
        this.recordVisualOwnerLedgerInvalid(store.directory, scope, reason),
      testHooks: {
        storageCheckpoint: this.options.testHooks?.storageCheckpoint,
      },
    });
  }

  private entry(scope: PinnedChatScopeKey, readmit = true): ScopeEntry {
    const paths = this.resolve(scope);
    const store = ChatStorageV2.fromLegacyPaths(paths, {
      maxManifestVersion: 4,
    });
    // A pinned scope resolves its legacy path family again once all three
    // paths are known: a worktree row that moved between those lookups fails
    // the pin rather than mixing another storage's legacy files into it.
    if (scope.storageDirectory !== undefined) {
      const again = this.resolve(scope);
      if (
        store.directory !== scope.storageDirectory ||
        again.tabs !== paths.tabs ||
        again.archives !== paths.archives ||
        again.journal !== paths.journal
      )
        throw new Error(
          'The chat scope no longer resolves to its pinned storage',
        );
    }
    let entry = this.scopes.get(store.directory);
    // A completed deletion leaves a disposed entry so continuations that
    // still hold it drain. Once no deletion is in flight, the same scope id
    // (a recreated worktree or Work Entry) admits again as a fresh scope.
    if (readmit && entry?.lifecycle === 'disposed' && !entry.deleting)
      entry = undefined;
    if (!entry) {
      if (!this.accepting) throw new Error('Chat state repository is draining');
      entry = {
        scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
        store,
        paths,
        backend: this.createBackend(store, scope),
        backendResident: false,
        lifecycle: 'unloaded',
        deleting: 0,
        tail: Promise.resolve(),
        inFlightTurns: 0,
        outOfLeaseReservations: 0,
        publishTail: Promise.resolve(),
        pendingPublications: 0,
        previewReaders: new Set(),
        maintenanceChats: new Set(),
        maintenanceDirtyChats: new Set(),
        maintenanceDeferred: new Set(),
        maintenanceCapacityChats: new Set(),
      };
      this.scopes.set(store.directory, entry);
      // Lets the local chat-storage activity summaries name their scope.
      registerChatStorageScope(store.directory, scope);
    }
    return entry;
  }
  /**
   * One turn of the scope lease. Commits admitted for group commit
   * ({@link admission}) may still be waiting for their journal sync: the
   * backend's state is then ahead of the journal, so the operation starts
   * only once they are durable (or their batch failed and the scope will
   * reload). Reads, captures, copies, imports, checkpoints, promotion,
   * demotion, eviction, deletion and drain therefore never run beside an
   * open batch. With nothing pending the operation starts as before.
   */
  private async serialized<T>(
    entry: ScopeEntry,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.clearIdleUnloadTimer(entry);
    entry.inFlightTurns += 1;
    const next = entry.tail.then(() => {
      const pending = entry.backend.pendingJournalDurability();
      return pending ? pending.then(operation, operation) : operation();
    });
    const settled = next.then(
      (result): T => {
        this.finishTurn(entry);
        return result;
      },
      (error: unknown): never => {
        this.finishTurn(entry);
        throw error;
      },
    );
    entry.tail = settledLease(settled);
    return settled;
  }

  /**
   * A turn of the scope lease for a commit that may be group committed: it
   * does not wait for the journal sync of the commits admitted before it,
   * so it is prepared against their state and can share their next sync.
   * The lease still orders admissions one at a time.
   */
  private async admission<T>(
    entry: ScopeEntry,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.clearIdleUnloadTimer(entry);
    entry.inFlightTurns += 1;
    const next = entry.tail.then(operation);
    const settled = next.then(
      (result): T => {
        this.finishTurn(entry);
        return result;
      },
      (error: unknown): never => {
        this.finishTurn(entry);
        throw error;
      },
    );
    entry.tail = settledLease(settled);
    return settled;
  }

  /** A scope lease turn; an admission turn does not wait for group commits. */
  private leaseTurn<T>(
    entry: ScopeEntry,
    admission: boolean,
    operation: () => Promise<T>,
  ): Promise<T> {
    return admission
      ? this.admission(entry, operation)
      : this.serialized(entry, operation);
  }

  private finishTurn(entry: ScopeEntry): void {
    entry.inFlightTurns -= 1;
    if (entry.inFlightTurns === 0) this.armIdleUnloadTimer(entry);
  }

  private async closePreviewReaders(entry: ScopeEntry): Promise<void> {
    const readers = Array.from(entry.previewReaders);
    const outcomes = await Promise.allSettled(
      readers.map((reader) => reader.close()),
    );
    outcomes.forEach((outcome, index) => {
      if (outcome.status === 'fulfilled')
        entry.previewReaders.delete(readers[index]);
    });
    const failures = outcomes
      .filter(
        (outcome): outcome is PromiseRejectedResult =>
          outcome.status === 'rejected',
      )
      .map((outcome): unknown => outcome.reason);
    if (failures.length) {
      this.recordPreviewCloseFailure(entry);
      throw aggregateFailure(failures, 'Transcript preview close failed');
    }
    entry.previewCloseFailure = false;
  }

  private recordPreviewCloseFailure(entry: ScopeEntry): void {
    if (entry.previewCloseFailure) return;
    entry.previewCloseFailure = true;
    const diagnostic: ChatStateStorageDiagnostic = {
      kind: 'transcript_preview_close_failed',
      occurredAt: new Date().toISOString(),
      storageAuthority: 'v2',
      ...entry.scope,
      journalBytes: 0,
    };
    const retained = this.diagnostics.get(entry.store.directory) ?? [];
    this.diagnostics.set(
      entry.store.directory,
      [...retained, diagnostic].slice(-64),
    );
    for (const listener of Array.from(this.diagnosticListeners))
      try {
        listener(diagnostic);
      } catch {
        // Operational diagnostics cannot alter canonical storage work.
      }
  }

  private recordArtifactMaintenanceFailure(
    entry: ScopeEntry,
    chatId: string,
    error: unknown,
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    const reason: NonNullable<ChatStateStorageDiagnostic['maintenanceReason']> =
      error instanceof ArtifactMaintenanceCapacityError
        ? 'capacity'
        : isOperatingSystemFailure(error)
          ? 'io'
          : message.includes('replay is pending')
            ? 'pending_replay'
            : message.includes('sidecar') || message.includes('transcript')
              ? 'invalid_sidecar'
              : 'unknown';
    const changed =
      entry.maintenanceFailedChatId !== chatId ||
      entry.maintenanceFailure !== message;
    entry.maintenanceFailedChatId = chatId;
    entry.maintenanceFailure = message;
    if (!changed) return;
    const diagnostic: ChatStateStorageDiagnostic = {
      kind: 'artifact_maintenance_failed',
      occurredAt: new Date().toISOString(),
      storageAuthority: 'v2',
      ...entry.scope,
      journalBytes: 0,
      maintenanceReason: reason,
    };
    const retained = this.diagnostics.get(entry.store.directory) ?? [];
    this.diagnostics.set(
      entry.store.directory,
      [...retained, diagnostic].slice(-64),
    );
    for (const listener of Array.from(this.diagnosticListeners))
      try {
        listener(diagnostic);
      } catch {
        // Operational diagnostics cannot alter canonical storage work.
      }
  }

  private cancelArtifactMaintenance(entry: ScopeEntry): void {
    if (entry.maintenanceImmediate) clearImmediate(entry.maintenanceImmediate);
    entry.maintenanceImmediate = undefined;
    entry.maintenanceCapacityWake?.();
    entry.maintenanceCapacityWake = undefined;
  }

  private armArtifactMaintenanceCapacity(entry: ScopeEntry): void {
    if (
      entry.maintenanceCapacityWake ||
      !entry.maintenanceCapacityChats.size ||
      !this.accepting ||
      entry.lifecycle !== 'ready' ||
      entry.deleting ||
      !this.allowsStorageWrites()
    )
      return;
    entry.maintenanceCapacityWake =
      entry.backend.onArtifactMaintenanceCapacityAvailable(() => {
        entry.maintenanceCapacityWake?.();
        entry.maintenanceCapacityWake = undefined;
        if (!this.accepting || entry.lifecycle !== 'ready') return;
        for (const chatId of Array.from(entry.maintenanceCapacityChats)) {
          entry.maintenanceDeferred.delete(chatId);
          entry.maintenanceChats.add(chatId);
        }
        entry.maintenanceCapacityChats.clear();
        this.armArtifactMaintenance(entry);
      });
  }

  private async runArtifactMaintenanceChunk(entry: ScopeEntry): Promise<void> {
    if (
      entry.lifecycle !== 'ready' ||
      entry.deleting ||
      !this.allowsStorageWrites()
    )
      return;
    const chatId = entry.maintenanceChats.values().next().value;
    if (chatId === undefined) return;
    if (!entry.backend.artifactMaintenanceEligible(chatId)) {
      entry.maintenanceChats.delete(chatId);
      try {
        await entry.backend.abandonArtifactMaintenance(chatId);
      } catch (error) {
        this.recordArtifactMaintenanceFailure(entry, chatId, error);
      }
      return;
    }
    let progress: Awaited<ReturnType<ChatStateV2Backend['maintainArtifacts']>>;
    try {
      progress = await entry.backend.maintainArtifacts(chatId, 64 * 1024);
    } catch (error) {
      entry.maintenanceChats.delete(chatId);
      entry.maintenanceDeferred.add(chatId);
      if (!(error instanceof ArtifactMaintenanceCapacityError))
        this.recordArtifactMaintenanceFailure(entry, chatId, error);
      // Every scope shares the maintenance slots, so waiting for one is
      // backpressure, not a failure: it is retried when a slot frees and
      // never reported as `artifact_maintenance_failed`.
      else if (this.accepting && entry.lifecycle === 'ready') {
        entry.maintenanceCapacityChats.add(chatId);
        this.armArtifactMaintenanceCapacity(entry);
      }
      throw error;
    }
    if (progress.complete) {
      entry.maintenanceChats.delete(chatId);
      entry.maintenanceDirtyChats.delete(chatId);
    }
    if (entry.maintenanceFailedChatId === chatId) {
      entry.maintenanceFailedChatId = undefined;
      entry.maintenanceFailure = undefined;
    }
  }

  private armArtifactMaintenance(entry: ScopeEntry): void {
    if (
      entry.maintenanceImmediate ||
      !this.accepting ||
      entry.lifecycle !== 'ready' ||
      entry.deleting ||
      !this.allowsStorageWrites() ||
      !entry.maintenanceChats.size
    )
      return;
    entry.maintenanceImmediate = setImmediate(() => {
      entry.maintenanceImmediate = undefined;
      if (!this.accepting) return;
      void this.serialized(entry, () => this.runArtifactMaintenanceChunk(entry))
        .then(() => this.armArtifactMaintenance(entry))
        .catch(() => {
          // Keep candidates for a later eligible trigger; never spin on EIO.
          this.armArtifactMaintenance(entry);
        });
    });
  }

  private async requestArtifactMaintenance(
    entry: ScopeEntry,
    hints?: readonly string[],
  ): Promise<void> {
    if (
      !this.accepting ||
      entry.lifecycle !== 'ready' ||
      entry.deleting ||
      !this.allowsStorageWrites()
    )
      return;
    try {
      // Startup/import sweeps must survive a pending journal as well. The
      // eligible probe can return no chats until its checkpoint is clear.
      if (hints === undefined) {
        const indexes = await entry.backend.load();
        for (const tab of indexes.live.tabs)
          entry.maintenanceDirtyChats.add(tab.id);
        for (const archive of indexes.archive.archived)
          entry.maintenanceDirtyChats.add(archive.tab.id);
      }
      const tracked = hints
        ? new Set(hints)
        : new Set([
            ...Array.from(entry.maintenanceChats),
            ...Array.from(entry.maintenanceDeferred),
            ...Array.from(entry.maintenanceCapacityChats),
            ...(entry.maintenanceFailedChatId
              ? [entry.maintenanceFailedChatId]
              : []),
          ]);
      for (const chatId of Array.from(tracked)) {
        if (
          !entry.maintenanceChats.has(chatId) &&
          !entry.maintenanceDirtyChats.has(chatId) &&
          !entry.maintenanceDeferred.has(chatId) &&
          !entry.maintenanceCapacityChats.has(chatId) &&
          entry.maintenanceFailedChatId !== chatId
        )
          continue;
        if (!entry.backend.artifactMaintenanceChatRetired(chatId)) continue;
        entry.maintenanceChats.delete(chatId);
        entry.maintenanceDirtyChats.delete(chatId);
        entry.maintenanceDeferred.delete(chatId);
        entry.maintenanceCapacityChats.delete(chatId);
        if (entry.maintenanceFailedChatId === chatId) {
          entry.maintenanceFailedChatId = undefined;
          entry.maintenanceFailure = undefined;
        }
        try {
          await entry.backend.abandonArtifactMaintenance(chatId);
        } catch (error) {
          this.recordArtifactMaintenanceFailure(entry, chatId, error);
        }
      }
      const pending =
        await entry.backend.pendingArtifactMaintenanceChats(hints);
      for (const chatId of pending) {
        entry.maintenanceDirtyChats.add(chatId);
        entry.maintenanceDeferred.delete(chatId);
        entry.maintenanceCapacityChats.delete(chatId);
        entry.maintenanceChats.add(chatId);
      }
      if (entry.backend.pendingJournalRecords() === 0)
        for (const chatId of hints ?? Array.from(entry.maintenanceDirtyChats))
          if (
            !pending.includes(chatId) &&
            entry.backend.artifactMaintenanceEligible(chatId)
          )
            entry.maintenanceDirtyChats.delete(chatId);
      if (!entry.maintenanceCapacityChats.size) {
        entry.maintenanceCapacityWake?.();
        entry.maintenanceCapacityWake = undefined;
      }
      this.armArtifactMaintenance(entry);
    } catch (error) {
      this.recordArtifactMaintenanceFailure(entry, '', error);
    }
  }
  private async requestDirtyArtifactMaintenance(
    entry: ScopeEntry,
  ): Promise<void> {
    if (entry.maintenanceDirtyChats.size > 0)
      await this.requestArtifactMaintenance(
        entry,
        Array.from(entry.maintenanceDirtyChats),
      );
  }
  /**
   * A custom Bot's chat state lives in its folder (CAN-7448): before a cold
   * load (or the format 4 sweep) reads or writes it, the Bot must exist with
   * the bots experiment on and no path of the store (its directory, its
   * authority manifest, the legacy files) may reach through a link. A refusal leaves the scope
   * unloaded, so it is not a sticky load error. Decided synchronously, so
   * every other scope's load keeps its timing: no extra await.
   */
  private botScopeNeedsGuard(scope: ChatScopeKey, entry: ScopeEntry): boolean {
    return (
      isCustomBotProject(scope.projectId) &&
      entry.lifecycle !== 'ready' &&
      !entry.loading
    );
  }

  private async guardBotScope(
    scope: ChatScopeKey,
    entry: ScopeEntry,
  ): Promise<void> {
    await guardBotStorage(scope.projectId, [
      entry.store.directory,
      entry.store.manifestPath,
      entry.paths.tabs,
      entry.paths.archives,
      entry.paths.journal,
    ]);
  }

  private async load(
    scope: ChatScopeKey,
    entry: ScopeEntry,
    /** Archive capture keeps its store even when the row is already gone. */
    initializeAbsent = false,
  ): Promise<void> {
    if (this.botScopeNeedsGuard(scope, entry))
      await this.guardBotScope(scope, entry);
    if (entry.lifecycle === 'disposed' || entry.lifecycle === 'draining')
      throw scopeDrainingError();
    if (entry.lifecycle === 'ready') return;
    if (!initializeAbsent && !(await this.canInitialize(entry))) {
      entry.backend = new ChatStateV2Backend(entry.store, {
        ...this.writer,
        readOnlyEmpty: true,
      });
      entry.absent = true;
      return;
    }
    if (entry.absent) {
      entry.backend = this.createBackend(entry.store, scope);
      entry.absent = false;
    }
    // A failed recovery is sticky: re-running migration on every access would
    // repeat the same expensive, failing work. releaseScope is the retry.
    if (entry.loadError) throw entry.loadError;
    if (!entry.loading) {
      entry.lifecycle = 'loading';
      entry.loading = (async (): Promise<void> => {
        let transient = false;
        try {
          if (scope.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
            // Cold review loads wait for an in-flight reconciliation, then
            // proceed even if it failed.
            await ensureCodeReviewNamespaceQualification();
            noteCodeReviewNamespaceEffect('cold_load');
          }
          // A visual staging sweep of this directory finishes first.
          await this.sweepLocks
            .get(entry.store.directory)
            ?.catch(() => undefined);
          if (
            (await entry.store.authority()) === 'v1' &&
            (await this.options.hasLiveDependency?.(scope))
          ) {
            transient = true;
            throw classifyError(
              new Error('Chat migration is waiting for active turns to settle'),
              'external.service_unavailable',
            );
          }
          const migration = ['v3', 'v4'].includes(await entry.store.format())
            ? undefined
            : await migrateLegacyChatScope(entry.store, entry.paths, {
                // With the format 4 switch on, keep the legacy files until
                // the format 4 copy reads back.
                retainLegacy: entry.backend.allowsFormat4Promotion(),
                ...this.writer,
              });
          if (migration?.revisionGapRecovery)
            this.recordStorageDiagnostic(entry, {
              kind: 'legacy_chat_revision_gap_recovered',
              occurredAt: new Date().toISOString(),
              storageAuthority: 'v2',
              ...scope,
              journalBytes: 0,
              revisionGap: migration.revisionGapRecovery,
            });
          const indexes = await entry.backend.load();
          if (this.allowsStorageWrites()) {
            const visualStaging = new VisualStagingStoreImpl(
              join(entry.store.directory, 'visual-staging'),
              { now: (): number => this.visualNow() },
            );
            if (await this.hasVisualStagingDirectory(entry.store.directory)) {
              await admitChatStorageWriter(entry.store.directory, this.writer);
              await visualStaging.initialize(this.visualNow());
            }
            entry.visualStaging = visualStaging;
          }
          // Recovery is portable now, so it shares the static host-port graph.
          // A dynamic import from a CommonJS source host creates a second ESM
          // port instance under tsx; the packaged main already inlines it.
          const records = (await hasDelegationRecoveryRecords(scope))
            ? await loadDelegationRecoveryRecords(scope)
            : [];
          // Recovery changes only the parent chat of a retained record.
          const parents = new Set(
            records.map((record) => record.parent.chatId),
          );
          const chatIds = [
            ...indexes.live.tabs.map((tab) => tab.id),
            ...indexes.archive.archived.map((archive) => archive.tab.id),
          ].filter((chatId) => parents.has(chatId));
          if (chatIds.length > 0) {
            const state = await entry.backend.state({
              chatIds,
              fullTranscript: true,
              rawStreamCards: true,
            });
            const mutations = await loadDelegationRecoveryMutations(
              scope,
              state.tabsFile,
              state.archivesFile,
              { readMetadata: this.options.delegationReadMetadata },
              records,
            );
            if (mutations.length > 0) {
              const digest = createHash('sha256')
                .update(JSON.stringify(mutations))
                .digest('hex');
              await entry.backend.transact(() => mutations, {
                source: 'provider',
                chatIds,
                fullTranscript: true,
                mutationId: `delegation-recovery:${digest}`,
              });
            }
          }
          entry.lifecycle = 'ready';
          entry.backendResident = true;
          // Always promote writable scopes after any pending
          // version 2 transaction and the recovery above.
          await this.tryPromote(entry);
          await this.requestArtifactMaintenance(entry);
          this.scheduleJournalWork(entry);
        } catch (cause) {
          entry.visualStaging = undefined;
          entry.lifecycle = 'recovery_error';
          if (cause instanceof ChatStorageNewerFormatError) {
            try {
              await this.recordNewerFormat(entry, scope);
            } catch {
              // Refusal diagnostics must not replace the load failure.
            }
          }
          this.reportStorageFailure({
            kind: 'load',
            error: cause,
            newerFormat: cause instanceof ChatStorageNewerFormatError,
          });
          const error = new ChatStateRepositoryLoadError(
            `Unable to load chat scope ${scope.projectId}/${scope.worktreeId}: ${cause instanceof Error ? cause.message : String(cause)}`,
            { cause },
          );
          // Waiting on a live host settles on its own, and an operating-system
          // I/O failure (EIO, EBUSY, EMFILE, ...) or unavailable OS secure
          // storage for a sealed scope may clear; the next access retries
          // those. Integrity failures stay sticky until releaseScope.
          if (
            !transient &&
            !isOperatingSystemFailure(cause) &&
            !isChatScopeSecureStorageUnavailable(cause) &&
            !isChatScopeWriterUnavailable(cause)
          )
            entry.loadError = error;
          throw error;
        } finally {
          entry.loading = undefined;
        }
      })();
    }
    await entry.loading;
    this.startVisualStagingSweep();
  }

  private allowsStorageWrites(): boolean {
    return this.storageWritesAllowed;
  }

  private visualNow(): number {
    return this.options.now?.() ?? Date.now();
  }

  private startVisualStagingSweep(): void {
    if (
      this.visualStagingSweepStarted ||
      !this.accepting ||
      this.writer.writerPrincipal === 'daemon' ||
      !this.allowsStorageWrites()
    )
      return;
    this.visualStagingSweepStarted = true;
    this.visualStagingSweep.start();
  }
  /** Ordered post-commit publication. Observers and projections cannot roll
   * back durable state, so a failing listener never rejects an applied commit.
   */
  private publish(entry: ScopeEntry, commit: ChatStateCommit): Promise<void> {
    return this.orderedPublication(entry, commit, undefined);
  }

  /**
   * Reserve a commit's place in the publication order while its lease turn
   * still runs, so the order is the revision order by construction even
   * when commits become durable together (group commit). The commit is
   * published once `durable` resolves; a commit whose batch failed was never
   * made durable and is not published. Used for delta-journal scopes; a
   * version 2 scope publishes after its lease turn, as before.
   */
  private reservePublication(
    entry: ScopeEntry,
    commit: ChatStateCommit,
    durable: Promise<void> | undefined,
    diagnostic?: ChatStateStorageDiagnostic,
  ): Promise<void> {
    return this.orderedPublication(entry, commit, durable, diagnostic);
  }

  /**
   * Queues a commit's publication behind the scope's earlier ones. Its timing
   * starts here, so the wait for earlier publications (`queue_wait`) and for
   * its batch (`required_durability`) are attributed before observers run.
   * A queue wait names the commit publication ahead of it; a child search
   * notification ahead counts in the depth but is not a named operation.
   */
  private orderedPublication(
    entry: ScopeEntry,
    commit: ChatStateCommit,
    durable: Promise<void> | undefined,
    diagnostic?: ChatStateStorageDiagnostic,
  ): Promise<void> {
    let wait: ChatWaitOperation | undefined;
    try {
      wait = this.startCommitWait?.(commit);
      wait?.enterQueue(entry.pendingPublications, () => entry.publishingWait);
    } catch {
      // Diagnostics cannot change the publication they observe.
    }
    const publication = this.trackPublication(
      entry,
      entry.publishTail.then(async (): Promise<void> => {
        entry.publishingWait = wait;
        try {
          if (durable) {
            wait?.phase('required_durability');
            try {
              await durable;
            } catch {
              wait?.failPhase();
              wait?.finish('failed');
              return;
            }
          }
          try {
            if (diagnostic) this.recordStorageDiagnostic(entry, diagnostic);
            await this.onCommit?.(commit, wait);
            wait?.finish('completed');
          } catch {
            // Post-commit observers cannot reject a durable commit.
            wait?.finish('failed');
          }
        } finally {
          if (entry.publishingWait === wait) entry.publishingWait = undefined;
        }
      }),
    );
    entry.publishTail = publication;
    return publication;
  }

  /** Count both reserved and currently running publications as scope users. */
  private trackPublication(
    entry: ScopeEntry,
    publication: Promise<void>,
  ): Promise<void> {
    this.clearIdleUnloadTimer(entry);
    entry.pendingPublications += 1;
    void publication.then(
      (): void => this.finishPublication(entry),
      (): void => this.finishPublication(entry),
    );
    return publication;
  }

  private finishPublication(entry: ScopeEntry): void {
    entry.pendingPublications -= 1;
    if (entry.pendingPublications === 0) this.restartIdleUnloadTimer(entry);
  }
  private async canInitialize(entry: ScopeEntry): Promise<boolean> {
    // A fenced retirement found no storage: keep it that way until it ends.
    if (
      this.missingStorageHolds.has(entry.store.directory) &&
      (await this.storageMissingOnDisk(entry))
    )
      return false;
    const type = getWorkspaceType(entry.scope.projectId);
    if (
      this.writer.writerPrincipal !== 'daemon' &&
      type !== 'single-repo' &&
      type !== 'multi-repo'
    )
      return true;
    if (await anyPathExists([entry.store.manifestPath])) return true;
    // With no storage left, the durable archive closes admission through
    // disconnect, restart and failed row removal. An unselected directory a
    // wipe could not finish removing is not storage. Legacy data still is.
    if (
      this.options.isRetiringWorkEntry &&
      (await this.storageMissingOnDisk(entry)) &&
      (await this.options.isRetiringWorkEntry(entry.scope))
    )
      return false;
    if (await anyPathExists([entry.store.directory])) return true;
    const { projectId, worktreeId } = entry.scope;
    // A removal deletes the scope's storage before it removes the row, so a
    // read in between must not recreate the store. Legacy files are still
    // storage: the removal migrates them to delete their chats.
    if (
      (isWorkspaceTargetRemovalPending(projectId, worktreeId) ||
        isWorkspaceTargetRemovalPending(
          projectId,
          worktreeIdForStorageKey(projectId, worktreeId),
        )) &&
      !(await anyPathExists([
        entry.paths.tabs,
        entry.paths.archives,
        entry.paths.journal,
      ]))
    )
      return false;
    // A workflow assistant scope keeps no worktree list (CAN-6995): its
    // storage lives under the workflow assistant chat root, and its owner and
    // binding live in Electron main's sealed workflow chat registry, which the
    // daemon's workflow Library archive (core.chat.scope.workflowArchive)
    // trusts for the scopes it names; every other daemon chat path refuses it.
    if (projectId === PIPELINE_EDITOR_PROJECT_ID) return true;
    // A Bot keeps no worktree list: its scopes live in its app-managed folder,
    // which the Bot storage guard confines (CAN-9909 8a-H SC-1). Nor does a
    // cowork workspace: its Work Entries key as themselves (SC-2). Nor does a
    // code review scope: a live registry row admits it (SC-5a), and a retiring
    // or detached one never recreates its store: with no legacy files left to
    // migrate it reads as absent, so its retirement wipe applies.
    if (
      isBotProjectId(projectId) ||
      chatScopeWithoutWorktreeRows(projectId, worktreeId) !== null
    )
      return true;
    // Nor does a plan explore scope (CAN-9908 G7): the daemon never creates
    // its store, so a registered plan whose storage is gone reads as absent
    // and its wipe still applies.
    if (
      projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
      projectId === PLAN_EXPLORE_CHAT_PROJECT_ID
    )
      return anyPathExists([
        entry.paths.tabs,
        entry.paths.archives,
        entry.paths.journal,
      ]);
    // The cached row answers a present worktree without a full list capture:
    // the startup badge backfill loads every legacy scope (CAN-7148).
    const cached =
      worktreeRowFor(projectId, worktreeId) ??
      worktreeRowFor(projectId, worktreeIdForStorageKey(projectId, worktreeId));
    if (
      cached &&
      !isWorkspaceWorktreeRecentlyRemoved(
        projectId,
        cached.uuid,
        cached.createdAt,
      )
    )
      return true;
    const read = await readWorkspaceWorktreesDetailed(projectId, {
      persistRemovalCleanup: false,
    });
    if (
      read.worktrees.some(
        (row) =>
          row.uuid === worktreeId ||
          worktreeStorageKeyOfRow(row) === worktreeId,
      )
    )
      return true;
    if (read.authority === 'unreadable' || read.authority === 'partial')
      throw new Error('Unable to verify chat worktree scope');
    return false;
  }

  private assertWritable(
    entry: ScopeEntry,
    allowDuringScopeDeletion = false,
  ): void {
    noteReviewNamespaceEffect(entry.scope, 'mutation');
    if (
      !this.accepting ||
      entry.lifecycle === 'draining' ||
      entry.lifecycle === 'disposed'
    )
      throw new Error('Chat state repository is draining');
    if (entry.deleting && !allowDuringScopeDeletion)
      throw new Error('Chat scope is being deleted');
  }

  /**
   * Enforces write admission including durable Work Entry retirement markers
   * (`.retiring.json`) even while the live manifest still exists on disk.
   * Only fenced deletion/wipe transactions (`allowDuringScopeDeletion`) pass.
   */
  private async assertWritableAdmitted(
    entry: ScopeEntry,
    allowDuringScopeDeletion = false,
  ): Promise<void> {
    this.assertWritable(entry, allowDuringScopeDeletion);
    if (allowDuringScopeDeletion || !this.options.isRetiringWorkEntry) return;
    if (await this.options.isRetiringWorkEntry(entry.scope))
      throw new Error('Chat scope is being deleted');
  }

  /** After load(): a scope whose worktree row is gone stays read-only. */
  private assertPresent(entry: ScopeEntry): void {
    if (entry.absent) throw new Error('Chat scope is being deleted');
  }

  /** `startWait` times each commit from its publication reservation. */
  public setCommitListener(
    listener: ChatStateCommitListener,
    startWait?: ChatStateCommitWaitStarter,
  ): void {
    this.onCommit = listener;
    this.startCommitWait = startWait;
  }
  public async getState(
    scope: ChatScopeKey,
    selection: ChatReadSelection = {},
    options: { readonly initializeIfMissing?: boolean } = {},
  ): Promise<CanonicalChatState> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      // A read queued behind a deletion that completed (a restarted daemon's
      // wipe replay, CAN-9912 S27b) meets a disposed entry while the
      // repository still serves: its storage is gone, so it reads as a scope
      // that was never created. A repository drain still refuses it.
      const deleted = entry.lifecycle === 'disposed' && this.accepting;
      if (
        options.initializeIfMissing === false &&
        ((entry.lifecycle === 'unloaded' && !entry.loadError) || deleted)
      ) {
        if (this.botScopeNeedsGuard(scope, entry))
          await this.guardBotScope(scope, entry);
        if (await this.storageMissingOnDisk(entry))
          return new ChatStateV2Backend(entry.store, {
            ...this.writer,
            readOnlyEmpty: true,
          }).state(selection);
      }
      await this.load(scope, entry);
      return entry.backend.state(selection);
    });
  }
  /**
   * The committed state at or past `revision`, a commit another writer (the
   * daemon chat host) made to this scope's files. That writer owns the scope,
   * so this read takes no writer claim: it never loads the scope or opens
   * its journal writer (recovery may write, so it needs writer admission and
   * the cross-process writer lock the owner holds). A resident scope already
   * at the revision answers from its cache; otherwise its stale indexes are
   * dropped and the files are read through the read-only committed reader.
   * A state still behind `revision` rejects rather than answer stale rows.
   */
  public async getCommittedStateAt(
    scope: ChatScopeKey,
    revision: number,
    selection: ChatReadSelection = {},
  ): Promise<CanonicalChatState> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      if (this.botScopeNeedsGuard(scope, entry))
        await this.guardBotScope(scope, entry);
      if (entry.lifecycle === 'disposed' || entry.lifecycle === 'draining')
        throw scopeDrainingError();
      const resident =
        entry.lifecycle === 'ready' && !entry.absent
          ? entry.backend.loadedRevision()
          : undefined;
      if (resident !== undefined && resident >= revision)
        return entry.backend.state(selection);
      if (resident !== undefined) entry.backend.releaseJournal();
      const state = await entry.backend.committedState(selection);
      if ((state.tabsFile.revision ?? 0) < revision)
        throw new Error(
          `Chat state is behind committed revision ${String(revision)}.`,
        );
      return state;
    });
  }
  /** Whether the last load found no storage and no worktree row for the scope. */
  public isAbsentScope(scope: ChatScopeKey): boolean {
    return this.entry(scope, false).absent === true;
  }
  /**
   * Whether the scope has no selected storage and no legacy files. A storage
   * directory left without its manifest (a wipe interrupted after it removed
   * authority, or an initialization that never selected one) holds nothing
   * a load would read: the next initialization replaces it.
   */
  private async storageMissingOnDisk(entry: ScopeEntry): Promise<boolean> {
    const paths = [entry.paths.tabs, entry.paths.archives, entry.paths.journal];
    for (const path of [
      entry.store.manifestPath,
      ...paths.flatMap((name) => [
        name,
        name + '.bak',
        name + '.previous',
        name + '.interrupted',
      ]),
    ]) {
      try {
        await lstat(path);
        return false;
      } catch (error) {
        if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
      }
    }
    return true;
  }

  /** A deletion fence must not create chat storage for a row-only Work Entry. */
  public async scopeStorageMissing(scope: ChatScopeKey): Promise<boolean> {
    const entry = this.entry(scope);
    if (entry.lifecycle !== 'unloaded' || entry.loadError) return false;
    return this.storageMissingOnDisk(entry);
  }

  public async getRevision(scope: ChatScopeKey): Promise<number> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      return entry.backend.revision();
    });
  }

  /**
   * A deletion fence's revision. A scope without selected storage answers 0
   * and stays uninitialized until the returned release: an ordinary read in
   * between must not create storage the retirement then has to refuse.
   */
  public async holdFencedRevision(
    scope: ChatScopeKey,
  ): Promise<{ revision: number; release?: () => void }> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      if (await this.scopeStorageMissing(scope)) {
        const key = entry.store.directory;
        this.missingStorageHolds.set(
          key,
          (this.missingStorageHolds.get(key) ?? 0) + 1,
        );
        let released = false;
        return {
          revision: 0,
          release: (): void => {
            if (released) return;
            released = true;
            const remaining = (this.missingStorageHolds.get(key) ?? 1) - 1;
            if (remaining > 0) this.missingStorageHolds.set(key, remaining);
            else this.missingStorageHolds.delete(key);
          },
        };
      }
      await this.load(scope, entry);
      return { revision: await entry.backend.revision() };
    });
  }
  /**
   * Resolve generation-store policy from the authority selected by the
   * repository after its ordered recovery and promotion work has completed.
   */
  public async generationStoreReadiness(scope: ChatScopeKey): Promise<{
    formatVersion: 1 | 2 | 3 | 4;
    enableFormat4: boolean;
    /** Whether this format 3 scope may still promote: its attempt is due. */
    promotes: boolean;
  }> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      const wantsPromotion = async (): Promise<boolean> =>
        (await entry.store.format()) === 'v3' &&
        this.promotable(scope) &&
        entry.backend.wantsFormat4Promotion();
      // A scope loaded before promotion was allowed promotes here, on the
      // same path a load takes, instead of refusing its spawns until reload.
      if (await wantsPromotion()) await this.reconcileFormat(entry);
      const format = await entry.store.format();
      const formatVersion =
        format === 'v4' ? 4 : format === 'v3' ? 3 : format === 'v2' ? 2 : 1;
      return {
        formatVersion,
        enableFormat4: this.options.enableFormat4 === true,
        promotes: await wantsPromotion(),
      };
    });
  }
  public async assertExpectedRevision(
    scope: ChatScopeKey,
    expected: number | undefined,
  ): Promise<number> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.assertWritableAdmitted(entry);
      await this.load(scope, entry);
      this.assertPresent(entry);
      const actual = (await entry.backend.load()).live.revision;
      if (expected !== undefined && expected !== actual)
        throw new ChatStateRevisionConflictError(expected, actual);
      return actual;
    });
  }
  private async recovery(scope: ChatScopeKey): Promise<ChatRecoveryIndex> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      return (await entry.backend.load()).recovery;
    });
  }
  public async getReceipt(
    scope: ChatScopeKey,
    commandId: string,
  ): Promise<PersistedCommandReceipt | undefined> {
    return (await this.recovery(scope)).receipts.find(
      (receipt) => receipt.commandId === commandId,
    );
  }
  /** The scope's chat turn launch attempts (CAN-9909 8-C D2), as committed. */
  public async getTurnLaunchAttempts(scope: ChatScopeKey): Promise<unknown> {
    return (await this.recovery(scope)).turnLaunchAttempts;
  }
  public async getRemoteControlSendReceipt(
    scope: ChatScopeKey,
    userMessageId: string,
  ): Promise<PersistedCommandReceipt | undefined> {
    return (await this.recovery(scope)).receipts.find(
      (receipt) => receipt.portalSend?.userMessageId === userMessageId,
    );
  }
  public async hasMutation(
    scope: ChatScopeKey,
    mutationId: string,
  ): Promise<boolean> {
    return (await this.recovery(scope)).mutationIds.includes(mutationId);
  }
  public async hasRemovedTab(
    scope: ChatScopeKey,
    tabId: string,
  ): Promise<boolean> {
    return (await this.recovery(scope)).removedTabIds.includes(tabId);
  }
  public async hasRemovedMessage(
    scope: ChatScopeKey,
    messageId: string,
  ): Promise<boolean> {
    return (await this.recovery(scope)).removedMessageIds.includes(messageId);
  }

  public async transact(
    scope: ChatScopeKey,
    mutations: readonly ChatCoreMutation[],
    options: V2MutationOptions,
  ): Promise<ChatStateCommit> {
    return this.transactWith(scope, () => [...mutations], options);
  }

  public async stageVisual(
    scope: ChatScopeKey,
    target: VisualStagingTarget,
    document: StageVisualDocument,
  ): Promise<VisualStagingSidecar> {
    const entry = this.entry(scope);
    this.assertWritable(entry);
    return this.serialized(entry, async () => {
      await this.assertWritableAdmitted(entry);
      await this.load(scope, entry);
      this.assertPresent(entry);
      const staging = entry.visualStaging;
      if (!staging) throw new Error('Visual staging is not initialized');
      const indexes = await entry.backend.load();
      const chatExists =
        indexes.live.tabs.some((tab) => tab.id === target.chatId) ||
        indexes.archive.archived.some(
          (archive) => archive.tab.id === target.chatId,
        );
      if (!chatExists) throw new Error('Unknown chat');
      if (hasVisualOwner(indexes.recovery, target.chatId, document.visualId))
        throw new Error('Visual id is already owned by a transcript block');
      return withChatVisualStagingScopesMarker(
        () => staging.stage(target, document, this.visualNow()),
        getDataDir(),
      );
    });
  }

  public async transactWith(
    scope: ChatScopeKey,
    build: (
      current: CanonicalChatState,
      revision: number,
      context: ChatStateTransactionContext,
    ) => ChatCoreMutation[] | Promise<ChatCoreMutation[]>,
    options: ChatStateTransactionOptions,
  ): Promise<ChatStateCommit> {
    return this.transactInternal(scope, build, options);
  }

  /**
   * Check committed state and guard subsequent mutations in the same scope
   * admission turn. The caller releases the guard after its external effect.
   * No repository turn is held during that effect, which can commit state.
   */
  public acquireMutationGuard(
    scope: ChatScopeKey,
    guard: ChatMutationGuard,
  ): Promise<() => void> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.assertWritableAdmitted(entry);
      await this.load(scope, entry);
      this.assertPresent(entry);
      guard(await entry.backend.state(), []);
      (entry.mutationGuards ??= new Set()).add(guard);
      return (): void => {
        if (entry.mutationGuards?.delete(guard))
          this.restartIdleUnloadTimer(entry);
      };
    });
  }

  public async transactProviderEventWith(
    scope: ChatScopeKey,
    build: (
      current: CanonicalChatState,
      revision: number,
      context: ChatStateTransactionContext,
    ) => ChatCoreMutation[] | Promise<ChatCoreMutation[]>,
    options: ChatStateTransactionOptions,
    admission: { resolveToolKey: VisualToolIdentityResolver },
  ): Promise<ChatStateCommit> {
    return this.transactInternal(scope, build, options, admission);
  }

  private async transactInternal(
    scope: ChatScopeKey,
    build: (
      current: CanonicalChatState,
      revision: number,
      context: ChatStateTransactionContext,
    ) => ChatCoreMutation[] | Promise<ChatCoreMutation[]>,
    options: ChatStateTransactionOptions,
    visualAdmission?: { resolveToolKey: VisualToolIdentityResolver },
  ): Promise<ChatStateCommit> {
    const {
      onQueued,
      requireDurableState,
      trustedPrimaryRoleChange,
      allowPrimaryScopeDeletion,
      terminalPrompt,
      unsentRemoteInputId,
      ...mutationOptions
    } = options;
    const entry = this.entry(scope);
    this.assertWritable(entry, options.allowDuringScopeDeletion);
    const tracked: typeof build = async (current, revision, context) => {
      // CAN-9909 m2: run after this transaction's own approval marks.
      const afterMarks: (() => void)[] = [];
      const admit = async (
        built: ChatCoreMutation[],
      ): Promise<ChatCoreMutation[]> => {
        if (built.length > 0)
          for (const guard of entry.mutationGuards ?? []) guard(current, built);
        const mutations = preparePrimaryRoleMutations(
          current,
          built,
          trustedPrimaryRoleChange,
        );
        const containsRemoval = mutations.some(
          (mutation) =>
            mutation.type === 'tab.removed' ||
            mutation.type === 'archive.removed',
        );
        const wholeScopeDeletion =
          containsRemoval &&
          allowPrimaryScopeDeletion === true &&
          isWholeScopeRemoval(current, mutations) &&
          isTombstonedBotPrimaryScope(scope.projectId, scope.worktreeId);
        if (containsRemoval && !wholeScopeDeletion) {
          const protectedLive = current.tabsFile.tabs.find(
            (tab) =>
              mutationRemovesTab(mutations, tab.id) &&
              isPrimaryProtectedTab(scope, tab),
          );
          const protectedArchived = current.archivesFile.archived.find(
            (entry) =>
              mutationRemovesTab(mutations, entry.tab.id) &&
              isPrimaryProtectedTab(scope, entry.tab),
          );
          if (protectedLive || protectedArchived)
            throw new PrimaryChatProtectedError('delete');
        }
        // A replacement that turns a protected chat into a file tab removes
        // the chat as surely as a tab.removed does.
        if (
          mutations.some(
            (mutation) =>
              mutation.type === 'tab.created' &&
              mutation.tab.kind === 'file' &&
              current.tabsFile.tabs.some(
                (tab) =>
                  tab.id === mutation.tab.id &&
                  (tab.kind ?? 'chat') === 'chat' &&
                  isPrimaryProtectedTab(scope, tab),
              ),
          )
        )
          throw new PrimaryChatProtectedError('delete');
        if (
          mutations.some(
            (mutation) =>
              (mutation.type === 'tab.created' &&
                mutation.tab.autoArchive === true) ||
              (mutation.type === 'tab.metadata_patched' &&
                Object.prototype.hasOwnProperty.call(
                  mutation.patch,
                  'autoArchive',
                ) &&
                Reflect.get(mutation.patch, 'autoArchive') === true),
          )
        ) {
          for (const mutation of mutations) {
            if (
              mutation.type === 'tab.created' &&
              mutation.tab.autoArchive === true
            ) {
              const existing = current.tabsFile.tabs.find(
                (tab) => tab.id === mutation.tab.id,
              );
              if (existing?.autoArchive === true) continue;
              const protectedTarget = existing
                ? isPrimaryProtectedTab(scope, existing)
                : mutation.tab.role === 'primary' ||
                  isRegistryPrimaryChat(
                    scope.projectId,
                    scope.worktreeId,
                    mutation.tab.id,
                  );
              if (protectedTarget)
                throw new PrimaryChatProtectedError('auto_archive');
            }
            if (
              mutation.type === 'tab.metadata_patched' &&
              Object.prototype.hasOwnProperty.call(
                mutation.patch,
                'autoArchive',
              ) &&
              Reflect.get(mutation.patch, 'autoArchive') === true
            ) {
              const existing = current.tabsFile.tabs.find(
                (tab) => tab.id === mutation.tabId,
              );
              if (
                existing &&
                existing.autoArchive !== true &&
                isPrimaryProtectedTab(scope, existing)
              )
                throw new PrimaryChatProtectedError('auto_archive');
            }
          }
        }
        await bindNewChatTabs(
          scope,
          mutations.flatMap((mutation) => {
            if (mutation.type === 'tab.created') return [mutation.tab];
            if (mutation.type === 'archive.upserted')
              return [mutation.entry.tab];
            return [];
          }),
          (id) => stateHasChat(current, id),
        );
        noteApprovalStateChanges(scope, current, mutations);
        for (const effect of afterMarks.splice(0)) effect();
        // The remote-turn latch follows this commit's own writes (CAN-8335).
        return withRemoteTurnLatch(
          current,
          mutations,
          terminalPrompt,
          unsentRemoteInputId,
        );
      };
      const built = build(current, revision, {
        ...context,
        afterApprovalStateMarks: (effect) => {
          afterMarks.push(effect);
        },
      });
      return Array.isArray(built) ? admit(built) : built.then(admit);
    };
    const turn = async (): Promise<{
      commit: ChatStateCommit;
      durable?: Promise<void>;
      published?: Promise<void>;
      promotedVisuals?: PromotedVisual[];
      deletedChatIds: string[];
    }> => {
      await this.assertWritableAdmitted(
        entry,
        options.allowDuringScopeDeletion,
      );
      await this.load(scope, entry);
      this.assertPresent(entry);
      const indexes = await entry.backend.load();
      if (
        options.expectedRevision !== undefined &&
        options.expectedRevision !== indexes.live.revision &&
        !indexes.recovery.mutationIds.includes(options.mutationId ?? '')
      )
        throw new ChatStateRevisionConflictError(
          options.expectedRevision,
          indexes.live.revision,
        );
      const journaled = entry.backend.isDeltaJournal();
      const staging = entry.visualStaging;
      if (visualAdmission && !staging)
        throw new Error('Visual staging is not initialized');
      const providerAdmission: ProviderVisualAdmission | undefined =
        visualAdmission && staging
          ? {
              staging,
              resolveToolKey: visualAdmission.resolveToolKey,
              now: () => this.visualNow(),
            }
          : undefined;
      const { commit: result, durable } = await entry.backend.admit(
        tracked,
        {
          ...mutationOptions,
          mutationId:
            options.mutationId ?? this.options.createId?.() ?? randomUUID(),
        },
        providerAdmission,
      );
      if (result.applied) {
        const appendOnly = new Set(result.appendOnlyChatIds ?? []);
        for (const mutation of result.record.mutations) {
          if (
            !mutationCanDropArtifactReference(
              mutation,
              'chatId' in mutation && appendOnly.has(mutation.chatId),
            )
          )
            continue;
          if ('chatId' in mutation)
            entry.maintenanceDirtyChats.add(mutation.chatId);
          else if (mutation.type === 'tab.created')
            entry.maintenanceDirtyChats.add(mutation.tab.id);
          else if (mutation.type === 'tab.removed')
            entry.maintenanceDirtyChats.add(mutation.tabId);
          else if (mutation.type === 'archive.upserted')
            entry.maintenanceDirtyChats.add(mutation.entry.tab.id);
        }
        // Runtime/status commits only resume previously deferred destructive
        // work; they cannot make a clean chat's references obsolete. This also
        // avoids rediscovery after a bounded maintenance slot was evicted.
        await this.requestDirtyArtifactMaintenance(entry);
      }
      const commit: typeof result &
        ChatScopeKey &
        Pick<ChatStateCommit, 'initiatedChanges'> = {
        ...result,
        ...scope,
        ...(result.applied && options.initiated
          ? { initiatedChanges: [options.initiated] }
          : {}),
      };
      // Prepared-write proof is backend-internal, not a new broadcast field.
      delete commit.appendOnlyChatIds;
      const deletedChatIds = result.applied
        ? removedVisualChats(result.record.mutations, result.state)
        : [];
      if (!durable && !journaled)
        return {
          commit,
          deletedChatIds,
          ...(result.promotedVisuals
            ? { promotedVisuals: result.promotedVisuals }
            : {}),
        };
      return {
        commit,
        deletedChatIds,
        ...(result.promotedVisuals
          ? { promotedVisuals: result.promotedVisuals }
          : {}),
        ...(durable ? { durable } : {}),
        ...(commit.applied
          ? {
              published: this.reservePublication(
                entry,
                commit,
                durable,
                this.commitDiagnostic(scope, commit),
              ),
            }
          : {}),
      };
    };
    // A commit whose publish hooks must run at the exact write boundary is
    // written alone, after every commit admitted before it is durable.
    const admitted = this.leaseTurn(
      entry,
      !requireDurableState &&
        !options.beforePublish &&
        !options.preparePublish &&
        !options.onPublished,
      turn,
    );
    // Its turn of the lease is queued: a caller may now submit the commit
    // that follows it in the caller's own order.
    onQueued?.();
    const { commit, durable, published, promotedVisuals, deletedChatIds } =
      await admitted;
    this.scheduleJournalWork(entry);
    let publication = published;
    if (commit.applied && !durable && !publication) {
      this.recordStorageDiagnostic(entry, this.commitDiagnostic(scope, commit));
      publication = this.publish(entry, commit);
    }
    if (publication && (promotedVisuals?.length || deletedChatIds.length))
      this.scheduleVisualStagingCleanup(
        entry,
        publication,
        durable,
        promotedVisuals ?? [],
        deletedChatIds,
      );
    // Group commit: acknowledged only once the commit's batch is durable.
    if (durable) {
      await durable;
      // Activity-gated promotion retries are signalled only by durable
      // commits, not the optimistic admission above.
      this.scheduleJournalWork(entry);
    }
    if (publication) await publication;
    return commit;
  }

  private scheduleVisualStagingCleanup(
    entry: ScopeEntry,
    publication: Promise<void>,
    durable: Promise<void> | undefined,
    promotedVisuals: readonly PromotedVisual[],
    deletedChatIds: readonly string[],
  ): void {
    const cleanup = (): void => {
      void this.serialized(entry, () =>
        this.cleanupVisualStaging(entry, promotedVisuals, deletedChatIds),
      ).catch((error: unknown) =>
        this.recordVisualStagingFailure(entry, error),
      );
    };
    const publicationFailed = (error: unknown): void =>
      this.recordVisualStagingFailure(entry, error);
    if (durable) {
      void durable.then(
        () => void publication.then(cleanup, publicationFailed),
        () => undefined,
      );
      return;
    }
    void publication.then(cleanup, publicationFailed);
  }

  private async cleanupVisualStaging(
    entry: ScopeEntry,
    promotedVisuals: readonly PromotedVisual[],
    deletedChatIds: readonly string[],
  ): Promise<void> {
    if (
      entry.lifecycle !== 'ready' ||
      this.scopes.get(entry.store.directory) !== entry
    )
      return;
    const staging = entry.visualStaging;
    if (!staging) return;
    const removedVisuals = await Promise.allSettled(
      promotedVisuals.map((visual) => staging.remove(visual.visualId)),
    );
    removedVisuals.forEach((outcome) => {
      if (outcome.status === 'rejected')
        this.recordVisualStagingFailure(entry, outcome.reason);
    });
    const removedChats = await Promise.allSettled(
      deletedChatIds.map((chatId) => staging.removeChat(chatId)),
    );
    removedChats.forEach((outcome) => {
      if (outcome.status === 'rejected')
        this.recordVisualStagingFailure(entry, outcome.reason);
    });
  }

  private recordVisualStagingFailure(entry: ScopeEntry, error: unknown): void {
    this.recordStorageDiagnostic(entry, {
      kind: 'artifact_maintenance_failed',
      occurredAt: new Date().toISOString(),
      storageAuthority: 'v2',
      ...entry.scope,
      journalBytes: 0,
      maintenanceReason: isOperatingSystemFailure(error) ? 'io' : 'unknown',
    });
  }

  private commitDiagnostic(
    scope: ChatScopeKey,
    commit: ChatStateCommit,
  ): ChatStateStorageDiagnostic {
    return {
      kind: 'checkpoint_completed',
      occurredAt: commit.record.occurredAt,
      storageAuthority: 'v2',
      ...scope,
      journalBytes: 0,
      recordCount: 1,
    };
  }
  /**
   * A delta-journal scope this build reads but never writes: record the
   * refusal, and any unacknowledged journal tail replay excludes, as
   * content-free session diagnostics. Diagnostics never change the load.
   */
  private async recordNewerFormat(
    entry: ScopeEntry,
    scope: ChatScopeKey,
  ): Promise<void> {
    const occurredAt = new Date().toISOString();
    let summary: DeltaJournalSummary | undefined;
    try {
      summary = await summarizeDeltaJournal({
        directory: entry.store.directory,
        scopeId: entry.store.descriptor().scopeId,
      });
    } catch {
      // An unreadable journal is still a refused newer format.
    }
    this.sendFormat4Telemetry({
      event: 'newer_format_refused',
      trigger: entry.sweepLoading === true ? 'sweep' : 'load',
    });
    this.recordStorageDiagnostic(entry, {
      kind: 'delta_journal_newer_format',
      occurredAt,
      storageAuthority: 'v2',
      ...scope,
      journalBytes: summary?.journalBytes ?? 0,
      ...(summary ? { recordCount: summary.recordCount } : {}),
    });
    if (summary?.tornTail)
      this.recordStorageDiagnostic(entry, {
        kind: 'delta_journal_torn_tail_dropped',
        occurredAt,
        storageAuthority: 'v2',
        ...scope,
        journalBytes: summary.validEnd,
        recordBytes: summary.tornTail.bytes,
        recordCount: summary.recordCount,
        journalTailReason: summary.tornTail.reason,
      });
  }

  private recordStorageDiagnostic(
    entry: ScopeEntry,
    diagnostic: ChatStateStorageDiagnostic,
  ): void {
    const retained = this.diagnostics.get(entry.store.directory) ?? [];
    this.diagnostics.set(
      entry.store.directory,
      [...retained, diagnostic].slice(-64),
    );
    for (const listener of Array.from(this.diagnosticListeners)) {
      try {
        listener(diagnostic);
      } catch {
        /* Diagnostics must not change commit acknowledgement or load. */
      }
    }
  }

  public async page(
    scope: ChatScopeKey,
    chatId: string,
    before?: number,
    expectedRevision?: number,
    options: TranscriptViewRequest & Partial<ChatTranscriptPageRequest> = {},
  ): Promise<TranscriptPage> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      return entry.backend.page(chatId, before, expectedRevision, options);
    });
  }
  /**
   * A chat's state and the end of its transcript, read under one scope lease
   * so that no commit lands between the two: `fromState` derives what the
   * read needs from the state, then transcript pages are read back from the
   * end until `reachedStart` accepts a page, or to the transcript's start.
   * Both callbacks run under the lease and must not call the repository.
   */
  public async readTranscriptTail<T>(
    scope: ChatScopeKey,
    chatId: string,
    selection: ChatReadSelection,
    reader: {
      fromState: (state: CanonicalChatState) => T;
      reachedStart: (
        value: T,
        page: readonly PersistedChatMessage[],
      ) => boolean;
    },
  ): Promise<{ value: T; messages: PersistedChatMessage[] }> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      const value = reader.fromState(await entry.backend.state(selection));
      let messages: PersistedChatMessage[] = [];
      let before: number | undefined;
      let transcriptRevision: number | undefined;
      do {
        const page = await entry.backend.page(
          chatId,
          before,
          transcriptRevision,
        );
        messages = [...page.messages, ...messages];
        if (reader.reachedStart(value, page.messages)) break;
        before = page.before;
        transcriptRevision = page.transcriptRevision;
      } while (before !== undefined);
      return { value, messages };
    });
  }
  public async hasMessage(
    scope: ChatScopeKey,
    chatId: string,
    messageId: string,
  ): Promise<boolean> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      return entry.backend.hasMessage(chatId, messageId);
    });
  }

  public result(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['result']>
  ): ReturnType<DelegationRegistryOperations['result']> {
    return this.registryOperation(scope, (backend) => backend.result(...args));
  }

  public receipt(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['receipt']>
  ): ReturnType<DelegationRegistryOperations['receipt']> {
    return this.registryOperation(scope, (backend) => backend.receipt(...args));
  }

  public resultBySettlementKey(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['resultBySettlementKey']>
  ): ReturnType<DelegationRegistryOperations['resultBySettlementKey']> {
    return this.registryOperation(scope, (backend) =>
      backend.resultBySettlementKey(...args),
    );
  }

  public resultByGeneration(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['resultByGeneration']>
  ): ReturnType<DelegationRegistryOperations['resultByGeneration']> {
    return this.registryOperation(scope, (backend) =>
      backend.resultByGeneration(...args),
    );
  }

  public generation(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['generation']>
  ): ReturnType<DelegationRegistryOperations['generation']> {
    return this.registryOperation(scope, (backend) =>
      backend.generation(...args),
    );
  }

  public resultsPage(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['resultsPage']>
  ): ReturnType<DelegationRegistryOperations['resultsPage']> {
    return this.registryOperation(scope, (backend, context) =>
      backend.resultsPage(args[0], context),
    );
  }

  public generationsPage(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['generationsPage']>
  ): ReturnType<DelegationRegistryOperations['generationsPage']> {
    return this.registryOperation(scope, (backend, context) =>
      backend.generationsPage(args[0], context),
    );
  }

  public resultAnswerRange(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['resultAnswerRange']>
  ): ReturnType<DelegationRegistryOperations['resultAnswerRange']> {
    return this.registryOperation(scope, (backend) =>
      backend.resultAnswerRange(...args),
    );
  }

  public itemAdmission(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['itemAdmission']>
  ): ReturnType<DelegationRegistryOperations['itemAdmission']> {
    return this.registryOperation(scope, (backend) =>
      backend.itemAdmission(...args),
    );
  }

  public registerGeneration(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['registerGeneration']>
  ): ReturnType<DelegationRegistryOperations['registerGeneration']> {
    const target = TranscriptTargetSchema.parse({
      kind: 'delegation',
      chatId: args[0].chatId,
      delegationId: args[0].delegationId,
      runGeneration: args[0].runGeneration,
    });
    if (target.kind !== 'delegation')
      throw new Error('Only delegation targets have a registry');
    return this.withDelegation(scope, target.chatId, target.delegationId, () =>
      this.withChildStreamTarget(scope, target, () =>
        this.childSearchWrite(scope, target, async (noteBase) => {
          const entry = this.entry(scope);
          await this.assertWritableAdmitted(entry);
          await this.load(scope, entry);
          this.assertPresent(entry);
          await noteBase();
          await this.assertWritableAdmitted(entry);
          return entry.backend.registerGeneration(...args);
        }),
      ),
    );
  }

  public updateCardState(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['updateCardState']>
  ): ReturnType<DelegationRegistryOperations['updateCardState']> {
    const target = TranscriptTargetSchema.parse(args[0].target);
    if (target.kind !== 'delegation')
      throw new Error('Only delegation targets have a registry');
    // prepareCardStateUpdate accepts only CardStateDraft (no artifact refs)
    // and preserves the stored canonical answer, so status drafts cannot
    // drop a root. Settlements below retain their full-scan cleanup trigger.
    return this.withDelegation(scope, target.chatId, target.delegationId, () =>
      this.withChildStreamTarget(scope, target, () =>
        this.withCardStatePublication(scope, target, () =>
          this.entry(scope).backend.updateCardState(...args),
        ),
      ),
    );
  }

  public settleDelegationResult(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['settleDelegationResult']>
  ): ReturnType<DelegationRegistryOperations['settleDelegationResult']> {
    const target = TranscriptTargetSchema.parse(args[0].target);
    if (target.kind !== 'delegation')
      throw new Error('Only delegation targets have a registry');
    return this.withDelegation(scope, target.chatId, target.delegationId, () =>
      this.withChildStreamTarget(scope, target, () =>
        this.settleRegistryOperation(scope, args[0]),
      ),
    );
  }

  public async appendDelegationReceipt(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['appendDelegationReceipt']>
  ): Promise<
    Awaited<ReturnType<DelegationRegistryOperations['appendDelegationReceipt']>>
  > {
    const entry = this.entry(scope);
    const admitted = await this.serialized(entry, async () => {
      await this.assertWritableAdmitted(entry);
      // Replay must remain read-only even when no journal exists.
      await this.loadChildReadScope(scope, entry);
      this.assertPresent(entry);
      await this.assertWritableAdmitted(entry);
      const baseRevision = await entry.backend.revision();
      const result = await entry.backend.appendDelegationReceipt(...args);
      const advance = await this.reserveStreamAdvance(
        entry,
        scope,
        { chatId: args[0].chatId },
        baseRevision,
      );
      return { result, publication: advance?.publication };
    });
    await admitted.publication;
    return admitted.result;
  }

  private settleRegistryOperation(
    scope: ChatScopeKey,
    input: Parameters<
      DelegationRegistryOperations['settleDelegationResult']
    >[0],
  ): ReturnType<DelegationRegistryOperations['settleDelegationResult']> {
    const entry = this.entry(scope);
    return this.withCardStatePublication(scope, input.target, async () => {
      await this.assertWritableAdmitted(entry);
      if (await this.checkpointOnlyChildScope(entry)) {
        const replay =
          await entry.backend.readDelegationSettlementReplay(input);
        if (replay !== undefined) return replay;
      }
      // Only a genuinely new settlement takes the existing load/promotion path.
      await this.load(scope, entry);
      this.assertPresent(entry);
      await this.assertWritableAdmitted(entry);
      const revision = await entry.backend.revision();
      const result = await entry.backend.settleDelegationResult(input);
      if ((await entry.backend.revision()) !== revision) {
        entry.maintenanceDirtyChats.add(input.target.chatId);
        await this.requestDirtyArtifactMaintenance(entry);
      }
      return result;
    });
  }

  /** Reserve notification order under the scope lease; observers run only after durability. */
  private async withCardStatePublication<T>(
    scope: ChatScopeKey,
    target: TranscriptTarget,
    operation: () => Promise<T>,
  ): Promise<T> {
    const entry = this.entry(scope);
    const admitted = await this.serialized(entry, async () => {
      await this.assertWritableAdmitted(entry);
      await this.loadChildReadScope(scope, entry);
      this.assertPresent(entry);
      const baseRevision = await entry.backend.revision();
      const result = await operation();
      const advance =
        target.kind === 'delegation'
          ? await this.reserveStreamAdvance(entry, scope, target, baseRevision)
          : undefined;
      if (advance) this.scheduleJournalWork(entry);
      return {
        result,
        publication: advance?.publication,
        dirty: this.reserveChildSearchDirty(entry, scope, target),
      };
    });
    admitted.dirty.release();
    await admitted.publication;
    await admitted.dirty.publication;
    return admitted.result;
  }

  private async checkpointOnlyChildScope(entry: ScopeEntry): Promise<boolean> {
    return (
      this.options.enableFormat4 === true &&
      (await entry.store.format()) === 'v4' &&
      (await entry.store.journalFile()) === undefined
    );
  }

  private async loadChildReadScope(
    scope: ChatScopeKey,
    entry: ScopeEntry,
  ): Promise<void> {
    if (this.botScopeNeedsGuard(scope, entry))
      await this.guardBotScope(scope, entry);
    if (await this.checkpointOnlyChildScope(entry)) {
      this.assertWritable(entry);
      if (entry.loadError) throw entry.loadError;
      entry.backendResident = true;
      return;
    }
    await this.load(scope, entry);
  }

  private registryOperation<T>(
    scope: ChatScopeKey,
    operation: (
      backend: ChatStateV2Backend,
      context: DelegationRegistryCursorContext,
    ) => Promise<T>,
    writable = false,
  ): Promise<T> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      if (writable) await this.assertWritableAdmitted(entry);
      if (!writable) await this.loadChildReadScope(scope, entry);
      else await this.load(scope, entry);
      if (writable) await this.assertWritableAdmitted(entry);
      return operation(entry.backend, {
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        archive: { kind: 'live' },
        storageIdentity: createHash('sha256')
          .update(entry.store.directory)
          .digest('hex'),
      });
    });
  }

  private withDelegation<T>(
    scope: ChatScopeKey,
    chatId: string,
    delegationId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const entry = this.entry(scope);
    const key = canonicalJson([
      entry.store.directory,
      scope.projectId,
      scope.worktreeId,
      chatId,
      delegationId,
    ]);
    return this.withRegistryLock(this.delegationTails, key, operation, entry);
  }

  private async withRegistryLock<T>(
    tails: Map<string, Promise<void>>,
    key: string,
    operation: () => Promise<T>,
    entry: ScopeEntry,
  ): Promise<T> {
    const previous = tails.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => lock);
    tails.set(key, tail);
    this.clearIdleUnloadTimer(entry);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
      this.restartIdleUnloadTimer(entry);
    }
  }

  /**
   * Serialize a complete child-stream operation without holding a scope lease
   * while its callback runs. The callback can call other repository methods;
   * each takes and releases its own normal scope lease.
   */
  public async withChildStreamTarget<T>(
    scope: ChatScopeKey,
    target: TranscriptTarget,
    operation: () => Promise<T>,
  ): Promise<T> {
    const validated = TranscriptTargetSchema.parse(target);
    if (validated.kind !== 'delegation')
      throw new Error('Only delegation targets can be serialized');
    const entry = this.entry(scope);
    const key = canonicalJson([
      entry.store.directory,
      scope.projectId,
      scope.worktreeId,
      validated,
    ]);
    return this.withRegistryLock(this.childTargetTails, key, operation, entry);
  }

  /** Register a complete target once, or return its current descriptor. */
  public async openChildStream(
    scope: ChatScopeKey,
    target: TranscriptTarget,
  ): Promise<TranscriptStreamDescriptor> {
    const validated = TranscriptTargetSchema.parse(target);
    if (validated.kind !== 'delegation')
      throw new Error('Only delegation targets can be opened');
    return this.withChildStreamTarget(scope, validated, async () => {
      const entry = this.entry(scope);
      return this.childSearchWrite(scope, validated, async (noteBase) => {
        await this.assertWritableAdmitted(entry);
        if (await this.checkpointOnlyChildScope(entry)) {
          const existing = await entry.backend.childStreamDescriptor(validated);
          if (existing !== undefined) return existing;
        }
        await this.load(scope, entry);
        this.assertPresent(entry);
        await noteBase();
        await this.assertWritableAdmitted(entry);
        const current = await entry.backend.childStreamDescriptor(validated);
        if (current !== undefined) return current;
        await this.assertWritableAdmitted(entry);
        await entry.backend.registerTranscriptStream(validated);
        const registered = await entry.backend.childStreamDescriptor(validated);
        if (registered === undefined)
          throw new Error(
            'Child stream registration did not produce a descriptor',
          );
        return registered;
      });
    });
  }

  /**
   * One bounded stored compatibility page, under the normal read lease.
   * encodedBudget covers UTF-8 JSON.stringify(items), including its `[]`:
   * the service subtracts (bytes(envelope with items: []) - 2) from 4 MiB.
   */
  public async childStreamCompatibilityPage(
    scope: ChatScopeKey,
    request: ChildStreamCompatibilityPageRequest,
  ): Promise<ChildStreamCompatibilityPageReply> {
    const target = TranscriptTargetSchema.safeParse(request?.target);
    if (
      !target.success ||
      target.data.kind !== 'delegation' ||
      !Number.isSafeInteger(request.streamRevision) ||
      request.streamRevision < 0 ||
      !Number.isSafeInteger(request.limit) ||
      request.limit < 1 ||
      request.limit > DELEGATION_COMPATIBILITY_PAGE_LIMITS.maxRows ||
      !Number.isSafeInteger(request.encodedBudget) ||
      request.encodedBudget < 0 ||
      request.encodedBudget >
        DELEGATION_COMPATIBILITY_PAGE_LIMITS.encodedBytes ||
      (request.beforeSequence !== undefined &&
        (!Number.isSafeInteger(request.beforeSequence) ||
          request.beforeSequence < 1))
    )
      return {
        ok: false,
        code: 'invalid_request',
        reason: 'Invalid compatibility page request',
      };
    try {
      const entry = this.entry(scope);
      return await this.serialized(entry, async () => {
        await this.loadChildReadScope(scope, entry);
        return entry.backend.childStreamCompatibilityPage(request);
      });
    } catch (error) {
      return {
        ok: false,
        code: 'failed',
        reason:
          error instanceof Error
            ? error.message
            : 'Compatibility page read failed',
      };
    }
  }

  /** A point read of the stored parent row, never the descriptor overlay. */
  public async readStoredParentMessage(
    scope: ChatScopeKey,
    chatId: string,
    messageId: string,
  ): Promise<PersistedChatMessage | undefined> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.loadChildReadScope(scope, entry);
      return entry.backend.readStoredParentMessage(chatId, messageId);
    });
  }

  /**
   * One committed row of a live chat, only from a scope that is already
   * loaded (PM 262). It never creates or loads a scope entry, so it never
   * enters migration, the Bot storage guard, visual staging, recovery or
   * promotion, and it writes nothing. `cold` when the scope is not loaded or
   * is draining, `uncommitted` for a row written but not committed yet; the
   * caller answers unavailable for both.
   * Archived chats and torn locators read as no row.
   */
  public async readLiveCommittedMessage(
    scope: ChatScopeKey,
    chatId: string,
    messageId: string,
  ): Promise<
    | { readonly kind: 'cold' }
    | { readonly kind: 'uncommitted' }
    | { readonly kind: 'read'; readonly message?: PersistedChatMessage }
  > {
    const directory = ChatStorageV2.fromLegacyPaths(this.resolve(scope), {
      maxManifestVersion: 4,
    }).directory;
    const entry = this.scopes.get(directory);
    const servable = (candidate: ScopeEntry | undefined): boolean =>
      candidate !== undefined &&
      this.accepting &&
      candidate.deleting === 0 &&
      candidate.lifecycle === 'ready';
    if (!entry || !servable(entry)) return { kind: 'cold' };
    return this.serialized(entry, async () => {
      if (!servable(entry)) return { kind: 'cold' };
      return entry.backend.readLiveCommittedMessage(chatId, messageId);
    });
  }

  /** Whether a delegate generation has a registered stream (CAN-9561). */
  public async hasRegisteredChildStream(
    scope: ChatScopeKey,
    target: TranscriptTarget,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      // A caller cancelled while it queued never loads the scope.
      signal?.throwIfAborted();
      await this.load(scope, entry);
      signal?.throwIfAborted();
      return entry.backend.hasRegisteredChildStream(target);
    });
  }

  /** Return the journal-projected descriptor, or the checkpointed descriptor. */
  public async getChildStreamState(
    scope: ChatScopeKey,
    target: TranscriptTarget,
  ): Promise<TranscriptStreamDescriptor | undefined> {
    const validated = TranscriptTargetSchema.parse(target);
    if (validated.kind !== 'delegation')
      throw new Error('Only delegation targets have stream state');
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.loadChildReadScope(scope, entry);
      return entry.backend.childStreamDescriptor(validated);
    });
  }

  /** Deterministically identify and durably commit the supplied child rows. */
  public async commitChildStream(
    scope: ChatScopeKey,
    target: TranscriptTarget,
    mutationKey: string,
    rows: readonly DelegationChildRow[],
  ): Promise<{
    applied: boolean;
    revision: number;
    descriptor: TranscriptStreamDescriptor;
  }> {
    const committed = await this.commitChildRows(
      scope,
      target,
      mutationKey,
      () => Promise.resolve(rows),
      true,
    );
    if (!committed.committed) throw new Error('Child rows were not committed');
    return {
      applied: committed.applied,
      revision: committed.revision,
      descriptor: committed.descriptor,
    };
  }

  /**
   * Prepares and commits a child write in one admission turn of the scope
   * lease: the stream's descriptor and stored rows are read, and the rows to
   * commit chosen, in the turn that commits them. Separate reads each waited
   * a pass of the scope's queue, which concurrent delegates keep long.
   */
  public commitPreparedChildStream(
    scope: ChatScopeKey,
    target: TranscriptTarget,
    mutationKey: string,
    prepare: ChildStreamWritePreparation,
  ): Promise<PreparedChildStreamCommit> {
    return this.commitChildRows(scope, target, mutationKey, prepare, false);
  }

  private async commitChildRows(
    scope: ChatScopeKey,
    target: TranscriptTarget,
    mutationKey: string,
    prepare: ChildStreamWritePreparation,
    commitWhenEmpty: boolean,
  ): Promise<PreparedChildStreamCommit> {
    const validated = TranscriptTargetSchema.parse(target);
    if (validated.kind !== 'delegation')
      throw new Error('Only delegation targets accept child rows');
    const mutationId = createHash('sha256')
      .update(canonicalJson({ target: validated, mutationKey }))
      .digest('hex');
    const entry = this.entry(scope);
    return this.childSearchWrite(
      scope,
      validated,
      async (noteBase, noteDurable): Promise<PreparedChildStreamCommit> => {
        await this.assertWritableAdmitted(entry);
        // Preparation reads as a reader does, so a write that commits
        // nothing, such as a replay, leaves a checkpoint-only scope as it is.
        await this.loadChildReadScope(scope, entry);
        const prepared = await entry.backend.childStreamDescriptor(validated);
        const rows = await prepare(prepared, (messageId) =>
          entry.backend.childStreamMessage(
            validated,
            messageId,
            normalizedChildPin(prepared, prepared?.streamRevision ?? 0),
          ),
        );
        if (rows.length === 0 && !commitWhenEmpty)
          return { committed: false, prepared };
        await this.assertWritableAdmitted(entry);
        await this.load(scope, entry);
        this.assertPresent(entry);
        await noteBase();
        await this.assertWritableAdmitted(entry);
        await entry.backend.childStreamDescriptor(validated);
        await this.assertWritableAdmitted(entry);
        const { durable, ...result } = await entry.backend.admitChildStream(
          validated,
          mutationId,
          rows,
          undefined,
          mutationKey,
        );
        noteDurable(durable);
        // Existing child rows may be revised (including their body references).
        // Brand-new rows only add roots; unknown/revised rows are conservative.
        if (result.applied && rows.some((row) => row.itemRevision > 0)) {
          entry.maintenanceDirtyChats.add(validated.chatId);
          await this.requestDirtyArtifactMaintenance(entry);
        }
        const descriptor = await entry.backend.childStreamDescriptor(validated);
        if (descriptor === undefined)
          throw new Error('Child stream disappeared after commit');
        return { committed: true, prepared, ...result, descriptor };
      },
      'admission',
    );
  }

  public listChildSearchDocuments(
    scope: ChatScopeKey,
    chatId: string,
    signal?: AbortSignal,
  ): Promise<ChildSearchDocumentIdentity[]> {
    const entry = this.entry(scope, false);
    return this.serialized(entry, async () => {
      signal?.throwIfAborted();
      await this.loadChildReadScope(scope, entry);
      return entry.backend.listChildSearchDocuments(chatId, signal);
    });
  }

  public readChildSearchDocument(
    scope: ChatScopeKey,
    identity: ChildSearchDocumentIdentity,
    signal?: AbortSignal,
  ): Promise<{ body: string; fingerprint: string }> {
    const entry = this.entry(scope, false);
    return this.serialized(entry, async () => {
      signal?.throwIfAborted();
      await this.loadChildReadScope(scope, entry);
      return entry.backend.readChildSearchDocument(identity, signal);
    });
  }

  /** Close the validation/publication race with canonical admissions/deletion. */
  public commitChildSearchDocuments(
    scope: ChatScopeKey,
    chatId: string,
    identities: readonly ChildSearchDocumentIdentity[],
    publish: () => Promise<void>,
    isCurrent: () => boolean,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const entry = this.entry(scope, false);
    return this.serialized(entry, async () => {
      signal?.throwIfAborted();
      if (!isCurrent() || entry.deleting || entry.lifecycle === 'disposed')
        return false;
      await this.loadChildReadScope(scope, entry);
      const current = await entry.backend.listChildSearchDocuments(
        chatId,
        signal,
      );
      if (
        !isCurrent() ||
        JSON.stringify(current.map((child) => child.fingerprint)) !==
          JSON.stringify(identities.map((child) => child.fingerprint))
      )
        return false;
      await publish();
      return true;
    });
  }

  /** Point-read a complete logical row only when its stream revision is current. */
  public async getChildStreamMessage(
    scope: ChatScopeKey,
    target: TranscriptTarget,
    messageId: string,
    streamRevision: number,
  ): Promise<DelegationChildRow | undefined> {
    const validated = TranscriptTargetSchema.parse(target);
    if (validated.kind !== 'delegation')
      throw new Error('Only delegation targets have child messages');
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.loadChildReadScope(scope, entry);
      const revision = normalizedChildPin(
        await entry.backend.childStreamDescriptor(validated),
        streamRevision,
      );
      return entry.backend.childStreamMessage(validated, messageId, revision);
    });
  }

  /** Read one pinned cursor page through the existing phase-08 child reader. */
  public async getChildStreamPage(
    scope: ChatScopeKey,
    target: TranscriptTarget,
    streamRevision: number,
    cursor?: string,
    limit = 100,
  ): Promise<ChildStreamRowsPage> {
    const validated = TranscriptTargetSchema.parse(target);
    if (validated.kind !== 'delegation')
      throw new Error('Only delegation targets have child pages');
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.loadChildReadScope(scope, entry);
      const revision = normalizedChildPin(
        await entry.backend.childStreamDescriptor(validated),
        streamRevision,
      );
      return entry.backend.childStreamPage(
        scope,
        validated,
        revision,
        cursor,
        limit,
      );
    });
  }

  /** Read a pinned byte range from an inline or referenced child field. */
  public async readChildStreamContent(
    scope: ChatScopeKey,
    target: TranscriptTarget,
    streamRevision: number,
    messageId: string,
    blockOrdinal: number,
    field: TranscriptContentField,
    offset: number,
    limit: number,
    signal?: AbortSignal,
  ): Promise<ChildStreamContentRange> {
    const validated = TranscriptTargetSchema.parse(target);
    if (validated.kind !== 'delegation')
      throw new Error('Only delegation targets have child content');
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.loadChildReadScope(scope, entry);
      const revision = normalizedChildPin(
        await entry.backend.childStreamDescriptor(validated),
        streamRevision,
      );
      return entry.backend.childStreamContentRange(
        validated,
        revision,
        messageId,
        blockOrdinal,
        field,
        offset,
        limit,
        signal,
      );
    });
  }
  public async locateMessage(
    scope: ChatScopeKey,
    chatId: string,
    messageId: string,
  ): Promise<'missing' | 'active' | { committed: true; last: boolean }> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      const transcript = entry.backend.storage.transcripts;
      const active = await transcript.activeMessages(chatId);
      const lastCommittedMessageId =
        await transcript.lastCommittedMessageId(chatId);

      return transcript.withCommittedMessageStates(
        chatId,
        async (
          reader,
        ): Promise<
          'missing' | 'active' | { committed: true; last: boolean }
        > => {
          const isCommitted = await reader.hasCommittedMessage(messageId);
          const isActive = active.some((message) => message.id === messageId);
          if (!isCommitted) return isActive ? 'active' : 'missing';

          if (lastCommittedMessageId !== messageId)
            return { committed: true, last: false };

          // Active rows follow committed history, so the prompt is last
          // unless an active row is more than a committed echo.
          for (const message of active)
            if (!(await reader.hasCommittedMessage(message.id)))
              return { committed: true, last: false };
          return { committed: true, last: true };
        },
      );
    });
  }
  /**
   * See {@link ChatStateV2Backend.appendDelegationItems}. Only the check that
   * the chat still exists takes the scope lease; the log writes and syncs run
   * after it, so they never hold chat commits back.
   */
  public async appendDelegationItems(
    scope: ChatScopeKey,
    chatId: string,
    runs: readonly DelegationRunItems[],
  ): Promise<boolean> {
    const entry = this.entry(scope);
    const listed = await this.serialized(entry, async () => {
      await this.assertWritableAdmitted(entry);
      await this.load(scope, entry);
      this.assertPresent(entry);
      const exists = await entry.backend.listsDelegationChat(chatId);
      if (exists) {
        this.clearIdleUnloadTimer(entry);
        entry.outOfLeaseReservations += 1;
      }
      return exists;
    });
    if (!listed) return false;
    try {
      await entry.backend.appendDelegationLog(chatId, runs);
      for (const run of runs)
        await this.notifyChildSearchDirty(scope, {
          kind: 'delegation',
          chatId,
          delegationId: run.run.delegationId,
          runGeneration: run.run.runGeneration,
        });
      return true;
    } finally {
      entry.outOfLeaseReservations -= 1;
      this.restartIdleUnloadTimer(entry);
    }
  }
  public async readDelegationItems(
    scope: ChatScopeKey,
    chatId: string,
    run: DelegationRun,
  ): Promise<AgentDelegationTranscriptItem[]> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      return entry.backend.readDelegationItems(chatId, run);
    });
  }
  public async toolOutput(
    scope: ChatScopeKey,
    chatId: string,
    messageId: string,
    toolUseId: string,
    reference: PersistedToolOutputReference,
    offset: number,
    length: number,
    signal?: AbortSignal,
    request?: ChatToolOutputRequest,
  ): Promise<ChatToolOutputResponse> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      return entry.backend.toolOutput(
        chatId,
        messageId,
        toolUseId,
        reference,
        offset,
        length,
        signal,
        request,
      );
    });
  }

  public async content(
    request: ChatTranscriptContentRequest,
    signal?: AbortSignal,
  ): Promise<ChatToolOutputResponse> {
    const scope: ChatScopeKey = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
    };
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      return entry.backend.content(request, signal);
    });
  }

  public async blocks(
    request: ChatTranscriptBlocksRequest,
    signal?: AbortSignal,
  ): Promise<ChatTranscriptBlocksPage> {
    const scope: ChatScopeKey = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
    };
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      return entry.backend.blocks(request, signal);
    });
  }

  public async search(
    request: ChatTranscriptSearchRequest,
    signal?: AbortSignal,
  ): Promise<ChatTranscriptSearchResult> {
    const scope: ChatScopeKey = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
    };
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      // A search cancelled while it queued never loads the scope.
      signal?.throwIfAborted();
      await this.load(scope, entry);
      signal?.throwIfAborted();
      return entry.backend.search(request, signal);
    });
  }

  public async visualReference(
    scope: ChatScopeKey,
    chatId: string,
    match:
      | { readonly messageId: string; readonly toolUseId: string }
      | { readonly visualId: string },
  ): Promise<
    | {
        messageId: string;
        toolUseId: string;
        reference: PersistedVisualReference;
      }
    | undefined
  > {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      return entry.backend.visualReference(chatId, match);
    });
  }

  public async visual(
    scope: ChatScopeKey,
    chatId: string,
    messageId: string,
    toolUseId: string,
    reference: PersistedVisualReference,
    offset: number,
    limit: number,
    signal?: AbortSignal,
  ): Promise<ChatVisualReadResponse> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      return entry.backend.visual(
        chatId,
        messageId,
        toolUseId,
        reference,
        offset,
        limit,
        signal,
      );
    });
  }
  /** The scope lease ends after the immutable handles are registered. Search
   * builds preview text outside it; deletion cancels handles without awaiting
   * a consumer callback that may itself be awaiting deletion.
   */
  public async consumeTranscriptPreview<T>(
    scope: ChatScopeKey,
    chatId: string,
    consume: (
      messages: AsyncIterable<PersistedChatMessage>,
      descriptor: TranscriptDescriptor,
      read: TranscriptPreviewRead,
    ) => Promise<T>,
    isCurrent?: () => boolean,
    options: TranscriptPreviewOptions = {},
    consumePinned?: (preview: CapturedTranscriptPreview) => Promise<T>,
  ): Promise<T> {
    const assertCurrent = (): void => {
      if (isCurrent && !isCurrent())
        throw new Error('Transcript preview was superseded');
    };
    assertCurrent();
    const entry = this.entry(scope, false);
    const captured = await this.serialized(entry, async () => {
      assertCurrent();
      if (
        !this.accepting ||
        entry.deleting ||
        entry.lifecycle === 'draining' ||
        entry.lifecycle === 'disposed'
      )
        throw scopeDrainingError();
      if (consumePinned && entry.lifecycle !== 'ready')
        throw new Error('Chat learning defers cold transcript stores');
      if (!consumePinned) await this.load(scope, entry);
      assertCurrent();
      const preview = consumePinned
        ? await entry.backend.captureCommittedTranscriptPreview(chatId)
        : await entry.backend.captureTranscriptPreview(chatId);
      // Registration owns close retries even when cancellation arrives while
      // capture is awaiting the filesystem. A failed first close must remain
      // visible to drain/deletion rather than orphaning open handles.
      entry.previewReaders.add(preview);
      if (
        !this.accepting ||
        entry.deleting ||
        entry.lifecycle !== 'ready' ||
        (isCurrent && !isCurrent())
      ) {
        try {
          await preview.close();
        } catch (error) {
          this.recordPreviewCloseFailure(entry);
          throw error;
        }
        entry.previewReaders.delete(preview);
        throw scopeDrainingError();
      }
      return preview;
    });
    let projected:
      | { success: true; value: T }
      | { success: false; error: unknown };
    try {
      assertCurrent();
      const descriptor = captured.descriptor;
      const committedIncluded =
        options.reuseCommittedPrefix?.(descriptor) !== true;
      const value = consumePinned
        ? await consumePinned(captured)
        : await consume(
            committedIncluded ? captured.messages() : captured.activeMessages(),
            descriptor,
            {
              committedIncluded,
              ...(captured.journalProjected ? { journalProjected: true } : {}),
            },
          );
      captured.assertComplete();
      assertCurrent();
      projected = { success: true, value };
    } catch (error) {
      projected = { success: false, error };
    }
    try {
      await captured.close();
    } catch (error) {
      this.recordPreviewCloseFailure(entry);
      throw errorFromUnknown(error);
    }
    entry.previewReaders.delete(captured);
    if (!projected.success) throw errorFromUnknown(projected.error);
    return projected.value;
  }

  /**
   * The rows a chat's in-progress turn changed since transcript revision
   * `since`, read from the delta journal in memory (chat search's
   * incremental projection). Undefined when only a full read can answer.
   */
  public async activeTurnDelta(
    scope: ChatScopeKey,
    chatId: string,
    since: number,
  ): Promise<
    { descriptor: TranscriptDescriptor; delta: ActiveTurnDelta } | undefined
  > {
    const entry = this.entry(scope, false);
    return this.serialized(entry, async () => {
      if (!this.accepting || entry.deleting || entry.lifecycle !== 'ready')
        return undefined;
      return entry.backend.activeTurnDelta(chatId, since);
    });
  }

  public async consumeTranscript<T>(
    scope: ChatScopeKey,
    chatId: string,
    fullOutputs: boolean,
    consume: (messages: AsyncIterable<PersistedChatMessage>) => Promise<T>,
    options?: TranscriptConsumeOptions,
  ): Promise<T> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      return entry.backend.consumeTranscript<T>(
        chatId,
        fullOutputs,
        consume,
        options,
      );
    });
  }

  /**
   * The desktop publishes the container only after this guarded payload is
   * durable. The payload is stored under `destinationScopeId`, the ID the
   * desktop reads the container by: the source scope's own, unless a resumed
   * worktree archive keeps a historical (pre-UUID) container ID.
   */
  public async captureArchivedScope(
    scope: ChatScopeKey,
    workspaceRoot: string,
    append: boolean,
    missing: boolean,
    guard: ArchiveCaptureGuard,
    destinationScopeId: string = scope.worktreeId,
  ): Promise<Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'>> {
    const store = this.stagedStorage(workspaceRoot, destinationScopeId);
    if (((await store.authority()) === 'v2') !== append)
      throw new Error('The archived capture changed before publication');
    guard.check();
    let appendPublished = false;
    let appendDurable = false;
    const captureGuard: ArchiveCaptureGuard = {
      check: guard.check,
      beforePublish: guard.beforePublish,
      checkCount: (count) => guard.checkCount(count),
      onPublished: () => {
        appendPublished = true;
        guard.onPublished?.();
      },
      onJournalDurable: () => {
        appendDurable = true;
        guard.onJournalDurable?.();
      },
    };
    let saved:
      | Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'>
      | undefined;
    try {
      if (missing) {
        const verifyEmpty = async (): Promise<void> => {
          if (!(await this.scopeStorageMissing(scope)))
            throw new Error('The live chat scope changed');
          captureGuard.check();
        };
        await verifyEmpty();
        if (append) {
          // Self-copy validates the published transcript closure without replacing it.
          await store.copyTo(store);
        } else {
          try {
            await store.migrate(
              () =>
                Promise.resolve({
                  ...emptyChatMigrationSource(),
                  assertUnchanged: verifyEmpty,
                  beforePublish: captureGuard.beforePublish,
                }),
              undefined,
              this.writer,
            );
          } finally {
            await releaseChatScopeWriterLock(store.directory);
          }
        }
      } else {
        await this.captureScope(
          scope,
          store,
          true,
          (source, destination) =>
            source.copyTo(
              destination,
              undefined,
              undefined,
              captureGuard.beforePublish,
              captureGuard.check,
              { omitSettledQueuedSends: true },
            ),
          append,
          captureGuard,
        );
      }
      saved = await this.readStagedScope(workspaceRoot, destinationScopeId);
    } catch (error) {
      if (append && appendPublished) {
        let counts:
          | { readonly chatCount: number; readonly archivedChatCount: number }
          | undefined;
        if (appendDurable) {
          try {
            counts = await new ChatStateV2Backend(
              store,
              this.writer,
            ).committedManifestCounts();
          } catch {
            // Best-effort projected count lookup; durable=true still holds.
          }
        }
        throw new ChatArchiveAppendPublishedError(error, counts, appendDurable);
      }
      throw error;
    }
    if (!saved) throw new Error('The chat capture is missing');
    captureGuard.checkCount(
      saved.tabsFile.tabs.length + saved.archivesFile.archived.length,
    );
    return saved;
  }

  public async captureScope(
    scope: ChatScopeKey,
    destination: ChatStorageV2,
    allowDuringScopeDeletion = false,
    captureExecutor: (
      source: ChatStorageV2,
      destination: ChatStorageV2,
    ) => Promise<void> = (source, target) => source.copyTo(target),
    appendToPublishedCapture = false,
    guard?: ArchiveCaptureGuard,
  ): Promise<void> {
    // Capture never re-admits a deleted scope: a retry must observe disposal.
    const entry = this.entry(scope, false);
    return this.serialized(entry, async () => {
      // A committed capture may be the only surviving payload after deletion
      // removed its live scope. A retry must not replace it with an empty one.
      const captured = (await destination.authority()) === 'v2';
      // CAN-9637: once the caller's archive manifest is committed, cleanup
      // may have wiped the live chats, so the capture is append-only. Load it
      // first: that rolls forward an earlier append a crash interrupted.
      const capture =
        captured && appendToPublishedCapture
          ? new ChatStateV2Backend(destination, this.writer)
          : undefined;
      try {
        if (capture) await capture.load();
        if (captured && entry.lifecycle === 'disposed') {
          await captureExecutor(destination, destination);
          return;
        }
        await this.assertWritableAdmitted(entry, allowDuringScopeDeletion);
        await this.load(scope, entry, true);
        await entry.backend.flush();
        const current = await entry.backend.load();
        if (
          captured &&
          !current.live.tabs.length &&
          !current.archive.archived.length
        ) {
          if (guard && hasUnsettledArchiveRuntime(current)) {
            throw new Error('Chat capture requires all active turns to settle');
          }
          await captureExecutor(destination, destination);
          return;
        }
        if (capture) {
          await appendToCapture(
            capture,
            entry.store,
            entry.backend,
            current,
            guard,
          );
          // Validate the capture's closure, as a reused capture is validated.
          await captureExecutor(destination, destination);
          return;
        }
        await captureExecutor(entry.store, destination);
      } finally {
        // The capture is a private copy only this flow writes: its writer
        // lock must not outlive it (CAN-6995).
        if (capture) {
          capture.releaseJournal();
          await releaseChatScopeWriterLock(destination.directory);
        }
      }
    });
  }

  /**
   * A staged directory's chat storage (CAN-9176 S15): a host-owned staging
   * root the caller confined, holding one scope under `scopeId`. Hosts that
   * never open the chat store themselves (the core daemon) reach it here.
   */
  private stagedStorage(workspaceRoot: string, scopeId: string): ChatStorageV2 {
    return new ChatStorageV2(workspaceRoot, scopeId);
  }

  /** Captures `scope` into a staged directory; returns the captured ids. */
  public async captureScopeToStaging(
    scope: ChatScopeKey,
    workspaceRoot: string,
    scopeId: string,
    allowDuringScopeDeletion = false,
  ): Promise<Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'>> {
    const destination = this.stagedStorage(workspaceRoot, scopeId);
    await this.captureScope(scope, destination, allowDuringScopeDeletion);
    return new ChatStateV2Backend(destination, this.writer).state();
  }

  /** A staged directory's chats, or undefined when it holds no v2 storage. */
  public async readStagedScope(
    workspaceRoot: string,
    scopeId: string,
  ): Promise<
    Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'> | undefined
  > {
    const source = this.stagedStorage(workspaceRoot, scopeId);
    if ((await source.authority()) !== 'v2') return undefined;
    return new ChatStateV2Backend(source, this.writer).state();
  }

  /** Imports chats from a staged directory into `scope` ({@link importScope}). */
  public async importStagedScope(
    scope: ChatScopeKey,
    workspaceRoot: string,
    scopeId: string,
    metadata: Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'>,
    options: ChatStorageImportOptions = {},
  ): Promise<void> {
    await this.importScope(
      scope,
      this.stagedStorage(workspaceRoot, scopeId),
      metadata,
      options,
      { refuseExistingIds: true, keepDestinationActivation: true },
    );
  }

  private async importWithSandboxBindings(
    scope: ChatScopeKey,
    backend: ChatStateV2Backend,
    source: ChatStorageV2,
    metadata: Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'>,
    options: ChatStorageImportOptions,
  ): Promise<V2Commit> {
    const indexes = await backend.load();
    const existingIds = new Set([
      ...indexes.live.tabs.map((tab) => tab.id),
      ...indexes.archive.archived.map((entry) => entry.tab.id),
    ]);
    await bindNewChatTabs(
      scope,
      [
        ...metadata.tabsFile.tabs,
        ...metadata.archivesFile.archived.map((entry) => entry.tab),
      ],
      (id) => existingIds.has(id),
    );
    markImportedApprovalState(scope, metadata);
    return backend.importScope(source, metadata, options);
  }

  public async importScope(
    scope: ChatScopeKey,
    source: ChatStorageV2,
    metadata: Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'>,
    options: ChatStorageImportOptions = {},
    guard: {
      readonly refuseExistingIds?: boolean;
      /** Under merge, {@link withDestinationActivation} (CAN-9176 S15). */
      readonly keepDestinationActivation?: boolean;
    } = {},
  ): Promise<void> {
    const entry = this.entry(scope);
    const { commit, published } = await this.serialized(entry, async () => {
      await this.assertWritableAdmitted(entry);
      await this.load(scope, entry);
      this.assertPresent(entry);
      const journaled = entry.backend.isDeltaJournal();
      const current = await entry.backend.load();
      if (!current.recovery.mutationIds.includes(options.mutationId ?? '')) {
        const incomingIds = new Set(
          [
            ...metadata.tabsFile.tabs,
            ...metadata.archivesFile.archived.map((archive) => archive.tab),
          ].map((tab) => tab.id),
        );
        const protectedTab = [
          ...current.live.tabs,
          ...current.archive.archived.map((archive) => archive.tab),
        ].find(
          (tab) =>
            isPrimaryProtectedTab(scope, tab) &&
            (!options.merge || incomingIds.has(tab.id)),
        );
        if (protectedTab) throw new PrimaryChatProtectedError('delete');
        // A replay of a recorded import skips this, so it answers applied.
        const held = guard.refuseExistingIds
          ? heldChatIds(current, metadata)
          : [];
        if (held.length > 0) throw new ChatScopeChatExistsError(held);
      }
      const written =
        guard.keepDestinationActivation && options.merge
          ? withDestinationActivation(metadata, current.live)
          : metadata;
      markImportedApprovalState(scope, written);
      const result = await this.importWithSandboxBindings(
        scope,
        entry.backend,
        source,
        written,
        options,
      );
      if (result.applied) await this.requestArtifactMaintenance(entry);
      const imported = { ...result, ...scope };
      return {
        commit: imported,
        // After commits whose group-committed publication is still queued.
        published:
          journaled && imported.applied
            ? this.reservePublication(entry, imported, undefined)
            : undefined,
      };
    });
    this.scheduleJournalWork(entry);
    if (published) await published;
    else if (commit.applied) await this.publish(entry, commit);
  }

  /**
   * Why a write to `scope` must refuse as read-only, judged from its manifest
   * alone before any write (CAN-9176 S15, CAN-6995 S6c-1): a scope below
   * format 4 (or with no manifest yet) is `format_pending`, and a manifest
   * that can't be read `unreadable`. Undefined when the scope is writable.
   * Opens no scope entry.
   */
  public async scopeReadOnlyReason(
    scope: ChatScopeKey,
  ): Promise<'format_pending' | 'unreadable' | undefined> {
    const store = ChatStorageV2.fromLegacyPaths(this.resolve(scope), {
      maxManifestVersion: 4,
    });
    let format: Awaited<ReturnType<ChatStorageV2['format']>>;
    try {
      format = await store.format();
    } catch {
      return 'unreadable';
    }
    // Only a format 4 manifest is writable: a scope with no manifest is
    // created, and legacy files migrate, below format 4 unless promoted.
    return format === 'v4' ? undefined : 'format_pending';
  }

  /** A staged directory's storage format ({@link stagedStorage}). */
  public async stagedScopeFormat(
    workspaceRoot: string,
    scopeId: string,
  ): Promise<'v1' | 'v2' | 'v3' | 'v4' | 'unreadable'> {
    try {
      return await this.stagedStorage(workspaceRoot, scopeId).format();
    } catch {
      return 'unreadable';
    }
  }

  /**
   * A request-keyed copy's mutation id (CAN-9176 S15): the request alone
   * (its key, both scopes' storage and the destination id mapping), never
   * the source's contents. A host can ask {@link hasMutation} on the
   * destination whether the request already applied without reading the
   * source, which may since have been deleted or archived.
   */
  public copyRequestMutationId(
    sourceScope: ChatScopeKey,
    destinationScope: ChatScopeKey,
    destinationChatIds: readonly string[],
    requestKey: string,
    sourceChatIds?: Readonly<Record<string, string>>,
    throughMessageIds?: ChatStorageImportOptions['throughMessageIds'],
  ): string {
    const directoryOf = (scope: ChatScopeKey): string =>
      ChatStorageV2.fromLegacyPaths(this.resolve(scope), {
        maxManifestVersion: 4,
      }).directory;
    return `copy:${createHash('sha256')
      .update(
        canonicalJson([
          'request',
          requestKey,
          directoryOf(sourceScope),
          directoryOf(destinationScope),
          destinationChatIds.slice().sort(),
          sourceChatIds ?? null,
          throughMessageIds ?? null,
        ]),
      )
      .digest('hex')}`;
  }

  /** Copy selected chats under both scope leases in a stable order. This also
   * supports resumable startup splits without ever serializing sibling bodies.
   */
  public async copyChats(
    sourceScope: ChatScopeKey,
    destinationScope: ChatScopeKey,
    metadata: Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'>,
    sourceChatIds?: Readonly<Record<string, string>>,
    transformMessage?: ChatStorageImportOptions['transformMessage'],
    throughMessageIds?: ChatStorageImportOptions['throughMessageIds'],
    beforePublish?: ChatStorageImportOptions['beforePublish'],
    preparePublish?: ChatStorageImportOptions['preparePublish'],
    purpose: 'fork' | 'move' = 'move',
    guard: {
      readonly refuseExistingIds?: boolean;
      /**
       * The request this copy answers (CAN-9176 S15). Mixed into the copy's
       * mutation id, so a retry of the same request replays it while a new
       * request (a copy again after the first was deleted) writes.
       */
      readonly requestKey?: string;
      /** {@link withDestinationActivation} (CAN-9176 S15); a copy merges. */
      readonly keepDestinationActivation?: boolean;
    } = {},
  ): Promise<void> {
    const source = this.entry(sourceScope);
    const destination = this.entry(destinationScope);
    if (source === destination)
      throw new Error('Cross-scope copy requires distinct scopes');
    const ordered = [source, destination].sort((a, b) =>
      a.store.directory.localeCompare(b.store.directory),
    );
    const { commit, published } = await this.serialized(ordered[0], () =>
      this.serialized(ordered[1], async () => {
        await this.assertWritableAdmitted(destination);
        await this.assertWritableAdmitted(source);
        await this.load(sourceScope, source);
        await this.load(destinationScope, destination);
        const sourceIndexes = await source.backend.load();
        const targetIds = new Set(
          [
            ...metadata.tabsFile.tabs,
            ...metadata.archivesFile.archived.map((archive) => archive.tab),
          ].map((tab) => tab.id),
        );
        const requestedSourceIds = new Set(
          [
            ...metadata.tabsFile.tabs,
            ...metadata.archivesFile.archived.map((archive) => archive.tab),
          ].map((tab) => sourceChatIds?.[tab.id] ?? tab.id),
        );
        const protectedSource = [
          ...sourceIndexes.live.tabs,
          ...sourceIndexes.archive.archived.map((archive) => archive.tab),
        ].find(
          (tab) =>
            requestedSourceIds.has(tab.id) &&
            isPrimaryProtectedTab(sourceScope, tab),
        );
        if (protectedSource) throw new PrimaryChatProtectedError(purpose);
        const destinationIndexes = await destination.backend.load();
        const protectedDestination = [
          ...destinationIndexes.live.tabs,
          ...destinationIndexes.archive.archived.map((archive) => archive.tab),
        ].find(
          (tab) =>
            targetIds.has(tab.id) &&
            isPrimaryProtectedTab(destinationScope, tab),
        );
        if (protectedDestination) throw new PrimaryChatProtectedError('delete');
        const journaled = destination.backend.isDeltaJournal();
        await source.backend.flush();
        const indexes = await source.backend.load();
        const tabs = [
          ...metadata.tabsFile.tabs,
          ...metadata.archivesFile.archived.map((entry) => entry.tab),
        ];
        const ids = tabs.map((tab) => tab.id);
        const entries = [
          ...indexes.live.tabs,
          ...indexes.archive.archived.map((entry) => entry.tab),
        ].filter((tab) =>
          ids.some((id) => (sourceChatIds?.[id] ?? id) === tab.id),
        );
        const streamParents: StreamCopyParent[] = ids
          .slice()
          .sort()
          .map((targetChatId) => {
            const sourceChatId = sourceChatIds?.[targetChatId] ?? targetChatId;
            const log = source.backend.storage.transcripts;
            return {
              sourceChatId,
              targetChatId,
              rows: async function* (): AsyncGenerator<PersistedChatMessage> {
                const through = throughMessageIds?.[targetChatId];
                for await (const row of log.iterate(sourceChatId)) {
                  yield row;
                  if (row.id === through) return;
                }
                for (const row of await log.activeMessages(sourceChatId)) {
                  yield row;
                  if (row.id === through) return;
                }
              },
            };
          });
        const streamIdentity =
          (await source.store.format()) === 'v4'
            ? await capturedStreamIdentity(
                join(source.store.directory, 'transcripts'),
                source.backend.storage.transcripts,
                streamParents,
              )
            : [];
        const legacyIdentity = [
          source.store.directory,
          ids,
          sourceChatIds,
          entries.map((tab) => [tab.id, tab.transcript.transcriptRevision]),
        ];
        const sourceIdentity = streamIdentity.length
          ? canonicalJson([
              ...legacyIdentity,
              throughMessageIds,
              streamIdentity,
            ])
          : JSON.stringify(legacyIdentity);
        // A request-keyed copy is identified by the request alone (its key,
        // scopes and id mapping), never by the source's current contents,
        // so a retry replays even after the source transcript advanced.
        const mutationId =
          guard.requestKey === undefined
            ? `copy:${createHash('sha256').update(sourceIdentity).digest('hex')}`
            : this.copyRequestMutationId(
                sourceScope,
                destinationScope,
                ids,
                guard.requestKey,
                sourceChatIds,
                throughMessageIds,
              );
        // The opt-in never-overwrite backstop, under both leases; a replay
        // of a recorded copy (the same request, with requestKey) skips it,
        // so it answers applied.
        if (
          guard.refuseExistingIds &&
          !destinationIndexes.recovery.mutationIds.includes(mutationId)
        ) {
          const held = heldChatIds(destinationIndexes, metadata);
          if (held.length > 0) throw new ChatScopeChatExistsError(held);
        }
        const result = await this.importWithSandboxBindings(
          destinationScope,
          destination.backend,
          source.store,
          guard.keepDestinationActivation
            ? withDestinationActivation(metadata, destinationIndexes.live)
            : metadata,
          {
            merge: true,
            mutationId,
            sourceChatIds,
            settleFork: sourceChatIds !== undefined,
            readOnlyArchive:
              sourceScope.projectId === PIPELINE_EDITOR_PROJECT_ID &&
              isReadOnlyWorkflowArchiveScope(
                destinationScope.projectId,
                destinationScope.worktreeId,
              ) &&
              metadata.tabsFile.tabs.length === 0 &&
              metadata.archivesFile.archived.every(({ tab }) => tab.readOnly),
            transformMessage,
            throughMessageIds,
            preparePublish,
            beforePublish,
          },
        );
        if (result.applied)
          await this.requestArtifactMaintenance(destination, ids);
        const copied = { ...result, ...destinationScope };
        return {
          commit: copied,
          // After commits whose group-committed publication is still queued.
          published:
            journaled && copied.applied
              ? this.reservePublication(destination, copied, undefined)
              : undefined,
        };
      }),
    );
    this.scheduleJournalWork(source);
    this.scheduleJournalWork(destination);
    if (published) await published;
    else if (commit.applied) await this.publish(destination, commit);
  }

  /** Explicit import/compatibility command; omitted history is never deletion.
   * Only an authoritative restore may replace existing transcript contents.
   */
  public async replaceCompatibilityTabs(
    scope: ChatScopeKey,
    incoming: ChatTabsFile,
    options: {
      changedTabIds?: readonly string[];
      removedTabIds?: readonly string[];
      activeTabId?: string;
      authoritative?: boolean;
      source?: ChatJournalRecord['source'];
      mutationId?: string;
      beforePublish?: () => void;
      preparePublish?: () => Promise<void>;
      additionalTabMutations?: (
        tab: PersistedChatTab,
        current: CanonicalChatState,
      ) => ChatCoreMutation[];
    } = {},
  ): Promise<CanonicalChatState> {
    const commit = await this.transactWith(
      scope,
      (current, revision, context) => {
        const mutations: ChatCoreMutation[] = [];
        const fresh = incoming.revision === revision;
        const authoritative = options.authoritative === true;
        const changed = options.changedTabIds
          ? new Set(options.changedTabIds)
          : undefined;
        const protectedReplacement = current.tabsFile.tabs.find((tab) => {
          if (!isPrimaryProtectedTab(scope, tab)) return false;
          if (authoritative || options.removedTabIds?.includes(tab.id) === true)
            return true;
          return false;
        });
        if (protectedReplacement) throw new PrimaryChatProtectedError('delete');
        const remaining = new Set(current.tabsFile.tabs.map((tab) => tab.id));
        for (const incomingTab of incoming.tabs) {
          remaining.delete(incomingTab.id);
          if (changed && !changed.has(incomingTab.id)) continue;
          const existing = current.tabsFile.tabs.find(
            (tab) => tab.id === incomingTab.id,
          );
          if (
            !existing &&
            !authoritative &&
            context.hasRemovedTab(incomingTab.id)
          )
            continue;
          const hasBody = Object.prototype.propertyIsEnumerable.call(
            incomingTab,
            'messages',
          );
          if (
            authoritative &&
            (!hasBody ||
              incomingTab.transcriptLoaded === false ||
              incomingTab.transcriptWindow?.before !== undefined ||
              (incomingTab.transcript?.messageCount ??
                incomingTab.transcript?.committedMessageCount ??
                0) > incomingTab.messages.length)
          )
            throw new Error(
              'Authoritative import requires complete transcript contents',
            );
          const messages = hasBody
            ? authoritative
              ? incomingTab.messages
              : incomingTab.messages.filter(
                  (message) =>
                    !context.hasRemovedMessage(message.id) &&
                    (!existing || !isMcpActivationMessage(message)),
                )
            : undefined;
          let metadata =
            existing && !authoritative && !fresh && !changed
              ? existing
              : incomingTab;
          if (existing && !authoritative) {
            const preserved = { ...metadata };
            if (existing.automaticTitleState !== undefined) {
              preserved.automaticTitleState = existing.automaticTitleState;
            }
            for (const key of [
              'mcpActivation',
              'inputDelivery',
              'trackedPlanImplementation',
              'lastAcceptedUserMessageId',
              'unacceptedTurnEnds',
              'turnEnds',
              'rootTurnInputIds',
              'remoteTurnLatch',
              'remoteTurnPendingBind',
              'reducedRootTerminalTurnIds',
              'interruptedTurns',
              'autoArchiveTurnId',
            ] as const) {
              if (existing[key] === undefined) delete preserved[key];
              else Object.assign(preserved, { [key]: existing[key] });
            }
            metadata = preserved;
          }
          const nextTab: PersistedChatTab = {
            ...metadata,
            ...(messages ? { messages } : {}),
          };
          mutations.push({ type: 'tab.created', tab: nextTab });
          if (messages && !options.removedTabIds?.includes(nextTab.id))
            mutations.push(
              ...(options.additionalTabMutations?.(nextTab, current) ?? []),
            );
          if (authoritative && existing && messages)
            mutations.push({
              type: 'messages.replaced',
              chatId: existing.id,
              messages,
              removedMessageIds: existing.messages
                .filter(
                  (message) =>
                    !messages.some((candidate) => candidate.id === message.id),
                )
                .map((message) => message.id),
            });
        }
        const removed = new Set(options.removedTabIds ?? []);
        if (authoritative || (!changed && fresh))
          for (const id of Array.from(remaining)) removed.add(id);
        for (const id of Array.from(removed))
          if (current.tabsFile.tabs.some((tab) => tab.id === id))
            mutations.push({ type: 'tab.removed', tabId: id });
        if (authoritative || (!changed && fresh)) {
          const order = incoming.tabs
            .map((tab) => tab.id)
            .filter((id) => !removed.has(id));
          mutations.push({ type: 'tab.order_changed', tabIds: order });
          if (order.length)
            mutations.push({
              type: 'tab.active_changed',
              activeTabId: order.includes(incoming.activeTabId)
                ? incoming.activeTabId
                : (order[0] ?? ''),
              lastActiveEditableChatId: incoming.lastActiveEditableChatId,
              lastActiveChatProvider: incoming.lastActiveChatProvider,
            });
          for (const question of current.tabsFile.pendingQuestions ?? [])
            if (
              !incoming.pendingQuestions?.some(
                (candidate) => candidate.requestId === question.requestId,
              )
            )
              mutations.push({
                type: 'pending_question.removed',
                requestId: question.requestId,
                chatId: question.chatId,
              });
          for (const question of incoming.pendingQuestions ?? [])
            mutations.push({ type: 'pending_question.upserted', question });
        } else if (options.activeTabId !== undefined) {
          const activeTabExists = incoming.tabs.some(
            (tab) =>
              tab.id === options.activeTabId &&
              !removed.has(options.activeTabId),
          );
          if (!activeTabExists)
            throw new Error('Active tab must be present in imported tabs');
          mutations.push({
            type: 'tab.active_changed',
            activeTabId: options.activeTabId,
            lastActiveEditableChatId: incoming.lastActiveEditableChatId,
            lastActiveChatProvider: incoming.lastActiveChatProvider,
          });
        }
        return mutations;
      },
      {
        source: options.source ?? 'import',
        mutationId: options.mutationId,
        fullTranscript: options.authoritative,
        ...(options.authoritative
          ? { chatIds: incoming.tabs.map((tab) => tab.id) }
          : {}),
        beforePublish: options.beforePublish,
        preparePublish: options.preparePublish,
      },
    );
    return commit.state;
  }

  public async flushScope(
    scope: ChatScopeKey,
    options: { allowDuringScopeDeletion?: boolean } = {},
  ): Promise<void> {
    const entry = this.entry(scope);
    await this.serialized(entry, async () => {
      await this.assertWritableAdmitted(
        entry,
        options.allowDuringScopeDeletion,
      );
      await this.load(scope, entry);
      // An absent scope has nothing to flush; creating storage is not a flush.
      if (entry.absent) return;
      await entry.backend.flush();
      if (entry.backend.pendingJournalRecords() === 0)
        this.clearJournalIdleTimer(entry);
      await this.requestDirtyArtifactMaintenance(entry);
    });
  }
  public async runWithScopeDeletion<T>(
    scope: ChatScopeKey,
    operation: () => Promise<T>,
  ): Promise<T> {
    noteReviewNamespaceEffect(scope, 'cleanup');
    const entry = this.entry(scope);
    this.clearIdleUnloadTimer(entry);
    entry.deleting++;
    this.cancelArtifactMaintenance(entry);
    try {
      await this.serialized(entry, async () => {
        try {
          await this.closePreviewReaders(entry);
        } catch {
          // Close failures retain readers for drain/retry and emit diagnostics.
        }
        try {
          await entry.backend.disposeArtifactMaintenance();
        } catch (error) {
          // A derived close failure is reported, but cannot skip deletion.
          this.recordArtifactMaintenanceFailure(entry, '', error);
        }
      });
      return await operation();
    } finally {
      entry.deleting--;
      this.armArtifactMaintenanceCapacity(entry);
      this.armArtifactMaintenance(entry);
      this.restartIdleUnloadTimer(entry);
    }
  }
  /**
   * `onAuthorityRemoved` runs once the live manifest is unlinked: a failure
   * before it leaves the scope intact, while one after it may leave only an
   * unselected orphan.
   */
  public async deleteEmptyScope(
    scope: ChatScopeKey,
    options?: { onAuthorityRemoved?: () => void },
  ): Promise<void> {
    noteReviewNamespaceEffect(scope, 'cleanup');
    const entry = this.entry(scope);
    this.clearIdleUnloadTimer(entry);
    await this.serialized(entry, async () => {
      await this.load(scope, entry);
      const index = await entry.backend.load();
      if (
        index.live.tabs.length ||
        index.archive.archived.length ||
        index.live.pendingQuestions?.length ||
        Object.keys(index.live.runtimeByChatId).length
      )
        throw new Error(
          'Chat scope must be semantically empty before deleting sidecars',
        );
      // Deleting is writing: admit first, so a refusal leaves the scope
      // untouched and usable, and another process's writer is never
      // mid-write in what this removes (CAN-6995).
      await admitChatStorageWriter(entry.store.directory, this.writer);
      // Legacy files go before authority, so a deleted scope never reopens
      // from them; a file that can't go safely keeps the scope.
      await entry.store.removeLegacyFilesForDeletion();
      this.cancelArtifactMaintenance(entry);
      this.clearJournalIdleTimer(entry);
      await this.closePreviewReaders(entry);
      await entry.backend.disposeArtifactMaintenance();
      entry.lifecycle = 'draining';
      try {
        // Empty metadata is already durable. Removing authority first ensures a
        // crash can leave only an unselected orphan, never a missing live log.
        await rm(entry.store.manifestPath, { force: true });
        options?.onAuthorityRemoved?.();
        await syncDeletionParent(entry.store.manifestPath);
        await rm(entry.store.directory, { recursive: true, force: true });
        await syncDeletionParent(entry.store.directory);
        // The scope is gone; its cross-process writer lock and lock file go
        // with it, so a deleted scope leaves no file behind.
        await removeChatScopeWriterLock(entry.store.directory);
      } catch (error) {
        // A removal that stopped part way (a Windows sharing violation on
        // the directory) leaves at most an unselected orphan. Read the scope
        // from disk again, so a retry under the same fence resumes the
        // removal instead of meeting a draining scope (CAN-9912 S27b).
        this.resetInterruptedDeletion(entry);
        throw error;
      }
      entry.visualStaging = undefined;
      entry.lifecycle = 'disposed';
    });
  }

  private resetInterruptedDeletion(entry: ScopeEntry): void {
    entry.backend = this.createBackend(entry.store, entry.scope);
    entry.backendResident = false;
    entry.visualStaging = undefined;
    entry.absent = undefined;
    entry.maintenanceChats.clear();
    entry.maintenanceDirtyChats.clear();
    entry.maintenanceDeferred.clear();
    entry.maintenanceCapacityChats.clear();
    entry.maintenanceFailure = undefined;
    entry.maintenanceFailedChatId = undefined;
    entry.previewCloseFailure = false;
    entry.lifecycle = 'unloaded';
  }
  public async evictScope(scope: ChatScopeKey): Promise<boolean> {
    const entry = this.entry(scope);
    this.clearIdleUnloadTimer(entry);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      const index = await entry.backend.load();
      if (
        entry.deleting ||
        (await this.options.hasLiveDependency?.(scope)) ||
        index.live.pendingQuestions?.length ||
        Object.values(index.live.runtimeByChatId).some((runtime) =>
          [
            'queued',
            'starting',
            'streaming',
            'awaiting_input',
            'completing',
          ].includes(runtime.status),
        )
      )
        return false;
      this.cancelArtifactMaintenance(entry);
      this.clearJournalIdleTimer(entry);
      let previewCloseError: unknown;
      try {
        await this.closePreviewReaders(entry);
      } catch (error) {
        previewCloseError = error;
      }
      try {
        await this.runArtifactMaintenanceChunk(entry);
      } catch {
        /* Recorded by the chunk. */
      }
      let closeError: unknown;
      try {
        await entry.backend.disposeArtifactMaintenance();
      } catch (error) {
        closeError = error;
        this.recordArtifactMaintenanceFailure(entry, '', error);
      }
      await entry.backend.flush();
      if (closeError || previewCloseError) return false;
      entry.visualStaging = undefined;
      entry.lifecycle = 'disposed';
      this.scopes.delete(entry.store.directory);
      return true;
    });
  }
  /** The deliberate retry boundary for a cached recovery failure: drops the
   * failed entry so the next access re-runs migration and load from disk.
   */
  public async releaseScope(scope: ChatScopeKey): Promise<boolean> {
    const directory = ChatStorageV2.fromLegacyPaths(
      this.resolve(scope),
    ).directory;
    const entry = this.scopes.get(directory);
    if (!entry) return true;
    this.clearIdleUnloadTimer(entry);
    if (entry.lifecycle !== 'recovery_error' || entry.deleting) return false;
    this.cancelArtifactMaintenance(entry);
    await this.closePreviewReaders(entry);
    await entry.backend.disposeArtifactMaintenance();
    await entry.tail;
    if (entry.lifecycle !== 'recovery_error' || entry.loading) return false;
    entry.visualStaging = undefined;
    if (this.scopes.get(directory) === entry) this.scopes.delete(directory);
    return true;
  }
  public async drainAll(): Promise<void> {
    this.accepting = false;
    await this.visualStagingSweep.stop();
    for (const entry of Array.from(this.scopes.values())) {
      this.cancelArtifactMaintenance(entry);
      this.clearIdleUnloadTimer(entry);
      this.clearJournalIdleTimer(entry);
    }
    // A sweep stops at its next scope; the one it is sweeping finishes.
    await Promise.allSettled(Array.from(this.sweeps));
    const outcomes = await Promise.allSettled(
      Array.from(this.scopes.values()).map((entry) =>
        this.serialized(entry, async () => {
          if (entry.lifecycle === 'ready' || entry.lifecycle === 'draining') {
            if (entry.lifecycle === 'ready') {
              try {
                await this.runArtifactMaintenanceChunk(entry);
              } catch {
                /* Recorded by the chunk. */
              }
            }
            entry.lifecycle = 'draining';
            let closeError: unknown;
            try {
              await this.closePreviewReaders(entry);
            } catch (error) {
              closeError = error;
            }
            try {
              await entry.backend.disposeArtifactMaintenance();
            } catch (error) {
              closeError ??= error;
              this.recordArtifactMaintenanceFailure(entry, '', error);
            }
            await entry.backend.flush();
            if (closeError) throw errorFromUnknown(closeError);
            entry.visualStaging = undefined;
            entry.lifecycle = 'disposed';
          }
        }),
      ),
    );
    const failures = outcomes
      .filter(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      )
      .map((result): unknown => result.reason);
    if (failures.length)
      throw aggregateFailure(failures, 'Chat scope drain failed');
  }
  public getLifecycle(scope: ChatScopeKey): ChatScopeLifecycle {
    return (
      this.scopes.get(
        ChatStorageV2.fromLegacyPaths(this.resolve(scope)).directory,
      )?.lifecycle ?? 'unloaded'
    );
  }
  /**
   * The background format 4 sweep's admission (CAN-7178). It never waits
   * behind another holder: a scope another window, turn or operation holds
   * or has queued is `held`, decided in the same synchronous step that takes
   * the lease, so nothing can attach between the check and the admission.
   * Once admitted it loads the scope exactly as any open does, which runs
   * legacy migration and promotion. It then lets the cleanup that load
   * queued finish and unloads the scope only as the idle unload would: a
   * window, turn or operation that attached meanwhile keeps it loaded.
   * `admit` is asked again under the lease, just before the load, so a
   * condition the sweep checked earlier still holds when the load begins.
   */
  public async sweepFormat4(
    scope: ChatScopeKey,
    {
      admit,
      beforeLegacyLoad,
      afterFailedLegacyLoad,
    }: {
      admit?: () => boolean;
      /**
       * Runs under the lease just before a legacy scope's load; true when it
       * set legacy files aside (CAN-7851).
       */
      beforeLegacyLoad?: (paths: LegacyChatScopePaths) => Promise<boolean>;
      /**
       * Asked after a legacy scope's load fails: a fingerprint when its
       * snapshots can't be recovered by any reader (CAN-7851).
       */
      afterFailedLegacyLoad?: (
        paths: LegacyChatScopePaths,
      ) => Promise<string | undefined>;
    } = {},
  ): Promise<
    | { readonly outcome: 'promoted' }
    | { readonly outcome: 'already_format4' }
    | { readonly outcome: 'held' }
    | { readonly outcome: 'withheld' }
    | {
        readonly outcome: 'failed';
        readonly cause?: unknown;
        readonly unrecoverable?: string;
      }
  > {
    const held = { outcome: 'held' } as const;
    // The sweep alone promotes a viewer scope; an open never does.
    const viewer = scope.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID;
    if (!this.accepting || (!viewer && !this.promotable(scope))) return held;
    const directory = ChatStorageV2.fromLegacyPaths(
      this.resolve(scope),
    ).directory;
    const existing = this.scopes.get(directory);
    const quiet =
      existing !== undefined &&
      existing.inFlightTurns === 0 &&
      existing.deleting === 0 &&
      existing.loading === undefined;
    // A load that already failed with a cached error fails again, so the
    // sweep counts it and backs off; residency doesn't make it held. A caller
    // that asks about unrecoverable legacy files (CAN-7851) releases a cached
    // failure first, so its hooks see a fresh load, as after its own failure.
    if (
      quiet &&
      existing.lifecycle === 'recovery_error' &&
      existing.loadError
    ) {
      const fresh =
        afterFailedLegacyLoad !== undefined &&
        (await this.releaseScope(scope).catch(() => false));
      if (!fresh)
        return { outcome: 'failed', cause: existing.loadError } as const;
    }
    if (
      existing &&
      !(
        quiet &&
        ((existing.lifecycle === 'unloaded' && !existing.backendResident) ||
          existing.lifecycle === 'recovery_error')
      )
    )
      return held;
    const entry = this.entry(scope);
    if (this.isScopePinned(entry) || this.hasAdmittedOperation(entry))
      return held;
    let loadedHere = false;
    const result = await this.serialized(entry, async () => {
      // Another holder queued behind the admission: let it go first.
      if (
        entry.inFlightTurns !== 1 ||
        (entry.lifecycle !== 'unloaded' && entry.lifecycle !== 'recovery_error')
      )
        return held;
      let before: Awaited<ReturnType<ChatStorageV2['format']>>;
      try {
        // The format read below opens the manifest before any load guard.
        if (this.botScopeNeedsGuard(scope, entry))
          await this.guardBotScope(scope, entry);
        before = await entry.store.format();
      } catch (cause) {
        return { outcome: 'failed', cause } as const;
      }
      if (before === 'v4') return { outcome: 'already_format4' } as const;
      if (entry.inFlightTurns !== 1 || admit?.() === false) return held;
      if (before === 'v1' && beforeLegacyLoad !== undefined)
        await beforeLegacyLoad(entry.paths).catch(() => false);
      loadedHere = true;
      entry.sweepLoading = true;
      try {
        await this.load(scope, entry);
        // A failed reopen becomes a load error here, as it does for an open.
        if (viewer) await this.reconcileFormat(entry, { includeViewer: true });
      } catch (cause) {
        const unrecoverable =
          before === 'v1'
            ? await afterFailedLegacyLoad?.(entry.paths).catch(() => undefined)
            : undefined;
        return unrecoverable === undefined
          ? ({ outcome: 'failed', cause } as const)
          : ({ outcome: 'failed', cause, unrecoverable } as const);
      } finally {
        entry.sweepLoading = false;
      }
      let after: Awaited<ReturnType<ChatStorageV2['format']>>;
      try {
        after = await entry.store.format();
      } catch (cause) {
        return { outcome: 'failed', cause } as const;
      }
      if (after === 'v4') return { outcome: 'promoted' } as const;
      return entry.backend.allowsFormat4Promotion()
        ? ({ outcome: 'failed' } as const)
        : ({ outcome: 'withheld' } as const);
    });
    // A failed load the sweep made is released, so a later offer or open
    // loads it afresh instead of meeting the sweep's cached failure.
    if (loadedHere && entry.lifecycle === 'recovery_error')
      await this.releaseScope(scope).catch(() => false);
    else if (loadedHere) {
      for (let round = 0; round < 64; round += 1) {
        await entry.tail;
        if (
          entry.inFlightTurns === 0 &&
          entry.maintenanceImmediate === undefined &&
          entry.maintenanceChats.size === 0
        )
          break;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (this.scopes.get(directory) === entry && entry.lifecycle === 'ready')
        await this.serialized(entry, () => this.unloadIdleScope(entry)).catch(
          () => undefined,
        );
    }
    return result;
  }
  public getDiagnostics(scope: ChatScopeKey): readonly ChatJournalDiagnostic[] {
    const entry = this.scopes.get(
      ChatStorageV2.fromLegacyPaths(this.resolve(scope)).directory,
    );
    return entry?.loadError
      ? [{ kind: 'unrecoverable_journal', message: entry.loadError.message }]
      : [];
  }
  public getStorageDiagnostics(
    scope: ChatScopeKey,
  ): readonly ChatStateStorageDiagnostic[] {
    return (
      this.diagnostics.get(
        ChatStorageV2.fromLegacyPaths(this.resolve(scope)).directory,
      ) ?? []
    );
  }
  public subscribeStorageDiagnostics(
    listener: (diagnostic: ChatStateStorageDiagnostic) => void,
  ): () => void {
    this.diagnosticListeners.add(listener);
    return () => {
      this.diagnosticListeners.delete(listener);
    };
  }
}

/** Port-only child methods normalize settled content; public core reads are unchanged. */
function normalizedChildPin(
  descriptor: TranscriptStreamDescriptor | undefined,
  pin: number,
): number {
  if (!descriptor)
    throw new DelegationRegistryOperationError({
      code: 'not_found',
      message: 'The child stream was not found.',
      retryable: false,
    });
  const revision =
    descriptor.status === 'settled'
      ? descriptor.settleReceipt?.streamRevision
      : descriptor.streamRevision;
  if (revision === undefined)
    throw new DelegationRegistryOperationError({
      code: 'corruption',
      message: 'The settled child stream has no receipt.',
      retryable: false,
    });
  if (
    !Number.isSafeInteger(pin) ||
    pin < revision ||
    pin > descriptor.streamRevision
  )
    throw new DelegationRegistryOperationError({
      code: 'stale_identity',
      message: 'The child stream revision is stale.',
      retryable: false,
    });
  return revision;
}

type CaptureIndexes = Awaited<ReturnType<ChatStateV2Backend['load']>>;

/** The same chat content in a capture and its live scope: the byte-copied
 * stored descriptor is unchanged, or both hold the same committed hash chain
 * with nothing outside it (no active sidecar). Never a per-process token. */
function sameStoredTranscript(
  captured: TranscriptDescriptor,
  live: TranscriptDescriptor,
): boolean {
  if (canonicalJson(captured) === canonicalJson(live)) return true;
  return (
    !captured.hasActiveSidecar &&
    !live.hasActiveSidecar &&
    captured.committedDigest !== undefined &&
    captured.committedDigest === live.committedDigest &&
    captured.committedMessageCount === live.committedMessageCount &&
    captured.messageCount === live.messageCount
  );
}

/**
 * CAN-9637: appends a live scope to a committed archive capture. It never
 * deletes, overwrites or re-keys a captured chat; the merge import itself
 * refuses an existing id. A live chat captured with the same stored content
 * is skipped. One whose content differs is kept beside the captured version
 * under an id derived from its stored version, so both survive. Each chat is
 * keyed by its live stored version. The key is recorded in the
 * capture, so a retry skips a version it already appended.
 */
async function appendToCapture(
  capture: ChatStateV2Backend,
  liveStore: ChatStorageV2,
  live: ChatStateV2Backend,
  liveIndexes: CaptureIndexes,
  guard?: ArchiveCaptureGuard,
): Promise<void> {
  // Always validate the live source runtime before deduplication so a retry
  // whose transcripts already match cannot skip checking persisted active turns
  // or admitting/dispatching queued sends.
  if (
    guard
      ? hasUnsettledArchiveRuntime(liveIndexes)
      : hasUnsettledCaptureRuntime(liveIndexes)
  ) {
    throw new Error('Chat capture requires all active turns to settle');
  }
  const capturedIndexes = await capture.load();
  const captured = new Map(
    [
      ...capturedIndexes.live.tabs,
      ...capturedIndexes.archive.archived.map((entry) => entry.tab),
    ].map((tab) => [tab.id, tab]),
  );
  const applied = new Set(capturedIndexes.recovery.mutationIds);
  const liveEntries = new Map(
    [
      ...liveIndexes.live.tabs,
      ...liveIndexes.archive.archived.map((entry) => entry.tab),
    ].map((tab) => [tab.id, tab]),
  );
  // The capture keeps its own file-level fields. The merge already keeps its
  // pending questions, so passing them again would double them.
  const { tabsFile, archivesFile } = await capture.state();
  const fileFields = { ...tabsFile };
  Reflect.deleteProperty(fileFields, 'pendingQuestions');
  // Plan the same deduplication and re-keying used for import before the
  // first write, so an oversized retry cannot partly append to an archive.
  const planned: Array<{
    tabs: PersistedChatTab[];
    archived: typeof archivesFile.archived;
    id: string;
    sourceId: string;
    mutationId: string;
  }> = [];
  const append = (
    tab: PersistedChatTab,
    place: (appended: PersistedChatTab) => {
      tabs: PersistedChatTab[];
      archived: typeof archivesFile.archived;
    },
  ): void => {
    const descriptor = liveEntries.get(tab.id)?.transcript;
    if (!descriptor) throw new Error('Chat capture source index is missing');
    const key = createHash('sha256')
      .update(`${tab.id}\0${canonicalJson(descriptor)}`)
      .digest('hex');
    const mutationId = `capture-append:${key}`;
    if (applied.has(mutationId)) return;
    const existing = captured.get(tab.id);
    if (
      existing &&
      (tab.kind === 'file' ||
        sameStoredTranscript(existing.transcript, descriptor))
    )
      return;
    const id = existing ? `${tab.id}-r${key.slice(0, 12)}` : tab.id;
    if (captured.has(id)) return;
    // Both copies may name one provider session; restore forks each
    // restored session, so neither resumes the other's.
    const appended: PersistedChatTab = { ...tab, id };
    const { tabs, archived } = place(appended);
    planned.push({ tabs, archived, id, sourceId: tab.id, mutationId });
    captured.set(id, { ...appended, transcript: descriptor });
  };
  const liveState = await live.state();
  for (const tab of liveState.tabsFile.tabs)
    append(tab, (appended) => ({ tabs: [appended], archived: [] }));
  for (const entry of liveState.archivesFile.archived)
    append(entry.tab, (appended) => ({
      tabs: [],
      archived: [{ ...entry, tab: appended }],
    }));
  guard?.checkCount(captured.size);
  if (guard && planned.length) {
    // All retry payloads are staged under one row journal. Its selecting
    // rename checks the lease synchronously after the last temporary write.
    // No earlier chat can become visible if staging a later one fails.
    guard.check();
    await capture.importScope(
      liveStore,
      {
        tabsFile: { ...fileFields, tabs: planned.flatMap((item) => item.tabs) },
        archivesFile: {
          ...archivesFile,
          archived: planned.flatMap((item) => item.archived),
        },
      },
      {
        merge: true,
        readOnlyArchive: true,
        sourceChatIds: Object.fromEntries(
          planned.map((item) => [item.id, item.sourceId]),
        ),
        captureMutationIds: planned.map((item) => item.mutationId),
        beforePublish: guard.beforePublish,
        ...(guard.onPublished ? { onPublished: guard.onPublished } : {}),
        ...(guard.onJournalDurable
          ? { onJournalDurable: guard.onJournalDurable }
          : {}),
      },
    );
    return;
  }
  for (const item of planned)
    await capture.importScope(
      liveStore,
      {
        tabsFile: { ...fileFields, tabs: item.tabs },
        archivesFile: { ...archivesFile, archived: item.archived },
      },
      {
        merge: true,
        sourceChatIds: { [item.id]: item.sourceId },
        mutationId: item.mutationId,
      },
    );
}

/**
 * Reads archived chat metadata for indexing from either legacy v1 files or
 * v2 indexes without migrating or mutating the scope. Re-checks storage
 * authority after reading legacy so a concurrent v1->v2 promotion falls
 * through to the v2 index instead of returning an empty legacy read.
 */
export async function readChatArchiveIndexFromPaths(
  paths: { tabs: string; archives: string; journal: string },
  readLegacy: (
    archivesPath: string,
  ) => Promise<CanonicalChatState['archivesFile']>,
): Promise<CanonicalChatState['archivesFile']> {
  const storage = ChatStorageV2.fromLegacyPaths(paths);
  if ((await storage.authority()) === 'v1') {
    const legacy = await readLegacy(paths.archives);
    if ((await storage.authority()) === 'v1') return legacy;
  }
  const { archive } = await storage.indexes();
  return {
    version: 1,
    archived: archive.archived.map((entry) => ({
      ...entry,
      tab: { ...entry.tab, messages: [] },
    })),
  };
}

/** One archived chat's committed V2 entry, transcript included. */
export type ChatArchivedEntryOfDirectory =
  CanonicalChatState['archivesFile']['archived'][number];

/**
 * Reads one archived chat's committed V2 entry from its own storage directory.
 * Undefined when the directory is not V2-authoritative or holds no archived
 * entry for the chat. Keeps store construction inside core-runtime so hosts
 * (core daemon, desktop CLI) never import the desktop chat store.
 */
export async function readChatArchivedEntryOfDirectory(
  directory: string,
  chatId: string,
  ownershipRows: readonly StorageOwnershipRow[],
): Promise<ChatArchivedEntryOfDirectory | undefined> {
  const store = new ChatStorageV2(directory, chatId, [
    join(directory, 'conversation.json'),
  ]);
  if ((await store.authority()) !== 'v2') return undefined;
  const state = await new ChatStateV2Backend(store, {
    writerPrincipal: 'daemon',
    ownershipRows,
  }).committedState({ chatIds: [chatId], fullTranscript: true });
  return state.archivesFile.archived.find((entry) => entry.tab.id === chatId);
}

/**
 * Every committed chat, live and archived, of one storage directory whose
 * scope id is `scopeId` (CAN-9199 B2: an archived container), transcripts
 * included; or, with `selection`, only what it selects (CAN-9908: one
 * archived chat's page). Read-only through the lease-free committed view:
 * nothing is migrated, leased or repaired. Undefined when the directory is
 * not V2-authoritative. Keeps store construction inside core-runtime (S4).
 */
export async function readCommittedChatStateOfDirectory(
  directory: string,
  scopeId: string,
  legacy: LegacyChatScopePaths,
  ownershipRows: readonly StorageOwnershipRow[],
  selection?: ChatReadSelection,
): Promise<CanonicalChatState | undefined> {
  const store = new ChatStorageV2(directory, scopeId, [
    legacy.tabs,
    legacy.archives,
    legacy.journal,
  ]);
  if ((await store.authority()) !== 'v2') return undefined;
  const backend = new ChatStateV2Backend(store, {
    writerPrincipal: 'daemon',
    ownershipRows,
  });
  if (selection) return backend.committedState(selection);
  const counts = await backend.committedManifestCounts();
  return backend.committedState({
    chatIds: [...counts.chatIds, ...counts.archiveIds],
    fullTranscript: true,
  });
}

/**
 * Read-only committed chat/archive counts of one storage directory (including
 * an unapplied `metadata-journal.jsonl` transaction), taking no writer lock.
 * Undefined when the directory is not V2-authoritative.
 */
export async function readCommittedChatCountsOfDirectory(
  directory: string,
  scopeId: string,
  legacy: LegacyChatScopePaths,
  ownershipRows: readonly StorageOwnershipRow[],
): Promise<
  | {
      readonly chatCount: number;
      readonly archivedChatCount: number;
      readonly chatIds: readonly string[];
      readonly archiveIds: readonly string[];
    }
  | undefined
> {
  const store = new ChatStorageV2(directory, scopeId, [
    legacy.tabs,
    legacy.archives,
    legacy.journal,
  ]);
  if ((await store.authority()) !== 'v2') return undefined;
  const backend = new ChatStateV2Backend(store, {
    writerPrincipal: 'daemon',
    ownershipRows,
  });
  return backend.committedManifestCounts();
}

/**
 * Migrates one directory's legacy (v1) chat files to V2 storage under
 * `scopeId`, for hosts that may not import the desktop chat store (S4).
 */
export async function migrateLegacyChatDirectory(
  directory: string,
  scopeId: string,
  legacy: LegacyChatScopePaths,
  options: Parameters<typeof migrateLegacyChatScope>[2] = {},
): Promise<void> {
  await migrateLegacyChatScope(
    new ChatStorageV2(directory, scopeId, [
      legacy.tabs,
      legacy.archives,
      legacy.journal,
    ]),
    legacy,
    options,
  );
}

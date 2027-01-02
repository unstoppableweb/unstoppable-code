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
import {
  isChatScopeSecureStorageUnavailable,
  type WorkflowLibraryArchivePermit,
} from '../../storage/chat-scope-file-codec';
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
import type { ChatCopyRecord } from '../lib/chat-copy-sources';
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
import type { Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  adhocStreamVersion,
  type CopySource,
} from '../../storage/adhoc-copy-baseline';
import {
  capturedStreamIdentity,
  keptStreamTargets,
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
import { INDEX_FILE_NAMES } from '../../storage/chat-storage-indexes';
import { ChatStorageUnsettledError } from '../../storage/chat-storage-transactions';
import { storedArtifactRefsOf } from '../../storage/chat-artifact-references';
import {
  assertPathConfined,
  confinedFsFor,
  isConfinementError,
  rethrowConfinementError,
} from '../../storage/confined-fs';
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
  inventoryLegacyFamilyFiles,
  migrateLegacyChatScope,
  readLegacyChatTabsMetadata,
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
  type RefusedRemoteAnswer,
  type TerminalPromptLatch,
  type TurnStartLatch,
  withRemoteTurnLatch,
} from '../lib/remote-turn-input';
import {
  type CopiedChatFiles,
  type CopiedChatTab,
  stripPendingBind,
} from '../lib/remote-turn-pending-bind';
import {
  ChatStateV2Backend,
  DEFAULT_CHAT_BACKEND_WRITER_PRINCIPAL,
  type ChildStreamContentRange,
  type ChildStreamRowsPage,
  type AdhocCopyRemoval,
  type ChatReadSelection,
  type V2MutationOptions,
  holdsChatContent,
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

function noteReviewNamespaceEffect(
  scope: ChatScopeKey,
  effect: CodeReviewNamespaceEffect,
): void {
  if (scope.projectId === CODE_REVIEW_CHAT_PROJECT_ID)
    noteCodeReviewNamespaceEffect(effect);
}

export type ChatStateTransactionOptions = V2MutationOptions & {
  requireDurableState?: boolean;
  trustedPrimaryRoleChange?: true;
  allowPrimaryScopeDeletion?: true;
  terminalPrompt?: TerminalPromptLatch;
  turnStart?: TurnStartLatch;
  refusedAnswer?: RefusedRemoteAnswer;
  unsentRemoteInputId?: string;
  onQueued?: () => void;
};

export class ChatScopeChatExistsError extends Error {
  public constructor(public readonly chatIds: readonly string[]) {
    super('The chat scope already holds a chat the operation names');
    this.name = 'ChatScopeChatExistsError';
  }
}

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

function withDestinationActivation(
  metadata: CopiedChatFiles,
  live: Awaited<ReturnType<ChatStateV2Backend['load']>>['live'],
  preferExisting = false,
): CopiedChatFiles {
  const incoming = metadata.tabsFile;
  const tabsFile = { ...incoming };
  if (
    incoming.activeTabId === '' ||
    (preferExisting && live.tabs.some(({ id }) => id === live.activeTabId))
  ) {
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

export type ChatFormat4Destination = 'unused' | 'any';

interface PromotionOptions {
  readonly includeViewer?: boolean;
  readonly format4?: boolean;
}

export interface ChatStateV2RepositoryOptions extends Omit<
  ChatStateRepositoryOptions,
  'hasLiveDependency'
> {
  writerPrincipal?: ChatStorageWriterPrincipal;
  ownershipRows?: readonly StorageOwnershipRow[];
  enableFormat4?: boolean;
  prepareTabCreation?: (
    scope: ChatScopeKey,
    tabId: string,
  ) => (() => void) | undefined;
  isRetiringWorkEntry?: (scope: ChatScopeKey) => Promise<boolean>;
  format4Promotion?: (scope: ChatScopeKey) => boolean;
  delegationReadMetadata?: DelegationReadMetadataSource;
  deltaJournalOnBoundary?: ChatDeltaJournalWriterOptions['onBoundary'];
  hasLiveDependency?: (scope: ChatScopeKey) => boolean | Promise<boolean>;
  deltaJournalIdleCheckpointMs?: number;
  deltaJournalCheckpointBytes?: number;
  deltaJournalIncrementalStreamMetadata?: boolean;
  format4Telemetry?: (outcome: ChatFormat4Outcome) => void;
  storageFailure?: (failure: ChatStorageFailure) => void;
  deltaJournalLargeRecordBytes?: number;
  deltaJournalPromotionRetryMs?: number;
  deltaJournalPromotionRetryLimit?: number;
  idleScopeUnloadMs?: number;
  isScopePinned?: (scope: ChatScopeKey) => boolean;
  hasAdmittedOperation?: (scope: ChatScopeKey) => boolean;
  testHooks?: {
    storageCheckpoint?: (
      point: ChatStorageTransactionCheckpoint,
    ) => Promise<void>;
  };
}

function scopeIdentity(scope: PinnedChatScopeKey): PinnedChatScopeKey {
  const { projectId, worktreeId, storageDirectory } = scope;
  return storageDirectory === undefined
    ? { projectId, worktreeId }
    : { projectId, worktreeId, storageDirectory };
}

function scopeDrainingError(): Error {
  return classifyError(
    new Error('Chat scope is draining'),
    'external.state_changed',
    { source: 'chat-state' },
  );
}

function worktreeRowIdentity(row: {
  readonly uuid: string;
  readonly createdAt: string;
}): string {
  return `${row.uuid}\u0000${row.createdAt}`;
}

function statConfined(path: string): Promise<Stats> {
  return confinedFsFor(dirname(path)).stat(path);
}

async function anyPathExists(
  paths: readonly string[],
  read: (path: string) => Promise<Stats> = statConfined,
): Promise<boolean> {
  for (const path of paths) {
    try {
      await read(path);
      return true;
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
    }
  }
  return false;
}

async function syncDeletionParent(path: string): Promise<void> {
  let directory = dirname(path);
  while (!(await anyPathExists([directory], (path) => stat(path)))) {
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
  readonly check: () => void;
  readonly beforePublish: () => void;
  readonly onPublished?: () => void;
  readonly onJournalDurable?: () => void;
  checkCount(count: number): void;
}

interface ScopeEntry {
  scope: ChatScopeKey;
  store: ChatStorageV2;
  paths: LegacyChatScopePaths;
  backend: ChatStateV2Backend;
  backendResident: boolean;
  absent?: boolean;
  visualStaging?: VisualStagingStore;
  lifecycle: ChatScopeLifecycle;
  deleted?: boolean;
  loading?: Promise<void>;
  loadError?: ChatStateRepositoryLoadError;
  deleting: number;
  tail: Promise<void>;
  inFlightTurns: number;
  outOfLeaseReservations: number;
  mutationGuards?: Set<ChatMutationGuard>;
  idleUnloadTimer?: ReturnType<typeof setTimeout>;
  publishTail: Promise<void>;
  pendingPublications: number;
  publishingWait?: ChatWaitOperation;
  previewReaders: Set<CapturedTranscriptPreview>;
  previewCloseFailure?: boolean;
  maintenanceChats: Set<string>;
  maintenanceDirtyChats: Set<string>;
  maintenanceDeferred: Set<string>;
  maintenanceCapacityChats: Set<string>;
  maintenanceImmediate?: ReturnType<typeof setImmediate>;
  maintenanceCapacityWake?: () => void;
  maintenanceFailure?: string;
  maintenanceFailedChatId?: string;
  journalIdleTimer?: ReturnType<typeof setTimeout>;
  journalCheckpointQueued?: boolean;
  formatReconcileQueued?: boolean;
  legacyCleanupSettled?: boolean;
  sweepLoading?: boolean;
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
  const owners: unknown = recovery.visualOwnersByChatId?.[chatId];
  return (
    typeof owners === 'object' &&
    owners !== null &&
    Object.prototype.hasOwnProperty.call(owners, visualId)
  );
}

async function childDirectories(directory: string): Promise<string[]> {
  try {
    return (
      await confinedFsFor(directory).readdir(directory, {
        withFileTypes: true,
      })
    )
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

function retainedTabs(
  indexes: Awaited<ReturnType<ChatStateV2Backend['load']>>,
): Pick<PersistedChatTab, 'id' | 'adhocMigrationSource'>[] {
  return [
    ...indexes.live.tabs,
    ...indexes.archive.archived.map((entry) => entry.tab),
  ];
}

async function verifyAdhocRuns(
  sourceScope: ChatScopeKey,
  destination: ScopeEntry,
  copies: readonly Pick<PersistedChatTab, 'id' | 'adhocMigrationSource'>[],
  check:
    | { missingRuns: ReadonlyMap<string, DelegationRun[]> }
    | {
        source: ScopeEntry;
        copyRuns: ReadonlyMap<string, DelegationRun[]>;
        copyStreams?: ReadonlyMap<string, DelegationStreamTarget[]>;
        kept?: Set<string>;
      },
): Promise<void> {
  const logs = destination.backend.storage.transcripts.delegations;
  for (const copy of copies) {
    const origin = copy.adhocMigrationSource;
    if (
      origin?.projectId !== sourceScope.projectId ||
      origin.worktreeId !== sourceScope.worktreeId
    )
      continue;
    const runs =
      'missingRuns' in check
        ? check.missingRuns.get(origin.tabId)
        : check.copyRuns.get(copy.id);
    const streams =
      'source' in check ? check.copyStreams?.get(copy.id) : undefined;
    if (!runs && !streams) continue;
    try {
      if (
        'source' in check &&
        !(await check.source.backend.listsDelegationChat(origin.tabId))
      )
        throw new Error('Missing migration source chat');
      if (
        'source' in check &&
        streams &&
        !(await check.source.backend.storesChildStreams(origin.tabId, streams))
      )
        throw new Error('Missing migration child stream');
      for (const run of runs ?? []) {
        if ('missingRuns' in check) {
          if (await logs.has(copy.id, run))
            throw new Error('Missing migration delegation log');
          continue;
        }
        const original =
          await check.source.backend.storage.transcripts.delegations.read(
            origin.tabId,
            run,
            { forMigration: true },
          );
        if (!original.length)
          throw new Error('Missing migration delegation log');
        if (check.kept) {
          const items = await logs.read(copy.id, run, { forMigration: true });
          const byId = new Map(original.map((item) => [item.id, item]));
          if (
            !items.length ||
            items.some(
              (item) =>
                canonicalJson(byId.get(item.id)) !== canonicalJson(item),
            )
          )
            throw new Error('Incomplete migration delegation log');
        }
      }
    } catch (error) {
      if (!('source' in check) || !check.kept) throw error;
      check.kept.add(copy.id);
    }
  }
}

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

const FIELDS_A_COPY_MAY_CHANGE: readonly (keyof PersistedChatTab)[] = [
  'role',
  'readOnly',
  'inputDelivery',
  'remoteTurnPendingBind',
  'transcript',
  'transcriptLoaded',
  'transcriptWindow',
  'unread',
  'unreadMarkedManually',
  'attentionDismissedAt',
  'markerRevision',
];

async function chatContentDigest(
  backend: ChatStateV2Backend,
  tab: PersistedChatTab,
  copyMessage?: (message: PersistedChatMessage) => PersistedChatMessage,
): Promise<string> {
  const hash = createHash('sha256');
  const add = (value: unknown): void => {
    hash.update(`${canonicalJson(value)}\n`);
  };
  const metadata = { ...tab };
  for (const field of FIELDS_A_COPY_MAY_CHANGE)
    Reflect.deleteProperty(metadata, field);
  add(metadata);

  const { artifacts } = backend.storage.transcripts;
  const verifyArtifacts = async (
    message: PersistedChatMessage,
  ): Promise<void> => {
    for (const block of message.blocks)
      for (const reference of storedArtifactRefsOf(block))
        await artifacts.verifyArtifact(tab.id, reference);
  };
  let hasDelegations = false;
  const targets = new Map<string, DelegationStreamTarget>();
  await backend.consumeTranscript(
    tab.id,
    true,
    async (messages) => {
      for await (const message of messages) {
        add(copyMessage ? copyMessage(message) : message);
        await verifyArtifacts(message);
        for (const block of message.blocks) {
          if (block.type !== 'delegated_agent_call') continue;
          hasDelegations = true;
          if (block.transcriptStore !== 'chat-stream-v2') continue;
          const { delegationId, runGeneration } = block;
          targets.set(canonicalJson([delegationId, runGeneration]), {
            kind: 'delegation',
            chatId: tab.id,
            delegationId,
            runGeneration,
          });
        }
      }
    },
    { excludeCommittedActiveEchoes: true },
  );
  if (!hasDelegations) return hash.digest('hex');

  for (const [key, target] of Array.from(targets)) {
    const stream = await backend.childStreamDescriptor(target);
    add([
      key,
      stream
        ? [
            stream.status,
            stream.committedRowCount,
            stream.committedByteLength,
            stream.committedSha256,
            stream.cardState,
          ]
        : null,
    ]);
  }
  await backend.consumeTranscript(
    tab.id,
    true,
    async (messages) => {
      for await (const message of messages) {
        if (message.parentBlockId === undefined) continue;
        add(message);
        await verifyArtifacts(message);
      }
    },
    { excludeCommittedActiveEchoes: true, inlineDelegationChildren: true },
  );
  return hash.digest('hex');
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

export interface TranscriptPreviewRead {
  committedIncluded: boolean;
  journalProjected?: boolean;
}

export interface TranscriptPreviewOptions {
  reuseCommittedPrefix?: (descriptor: TranscriptDescriptor) => boolean;
}

export class ChatStateV2Repository {
  private readonly scopes = new Map<string, ScopeEntry>();
  private readonly fencedStorageHolds = new Map<string, number>();
  private readonly wipedStorageRows = new Map<string, string>();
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
          } catch {}
        }
      }),
    );
    entry.publishTail = publication;
    await publication;
  }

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
      admitted.dirty.release();
    }
    await admitted.publication;
    await admitted.dirty.publication;
    return admitted.result;
  }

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
          } catch {}
        }
      }),
    );
    entry.publishTail = publication;
    return { release, publication };
  }
  private readonly sweepLocks = new Map<string, Promise<void>>();
  private readonly sweeps = new Set<Promise<void>>();
  private readonly removedTabWatches = new Set<{
    readonly directory: string;
    readonly removed: Set<string>;
  }>();
  private readonly visualStagingSweep: ChatVisualStagingSweep;
  private visualStagingSweepStarted = false;
  private readonly writer: {
    readonly writerPrincipal: ChatStorageWriterPrincipal;
    readonly ownershipRows?: readonly StorageOwnershipRow[];
  };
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

  private promotable(scope: ChatScopeKey): boolean {
    return scope.projectId !== SHARED_CONTAINER_VIEWER_PROJECT_ID;
  }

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
    } catch {}
  }

  private sendFormat4Telemetry(outcome: ChatFormat4Outcome): void {
    try {
      this.options.format4Telemetry?.(outcome);
    } catch {}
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
        } catch {}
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
        } catch {}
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
      } catch {}
  }

  private async tryPromote(
    entry: ScopeEntry,
    { includeViewer = false, format4 = false }: PromotionOptions = {},
  ): Promise<void> {
    if (!this.allowsStorageWrites()) return;
    if (!includeViewer && !this.promotable(entry.scope)) return;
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
      (format4 || entry.backend.wantsFormat4Promotion()) &&
      (await entry.store.format()) === 'v3'
    ) {
      noteReviewNamespaceEffect(entry.scope, 'promotion');
      await entry.backend.promoteToFormat4({ ignorePolicy: format4 });
    }
    await this.completeLegacyCleanup(entry);
  }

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
    } catch {}
  }

  private async reconcileFormat(
    entry: ScopeEntry,
    options: PromotionOptions = {},
  ): Promise<void> {
    entry.formatReconcileQueued = false;
    if (entry.lifecycle !== 'ready' || entry.deleting || !this.accepting)
      return;
    try {
      await this.tryPromote(entry, options);
    } catch (cause) {
      entry.lifecycle = 'recovery_error';
      if (cause instanceof ChatStorageNewerFormatError) {
        try {
          await this.recordNewerFormat(entry, entry.scope);
        } catch {}
      }
      this.reportStorageFailure({
        kind: 'load',
        error: cause,
        newerFormat: cause instanceof ChatStorageNewerFormatError,
      });
      const lasting =
        !isOperatingSystemFailure(cause) && !isConfinementError(cause);
      const error = new ChatStateRepositoryLoadError(
        `Unable to load chat scope ${entry.scope.projectId}/${entry.scope.worktreeId}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause, lasting },
      );
      if (lasting) entry.loadError = error;
      throw error;
    }
    this.scheduleJournalWork(entry);
  }

  private async matchFormat4Source(
    source: ChatStorageV2,
    entry: ScopeEntry,
    destination: ChatFormat4Destination | undefined,
  ): Promise<void> {
    if (
      !destination ||
      !this.options.enableFormat4 ||
      (await source.format()) !== 'v4' ||
      (await entry.store.format()) === 'v4'
    )
      return;
    if (destination === 'unused') {
      const indexes = await entry.backend.load();
      const open = [
        ...indexes.live.tabs,
        ...indexes.archive.archived.map((archive) => archive.tab),
      ].some((tab) => tab.transcript.hasActiveSidecar);
      if (open || holdsChatContent(indexes)) return;
    }
    await this.reconcileFormat(entry, { format4: true });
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
    entry.maintenanceFailure = undefined;
    entry.maintenanceFailedChatId = undefined;
  }

  private clearJournalIdleTimer(entry: ScopeEntry): void {
    if (entry.journalIdleTimer) clearTimeout(entry.journalIdleTimer);
    entry.journalIdleTimer = undefined;
  }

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
      entry.journalCheckpointQueued = false;
      this.reportStorageFailure({ kind: 'checkpoint', error });
    });
  }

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
      .then((): Promise<{ removed: number; remaining: number }> =>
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
      await confinedFsFor(scopeDirectory).lstat(
        join(scopeDirectory, 'visual-staging'),
      );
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
    if (readmit && entry?.lifecycle === 'disposed' && !entry.deleting)
      entry = undefined;
    if (!entry) {
      if (!this.accepting) throw new Error('Chat state repository is draining');
      const entryScope = {
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
      };
      entry = {
        scope: entryScope,
        store,
        paths,
        backend: this.createBackend(store, entryScope),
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
      registerChatStorageScope(store.directory, entryScope);
    }
    return entry;
  }
  private serializedPair<T>(
    source: ScopeEntry,
    destination: ScopeEntry,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (source === destination)
      throw new Error('Cross-scope copy requires distinct scopes');
    const ordered = [source, destination].sort((a, b) =>
      a.store.directory.localeCompare(b.store.directory),
    );
    return this.serialized(ordered[0], () =>
      this.serialized(ordered[1], operation),
    );
  }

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
      } catch {}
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
      } catch {}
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
    initializeAbsent = false,
  ): Promise<void> {
    if (this.botScopeNeedsGuard(scope, entry))
      await this.guardBotScope(scope, entry);
    if (this.deletedWhileServing(entry)) {
      this.markAbsent(entry);
      return;
    }
    if (entry.lifecycle === 'disposed' || entry.lifecycle === 'draining')
      throw scopeDrainingError();
    if (entry.lifecycle === 'ready') return;
    if (!initializeAbsent && !(await this.canInitialize(entry))) {
      this.markAbsent(entry);
      return;
    }
    if (entry.absent) {
      entry.backend = this.createBackend(entry.store, scope);
      entry.absent = false;
    }
    if (entry.loadError) throw entry.loadError;
    if (!entry.loading) {
      entry.lifecycle = 'loading';
      entry.loading = (async (): Promise<void> => {
        let transient = false;
        try {
          if (scope.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
            await ensureCodeReviewNamespaceQualification();
            noteCodeReviewNamespaceEffect('cold_load');
          }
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
          const records = (await hasDelegationRecoveryRecords(scope))
            ? await loadDelegationRecoveryRecords(scope)
            : [];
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
          await this.tryPromote(entry);
          await this.requestArtifactMaintenance(entry);
          this.scheduleJournalWork(entry);
        } catch (cause) {
          entry.visualStaging = undefined;
          entry.lifecycle = 'recovery_error';
          if (cause instanceof ChatStorageNewerFormatError) {
            try {
              await this.recordNewerFormat(entry, scope);
            } catch {}
          }
          this.reportStorageFailure({
            kind: 'load',
            error: cause,
            newerFormat: cause instanceof ChatStorageNewerFormatError,
          });
          const lasting =
            !transient &&
            !isOperatingSystemFailure(cause) &&
            !isConfinementError(cause) &&
            !isChatScopeSecureStorageUnavailable(cause) &&
            !isChatScopeWriterUnavailable(cause);
          const error = new ChatStateRepositoryLoadError(
            `Unable to load chat scope ${scope.projectId}/${scope.worktreeId}: ${cause instanceof Error ? cause.message : String(cause)}`,
            { cause, lasting },
          );
          if (lasting) entry.loadError = error;
          throw error;
        } finally {
          entry.loading = undefined;
        }
      })();
    }
    await entry.loading;
    this.startVisualStagingSweep();
  }

  private markAbsent(entry: ScopeEntry): void {
    entry.backend = new ChatStateV2Backend(entry.store, {
      ...this.writer,
      readOnlyEmpty: true,
    });
    entry.absent = true;
  }

  private deletedWhileServing(entry: ScopeEntry): boolean {
    return (
      entry.lifecycle === 'disposed' && entry.deleted === true && this.accepting
    );
  }

  private allowsStorageWrites(): boolean {
    return this.storageWritesAllowed;
  }

  public ownsChatStorage(): boolean {
    return this.allowsStorageWrites();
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
  private publish(entry: ScopeEntry, commit: ChatStateCommit): Promise<void> {
    return this.orderedPublication(entry, commit, undefined);
  }

  private reservePublication(
    entry: ScopeEntry,
    commit: ChatStateCommit,
    durable: Promise<void> | undefined,
    diagnostic?: ChatStateStorageDiagnostic,
  ): Promise<void> {
    return this.orderedPublication(entry, commit, durable, diagnostic);
  }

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
    } catch {}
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
    if (
      this.fencedStorageHolds.has(entry.store.directory) &&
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
    if (
      this.options.isRetiringWorkEntry &&
      (await this.storageMissingOnDisk(entry)) &&
      (await this.options.isRetiringWorkEntry(entry.scope))
    )
      return false;
    if (await anyPathExists([entry.store.directory])) return true;
    const { projectId, worktreeId } = entry.scope;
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
    if (projectId === PIPELINE_EDITOR_PROJECT_ID) return true;
    if (
      isBotProjectId(projectId) ||
      chatScopeWithoutWorktreeRows(projectId, worktreeId) !== null
    )
      return true;
    if (
      projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
      projectId === PLAN_EXPLORE_CHAT_PROJECT_ID
    )
      return anyPathExists([
        entry.paths.tabs,
        entry.paths.archives,
        entry.paths.journal,
      ]);
    const cached = this.cachedWorktreeRow(entry.scope);
    if (
      cached &&
      !isWorkspaceWorktreeRecentlyRemoved(
        projectId,
        cached.uuid,
        cached.createdAt,
      )
    )
      return !(await this.wipedForRow(entry, cached));
    const read = await readWorkspaceWorktreesDetailed(projectId, {
      persistRemovalCleanup: false,
    });
    const listed = read.worktrees.find(
      (row) =>
        row.uuid === worktreeId || worktreeStorageKeyOfRow(row) === worktreeId,
    );
    if (listed) return !(await this.wipedForRow(entry, listed));
    if (read.authority === 'unreadable' || read.authority === 'partial')
      throw new Error('Unable to verify chat worktree scope');
    this.wipedStorageRows.delete(entry.store.directory);
    return false;
  }

  private async wipedForRow(
    entry: ScopeEntry,
    row: { readonly uuid: string; readonly createdAt: string },
  ): Promise<boolean> {
    const { directory } = entry.store;
    const wiped = this.wipedStorageRows.get(directory);
    if (wiped === undefined) return false;
    if (
      wiped === worktreeRowIdentity(row) &&
      (await this.storageMissingOnDisk(entry))
    )
      return true;
    this.wipedStorageRows.delete(directory);
    return false;
  }

  private cachedWorktreeRow({
    projectId,
    worktreeId,
  }: ChatScopeKey): ReturnType<typeof worktreeRowFor> {
    return (
      worktreeRowFor(projectId, worktreeId) ??
      worktreeRowFor(projectId, worktreeIdForStorageKey(projectId, worktreeId))
    );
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

  private async assertWritableAdmitted(
    entry: ScopeEntry,
    allowDuringScopeDeletion = false,
  ): Promise<void> {
    await this.assertWritesOpen(entry, allowDuringScopeDeletion);
    const { directory } = entry.store;
    if (!allowDuringScopeDeletion && !this.fencedStorageHolds.has(directory))
      this.wipedStorageRows.delete(directory);
  }

  private async assertWritesOpen(
    entry: ScopeEntry,
    allowDuringScopeDeletion = false,
  ): Promise<void> {
    this.assertWritable(entry, allowDuringScopeDeletion);
    if (allowDuringScopeDeletion || !this.options.isRetiringWorkEntry) return;
    if (await this.options.isRetiringWorkEntry(entry.scope))
      throw new Error('Chat scope is being deleted');
  }

  private assertPresent(entry: ScopeEntry): void {
    if (entry.absent) throw new Error('Chat scope is being deleted');
  }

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
    options: {
      readonly initializeIfMissing?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<CanonicalChatState> {
    const entry = this.entry(scope);
    const migration = selection.adhocMigration;
    const discovery =
      migration && 'sourceStreams' in migration ? migration : undefined;
    const destination =
      discovery?.destination && this.entry(discovery.destination);
    const read = async (): Promise<CanonicalChatState> => {
      options.signal?.throwIfAborted();
      if (
        options.initializeIfMissing === false &&
        (await this.neverStored(scope, entry))
      )
        return this.emptyBackend(entry).state(selection);
      await this.load(scope, entry);
      options.signal?.throwIfAborted();
      if (migration && entry.outOfLeaseReservations)
        throw new Error('Migration cannot verify a pending delegation append');
      if (!discovery?.destination || !destination)
        return entry.backend.state(selection);

      const missingRuns = new Map<string, DelegationRun[]>();
      const state = await entry.backend.state({
        ...selection,
        adhocMigration: { ...discovery, missingRuns },
      });
      if (missingRuns.size) {
        await this.load(discovery.destination, destination);
        await verifyAdhocRuns(
          scope,
          destination,
          retainedTabs(await destination.backend.load()),
          { missingRuns },
        );
      }
      return state;
    };
    return destination
      ? this.serializedPair(entry, destination, read)
      : this.serialized(entry, read);
  }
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
  public async readLegacyTabsMetadataIfV1(
    scope: ChatScopeKey,
  ): Promise<ChatTabsFile | undefined> {
    const paths = this.resolve(scope);
    const store = ChatStorageV2.fromLegacyPaths(paths, {
      maxManifestVersion: 4,
    });
    if ((await store.authority()) !== 'v1') return undefined;
    const legacy = await readLegacyChatTabsMetadata(paths, {
      sealed: store.sealing.sealed,
    });
    return (await store.authority()) === 'v1' ? legacy : undefined;
  }

  public isAbsentScope(scope: ChatScopeKey): boolean {
    return this.entry(scope, false).absent === true;
  }
  private async neverStored(
    scope: ChatScopeKey,
    entry: ScopeEntry,
  ): Promise<boolean> {
    const deleted = entry.lifecycle === 'disposed' && this.accepting;
    if (!((entry.lifecycle === 'unloaded' && !entry.loadError) || deleted))
      return false;
    if (this.botScopeNeedsGuard(scope, entry))
      await this.guardBotScope(scope, entry);
    return this.storageMissingOnDisk(entry);
  }

  private emptyBackend(entry: ScopeEntry): ChatStateV2Backend {
    return new ChatStateV2Backend(entry.store, {
      ...this.writer,
      readOnlyEmpty: true,
    });
  }

  private async readBackend(
    scope: ChatScopeKey,
    entry: ScopeEntry,
  ): Promise<ChatStateV2Backend> {
    if (
      this.writer.writerPrincipal === 'daemon' &&
      (await this.neverStored(scope, entry))
    )
      return this.emptyBackend(entry);
    await this.load(scope, entry);
    return entry.backend;
  }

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
        await confinedFsFor(dirname(path)).lstat(path);
        return false;
      } catch (error) {
        if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
      }
    }
    return (
      !(await entry.store.holds(...INDEX_FILE_NAMES)) ||
      (await inventoryLegacyFamilyFiles(entry.paths)).length > paths.length * 2
    );
  }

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

  public async holdFencedRevision(
    scope: ChatScopeKey,
  ): Promise<{ revision: number; release: () => void }> {
    const entry = this.entry(scope);
    const key = entry.store.directory;
    this.fencedStorageHolds.set(
      key,
      (this.fencedStorageHolds.get(key) ?? 0) + 1,
    );
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const remaining = (this.fencedStorageHolds.get(key) ?? 1) - 1;
      if (remaining > 0) this.fencedStorageHolds.set(key, remaining);
      else this.fencedStorageHolds.delete(key);
    };
    try {
      const revision = await this.serialized(entry, async () => {
        if (await this.scopeStorageMissing(scope)) return 0;
        await this.load(scope, entry);
        return entry.backend.revision();
      });
      return { revision, release };
    } catch {
      return { revision: 0, release };
    }
  }
  public async generationStoreReadiness(scope: ChatScopeKey): Promise<{
    formatVersion: 1 | 2 | 3 | 4;
    enableFormat4: boolean;
    promotes: boolean;
  }> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      const wantsPromotion = async (): Promise<boolean> =>
        (await entry.store.format()) === 'v3' &&
        this.promotable(scope) &&
        entry.backend.wantsFormat4Promotion();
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
      const actual = await entry.backend.revision();
      if (expected !== undefined && expected !== actual)
        throw new ChatStateRevisionConflictError(expected, actual);
      return actual;
    });
  }
  private async recovery(scope: ChatScopeKey): Promise<ChatRecoveryIndex> {
    const entry = this.entry(scope);
    return this.serialized(entry, () => this.loadRecovery(scope, entry));
  }
  public async hasSecretClose(
    scope: ChatScopeKey,
    id: string,
  ): Promise<boolean> {
    return (await this.recovery(scope)).secretCloseIds?.includes(id) ?? false;
  }
  private async loadRecovery(
    scope: ChatScopeKey,
    entry: ScopeEntry,
  ): Promise<ChatRecoveryIndex> {
    await this.load(scope, entry);
    return entry.backend.recovery();
  }
  public async getReceipt(
    scope: ChatScopeKey,
    commandId: string,
    options: { readonly initializeIfMissing?: boolean } = {},
  ): Promise<PersistedCommandReceipt | undefined> {
    const entry = this.entry(scope);
    const recovery = await this.serialized(entry, async () =>
      options.initializeIfMissing === false &&
      (await this.neverStored(scope, entry))
        ? undefined
        : this.loadRecovery(scope, entry),
    );
    return recovery?.receipts.find(
      (receipt) => receipt.commandId === commandId,
    );
  }
  public async getChatCopyRecord(
    scope: ChatScopeKey,
    chatId: string,
    options: { readonly initializeIfMissing?: boolean } = {},
  ): Promise<ChatCopyRecord | undefined> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      if (
        options.initializeIfMissing === false &&
        (await this.neverStored(scope, entry))
      )
        return undefined;
      await this.load(scope, entry);
      return entry.backend.copyRecord(chatId);
    });
  }
  public async inspectTurnLaunchAttempts(
    scope: ChatScopeKey,
  ): Promise<unknown> {
    const directory = ChatStorageV2.fromLegacyPaths(
      this.resolve(scope),
    ).directory;
    const entry = this.scopes.get(directory);
    if (!entry || entry.lifecycle !== 'ready') return undefined;
    return this.serialized(entry, async () => {
      if (
        !this.accepting ||
        entry.deleting ||
        entry.lifecycle !== 'ready' ||
        this.scopes.get(directory) !== entry
      )
        return undefined;
      return (await entry.backend.recovery()).turnLaunchAttempts;
    });
  }

  public async getTurnLaunchAttempts(
    scope: ChatScopeKey,
    options: { readonly initializeIfMissing?: boolean } = {},
  ): Promise<unknown> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      if (
        options.initializeIfMissing === false &&
        (await this.neverStored(scope, entry))
      )
        return undefined;
      return (await this.loadRecovery(scope, entry)).turnLaunchAttempts;
    });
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
  public async recordedMutationIds(
    scope: ChatScopeKey,
  ): Promise<readonly string[]> {
    return (await this.recovery(scope)).mutationIds;
  }
  public async hasRemovedTab(
    scope: ChatScopeKey,
    tabId: string,
  ): Promise<boolean> {
    return (await this.recovery(scope)).removedTabIds.includes(tabId);
  }
  public watchRemovedTabs(scope: ChatScopeKey): {
    removed(tabId: string): boolean;
    stop(): void;
  } {
    const watch = {
      directory: this.entry(scope).store.directory,
      removed: new Set<string>(),
    };
    this.removedTabWatches.add(watch);
    return {
      removed: (tabId) => watch.removed.has(tabId),
      stop: () => {
        this.removedTabWatches.delete(watch);
      },
    };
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
    callerScope: ChatScopeKey,
    build: (
      current: CanonicalChatState,
      revision: number,
      context: ChatStateTransactionContext,
    ) => ChatCoreMutation[] | Promise<ChatCoreMutation[]>,
    options: ChatStateTransactionOptions,
    visualAdmission?: { resolveToolKey: VisualToolIdentityResolver },
  ): Promise<ChatStateCommit> {
    const scope = scopeIdentity(callerScope);
    const {
      onQueued,
      requireDurableState,
      trustedPrimaryRoleChange,
      allowPrimaryScopeDeletion,
      terminalPrompt,
      unsentRemoteInputId,
      turnStart,
      refusedAnswer,
      ...mutationOptions
    } = options;
    const entry = this.entry(scope);
    this.assertWritable(entry, options.allowDuringScopeDeletion);
    const migration = options.adhocMigration;
    const protection =
      migration && 'removal' in migration
        ? {
            ...migration,
            copyRuns: new Map<string, DelegationRun[]>(),
            copyStreams: new Map<string, DelegationStreamTarget[]>(),
          }
        : undefined;
    const sourceEntry = protection && this.entry(protection.removal.source);
    if (protection) mutationOptions.adhocMigration = protection;
    const tracked: typeof build = async (current, revision, context) => {
      if (
        sourceEntry &&
        protection?.removal.undo &&
        (protection.copyRuns.size || protection.copyStreams.size)
      ) {
        await this.load(protection.removal.source, sourceEntry);
        await verifyAdhocRuns(
          protection.removal.source,
          entry,
          current.tabsFile.tabs,
          {
            source: sourceEntry,
            copyRuns: protection.copyRuns,
            copyStreams: protection.copyStreams,
            kept: protection.protectedCopies,
          },
        );
      }
      const afterMarks: (() => void)[] = [];
      const admit = async (
        built: ChatCoreMutation[],
      ): Promise<ChatCoreMutation[]> => {
        if (built.length > 0)
          for (const guard of entry.mutationGuards ?? []) guard(current, built);
        if (this.options.prepareTabCreation) {
          for (const mutation of built) {
            if (mutation.type !== 'tab.created') continue;
            const applied = this.options.prepareTabCreation(
              scope,
              mutation.tab.id,
            );
            if (!applied) continue;
            const previous = mutationOptions.onApplied;
            mutationOptions.onApplied = (): void => {
              applied();
              previous?.();
            };
          }
        }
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
        if (
          containsRemoval &&
          sourceEntry &&
          protection?.copyRuns.size &&
          !protection.removal.undo
        ) {
          await this.load(protection.removal.source, sourceEntry);
          const removed = new Set(
            mutations.flatMap((m) =>
              m.type === 'tab.removed' ? [m.tabId] : [],
            ),
          );
          await verifyAdhocRuns(
            protection.removal.source,
            entry,
            current.tabsFile.tabs.filter((tab) => removed.has(tab.id)),
            { source: sourceEntry, copyRuns: protection.copyRuns },
          );
        }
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
        return withRemoteTurnLatch(
          current,
          mutations,
          terminalPrompt,
          unsentRemoteInputId,
          turnStart,
          refusedAnswer,
        );
      };
      const built = build(current, revision, {
        ...context,
        storageDirectory: entry.store.directory,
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
      const revision = await entry.backend.revision();
      if (
        options.expectedRevision !== undefined &&
        options.expectedRevision !== revision &&
        !(await entry.backend.recovery()).mutationIds.includes(
          options.mutationId ?? '',
        )
      )
        throw new ChatStateRevisionConflictError(
          options.expectedRevision,
          revision,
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
      if (options.adhocMigration && entry.outOfLeaseReservations)
        throw new Error('Migration cannot verify a pending delegation append');
      mutationOptions.mutationId ??= this.options.createId?.() ?? randomUUID();
      const { commit: result, durable } = await entry.backend.admit(
        tracked,
        mutationOptions,
        providerAdmission,
      );
      if (result.applied) {
        for (const watch of this.removedTabWatches)
          if (watch.directory === entry.store.directory)
            for (const mutation of result.record.mutations)
              if (mutation.type === 'tab.removed')
                watch.removed.add(mutation.tabId);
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
    const admitted = sourceEntry
      ? this.serializedPair(sourceEntry, entry, turn)
      : this.leaseTurn(
          entry,
          !requireDurableState &&
            !options.beforePublish &&
            !options.preparePublish &&
            !options.onPublished,
          turn,
        );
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
    if (durable) {
      await durable;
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
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      journalBytes: 0,
      recordCount: 1,
    };
  }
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
    } catch {}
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
      } catch {}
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
      const backend = await this.readBackend(scope, entry);
      return backend.page(chatId, before, expectedRevision, options);
    });
  }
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
  public async pageWithState<T>(
    scope: ChatScopeKey,
    chatId: string,
    selection: ChatReadSelection,
    derive: (state: CanonicalChatState, page: TranscriptPage) => T,
    before?: number,
    expectedRevision?: number,
    options: TranscriptViewRequest & Partial<ChatTranscriptPageRequest> = {},
  ): Promise<{ page: TranscriptPage; value: T }> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      await this.load(scope, entry);
      const page = await entry.backend.page(
        chatId,
        before,
        expectedRevision,
        options,
      );
      const value = derive(await entry.backend.state(selection), page);
      return { page, value };
    });
  }
  public async hasMessage(
    scope: ChatScopeKey,
    chatId: string,
    messageId: string,
    options: { readonly initializeIfMissing?: boolean } = {},
  ): Promise<boolean> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      if (
        options.initializeIfMissing === false &&
        (await this.neverStored(scope, entry))
      )
        return false;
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
    if (
      this.writer.writerPrincipal === 'daemon' &&
      entry.lifecycle === 'unloaded' &&
      (await this.neverStored(scope, entry))
    ) {
      entry.backend = this.emptyBackend(entry);
      entry.absent = true;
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
      rethrowConfinementError(error);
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

  public async someLiveMessage(
    scope: ChatScopeKey,
    chatId: string,
    matches: (message: PersistedChatMessage) => boolean,
  ): Promise<
    | { readonly kind: 'cold' }
    | { readonly kind: 'unknown' }
    | { readonly kind: 'read'; readonly found: boolean }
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
      return entry.backend.someLiveMessage(chatId, matches);
    });
  }

  public async hasRegisteredChildStream(
    scope: ChatScopeKey,
    target: TranscriptTarget,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const entry = this.entry(scope);
    return this.serialized(entry, async () => {
      signal?.throwIfAborted();
      await this.load(scope, entry);
      signal?.throwIfAborted();
      return entry.backend.hasRegisteredChildStream(target);
    });
  }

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

          for (const message of active)
            if (!(await reader.hasCommittedMessage(message.id)))
              return { committed: true, last: false };
          return { committed: true, last: true };
        },
      );
    });
  }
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
      const backend = await this.readBackend(scope, entry);
      return backend.toolOutput(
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
      const backend = await this.readBackend(scope, entry);
      return backend.content(request, signal);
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
      signal?.throwIfAborted();
      const backend = await this.readBackend(scope, entry);
      return backend.blocks(request, signal);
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
      const backend = await this.readBackend(scope, entry);
      return backend.visual(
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
          } catch {}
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
    const entry = this.entry(scope, false);
    return this.serialized(entry, async () => {
      const captured = (await destination.authority()) === 'v2';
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
          await captureExecutor(destination, destination);
          return;
        }
        await captureExecutor(entry.store, destination);
      } finally {
        if (capture) {
          capture.releaseJournal();
          await releaseChatScopeWriterLock(destination.directory);
        }
      }
    });
  }

  private stagedStorage(workspaceRoot: string, scopeId: string): ChatStorageV2 {
    return new ChatStorageV2(workspaceRoot, scopeId);
  }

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

  public async readArchivedScope(
    workspaceRoot: string,
    scopeId: string,
  ): Promise<
    Pick<CanonicalChatState, 'tabsFile' | 'archivesFile'> | undefined
  > {
    const source = this.stagedStorage(workspaceRoot, scopeId);
    if ((await source.authority()) !== 'v2') return undefined;
    return new ChatStateV2Backend(source, this.writer).committedState({
      chatIds: [],
    });
  }

  public async importStagedScope(
    scope: ChatScopeKey,
    workspaceRoot: string,
    scopeId: string,
    metadata: CopiedChatFiles,
    options: ChatStorageImportOptions = {},
    guard: { readonly format4Destination?: ChatFormat4Destination } = {},
  ): Promise<void> {
    await this.importScope(
      scope,
      this.stagedStorage(workspaceRoot, scopeId),
      metadata,
      options,
      { ...guard, refuseExistingIds: true, keepDestinationActivation: true },
    );
  }

  private prepareImportedTabs(
    scope: ChatScopeKey,
    metadata: Pick<CanonicalChatState, 'tabsFile'>,
    previous?: () => void,
  ): (() => void) | undefined {
    if (!this.options.prepareTabCreation) return previous;
    const confirmed: Array<() => void> = [];
    for (const tab of metadata.tabsFile.tabs) {
      const applied = this.options.prepareTabCreation(scope, tab.id);
      if (applied) confirmed.push(applied);
    }
    if (!confirmed.length) return previous;
    return (): void => {
      for (const apply of confirmed) apply();
      previous?.();
    };
  }

  private async importWithSandboxBindings(
    scope: ChatScopeKey,
    backend: ChatStateV2Backend,
    source: ChatStorageV2,
    metadata: CopiedChatFiles,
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
    metadata: CopiedChatFiles,
    options: ChatStorageImportOptions = {},
    guard: {
      readonly refuseExistingIds?: boolean;
      readonly keepDestinationActivation?: boolean;
      readonly format4Destination?: ChatFormat4Destination;
    } = {},
  ): Promise<void> {
    const entry = this.entry(scope);
    const { commit, published } = await this.serialized(entry, async () => {
      await this.assertWritableAdmitted(entry);
      await this.load(scope, entry);
      this.assertPresent(entry);
      const current = await entry.backend.load();
      const replay = current.recovery.mutationIds.includes(
        options.mutationId ?? '',
      );
      if (!replay) {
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
        const held = guard.refuseExistingIds
          ? heldChatIds(current, metadata)
          : [];
        if (held.length > 0) throw new ChatScopeChatExistsError(held);
        await this.matchFormat4Source(source, entry, guard.format4Destination);
      }
      const journaled = entry.backend.isDeltaJournal();
      const written =
        guard.keepDestinationActivation && options.merge
          ? withDestinationActivation(metadata, current.live)
          : metadata;
      const onJournalDurable = replay
        ? options.onJournalDurable
        : this.prepareImportedTabs(scope, written, options.onJournalDurable);
      markImportedApprovalState(scope, written);
      const result = await this.importWithSandboxBindings(
        scope,
        entry.backend,
        source,
        written,
        { ...options, onJournalDurable },
      );
      if (result.applied) await this.requestArtifactMaintenance(entry);
      const imported = { ...result, ...scope };
      return {
        commit: imported,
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
    return format === 'v4' ? undefined : 'format_pending';
  }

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

  public async archiveHoldsEveryChat(
    sourceScope: ChatScopeKey,
    archiveScope: ChatScopeKey,
    copyMessage: (message: PersistedChatMessage) => PersistedChatMessage,
  ): Promise<boolean> {
    const source = this.entry(sourceScope);
    const archive = this.entry(archiveScope);
    return this.serializedPair(source, archive, async () => {
      await this.assertWritableAdmitted(archive);
      await this.assertWritableAdmitted(source);
      await this.load(sourceScope, source);
      await this.load(archiveScope, archive);
      await source.backend.flush();
      if (
        source.outOfLeaseReservations > 0 ||
        hasUnsettledArchiveRuntime(await source.backend.load())
      )
        return false;
      const held = await archive.backend.state({ chatIds: [] });
      const copies = new Map(
        held.archivesFile.archived.map(({ tab }) => [tab.id, tab]),
      );
      const current = await source.backend.state({ chatIds: [] });
      const pairs: { tab: PersistedChatTab; copy: PersistedChatTab }[] = [];
      for (const tab of [
        ...current.tabsFile.tabs,
        ...current.archivesFile.archived.map((entry) => entry.tab),
      ]) {
        if (tab.kind === 'file') continue;
        const copy = copies.get(tab.id);
        if (copy?.readOnly !== true) return false;
        pairs.push({ tab, copy });
      }
      for (const { tab, copy } of pairs)
        if (
          (await chatContentDigest(source.backend, tab, copyMessage)) !==
          (await chatContentDigest(archive.backend, copy))
        )
          return false;
      return pairs.length > 0;
    });
  }

  public async chatsArchiveLacks(
    sourceScope: ChatScopeKey,
    archiveScope: ChatScopeKey,
    copyMessage: (message: PersistedChatMessage) => PersistedChatMessage,
  ): Promise<ReadonlySet<string> | undefined> {
    const source = this.entry(sourceScope);
    const archive = this.entry(archiveScope);
    return this.serializedPair(source, archive, async () => {
      await this.assertWritableAdmitted(archive);
      await this.assertWritableAdmitted(source);
      await this.load(sourceScope, source);
      await this.load(archiveScope, archive);
      await source.backend.flush();
      const held = await archive.backend.state({ chatIds: [] });
      const copies = new Map(
        [
          ...held.tabsFile.tabs,
          ...held.archivesFile.archived.map((entry) => entry.tab),
        ].map((tab) => [tab.id, tab]),
      );
      const current = await source.backend.state({ chatIds: [] });
      const lacking = new Set<string>();
      for (const tab of [
        ...current.tabsFile.tabs,
        ...current.archivesFile.archived.map((entry) => entry.tab),
      ]) {
        if (tab.kind === 'file') continue;
        const copy = copies.get(tab.id);
        if (copy === undefined) lacking.add(tab.id);
        else if (
          copy.readOnly !== true ||
          (await chatContentDigest(source.backend, tab, copyMessage)) !==
            (await chatContentDigest(archive.backend, copy))
        )
          return undefined;
      }
      return lacking;
    });
  }

  public async copyChats(
    sourceScope: ChatScopeKey,
    destinationScope: ChatScopeKey,
    metadata: CopiedChatFiles,
    sourceChatIds?: Readonly<Record<string, string>>,
    transformMessage?: ChatStorageImportOptions['transformMessage'],
    throughMessageIds?: ChatStorageImportOptions['throughMessageIds'],
    beforePublish?: (
      sourceTabs: readonly (Pick<
        PersistedChatTab,
        'id' | 'approvalMode' | 'unacceptedTurnEnds' | 'turnEnds'
      > & {
        readonly transcript: {
          readonly hasActiveSidecar: boolean;
          readonly hasOrdinaryActiveRows?: boolean;
        };
      })[],
      source: {
        readonly runtimeByChatId: CanonicalChatState['runtimeByChatId'];
        readonly turnLaunchAttempts: unknown;
      },
    ) => void,
    preparePublish?: ChatStorageImportOptions['preparePublish'],
    purpose: 'fork' | 'move' = 'move',
    guard: {
      readonly refuseExistingIds?: boolean;
      readonly requestKey?: string;
      readonly keepDestinationActivation?: boolean | 'prefer-existing';
      readonly format4Destination?: ChatFormat4Destination;
      readonly libraryArchive?: WorkflowLibraryArchivePermit;
    } = {},
  ): Promise<void> {
    const source = this.entry(sourceScope);
    const destination = this.entry(destinationScope);
    const { commit, published } = await this.serializedPair(
      source,
      destination,
      async () => {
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
        const captured = new Map<string, TranscriptStreamDescriptor[]>();
        const streamIdentity =
          (await source.store.format()) === 'v4'
            ? await capturedStreamIdentity(
                join(source.store.directory, 'transcripts'),
                source.backend.storage.transcripts,
                streamParents,
                (id, descriptor) => {
                  const streams = captured.get(id) ?? [];
                  streams.push(descriptor);
                  captured.set(id, streams);
                },
              )
            : [];
        const pending = new Map<string, CopySource>();
        for (const tab of tabs) {
          const from: CopySource | undefined = tab.adhocMigrationSource;
          if (from?.tabSha256 === 'pending') pending.set(tab.id, from);
        }
        const copyingAdhocStreams = Array.from(pending.keys()).some((id) =>
          captured.has(id),
        );
        const verifyCopies = async (): Promise<void> => {
          if (source.outOfLeaseReservations)
            throw new Error(
              'Migration cannot verify a pending delegation append',
            );
          const log = source.backend.storage.transcripts;
          for (const parent of streamParents) {
            const { sourceChatId, targetChatId } = parent;
            const from = pending.get(targetChatId);
            if (!from) continue;
            const streams = captured.get(targetChatId) ?? [];
            const legacyRuns = new Map<string, DelegationRun>();
            const targets = await keptStreamTargets(log, parent, legacyRuns);
            const stagedVersion = legacyRuns.size
              ? await adhocStreamVersion(
                  streams,
                  legacyRuns,
                  destination.backend.storage.transcripts.delegations,
                  targetChatId,
                )
              : from.streamVersion;
            const missing: DelegationRun[] = [];
            const sourceVersion = await adhocStreamVersion(
              streams,
              legacyRuns,
              log.delegations,
              sourceChatId,
              missing,
            );
            if (
              targets.length !== streams.length ||
              stagedVersion !== sourceVersion ||
              sourceVersion !== from.streamVersion
            )
              throw new Error(
                'Migration child transcripts changed during copy',
              );
            if (missing.length)
              await verifyAdhocRuns(
                sourceScope,
                destination,
                retainedTabs(destinationIndexes),
                { missingRuns: new Map([[sourceChatId, missing]]) },
              );
          }
          await preparePublish?.();
        };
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
        const replay =
          destinationIndexes.recovery.mutationIds.includes(mutationId);
        if (!replay) {
          const held = guard.refuseExistingIds
            ? heldChatIds(destinationIndexes, metadata)
            : [];
          if (held.length > 0) throw new ChatScopeChatExistsError(held);
          await this.matchFormat4Source(
            source.store,
            destination,
            guard.format4Destination ??
              (copyingAdhocStreams ? 'any' : undefined),
          );
        }
        const journaled = destination.backend.isDeltaJournal();
        const readOnlyArchive =
          sourceScope.projectId === PIPELINE_EDITOR_PROJECT_ID &&
          isReadOnlyWorkflowArchiveScope(
            destinationScope.projectId,
            destinationScope.worktreeId,
          ) &&
          metadata.tabsFile.tabs.length === 0 &&
          metadata.archivesFile.archived.every(({ tab }) => tab.readOnly);
        const result = await this.importWithSandboxBindings(
          destinationScope,
          destination.backend,
          source.store,
          guard.keepDestinationActivation
            ? withDestinationActivation(
                metadata,
                destinationIndexes.live,
                guard.keepDestinationActivation === 'prefer-existing',
              )
            : metadata,
          {
            merge: true,
            mutationId,
            onJournalDurable: replay
              ? undefined
              : this.prepareImportedTabs(destinationScope, metadata),
            sourceChatIds,
            settleFork: sourceChatIds !== undefined,
            readOnlyArchive,
            ...(readOnlyArchive && { libraryArchive: guard.libraryArchive }),
            transformMessage,
            throughMessageIds,
            preparePublish: pending.size ? verifyCopies : preparePublish,
            beforePublish:
              beforePublish === undefined
                ? undefined
                : (): void =>
                    beforePublish(entries, {
                      runtimeByChatId: indexes.live.runtimeByChatId,
                      turnLaunchAttempts: indexes.recovery.turnLaunchAttempts,
                    }),
          },
        );
        if (result.applied)
          await this.requestArtifactMaintenance(destination, ids);
        const copied = { ...result, ...destinationScope };
        return {
          commit: copied,
          published:
            journaled && copied.applied
              ? this.reservePublication(destination, copied, undefined)
              : undefined,
        };
      },
    );
    this.scheduleJournalWork(source);
    this.scheduleJournalWork(destination);
    if (published) await published;
    else if (commit.applied) await this.publish(destination, commit);
  }

  public async replaceCompatibilityTabs(
    scope: ChatScopeKey,
    incoming: ChatTabsFile,
    options: {
      expectedRevision?: number;
      protectAdhocCopies?: AdhocCopyRemoval;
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
    const protectedCopies = options.protectAdhocCopies
      ? new Set<string>()
      : undefined;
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
        for (const id of Array.from(removed)) {
          if (protectedCopies?.has(id)) {
            if (options.protectAdhocCopies?.undo) continue;
            throw new Error('Migration copy changed during removal');
          }
          if (current.tabsFile.tabs.some((tab) => tab.id === id))
            mutations.push({ type: 'tab.removed', tabId: id });
        }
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
          const retained = (id: string): boolean =>
            removed.has(id) && protectedCopies?.has(id) === true;
          if (retained(current.tabsFile.activeTabId)) return mutations;
          const remembered = current.tabsFile.lastActiveEditableChatId;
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
            lastActiveEditableChatId:
              remembered && retained(remembered)
                ? remembered
                : incoming.lastActiveEditableChatId,
            lastActiveChatProvider: incoming.lastActiveChatProvider,
          });
        }
        return mutations;
      },
      {
        source: options.source ?? 'import',
        expectedRevision: options.expectedRevision,
        mutationId: options.mutationId,
        fullTranscript: options.authoritative,
        adhocMigration: protectedCopies &&
          options.protectAdhocCopies && {
            protectedCopies,
            removal: options.protectAdhocCopies,
          },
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
      if (options.allowDuringScopeDeletion && this.deletedWhileServing(entry))
        return;
      await this.assertWritesOpen(entry, options.allowDuringScopeDeletion);
      await this.load(scope, entry);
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
        } catch {}
        try {
          await entry.backend.disposeArtifactMaintenance();
        } catch (error) {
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
      await admitChatStorageWriter(entry.store.directory, this.writer);
      await assertPathConfined(entry.store.manifestPath);
      await assertPathConfined(entry.store.directory);
      await entry.store.removeLegacyFilesForDeletion();
      this.cancelArtifactMaintenance(entry);
      this.clearJournalIdleTimer(entry);
      await this.closePreviewReaders(entry);
      await entry.backend.disposeArtifactMaintenance();
      entry.lifecycle = 'draining';
      try {
        await entry.store.files.rm(entry.store.manifestPath, { force: true });
        options?.onAuthorityRemoved?.();
        await syncDeletionParent(entry.store.manifestPath);
        await entry.store.files.rm(entry.store.directory, {
          recursive: true,
          force: true,
        });
        await syncDeletionParent(entry.store.directory);
        await removeChatScopeWriterLock(entry.store.directory);
      } catch (error) {
        this.resetInterruptedDeletion(entry);
        throw error;
      }
      entry.visualStaging = undefined;
      entry.lifecycle = 'disposed';
      entry.deleted = true;
      const row =
        this.writer.writerPrincipal === 'daemon'
          ? this.cachedWorktreeRow(entry.scope)
          : undefined;
      if (row)
        this.wipedStorageRows.set(
          entry.store.directory,
          worktreeRowIdentity(row),
        );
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
      } catch {}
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
  public async drainAll(signal?: AbortSignal): Promise<void> {
    this.accepting = false;
    await this.visualStagingSweep.stop();
    for (const entry of Array.from(this.scopes.values())) {
      this.cancelArtifactMaintenance(entry);
      this.clearIdleUnloadTimer(entry);
      this.clearJournalIdleTimer(entry);
    }
    await Promise.allSettled(Array.from(this.sweeps));
    const outcomes = await Promise.allSettled(
      Array.from(this.scopes.values()).map((entry) =>
        this.serialized(entry, async () => {
          if (entry.lifecycle === 'ready' || entry.lifecycle === 'draining') {
            if (entry.lifecycle === 'ready' && !signal?.aborted) {
              try {
                await this.runArtifactMaintenanceChunk(entry);
              } catch {}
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
            if (!signal?.aborted) await entry.backend.flush();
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
  public async sweepFormat4(
    scope: ChatScopeKey,
    {
      admit,
      beforeLegacyLoad,
      afterFailedLegacyLoad,
    }: {
      admit?: () => boolean;
      beforeLegacyLoad?: (paths: LegacyChatScopePaths) => Promise<boolean>;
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
      if (
        entry.inFlightTurns !== 1 ||
        (entry.lifecycle !== 'unloaded' && entry.lifecycle !== 'recovery_error')
      )
        return held;
      let before: Awaited<ReturnType<ChatStorageV2['format']>>;
      try {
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

async function appendToCapture(
  capture: ChatStateV2Backend,
  liveStore: ChatStorageV2,
  live: ChatStateV2Backend,
  liveIndexes: CaptureIndexes,
  guard?: ArchiveCaptureGuard,
): Promise<void> {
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
  const { tabsFile, archivesFile } = await capture.state();
  const fileFields = { ...tabsFile };
  Reflect.deleteProperty(fileFields, 'pendingQuestions');
  const planned: Array<{
    tabs: CopiedChatTab[];
    archived: CopiedChatFiles['archivesFile']['archived'];
    id: string;
    sourceId: string;
    mutationId: string;
  }> = [];
  const append = (
    tab: PersistedChatTab,
    place: (appended: CopiedChatTab) => {
      tabs: CopiedChatTab[];
      archived: CopiedChatFiles['archivesFile']['archived'];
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
    const appended: CopiedChatTab = { ...stripPendingBind(tab), id };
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

export type ChatArchivedEntryOfDirectory =
  CanonicalChatState['archivesFile']['archived'][number];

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

export type ReadOnlyChats = Pick<
  ChatStateV2Backend,
  | 'page'
  | 'blocks'
  | 'visual'
  | 'toolOutput'
  | 'content'
  | 'readDelegationItems'
>;

export type ReadOnlyChatDirectory =
  | { readonly kind: 'open'; readonly chats: ReadOnlyChats }
  | { readonly kind: 'legacy' }
  | { readonly kind: 'unsettled' };

export async function openReadOnlyChatDirectory(
  directory: string,
  scopeId: string,
  legacy: LegacyChatScopePaths,
  ownershipRows: readonly StorageOwnershipRow[],
): Promise<ReadOnlyChatDirectory> {
  const store = new ChatStorageV2(directory, scopeId, [
    legacy.tabs,
    legacy.archives,
    legacy.journal,
  ]);
  if ((await store.authority()) !== 'v2') return { kind: 'legacy' };
  const backend = new ChatStateV2Backend(store, {
    writerPrincipal: 'daemon',
    ownershipRows,
    readOnly: true,
  });
  try {
    await backend.revision();
  } catch (error) {
    if (error instanceof ChatStorageUnsettledError)
      return { kind: 'unsettled' };
    throw error;
  }
  return {
    kind: 'open',
    chats: {
      page: backend.page.bind(backend),
      blocks: backend.blocks.bind(backend),
      visual: backend.visual.bind(backend),
      toolOutput: backend.toolOutput.bind(backend),
      content: backend.content.bind(backend),
      readDelegationItems: backend.readDelegationItems.bind(backend),
    },
  };
}

export async function readOnlyChatDirectoryStamp(
  directory: string,
  scopeId: string,
): Promise<string> {
  const { directory: storage, manifestPath } = new ChatStorageV2(
    directory,
    scopeId,
  );
  const stamps = await Promise.all(
    [
      manifestPath,
      join(storage, 'live-index.json'),
      join(storage, 'archive-index.json'),
      join(storage, 'metadata-journal.jsonl'),
    ].map(async (path) => {
      try {
        const info = await confinedFsFor(dirname(path)).stat(path, {
          bigint: true,
        });
        return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') return '';
        throw error;
      }
    }),
  );
  return stamps.join('|');
}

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

import { createDaemonLocalMemoryPolicy } from '@canopy/core-runtime/node/memory';
import { CORE_MEMORY_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { constants as fsConstants, lstatSync, realpathSync } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { createLabsChoicesBotsGate } from '@canopy/core-runtime/node/bots/labs-gate';
import {
  ChatScopePathEscapeError,
  validateChatWorktreeId,
} from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { ActiveTurnSearchText } from '@canopy/core-runtime/node/chat/search/active-turn-text';
import {
  buildChatChildSearchDoc,
  buildChatSearchDoc,
  ChatSearchIndexer,
  committedTranscriptFingerprint,
  configureSearchIndexer,
  extractChatSearchBody,
  type ChatScopeMember,
  type ChatSearchDoc,
} from '@canopy/core-runtime/node/chat/search/indexer';
import {
  createMemoryChatsHandlers,
  normalizeQueryRequest,
  mapChatSearchCatalogRow,
  type AgentChatSearchFilter,
  type MemoryChatsHandlers,
  queryChatSearchDatabase,
  withoutBotMemorySearchMatches,
} from '@canopy/core-runtime/node/chat/search/query';
import {
  CHAT_SEARCH_SCHEMA_VERSION,
  ChatSearchIndexPurgeError,
  openChatSearchDatabase,
  removeLegacyChatSearchIndexFiles,
} from '@canopy/core-runtime/node/chat/search/schema';
import {
  isSqliteRow,
  requireSqliteRow,
} from '@canopy/core-runtime/node/chat/search/sqlite-rows';
import type {
  ChatSearchResult,
  ChatSearchSource,
  TrackedPlanReviewStatus,
} from '@canopy/core-runtime/node/chat/search/types';
import type {
  ChatStateV2Repository,
  ChatStateV2RepositoryOptions,
  ChildSearchDirtyNotification,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { IdentifierValidationError } from '@canopy/core-runtime/node/identifiers';
import { CoreWorkspaceRecordsWorkspaceIdSchema } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  worktreeIdOfRow,
  worktreeStorageKey,
  worktreeStorageKeyOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import { workspaceOwnerMatchesContext } from '@canopy/core-runtime/node/workspace/workspace-owner-normalization';
import {
  assertStorageWriteAllowed,
  evaluateStorageWrite,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_SEARCH_DESCRIPTION_MAX,
  CORE_SEARCH_INSTRUCTION_DEFINITIONS,
  CORE_SEARCH_PROVIDER_MAX,
  CORE_SEARCH_QUERY_DEFINITIONS,
  CORE_SEARCH_SNIPPET_MAX,
  CORE_SEARCH_SOURCES,
  CORE_SEARCH_TITLE_MAX,
  type CanopyCallerDescriptor,
  type CanopyQueryParams,
  type CanopyQueryResult,
  type CoreSearchHit,
  type CoreSearchIndexDeleteParams,
  type CoreSearchIndexRefreshParams,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  CHAT_SCOPE_UNSERVED_CODES,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  classifyChatScopeProject,
  isCustomBotProject,
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
} from '@canopy/protocol/chat-targets';
import { DEFAULT_COWORK_WORKSPACE_ID } from '@canopy/protocol/ui-labels';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  classifyPersistedWorkspaceOwner,
  type PersistedWorkspaceOrganizationOwner,
} from '@canopy/protocol/workspace-owner';
import {
  ARCHIVED_CONTAINER_RECONCILE_MS,
  createArchivedContainerSearchSource,
} from './chat-host-search-containers';
import {
  assertDerivedChatStorageConfined,
  DerivedChatStorageConfinementTransientError,
} from './chat-host-reads';
import {
  chatStorageRefusalIn,
  isChatStorageEscape,
} from './chat-storage-refusals';
import { readDaemonCodeReviewScope } from './chat-code-review-registry';
import {
  type ConfinedSearchSourceReader,
  isCoworkArchiveRetained,
  listRowlessChatScopeKeys,
  readCoworkArchivesForIndex,
  readTrackedPlansForIndex,
} from './chat-host-search-sources';
import { getProviderForModel } from './chat-repository-port';
import {
  DaemonWorkspacePathConfinementError,
  DaemonWorkspaceS2ScopeUnservedError,
} from './chat-workspace-port-s2';
import {
  DaemonWorkspacePathTransientError,
  DaemonWorkspaceScopeUnservedError,
  readNodeW5FileSync,
} from './chat-workspace-port';

export const DAEMON_CHAT_SEARCH_OPERATIONS = [
  'core.search.catalog',
  'core.search.query',
  'core.memory.chats.search',
  'core.memory.chats.excerpt',
  'core.search.index.refresh',
  'core.search.index.delete',
] as const;

export const DAEMON_CHAT_SEARCH_INDEX_DIR = 'derived';
export const DAEMON_CHAT_SEARCH_CHANGED_DEBOUNCE_MS = 50;
export const DAEMON_CHAT_SEARCH_INDEX_FILENAME = 'chat-search-v11.sqlite';

export const DAEMON_CHAT_SEARCH_SYNC_WAIT_MS = 3_000;
const STORED_SCOPE_CHECK_MS = 1_500;
const SYNC_STOP_WAIT_MS = 2_000;

const FIRST_SYNC_DELAY_MS = 10_000;
const INDEX_COMPLETE_KEY = 'daemon_initial_sync_at';
const MAIN_INDEX_COMPLETE_KEY = 'last_full_scan_at';

const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;
const REQUIRED_SEARCH_TABLES = [
  'search_meta',
  'chat_docs',
  'source_files',
  'chat_fts',
] as const;

const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const SQLITE_PAGE_LIMIT = 100;
const IDENTIFIER_MAX = 512;
const RESERVED_WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const NO_FOLLOW_FLAG: number =
  'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;

type CatalogParams = CanopyQueryParams<'core.search.catalog'>;
type CatalogResult = CanopyQueryResult<'core.search.catalog'>;
type CoreSearchQueryParams = CanopyQueryParams<'core.search.query'>;
type CoreSearchQueryResult = CanopyQueryResult<'core.search.query'>;
type CoreSearchSource = (typeof CORE_SEARCH_SOURCES)[number];
type CoreSearchReviewStatus = NonNullable<
  CoreSearchHit['document']['reviewStatus']
>;
type ChatStateCommitEvent = Parameters<
  NonNullable<ChatStateV2RepositoryOptions['onCommit']>
>[0];
type CanonicalChatState = ChatStateCommitEvent['state'];
type PersistedTab = CanonicalChatState['tabsFile']['tabs'][number];
type PersistedMessage = PersistedTab['messages'][number];
type PersistedBlock = PersistedMessage['blocks'][number];
type ChatCommitMutation = ChatStateCommitEvent['record']['mutations'][number];

const MAX_EXPAND_BLOCK_PAGE_LIMIT = 512;
const RETRY_BACKOFF_BASE_MS = 1_000;
const RETRY_BACKOFF_MAX_MS = 60_000;
const MAX_SEPARATE_INDEX_UPDATES = 64;

interface RetryBackoffState {
  readonly failures: number;
  readonly nextRetryAt: number;
}

function nextRetryBackoff(
  previous: RetryBackoffState | undefined,
  currentTime: number,
): RetryBackoffState {
  const failures = (previous?.failures ?? 0) + 1;
  const delayMs =
    failures <= 1
      ? 0
      : Math.min(
          RETRY_BACKOFF_BASE_MS * 2 ** Math.min(failures - 2, 16),
          RETRY_BACKOFF_MAX_MS,
        );
  return { failures, nextRetryAt: currentTime + delayMs };
}

const SEARCHABLE_METADATA_PATCH_KEYS = [
  'title',
  'customTitle',
  'description',
  'providerType',
  'model',
  'createdAt',
  'updatedAt',
  'kind',
] as const;

function hasSearchableMetadataPatch(patch: object): boolean {
  return SEARCHABLE_METADATA_PATCH_KEYS.some((key) =>
    Object.prototype.hasOwnProperty.call(patch, key),
  );
}

function keepsSearchText(mutation: ChatCommitMutation): boolean {
  switch (mutation.type) {
    case 'runtime.patched':
    case 'pending_question.upserted':
    case 'pending_question.removed':
    case 'tab.order_changed':
    case 'tab.active_changed':
    case 'archive.read_state_changed':
      return true;
    case 'tab.metadata_patched':
      return !hasSearchableMetadataPatch(mutation.patch);
    default:
      return false;
  }
}

function changedSearchText(mutations: readonly ChatCommitMutation[]): {
  readonly upserted: ReadonlySet<string>;
  readonly other: ReadonlySet<string>;
} {
  const upserted = new Set<string>();
  const other = new Set<string>();
  for (const mutation of mutations) {
    if (keepsSearchText(mutation)) continue;
    if (mutation.type === 'message.upserted')
      (mutation.message.blocksRef ? other : upserted).add(mutation.chatId);
    else if ('chatId' in mutation) other.add(mutation.chatId);
    else if ('tabId' in mutation) other.add(mutation.tabId);
    else if (mutation.type === 'tab.created') other.add(mutation.tab.id);
  }
  return { upserted, other };
}

function isStreamedCommit(commit: ChatStateCommitEvent): boolean {
  return commit.record.mutations.every(
    (mutation) =>
      mutation.type === 'message.upserted' || keepsSearchText(mutation),
  );
}

interface CommitSearchDelta {
  readonly dirtyLiveIds: ReadonlySet<string>;
  readonly removedLiveIds: ReadonlySet<string>;
  readonly dirtyArchiveIds: ReadonlySet<string>;
  readonly removedArchiveIds: ReadonlySet<string>;
}

function collectCommitSearchDelta(
  mutations: readonly ChatCommitMutation[],
): CommitSearchDelta {
  const dirtyLiveIds = new Set<string>();
  const removedLiveIds = new Set<string>();
  const dirtyArchiveIds = new Set<string>();
  const removedArchiveIds = new Set<string>();
  for (const mutation of mutations) {
    switch (mutation.type) {
      case 'tab.created':
        dirtyLiveIds.add(mutation.tab.id);
        removedLiveIds.delete(mutation.tab.id);
        break;
      case 'tab.metadata_patched':
        if (hasSearchableMetadataPatch(mutation.patch)) {
          dirtyLiveIds.add(mutation.tabId);
          removedLiveIds.delete(mutation.tabId);
        }
        break;
      case 'tab.removed':
        dirtyLiveIds.delete(mutation.tabId);
        removedLiveIds.add(mutation.tabId);
        break;
      case 'message.upserted':
      case 'message.removed':
      case 'messages.replaced':
        dirtyLiveIds.add(mutation.chatId);
        removedLiveIds.delete(mutation.chatId);
        break;
      case 'archive.upserted':
        dirtyArchiveIds.add(mutation.entry.tab.id);
        removedArchiveIds.delete(mutation.entry.tab.id);
        break;
      case 'archive.removed':
        dirtyArchiveIds.delete(mutation.chatId);
        removedArchiveIds.add(mutation.chatId);
        break;
      case 'tab.order_changed':
      case 'tab.active_changed':
      case 'pending_question.upserted':
      case 'pending_question.removed':
      case 'runtime.patched':
      case 'archive.read_state_changed':
        break;
    }
  }
  return {
    dirtyLiveIds,
    removedLiveIds,
    dirtyArchiveIds,
    removedArchiveIds,
  };
}

interface WaitingCommit extends CommitSearchDelta {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly baseRevision: number;
  readonly revision: number;
  readonly changesChildren: boolean;
  readonly upsertedTabs: ReadonlyMap<string, PersistedTab>;
  readonly wholeChatIds: ReadonlySet<string>;
}

function waitingCommit(
  commit: ChatStateCommitEvent,
  delta: CommitSearchDelta,
): WaitingCommit {
  const { upserted, other } = changedSearchText(commit.record.mutations);
  const upsertedTabs = new Map<string, PersistedTab>();
  for (const tab of commit.state.tabsFile.tabs) {
    if (!upserted.has(tab.id)) continue;
    const { transcriptWindow: _window, ...metadata } = tab;
    void _window;
    upsertedTabs.set(tab.id, { ...metadata, messages: [] });
  }
  return {
    ...delta,
    projectId: commit.projectId,
    worktreeId: commit.worktreeId,
    baseRevision: commit.baseRevision,
    revision: commit.revision,
    changesChildren:
      (commit.cardChanges?.length ?? 0) > 0 ||
      (commit.advancedChatIds?.length ?? 0) > 0,
    upsertedTabs,
    wholeChatIds: other,
  };
}

function joinStreamedCommit(
  earlier: WaitingCommit,
  later: WaitingCommit,
): WaitingCommit {
  return {
    ...earlier,
    revision: later.revision,
    changesChildren: earlier.changesChildren || later.changesChildren,
    dirtyLiveIds: new Set([...earlier.dirtyLiveIds, ...later.dirtyLiveIds]),
    upsertedTabs: new Map([...earlier.upsertedTabs, ...later.upsertedTabs]),
    wholeChatIds: new Set([...earlier.wholeChatIds, ...later.wholeChatIds]),
  };
}

type UnservedSearchScopeCode =
  | 'bot_scope_unserved'
  | 'code_review_scope_unserved'
  | 'cowork_scope_unserved'
  | 'plan_explore_scope_unserved'
  | 'workspace_scope_unverified';

const UNSERVED_SCOPE_MESSAGES: Record<UnservedSearchScopeCode, string> = {
  code_review_scope_unserved:
    'Code review chat scopes are not served by the daemon.',
  bot_scope_unserved: 'Bot chat scopes are not served by the daemon.',
  cowork_scope_unserved: 'Cowork chat scopes are not served by the daemon.',
  plan_explore_scope_unserved:
    'Plan explore chat scopes are not served by the daemon.',
  workspace_scope_unverified:
    'Workspace chat scope could not be verified as a served workspace.',
};

const CORE_SOURCE_BY_INDEX_SOURCE: Record<ChatSearchSource, CoreSearchSource> =
  {
    live: 'live_chat',
    'worktree-archive': 'chat_archive',
    'cowork-archive': 'cowork_archive',
    'archived-container': 'archived_container',
    plan: 'plan',
  };

const REVIEW_STATUS_BY_PLAN_STATUS: Record<
  TrackedPlanReviewStatus,
  CoreSearchReviewStatus
> = {
  pending: 'in_review',
  approved: 'approved',
  dismissed: 'dismissed',
};

const EMPTY_LIVE_TABS: CanonicalChatState['tabsFile'] = {
  version: 1,
  activeTabId: '',
  tabs: [],
};

const EMPTY_ARCHIVES: CanonicalChatState['archivesFile'] = {
  version: 1,
  archived: [],
};

export class UnservedSearchScopeError extends Error {
  constructor(readonly code: UnservedSearchScopeCode) {
    super(UNSERVED_SCOPE_MESSAGES[code]);
    this.name = 'UnservedSearchScopeError';
  }
}

class ChatSearchIndexUnavailableError extends Error {
  constructor() {
    super('Chat search index is unavailable.');
    this.name = 'ChatSearchIndexUnavailableError';
  }
}

const TRANSIENT_FS_ERROR_CODES = new Set([
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EIO',
  'EMFILE',
  'ENFILE',
  'EPERM',
]);

class TransientFilesystemError extends Error {
  readonly fsCause: unknown;
  constructor(cause: unknown) {
    super('Transient filesystem error while reading chat search state.');
    this.name = 'TransientFilesystemError';
    this.fsCause = cause;
  }
}

function isTransientFsError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return typeof code === 'string' && TRANSIENT_FS_ERROR_CODES.has(code);
}

export function daemonChatSearchIndexPath(dataRoot: string): string {
  return join(
    resolve(dataRoot),
    DAEMON_CHAT_SEARCH_INDEX_DIR,
    DAEMON_CHAT_SEARCH_INDEX_FILENAME,
  );
}

function errorCodeOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownProperty(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return !(
    rel === '' ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    isAbsolute(rel)
  );
}

function assertValidDataRoot(dataRoot: string): string {
  if (
    typeof dataRoot !== 'string' ||
    dataRoot.length === 0 ||
    dataRoot.includes('\0') ||
    !isAbsolute(dataRoot)
  ) {
    throw new ChatScopePathEscapeError();
  }
  return resolve(dataRoot);
}

async function resolveConfinedAsync(
  entryPath: string,
  realParent: string,
): Promise<string> {
  let resolved: string;
  try {
    resolved = await realpath(entryPath);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') {
      try {
        const rechecked = await lstat(entryPath);
        if (rechecked.isSymbolicLink()) throw new ChatScopePathEscapeError();
      } catch (recheckError) {
        if (recheckError instanceof ChatScopePathEscapeError)
          throw recheckError;
        if (
          errorCodeOf(recheckError) === 'ENOENT' ||
          isTransientFsError(recheckError)
        ) {
          throw new TransientFilesystemError(recheckError);
        }
        throw new ChatScopePathEscapeError();
      }
      throw new TransientFilesystemError(error);
    }
    if (isTransientFsError(error)) {
      throw new TransientFilesystemError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  if (!isStrictlyInside(realParent, resolved)) {
    throw new ChatScopePathEscapeError();
  }
  return resolved;
}

async function assertNoSymlinkChainAsync(
  baseDir: string,
  segments: readonly string[],
  finalKind: 'directory' | 'file',
  realRoot: string,
): Promise<boolean> {
  let current = baseDir;
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]);
    let stats: Awaited<ReturnType<typeof lstat>>;
    try {
      stats = await lstat(current);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return false;
      if (isTransientFsError(error)) {
        throw new TransientFilesystemError(error);
      }
      throw new ChatScopePathEscapeError();
    }
    const expectDir = index < segments.length - 1 || finalKind === 'directory';
    if (
      stats.isSymbolicLink() ||
      (expectDir ? !stats.isDirectory() : !stats.isFile())
    ) {
      throw new ChatScopePathEscapeError();
    }
    await resolveConfinedAsync(current, realRoot);
  }
  return true;
}

type IndexPathInspection =
  | { readonly state: 'absent' }
  | {
      readonly state: 'present';
      readonly dbPath: string;
      readonly dev: number;
      readonly ino: number;
      readonly mtimeMs: number;
      readonly size: number;
      readonly hasNonEmptyWal: boolean;
    };

async function inspectConfinedIndexPathAsync(
  dataRoot: string,
): Promise<IndexPathInspection> {
  const canonicalDataRoot = assertValidDataRoot(dataRoot);
  let realDataRoot: string;
  try {
    realDataRoot = await realpath(canonicalDataRoot);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return { state: 'absent' };
    if (isTransientFsError(error)) {
      throw new TransientFilesystemError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  const derivedDir = join(canonicalDataRoot, DAEMON_CHAT_SEARCH_INDEX_DIR);
  let derivedStats: Awaited<ReturnType<typeof lstat>>;
  try {
    derivedStats = await lstat(derivedDir);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return { state: 'absent' };
    if (isTransientFsError(error)) {
      throw new TransientFilesystemError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  if (derivedStats.isSymbolicLink() || !derivedStats.isDirectory()) {
    throw new ChatScopePathEscapeError();
  }
  const realDerivedDir = await resolveConfinedAsync(derivedDir, realDataRoot);

  const dbPath = join(derivedDir, DAEMON_CHAT_SEARCH_INDEX_FILENAME);
  let hasNonEmptyWal = false;
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const sidecarPath = `${dbPath}${suffix}`;
    let sidecarStats: Awaited<ReturnType<typeof lstat>>;
    try {
      sidecarStats = await lstat(sidecarPath);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') continue;
      if (isTransientFsError(error)) {
        throw new TransientFilesystemError(error);
      }
      throw new ChatScopePathEscapeError();
    }
    if (sidecarStats.isSymbolicLink() || !sidecarStats.isFile()) {
      throw new ChatScopePathEscapeError();
    }
    await resolveConfinedAsync(sidecarPath, realDerivedDir);
    if (suffix === '-wal' && sidecarStats.size > 0) {
      hasNonEmptyWal = true;
    }
  }

  let dbStats: Awaited<ReturnType<typeof lstat>>;
  try {
    dbStats = await lstat(dbPath);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return { state: 'absent' };
    if (isTransientFsError(error)) {
      throw new TransientFilesystemError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  if (dbStats.isSymbolicLink() || !dbStats.isFile()) {
    throw new ChatScopePathEscapeError();
  }
  await resolveConfinedAsync(dbPath, realDerivedDir);
  return {
    state: 'present',
    dbPath,
    dev: dbStats.dev,
    ino: dbStats.ino,
    mtimeMs: dbStats.mtimeMs,
    size: dbStats.size,
    hasNonEmptyWal,
  };
}

function resolveConfinedSync(entryPath: string, realParent: string): string {
  let resolved: string;
  try {
    resolved = realpathSync(entryPath);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') {
      try {
        const rechecked = lstatSync(entryPath);
        if (rechecked.isSymbolicLink()) throw new ChatScopePathEscapeError();
      } catch (recheckError) {
        if (recheckError instanceof ChatScopePathEscapeError)
          throw recheckError;
        if (
          errorCodeOf(recheckError) === 'ENOENT' ||
          isTransientFsError(recheckError)
        ) {
          throw new TransientFilesystemError(recheckError);
        }
        throw new ChatScopePathEscapeError();
      }
      throw new TransientFilesystemError(error);
    }
    if (isTransientFsError(error)) {
      throw new TransientFilesystemError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  if (!isStrictlyInside(realParent, resolved)) {
    throw new ChatScopePathEscapeError();
  }
  return resolved;
}

function assertConfinedIndexPathSync(dataRoot: string): string {
  const canonicalDataRoot = assertValidDataRoot(dataRoot);
  let realDataRoot: string;
  try {
    realDataRoot = realpathSync(canonicalDataRoot);
  } catch (error) {
    if (isTransientFsError(error)) {
      throw new TransientFilesystemError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  const derivedDir = join(canonicalDataRoot, DAEMON_CHAT_SEARCH_INDEX_DIR);
  const dbPath = join(derivedDir, DAEMON_CHAT_SEARCH_INDEX_FILENAME);
  let derivedExists = false;
  try {
    const stats = lstatSync(derivedDir);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new ChatScopePathEscapeError();
    }
    derivedExists = true;
  } catch (error) {
    if (error instanceof ChatScopePathEscapeError) throw error;
    if (isTransientFsError(error)) {
      throw new TransientFilesystemError(error);
    }
    if (errorCodeOf(error) !== 'ENOENT') throw new ChatScopePathEscapeError();
  }
  if (!derivedExists) return dbPath;
  const realDerivedDir = resolveConfinedSync(derivedDir, realDataRoot);
  for (const candidate of [
    dbPath,
    ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${dbPath}${suffix}`),
  ]) {
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(candidate);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') continue;
      if (isTransientFsError(error)) {
        throw new TransientFilesystemError(error);
      }
      throw new ChatScopePathEscapeError();
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new ChatScopePathEscapeError();
    }
    resolveConfinedSync(candidate, realDerivedDir);
  }
  return dbPath;
}

function isWorkflowAssistantScope(
  workspaceId?: string,
  worktreeId?: string,
): boolean {
  if (
    workspaceId !== undefined &&
    workspaceId.toLowerCase() === PIPELINE_EDITOR_PROJECT_ID
  ) {
    return true;
  }
  if (worktreeId !== undefined) {
    const folded = worktreeId.toLowerCase();
    if (
      isWorkflowAssistantScopeId(worktreeId) ||
      isWorkflowAssistantScopeId(folded) ||
      isLegacyWorkflowArchiveScopeId(worktreeId) ||
      isLegacyWorkflowArchiveScopeId(folded)
    ) {
      return true;
    }
  }
  return false;
}

function assertServedSentinel(projectId: string): void {
  const kind = classifyChatScopeProject(projectId);
  if (kind !== 'workspace')
    throw new UnservedSearchScopeError(CHAT_SCOPE_UNSERVED_CODES[kind]);
}

function isUnservedSentinelProjectId(projectId: string): boolean {
  const kind = classifyChatScopeProject(projectId);
  return !(kind === 'workspace' || kind === 'code_review' || kind === 'bot');
}

function assertValidWorkspaceId(workspaceId: string): void {
  if (
    !CoreWorkspaceRecordsWorkspaceIdSchema.safeParse(workspaceId).success ||
    RESERVED_WINDOWS_DEVICE_NAME.test(workspaceId)
  ) {
    throw new IdentifierValidationError('Invalid workspace identifier.');
  }
}

interface VerifiedWorkspaceScope {
  readonly owner:
    | Pick<PersistedWorkspaceOrganizationOwner, 'type' | 'organizationId'>
    | undefined;
  readonly cowork?: true;
}

async function readConfinedUtf8File(filePath: string): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | NO_FOLLOW_FLAG);
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new ChatScopePathEscapeError();
    }
    return await handle.readFile({ encoding: 'utf8' });
  } catch (error) {
    if (error instanceof ChatScopePathEscapeError) throw error;
    if (errorCodeOf(error) === 'ELOOP') throw new ChatScopePathEscapeError();
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function readConfinedWorkspaceManifest(
  dataRoot: string,
  workspaceId: string,
  admitCowork = false,
): Promise<VerifiedWorkspaceScope> {
  assertServedSentinel(workspaceId);
  assertValidWorkspaceId(workspaceId);
  const canonicalDataRoot = assertValidDataRoot(dataRoot);
  let realDataRoot: string;
  try {
    realDataRoot = await realpath(canonicalDataRoot);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') {
      throw new UnservedSearchScopeError('workspace_scope_unverified');
    }
    if (isTransientFsError(error)) {
      throw new TransientFilesystemError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  const workspaceExists = await assertNoSymlinkChainAsync(
    canonicalDataRoot,
    ['workspaces', workspaceId],
    'directory',
    realDataRoot,
  );
  if (!workspaceExists) {
    throw new UnservedSearchScopeError('workspace_scope_unverified');
  }
  const manifestExists = await assertNoSymlinkChainAsync(
    canonicalDataRoot,
    ['workspaces', workspaceId, 'workspace.json'],
    'file',
    realDataRoot,
  );
  if (!manifestExists) {
    throw new UnservedSearchScopeError('workspace_scope_unverified');
  }
  const manifestPath = join(
    canonicalDataRoot,
    'workspaces',
    workspaceId,
    'workspace.json',
  );
  let raw: string;
  try {
    raw = await readConfinedUtf8File(manifestPath);
  } catch (error) {
    if (error instanceof ChatScopePathEscapeError) throw error;
    throw new TransientFilesystemError(error);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UnservedSearchScopeError('workspace_scope_unverified');
  }
  if (!isRecord(parsed) || ownProperty(parsed, 'version') !== 1) {
    throw new UnservedSearchScopeError('workspace_scope_unverified');
  }
  const type = ownProperty(parsed, 'type');
  if (type === 'cowork' && !admitCowork) {
    throw new UnservedSearchScopeError('cowork_scope_unserved');
  }
  if (type !== 'single-repo' && type !== 'multi-repo' && type !== 'cowork') {
    throw new UnservedSearchScopeError('workspace_scope_unverified');
  }
  const ownerClassification = classifyPersistedWorkspaceOwner(
    ownProperty(parsed, 'owner'),
  );
  if (ownerClassification.kind === 'malformed') {
    throw new UnservedSearchScopeError('workspace_scope_unverified');
  }
  return {
    owner:
      ownerClassification.kind === 'organization'
        ? { ...ownerClassification.owner }
        : undefined,
    ...(type === 'cowork' && { cowork: true as const }),
  };
}

interface SearchScope {
  readonly owner: VerifiedWorkspaceScope['owner'];
  readonly visibility: 'owner' | 'always' | 'never';
  readonly cowork?: true;
}

async function readSearchScope(
  dataRoot: string,
  projectId: string,
  worktreeId?: string,
): Promise<SearchScope> {
  const kind = classifyChatScopeProject(projectId);
  if (kind === 'bot') {
    assertValidWorkspaceId(projectId);
    return { owner: undefined, visibility: 'always' };
  }
  if (kind === 'code_review') {
    if (
      worktreeId !== undefined &&
      !readDaemonCodeReviewScope(dataRoot, worktreeId, readNodeW5FileSync)
        .served
    )
      throw new UnservedSearchScopeError('code_review_scope_unserved');
    return { owner: undefined, visibility: 'never' };
  }
  const verified = await readConfinedWorkspaceManifest(
    dataRoot,
    projectId,
    true,
  );
  return { ...verified, visibility: 'owner' };
}

function createConfinedSourceReader(
  canonicalDataRoot: string,
): ConfinedSearchSourceReader {
  const present = async (
    segments: readonly string[],
    kind: 'file' | 'directory',
  ): Promise<boolean> =>
    assertNoSymlinkChainAsync(
      canonicalDataRoot,
      segments,
      kind,
      await realpath(canonicalDataRoot),
    );
  return {
    readText: async (segments) =>
      (await present(segments, 'file'))
        ? readConfinedUtf8File(join(canonicalDataRoot, ...segments))
        : null,
    list: async (segments, kind) => {
      if (!(await present(segments, 'directory'))) return null;
      const entries = await readdir(join(canonicalDataRoot, ...segments), {
        withFileTypes: true,
      });
      return entries
        .filter((entry) =>
          kind === 'file' ? entry.isFile() : entry.isDirectory(),
        )
        .map((entry) => entry.name);
    },
  };
}

interface ServedWorkspaceDiscovery {
  readonly scopes: ReadonlyArray<{
    readonly projectId: string;
    readonly worktreeId: string;
  }>;
  readonly plans: ReadonlyArray<{
    readonly projectId: string;
    readonly worktreeId: string;
    readonly storageKey: string;
  }>;
  readonly coworkWorkspaceIds: readonly string[];
  readonly unservedWorkspaceIds: ReadonlySet<string>;
  readonly incompleteWorkspaceIds: ReadonlySet<string>;
  readonly rootDiscoveryIncomplete: boolean;
  readonly servedWorkspaceIds?: readonly string[];
}

interface RowlessScopeSources {
  readonly customBotProjectIds?: () => Promise<readonly string[]>;
}

async function listServedWorkspaceWorktrees(
  canonicalDataRoot: string,
  backedOffWorkspaceIds: ReadonlySet<string> = new Set(),
  rowless: RowlessScopeSources = {},
): Promise<ServedWorkspaceDiscovery> {
  const unservedWorkspaceIds = new Set<string>();
  const incompleteWorkspaceIds = new Set<string>(backedOffWorkspaceIds);
  const plans: Array<ServedWorkspaceDiscovery['plans'][number]> = [];
  const coworkWorkspaceIds: string[] = [];
  let realDataRoot: string;
  try {
    realDataRoot = await realpath(canonicalDataRoot);
  } catch (error) {
    return {
      scopes: [],
      plans,
      coworkWorkspaceIds,
      unservedWorkspaceIds,
      incompleteWorkspaceIds,
      rootDiscoveryIncomplete: errorCodeOf(error) !== 'ENOENT',
    };
  }
  let workspacesExists: boolean;
  try {
    workspacesExists = await assertNoSymlinkChainAsync(
      canonicalDataRoot,
      ['workspaces'],
      'directory',
      realDataRoot,
    );
  } catch (error) {
    if (error instanceof ChatScopePathEscapeError) throw error;
    return {
      scopes: [],
      plans,
      coworkWorkspaceIds,
      unservedWorkspaceIds,
      incompleteWorkspaceIds,
      rootDiscoveryIncomplete: true,
    };
  }
  let workspaceNames: string[] = [];
  try {
    if (workspacesExists)
      workspaceNames = await readdir(join(canonicalDataRoot, 'workspaces'));
  } catch (error) {
    return {
      scopes: [],
      plans,
      coworkWorkspaceIds,
      unservedWorkspaceIds,
      incompleteWorkspaceIds,
      rootDiscoveryIncomplete: errorCodeOf(error) !== 'ENOENT',
    };
  }
  const scopes: Array<{
    readonly projectId: string;
    readonly worktreeId: string;
  }> = [];
  const servedWorkspaceIds: string[] = [];
  const reader = createConfinedSourceReader(canonicalDataRoot);
  const addRowlessScopes = async (
    projectId: string,
    chatRoot: readonly string[],
    admit: (key: string) => boolean = () => true,
  ): Promise<void> => {
    try {
      for (const key of await listRowlessChatScopeKeys(reader, chatRoot)) {
        if (isWorkflowAssistantScope(projectId, key) || !admit(key)) continue;
        try {
          validateChatWorktreeId(key);
        } catch {
          continue;
        }
        scopes.push({ projectId, worktreeId: key });
      }
    } catch (error) {
      if (error instanceof ChatScopePathEscapeError) {
        unservedWorkspaceIds.add(projectId);
      } else {
        incompleteWorkspaceIds.add(projectId);
      }
    }
  };
  const addRowlessPlans = async (projectId: string): Promise<void> => {
    const names = await reader
      .list(['workspaces', projectId, 'plans'], 'file')
      .catch(() => null);
    for (const name of names ?? []) {
      if (!name.endsWith('.json')) continue;
      const key = name.slice(0, -'.json'.length);
      plans.push({ projectId, worktreeId: key, storageKey: key });
    }
  };
  for (const workspaceId of workspaceNames.sort()) {
    if (workspaceId === APP_ADVISOR_PROJECT_ID) continue;
    if (backedOffWorkspaceIds.has(workspaceId)) {
      continue;
    }
    let verified: VerifiedWorkspaceScope;
    try {
      verified = await readConfinedWorkspaceManifest(
        canonicalDataRoot,
        workspaceId,
        true,
      );
    } catch (error) {
      if (
        error instanceof UnservedSearchScopeError ||
        error instanceof ChatScopePathEscapeError ||
        error instanceof IdentifierValidationError
      ) {
        unservedWorkspaceIds.add(workspaceId);
      } else {
        incompleteWorkspaceIds.add(workspaceId);
      }
      continue;
    }
    if (verified.cowork) {
      coworkWorkspaceIds.push(workspaceId);
      await addRowlessScopes(workspaceId, ['workspaces', workspaceId]);
      await addRowlessPlans(workspaceId);
      continue;
    }
    servedWorkspaceIds.push(workspaceId);
    let worktreesExists: boolean;
    try {
      worktreesExists = await assertNoSymlinkChainAsync(
        canonicalDataRoot,
        ['workspaces', workspaceId, 'worktrees.json'],
        'file',
        realDataRoot,
      );
    } catch {
      incompleteWorkspaceIds.add(workspaceId);
      continue;
    }
    if (!worktreesExists) continue;
    let raw: string;
    try {
      raw = await readConfinedUtf8File(
        join(canonicalDataRoot, 'workspaces', workspaceId, 'worktrees.json'),
      );
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') {
        incompleteWorkspaceIds.add(workspaceId);
      }
      continue;
    }
    const list = readWorktreeList({ state: 'present', raw }, workspaceId);
    if (list.authority !== 'ok') {
      incompleteWorkspaceIds.add(workspaceId);
      continue;
    }
    if (!list.complete) {
      incompleteWorkspaceIds.add(workspaceId);
    }
    for (const row of list.worktrees) {
      const worktreeId = worktreeIdOfRow(row);
      if (isWorkflowAssistantScope(workspaceId, worktreeId)) continue;
      try {
        validateChatWorktreeId(worktreeId);
      } catch {
        incompleteWorkspaceIds.add(workspaceId);
        continue;
      }
      scopes.push({ projectId: workspaceId, worktreeId });
      plans.push({
        projectId: workspaceId,
        worktreeId,
        storageKey: worktreeStorageKeyOfRow(row),
      });
    }
  }
  let bots: readonly string[] = [];
  try {
    bots = (await rowless.customBotProjectIds?.()) ?? [];
  } catch {
    for (const workspaceId of workspaceNames)
      if (classifyChatScopeProject(workspaceId) === 'bot')
        incompleteWorkspaceIds.add(workspaceId);
  }
  for (const projectId of [APP_ADVISOR_PROJECT_ID, ...bots])
    await addRowlessScopes(projectId, ['app-workspaces', projectId]);
  await addRowlessPlans(APP_ADVISOR_PROJECT_ID);
  await addRowlessScopes(
    CODE_REVIEW_CHAT_PROJECT_ID,
    ['app-workspaces', CODE_REVIEW_CHAT_PROJECT_ID],
    (key) =>
      readDaemonCodeReviewScope(canonicalDataRoot, key, readNodeW5FileSync)
        .served,
  );
  return {
    scopes,
    plans,
    coworkWorkspaceIds,
    unservedWorkspaceIds,
    incompleteWorkspaceIds,
    rootDiscoveryIncomplete: false,
    servedWorkspaceIds,
  };
}

interface RemovedWorktrees {
  readonly removed: (worktreeId: string) => boolean;
  readonly authoritative: boolean;
}

async function readRemovedWorktrees(
  canonicalDataRoot: string,
  workspaceId: string,
): Promise<RemovedWorktrees> {
  const none = (): boolean => false;
  try {
    const realDataRoot = await realpath(canonicalDataRoot);
    const exists = await assertNoSymlinkChainAsync(
      canonicalDataRoot,
      ['workspaces', workspaceId, 'worktrees.json'],
      'file',
      realDataRoot,
    );
    if (!exists) return { removed: none, authoritative: true };
    const list = readWorktreeList(
      {
        state: 'present',
        raw: await readConfinedUtf8File(
          join(canonicalDataRoot, 'workspaces', workspaceId, 'worktrees.json'),
        ),
      },
      workspaceId,
    );
    if (list.authority !== 'ok' || !list.complete)
      return { removed: none, authoritative: false };
    const listed = new Set(list.worktrees.map(worktreeIdOfRow));
    return {
      removed: (worktreeId) => !listed.has(worktreeId),
      authoritative: true,
    };
  } catch (error) {
    if (error instanceof ChatScopePathEscapeError)
      return { removed: () => true, authoritative: true };
    return { removed: none, authoritative: false };
  }
}

async function waitBriefly(
  work: Promise<unknown> | undefined,
  limitMs = DAEMON_CHAT_SEARCH_SYNC_WAIT_MS,
): Promise<boolean> {
  if (!work) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    work.catch(() => undefined);
  }
}

const NO_REMOVED_WORKTREES: RemovedWorktrees = {
  removed: () => false,
  authoritative: true,
};

interface StoredScope {
  readonly revision: number | undefined;
  readonly members: readonly ChatScopeMember[];
}

async function readStoredScope(
  repository: ChatStateV2Repository,
  scope: { readonly projectId: string; readonly worktreeId: string },
): Promise<StoredScope> {
  const { tabsFile, archivesFile } = await repository.getCommittedStateAt(
    scope,
    0,
    { chatIds: [] },
  );
  const member = (
    tab: PersistedTab,
    source: ChatScopeMember['source'],
  ): ChatScopeMember => ({
    chatId: tab.id,
    source,
    messageCount:
      tab.transcript?.messageCount ?? tab.transcript?.committedMessageCount,
  });
  return {
    revision: tabsFile.revision,
    members: [
      ...tabsFile.tabs
        .filter((tab) => (tab.kind ?? 'chat') === 'chat')
        .map((tab) => member(tab, 'live')),
      ...archivesFile.archived.map((entry) =>
        member(entry.tab, 'worktree-archive'),
      ),
    ],
  };
}

function validateReadOnlySchema(db: DatabaseSync): void {
  for (const tableName of REQUIRED_SEARCH_TABLES) {
    const exists = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(tableName);
    if (exists === undefined) {
      throw new ChatSearchIndexUnavailableError();
    }
  }
  const versionRow: unknown = db
    .prepare(`SELECT value FROM search_meta WHERE key = 'schema_version'`)
    .get();
  if (
    !isSqliteRow(versionRow) ||
    typeof versionRow.value !== 'string' ||
    Number(versionRow.value) !== CHAT_SEARCH_SCHEMA_VERSION
  ) {
    throw new ChatSearchIndexUnavailableError();
  }
}

function listIndexedChatScopes(
  db: DatabaseSync,
): Array<{ readonly projectId: string; readonly worktreeId: string }> {
  const rows: unknown[] = db
    .prepare(
      `SELECT DISTINCT project_id, worktree_id
       FROM chat_docs
       WHERE source IN ('live', 'worktree-archive')`,
    )
    .all();
  const scopes: Array<{
    readonly projectId: string;
    readonly worktreeId: string;
  }> = [];
  for (const rawRow of rows) {
    if (!isSqliteRow(rawRow)) continue;
    if (
      typeof rawRow.project_id === 'string' &&
      typeof rawRow.worktree_id === 'string'
    ) {
      scopes.push({
        projectId: rawRow.project_id,
        worktreeId: rawRow.worktree_id,
      });
    }
  }
  return scopes;
}

function isIdentifier(value: string): boolean {
  return value.length > 0 && value.length <= IDENTIFIER_MAX;
}

function isoTimestamp(epochMs: number): string | null {
  if (!Number.isFinite(epochMs)) return null;
  const date = new Date(epochMs);
  const year = date.getUTCFullYear();
  if (Number.isNaN(date.getTime()) || year < 0 || year > 9999) return null;
  return date.toISOString();
}

function refKind(
  result: ChatSearchResult,
): CoreSearchHit['document']['ref']['kind'] {
  const documentKind =
    result.documentKind ?? (result.source === 'plan' ? 'plan' : 'chat');
  if (documentKind === 'plan') return 'plan';
  if (documentKind === 'archived-container') return 'archive';
  return 'chat';
}

function projectSearchHit(
  result: ChatSearchResult,
  rank: number,
): CoreSearchHit | null {
  const source = CORE_SOURCE_BY_INDEX_SOURCE[result.source];
  if (!source) return null;
  const kind = refKind(result);
  const refId = kind === 'archive' ? result.worktreeId : result.chatId;
  if (!isIdentifier(result.docId) || !isIdentifier(refId)) return null;
  const updatedAt = isoTimestamp(result.updatedAt);
  if (updatedAt === null) return null;
  let archivedAt: string | null = null;
  if (result.archivedAt !== null && result.archivedAt !== undefined) {
    archivedAt = isoTimestamp(result.archivedAt);
    if (archivedAt === null) return null;
  }
  const snippet = result.snippet.slice(0, CORE_SEARCH_SNIPPET_MAX);
  const matches = result.matchRanges
    .filter(
      ({ start, end }) =>
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start >= 0 &&
        start <= end &&
        end <= snippet.length,
    )
    .map(({ start, end }) => ({ start, end }));
  return {
    document: {
      documentId: result.docId,
      ref: { kind, id: refId },
      source,
      title: result.title.slice(0, CORE_SEARCH_TITLE_MAX),
      description:
        result.description === null || result.description === undefined
          ? null
          : result.description.slice(0, CORE_SEARCH_DESCRIPTION_MAX),
      provider:
        result.providerType === null || result.providerType === undefined
          ? null
          : result.providerType.slice(0, CORE_SEARCH_PROVIDER_MAX),
      updatedAt,
      archivedAt,
      messageCount: Number.isFinite(result.messageCount)
        ? Math.max(0, Math.trunc(result.messageCount))
        : 0,
      reviewStatus: result.reviewStatus
        ? (REVIEW_STATUS_BY_PLAN_STATUS[result.reviewStatus] ?? null)
        : null,
    },
    score: 1 / (rank + 1),
    snippet,
    matches,
  };
}

function visibilityContext(
  scope: CoreSearchQueryParams['scope'],
): WorkspaceContext {
  return scope.organizationId
    ? {
        kind: 'organization',
        organizationId: scope.organizationId.toLowerCase(),
      }
    : { kind: 'personal' };
}

function translateSearchError(error: unknown): never {
  if (error instanceof CanopyOperationError) throw error;
  const refusal = chatStorageRefusalIn(error);
  if (error instanceof UnservedSearchScopeError) {
    throw new CanopyOperationError(
      {
        kind: 'capability_unavailable',
        message: UNSERVED_SCOPE_MESSAGES[error.code],
        details: { reason: error.code },
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (
    error instanceof DaemonWorkspaceScopeUnservedError ||
    error instanceof DaemonWorkspaceS2ScopeUnservedError
  ) {
    throw new CanopyOperationError(
      {
        kind: 'capability_unavailable',
        message: 'This chat scope is not served by the daemon.',
        details: { reason: error.code },
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (
    error instanceof IdentifierValidationError ||
    refusal instanceof ChatScopePathEscapeError ||
    error instanceof DaemonWorkspacePathConfinementError
  ) {
    throw canopyInvalidArgumentError(
      'Invalid chat search scope or storage path.',
    );
  }
  if (error instanceof StorageWriteRefusedError) {
    throw new CanopyOperationError(
      {
        kind: 'failed_precondition',
        message: 'Chat search index writes are refused for this host.',
        details: { reason: error.reason },
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (
    error instanceof TransientFilesystemError ||
    refusal instanceof DerivedChatStorageConfinementTransientError ||
    error instanceof DaemonWorkspacePathTransientError
  ) {
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message: 'Chat search storage is temporarily unavailable.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      },
      error,
    );
  }
  if (error instanceof ChatSearchIndexUnavailableError) {
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message: 'Chat search index is unavailable.',
        retry: { kind: 'never' },
      },
      error,
    );
  }
  throw new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'Chat search index is unavailable.',
      retry: { kind: 'never' },
    },
    error,
  );
}

export interface DaemonChatSearchEngineOptions {
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly getRepository?: () => ChatStateV2Repository | undefined;
  readonly isScopeFenced?: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => boolean;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
  readonly customBotProjectIds?: () => Promise<readonly string[]>;
  readonly onIndexChanged?: (indexRevision: number) => void;
}

export interface DaemonChatSearchEngine {
  readonly dbPath: string;
  isWriteAllowed(): boolean;
  isClosed(): boolean;
  getIndexRevision(): number;
  openIndexer(): ChatSearchIndexer;
  startInitialSync(): Promise<void>;
  stopInitialSync(): Promise<void>;
  noteIndexMutation(): number;
  indexCommit(commit: ChatStateCommitEvent): Promise<void>;
  indexChildSearchDirty(event: ChildSearchDirtyNotification): Promise<void>;
  catalog(params: CatalogParams): Promise<CatalogResult>;
  query(
    params: CoreSearchQueryParams,
    authorityId: string,
    agent?: AgentChatSearchFilter,
  ): Promise<CoreSearchQueryResult>;
  scopesForChat(
    chatId: string,
    limit: number,
    lookup?: { readonly requireCurrent: boolean },
  ): Promise<
    Array<{ readonly projectId: string; readonly worktreeId: string }>
  >;
  refresh(params: CoreSearchIndexRefreshParams): Promise<number>;
  deleteScope(params: CoreSearchIndexDeleteParams): Promise<number>;
  purgeLegacyIndex(): Promise<void>;
  close(): Promise<void>;
}

function closeDatabaseQuietly(db: DatabaseSync | null): void {
  if (!db) return;
  try {
    db.close();
  } catch {}
}

export function createDaemonChatSearchEngine(
  options: DaemonChatSearchEngineOptions,
): DaemonChatSearchEngine {
  const canonicalDataRoot = assertValidDataRoot(options.dataRoot);
  const dbPath = daemonChatSearchIndexPath(canonicalDataRoot);
  const now = options.now ?? Date.now;

  configureSearchIndexer({ getProviderForModel });

  let readDb: DatabaseSync | null = null;
  let readIdentity: {
    readonly dev: number;
    readonly ino: number;
    readonly mtimeMs: number;
    readonly size: number;
    readonly immutable: boolean;
  } | null = null;
  let writeDb: DatabaseSync | null = null;
  let indexRevision = 0;
  let closed = false;
  let initialSyncDone = false;
  let staleScopesPruned = false;
  let initialSyncPromise: Promise<void> | null = null;
  let closePromise: Promise<void> | null = null;
  let indexTail: Promise<void> = Promise.resolve();
  const activeQueries = new Set<Promise<unknown>>();
  const indexedScopes = new Set<string>();
  const scopeGenerations = new Map<string, number>();
  const scopeSyncRetries = new Map<string, RetryBackoffState>();
  const workspaceDiscoveryRetries = new Map<string, RetryBackoffState>();
  let rootDiscoveryRetry: RetryBackoffState | null = null;
  let syncStopped = false;
  let firstPassDone = false;
  let completeOnDisk: boolean | undefined;
  let delayedSync: ReturnType<typeof setTimeout> | null = null;
  const confirmed = new Set<string>();
  const scopeChecks = new Map<string, Promise<void>>();
  const storedScopes = new Map<string, Promise<StoredScope | null>>();
  const childPending = new Map<string, number>();
  const distrusted = new Map<string, number>();

  const halted = (): boolean => closed || syncStopped;

  const confirmScope = (scopeKey: string): void => {
    indexedScopes.add(scopeKey);
    confirmed.add(`chats:${scopeKey}`);
    storedScopes.delete(scopeKey);
  };

  const bumpScopeGeneration = (scopeKey: string): number => {
    const next = (scopeGenerations.get(scopeKey) ?? 0) + 1;
    scopeGenerations.set(scopeKey, next);
    return next;
  };

  const isRetryableIndexingError = (error: unknown): boolean =>
    !isStorageEscapeError(error) &&
    !(error instanceof UnservedSearchScopeError) &&
    !(error instanceof IdentifierValidationError) &&
    !(error instanceof DaemonWorkspaceScopeUnservedError) &&
    !(error instanceof DaemonWorkspaceS2ScopeUnservedError);

  const distrustScope = (scopeKey: string): void => {
    distrusted.set(scopeKey, (distrusted.get(scopeKey) ?? 0) + 1);
    childPending.delete(scopeKey);
    const [projectId, worktreeId] = scopeKey.split('/');
    if (writeDb && projectId && worktreeId)
      new ChatSearchIndexer(writeDb).deleteScopeMark(projectId, worktreeId);
  };

  const scheduleScopeReconciliation = (scopeKey: string): void => {
    distrustScope(scopeKey);
    indexedScopes.delete(scopeKey);
    scopeSyncRetries.set(
      scopeKey,
      nextRetryBackoff(scopeSyncRetries.get(scopeKey), now()),
    );
    initialSyncDone = false;
  };

  const isStorageEscapeError = (error: unknown): boolean =>
    isChatStorageEscape(error) ||
    error instanceof DaemonWorkspacePathConfinementError;

  const isContainerEscapeError = (error: unknown): boolean =>
    error instanceof ChatScopePathEscapeError ||
    error instanceof DaemonWorkspacePathConfinementError;

  const assertScopeStorageConfined = (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): Promise<void> =>
    assertDerivedChatStorageConfined(canonicalDataRoot, {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
    });

  const closeReadHandle = (): void => {
    closeDatabaseQuietly(readDb);
    readDb = null;
    readIdentity = null;
  };

  const isWriteAllowed = (): boolean =>
    evaluateStorageWrite('chat_search_index', 'daemon', options.ownership)
      .allowed;

  let changedTimer: ReturnType<typeof setTimeout> | null = null;
  const noteRevision = (): void => {
    indexRevision += 1;
    if (!options.onIndexChanged || changedTimer !== null || closed) return;
    changedTimer = setTimeout(() => {
      changedTimer = null;
      if (closed) return;
      try {
        options.onIndexChanged?.(indexRevision);
      } catch (error) {
        options.onError?.(error, 'chat-host:search-index-changed');
      }
    }, DAEMON_CHAT_SEARCH_CHANGED_DEBOUNCE_MS);
    changedTimer.unref?.();
  };

  const ensureReadDatabase = (
    present: Extract<IndexPathInspection, { state: 'present' }>,
  ): DatabaseSync => {
    if (closed) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat search host is not ready.',
        retry: { kind: 'never' },
      });
    }
    if (writeDb) return writeDb;
    const unflippedReadOnly = !isWriteAllowed();
    if (unflippedReadOnly && present.hasNonEmptyWal) {
      closeReadHandle();
      throw new ChatSearchIndexUnavailableError();
    }
    if (
      readDb &&
      readIdentity &&
      readIdentity.dev === present.dev &&
      readIdentity.ino === present.ino &&
      readIdentity.immutable === unflippedReadOnly &&
      (!unflippedReadOnly ||
        (readIdentity.mtimeMs === present.mtimeMs &&
          readIdentity.size === present.size))
    ) {
      return readDb;
    }
    closeReadHandle();
    let opened: DatabaseSync | null = null;
    try {
      const target = unflippedReadOnly
        ? `${pathToFileURL(present.dbPath).href}?mode=ro&immutable=1`
        : present.dbPath;
      opened = new DatabaseSync(target, { readOnly: true });
      if (!unflippedReadOnly) {
        opened.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
      }
      opened.exec('PRAGMA query_only = ON;');
      validateReadOnlySchema(opened);
      readDb = opened;
      readIdentity = {
        dev: present.dev,
        ino: present.ino,
        mtimeMs: present.mtimeMs,
        size: present.size,
        immutable: unflippedReadOnly,
      };
      return opened;
    } catch (error) {
      closeDatabaseQuietly(opened);
      if (error instanceof ChatSearchIndexUnavailableError) throw error;
      throw new ChatSearchIndexUnavailableError();
    }
  };

  const openWritableDatabase = (): DatabaseSync => {
    if (closed) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat search host is closed.',
        retry: { kind: 'never' },
      });
    }
    assertStorageWriteAllowed('chat_search_index', 'daemon', options.ownership);
    const confinedPath = assertConfinedIndexPathSync(canonicalDataRoot);
    if (!writeDb) {
      closeReadHandle();
      writeDb = openChatSearchDatabase(confinedPath, {
        failIfUnpurgeable: true,
      });
    }
    return writeDb;
  };

  const openIndexer = (): ChatSearchIndexer =>
    new ChatSearchIndexer(openWritableDatabase());

  const reportSyncError = (error: unknown, context: string): void => {
    if (error instanceof ChatSearchIndexPurgeError) throw error;
    options.onError?.(error, context);
  };

  const reconcileParentChildDocuments = async (
    repository: ChatStateV2Repository,
    indexer: ChatSearchIndexer,
    projectId: string,
    worktreeId: string,
    source: 'live' | 'worktree-archive',
    tab: PersistedTab,
    archivedAt?: string,
    isStopped: () => boolean = () => false,
  ): Promise<void> => {
    if (closed || (tab.kind ?? 'chat') !== 'chat') return;
    await assertScopeStorageConfined({ projectId, worktreeId });
    if (isStopped()) throw new Error('The search index sync was stopped.');
    const identities = await repository.listChildSearchDocuments(
      { projectId, worktreeId },
      tab.id,
    );
    if (closed) return;
    const parent = buildChatSearchDoc(
      projectId,
      worktreeId,
      source,
      tab,
      archivedAt,
    );
    const job = indexer.beginChildDocumentStage(parent.docId);
    try {
      for (const identity of identities) {
        if (closed) {
          indexer.discardChildDocumentStage(job);
          return;
        }
        const placeholder = buildChatChildSearchDoc(
          parent,
          identity.target,
          identity.fingerprint,
          '',
        );
        if (
          indexer.reuseChildDocument(
            job,
            placeholder.docId,
            identity.fingerprint,
          )
        ) {
          continue;
        }
        await assertScopeStorageConfined({ projectId, worktreeId });
        const read = await repository.readChildSearchDocument(
          { projectId, worktreeId },
          identity,
        );
        if (closed) {
          indexer.discardChildDocumentStage(job);
          return;
        }
        indexer.stageChildDocument(
          job,
          buildChatChildSearchDoc(
            parent,
            identity.target,
            read.fingerprint,
            read.body,
          ),
        );
      }
      indexer.commitChildDocumentStage(job);
    } catch (error) {
      indexer.discardChildDocumentStage(job);
      throw error;
    }
  };

  const projectScopeStateIntoIndex = async (
    projectId: string,
    worktreeId: string,
    state: CanonicalChatState,
    repository: ChatStateV2Repository,
    revision: number | undefined,
  ): Promise<boolean> => {
    if (closed) return false;
    const scopeKey = `${projectId}/${worktreeId}`;
    const missesBefore = distrusted.get(scopeKey);
    const indexer = openIndexer();
    indexer.replaceLiveTabs(projectId, worktreeId, state.tabsFile);
    indexer.replaceWorktreeArchives(projectId, worktreeId, state.archivesFile);
    if (!closed) {
      for (const tab of state.tabsFile.tabs) {
        if (closed) return false;
        await reconcileParentChildDocuments(
          repository,
          indexer,
          projectId,
          worktreeId,
          'live',
          tab,
          undefined,
          halted,
        );
      }
      for (const entry of state.archivesFile.archived) {
        if (closed) return false;
        await reconcileParentChildDocuments(
          repository,
          indexer,
          projectId,
          worktreeId,
          'worktree-archive',
          entry.tab,
          entry.archivedAt,
          halted,
        );
      }
    }
    if (closed) return false;
    noteRevision();
    if (distrusted.get(scopeKey) !== missesBefore) return false;
    distrusted.delete(scopeKey);
    if (revision !== undefined)
      indexer.setScopeMark(projectId, worktreeId, revision);
    confirmScope(scopeKey);
    return true;
  };

  const clearIndexedScope = (
    projectId: string,
    worktreeId: string,
    revision?: number,
  ): void => {
    if (closed) return;
    const indexer = openIndexer();
    indexer.replaceLiveTabs(projectId, worktreeId, EMPTY_LIVE_TABS);
    indexer.replaceWorktreeArchives(projectId, worktreeId, EMPTY_ARCHIVES);
    distrusted.delete(`${projectId}/${worktreeId}`);
    if (revision !== undefined)
      indexer.setScopeMark(projectId, worktreeId, revision);
    noteRevision();
    confirmScope(`${projectId}/${worktreeId}`);
  };

  const advanceScopeMark = (
    commit: WaitingCommit,
    before: number | null,
  ): void => {
    const { projectId, worktreeId } = commit;
    const scopeKey = `${projectId}/${worktreeId}`;
    const indexer = openIndexer();
    const waiting = childPending.has(scopeKey);
    if (before !== commit.baseRevision || distrusted.has(scopeKey)) {
      childPending.delete(scopeKey);
      indexer.deleteScopeMark(projectId, worktreeId);
    } else if (waiting || commit.changesChildren) {
      childPending.set(scopeKey, commit.revision);
      indexer.deleteScopeMark(projectId, worktreeId);
    } else {
      indexer.setScopeMark(projectId, worktreeId, commit.revision);
    }
  };

  const scopeRowsRevision = (
    projectId: string,
    worktreeId: string,
  ): number | null =>
    childPending.get(`${projectId}/${worktreeId}`) ??
    openIndexer().getScopeMark(projectId, worktreeId);

  const activeText = new ActiveTurnSearchText((message, key) =>
    extractChatSearchBody([message], key.slice(0, key.indexOf('/'))),
  );
  const liveSearchDoc = (
    projectId: string,
    worktreeId: string,
    tab: PersistedTab,
  ): ChatSearchDoc => {
    const key = `${projectId}/${worktreeId}/${tab.id}/live`;
    const transcript = tab.transcript;
    const committed = transcript?.committedMessageCount;
    if (
      !transcript?.committedDigest ||
      committed === undefined ||
      committed > tab.messages.length
    ) {
      activeText.delete(key);
      return buildChatSearchDoc(projectId, worktreeId, 'live', tab);
    }
    const committedFingerprint = committedTranscriptFingerprint(transcript);
    const activeBody = activeText.reset(
      key,
      {
        committedFingerprint,
        transcriptRevision: transcript.transcriptRevision,
      },
      tab.messages.slice(committed).map((message) => ({
        id: message.id,
        text: extractChatSearchBody([message], projectId),
      })),
    );
    return {
      ...buildChatSearchDoc(
        projectId,
        worktreeId,
        'live',
        tab,
        undefined,
        undefined,
        extractChatSearchBody(tab.messages.slice(0, committed), projectId),
      ),
      committedFingerprint,
      ...(activeBody ? { activeBody } : {}),
    };
  };
  const replaceActiveText = async (
    repository: ChatStateV2Repository,
    projectId: string,
    worktreeId: string,
    tab: PersistedTab,
  ): Promise<boolean> => {
    const key = `${projectId}/${worktreeId}/${tab.id}/live`;
    const cached = activeText.state(key);
    if (!cached) return false;
    const answer = await repository
      .activeTurnDelta(
        { projectId, worktreeId },
        tab.id,
        cached.transcriptRevision,
      )
      .catch(() => undefined);
    const body =
      answer &&
      committedTranscriptFingerprint(answer.descriptor) ===
        cached.committedFingerprint
        ? activeText.apply(
            key,
            cached.committedFingerprint,
            cached.transcriptRevision,
            answer.delta,
          )
        : undefined;
    if (closed || !answer || body === undefined) {
      activeText.delete(key);
      return false;
    }
    const replaced = openIndexer().replaceActiveBodyIfCommittedUnchanged({
      ...buildChatSearchDoc(
        projectId,
        worktreeId,
        'live',
        { ...tab, transcript: answer.descriptor },
        undefined,
        undefined,
        '',
      ),
      committedFingerprint: cached.committedFingerprint,
      ...(body ? { activeBody: body } : {}),
    });
    if (!replaced) activeText.delete(key);
    return replaced;
  };

  interface WaitingUpdate {
    commit: WaitingCommit;
    readonly done: Promise<void>;
  }
  const waitingUpdates = new Map<string, WaitingUpdate>();
  const pendingRemovals = new Map<string, number>();
  let newestUpdate: WaitingUpdate | undefined;
  let waitingWork = 0;
  const enqueueIndexWork = (
    work: () => Promise<void>,
    scopeKey?: string,
  ): Promise<void> => {
    if (scopeKey === undefined) waitingUpdates.clear();
    else waitingUpdates.delete(scopeKey);
    newestUpdate = undefined;
    waitingWork += 1;
    const start = (): Promise<void> => {
      waitingWork -= 1;
      return work();
    };
    const next = indexTail.then(start, start);
    indexTail = next.catch(() => undefined);
    return next;
  };

  const sourceReader = createConfinedSourceReader(canonicalDataRoot);

  const indexPlans = async (
    projectId: string,
    worktreeId: string,
    storageKey: string,
    clearMissing: boolean,
  ): Promise<void> => {
    const plans = await readTrackedPlansForIndex(
      sourceReader,
      projectId,
      storageKey,
    );
    if (plans === null && !clearMissing) return;
    await enqueueIndexWork(() => {
      if (closed) return Promise.resolve();
      openIndexer().replaceWorktreePlans(projectId, worktreeId, plans ?? []);
      confirmed.add(`plans:${projectId}/${worktreeId}`);
      noteRevision();
      return Promise.resolve();
    });
  };

  const indexCoworkArchives = async (workspaceId: string): Promise<void> => {
    const reads = await readCoworkArchivesForIndex(
      sourceReader,
      canonicalDataRoot,
      workspaceId,
      options.ownership,
    );
    await enqueueIndexWork(() => {
      if (closed) return Promise.resolve();
      const indexer = openIndexer();
      const listed = new Set(reads.map((read) => read.chatId));
      const indexed: unknown[] = openWritableDatabase()
        .prepare(
          `SELECT chat_id FROM chat_docs WHERE project_id = ?
           AND source = 'cowork-archive' AND document_kind != 'chat-child'`,
        )
        .all(workspaceId);
      for (const row of indexed)
        if (
          isSqliteRow(row) &&
          typeof row.chat_id === 'string' &&
          !listed.has(row.chat_id)
        )
          indexer.deleteChatDoc(
            workspaceId,
            COWORK_HOME_WORKTREE_ID,
            row.chat_id,
            'cowork-archive',
          );
      for (const { chatId, doc } of reads) {
        if (doc) indexer.upsertDoc(doc);
        else if (doc === null)
          indexer.deleteChatDoc(
            workspaceId,
            COWORK_HOME_WORKTREE_ID,
            chatId,
            'cowork-archive',
          );
      }
      confirmed.add(`cowork:${workspaceId}`);
      noteRevision();
      return Promise.resolve();
    });
  };

  const containers = createArchivedContainerSearchSource({
    dataRoot: canonicalDataRoot,
    ownership: options.ownership,
    now,
    confined: async (segments, kind) =>
      assertNoSymlinkChainAsync(
        canonicalDataRoot,
        segments,
        kind,
        await realpath(canonicalDataRoot),
      ),
    isEscape: (error) => isContainerEscapeError(error),
    ...(options.onError && { onError: options.onError }),
  });
  let containersCheckedAt: number | null = null;
  let containerPass: Promise<void> | null = null;
  let indexSync: Promise<void> | null = null;
  const reconcileArchivedContainers = async (
    requested = false,
  ): Promise<void> => {
    if (closed || !initialSyncDone || !isWriteAllowed()) return;
    if (containerPass && !requested) return;
    const at = now();
    if (
      containersCheckedAt !== null &&
      at >= containersCheckedAt &&
      at - containersCheckedAt < ARCHIVED_CONTAINER_RECONCILE_MS
    )
      return;
    containersCheckedAt = at;
    try {
      const discovery = await listServedWorkspaceWorktrees(canonicalDataRoot);
      if (discovery.rootDiscoveryIncomplete || closed) return;
      const workspaceIds = [...(discovery.servedWorkspaceIds ?? [])];
      if (!discovery.unservedWorkspaceIds.has(APP_ADVISOR_PROJECT_ID))
        workspaceIds.push(APP_ADVISOR_PROJECT_ID);
      while (containerPass) await containerPass.catch(() => undefined);
      if (closed) return;
      const pass = containers.reconcile({
        workspaceIds,
        keepWorkspaceIds: discovery.incompleteWorkspaceIds,
        index: () => {
          const db = openWritableDatabase();
          return { indexer: new ChatSearchIndexer(db), db };
        },
        write: async (change) => {
          let wrote = false;
          await enqueueIndexWork(async () => {
            if (closed || !isWriteAllowed()) return;
            wrote = await change(openIndexer());
            if (wrote) noteRevision();
          });
          return wrote;
        },
        isCurrent: () => !closed,
      });
      containerPass = pass;
      try {
        await pass;
      } finally {
        if (containerPass === pass) containerPass = null;
      }
      if (closed) return;
      for (const workspaceId of workspaceIds)
        if (!discovery.incompleteWorkspaceIds.has(workspaceId))
          confirmed.add(`containers:${workspaceId}`);
    } catch (error) {
      if (isContainerEscapeError(error)) throw error;
      containersCheckedAt = null;
      reportSyncError(error, 'chat-host:search-archived-containers');
    }
  };

  const expandTabPagedBlocks = async (
    repository: ChatStateV2Repository,
    scope: { readonly projectId: string; readonly worktreeId: string },
    tab: PersistedTab,
  ): Promise<PersistedTab> => {
    if ((tab.kind ?? 'chat') !== 'chat') return tab;
    const hasPaged = tab.messages.some(
      (message) => message.blocksRef !== undefined,
    );
    if (!hasPaged) return tab;
    const expandedMessages: PersistedMessage[] = [];
    for (const message of tab.messages) {
      if (closed) return tab;
      if (message.blocksRef === undefined) {
        expandedMessages.push(message);
        continue;
      }
      const blocks: PersistedBlock[] = [];
      let cursor: string | undefined;
      do {
        await assertScopeStorageConfined(scope);
        const page = await repository.blocks({
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: tab.id,
          messageId: message.id,
          limit: MAX_EXPAND_BLOCK_PAGE_LIMIT,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        blocks.push(...page.blocks);
        cursor = page.cursor;
      } while (cursor !== undefined);
      expandedMessages.push({ ...message, blocks });
    }
    return { ...tab, messages: expandedMessages };
  };

  const expandStatePagedBlocks = async (
    repository: ChatStateV2Repository,
    scope: { readonly projectId: string; readonly worktreeId: string },
    state: CanonicalChatState,
  ): Promise<CanonicalChatState> => {
    const liveTabs: PersistedTab[] = [];
    for (const tab of state.tabsFile.tabs) {
      liveTabs.push(await expandTabPagedBlocks(repository, scope, tab));
    }
    const archivedEntries: CanonicalChatState['archivesFile']['archived'] = [];
    for (const entry of state.archivesFile.archived) {
      archivedEntries.push({
        ...entry,
        tab: await expandTabPagedBlocks(repository, scope, entry.tab),
      });
    }
    return {
      ...state,
      tabsFile: { ...state.tabsFile, tabs: liveTabs },
      archivesFile: { ...state.archivesFile, archived: archivedEntries },
    };
  };

  const hydrateScopeState = async (
    repository: ChatStateV2Repository,
    scope: { readonly projectId: string; readonly worktreeId: string },
    metadataState: CanonicalChatState,
  ): Promise<CanonicalChatState> => {
    const chatIds = Array.from(
      new Set([
        ...metadataState.tabsFile.tabs
          .filter((tab) => (tab.kind ?? 'chat') === 'chat')
          .map((tab) => tab.id),
        ...metadataState.archivesFile.archived.map((entry) => entry.tab.id),
      ]),
    );
    if (chatIds.length === 0) return metadataState;
    await assertScopeStorageConfined(scope);
    if (halted()) return metadataState;
    const hydrated = await repository.getState(scope, {
      chatIds,
      fullTranscript: true,
    });
    if (closed) return hydrated;
    return expandStatePagedBlocks(repository, scope, hydrated);
  };

  const joinWaitingUpdate = (
    scopeKey: string,
    commit: WaitingCommit,
  ): Promise<void> | undefined => {
    const update = waitingUpdates.get(scopeKey);
    if (
      !update ||
      update.commit.revision !== commit.baseRevision ||
      (update !== newestUpdate && waitingWork <= MAX_SEPARATE_INDEX_UPDATES)
    )
      return undefined;
    update.commit = joinStreamedCommit(update.commit, commit);
    return update.done;
  };

  const trackPendingRemovals = (
    scopeKey: string,
    delta: CommitSearchDelta,
  ): (() => void) => {
    const rows = [
      ...Array.from(delta.removedLiveIds, (id) => `live:${scopeKey}/${id}`),
      ...Array.from(
        delta.removedArchiveIds,
        (id) => `worktree-archive:${scopeKey}/${id}`,
      ),
    ];
    for (const row of rows)
      pendingRemovals.set(row, (pendingRemovals.get(row) ?? 0) + 1);
    return () => {
      for (const row of rows) {
        const left = (pendingRemovals.get(row) ?? 0) - 1;
        if (left > 0) pendingRemovals.set(row, left);
        else pendingRemovals.delete(row);
      }
    };
  };

  const indexCommit = (arrived: ChatStateCommitEvent): Promise<void> => {
    if (!arrived.applied || closed || !isWriteAllowed()) {
      return Promise.resolve();
    }
    const arrivedDelta = collectCommitSearchDelta(arrived.record.mutations);
    const scopeKey = `${arrived.projectId}/${arrived.worktreeId}`;
    const waiting = waitingCommit(arrived, arrivedDelta);
    const canReadChats = options.getRepository?.() !== undefined;
    const joinable = canReadChats && isStreamedCommit(arrived);
    if (
      arrivedDelta.dirtyLiveIds.size === 0 &&
      arrivedDelta.removedLiveIds.size === 0 &&
      arrivedDelta.dirtyArchiveIds.size === 0 &&
      arrivedDelta.removedArchiveIds.size === 0
    ) {
      if (
        arrived.revision === arrived.baseRevision ||
        isWorkflowAssistantScope(arrived.projectId, arrived.worktreeId)
      )
        return Promise.resolve();
      const joined = joinable && joinWaitingUpdate(scopeKey, waiting);
      if (joined) return joined;
      if (!writeDb) return Promise.resolve();
      return enqueueIndexWork(() => {
        if (!closed && isWriteAllowed())
          advanceScopeMark(
            waiting,
            scopeRowsRevision(waiting.projectId, waiting.worktreeId),
          );
        return Promise.resolve();
      }, scopeKey);
    }
    bumpScopeGeneration(scopeKey);
    storedScopes.delete(scopeKey);
    const joined = joinable && joinWaitingUpdate(scopeKey, waiting);
    if (joined) return joined;
    const stateWithoutRepository = canReadChats ? undefined : arrived.state;
    const removalsDone = trackPendingRemovals(scopeKey, arrivedDelta);
    const done = enqueueIndexWork(async (): Promise<void> => {
      if (waitingUpdates.get(scopeKey) === update)
        waitingUpdates.delete(scopeKey);
      if (newestUpdate === update) newestUpdate = undefined;
      if (closed || !isWriteAllowed()) return;
      const repository = options.getRepository?.();
      if (!repository && !stateWithoutRepository) return;
      const { commit } = update;
      const { projectId, worktreeId } = commit;
      if (isWorkflowAssistantScope(projectId, worktreeId)) return;
      let mutated = false;
      const failures: unknown[] = [];
      try {
        await readSearchScope(canonicalDataRoot, projectId, worktreeId);
        validateChatWorktreeId(worktreeId);
        if (repository) {
          await assertScopeStorageConfined({ projectId, worktreeId });
        }
        const before = scopeRowsRevision(projectId, worktreeId);
        const activeOnly = new Set<string>();
        if (repository)
          for (const [chatId, tab] of commit.upsertedTabs) {
            if (
              !commit.wholeChatIds.has(chatId) &&
              (tab.kind ?? 'chat') === 'chat' &&
              (await replaceActiveText(repository, projectId, worktreeId, tab))
            ) {
              activeOnly.add(chatId);
              mutated = true;
            }
            if (closed) return;
          }
        const readChat = async (
          chatId: string,
        ): Promise<ChatStateCommitEvent['state'] | undefined> =>
          repository
            ? repository.getState(
                { projectId, worktreeId },
                { chatIds: [chatId], fullTranscript: true },
              )
            : stateWithoutRepository;
        if (closed) return;
        const indexer = openIndexer();
        const removeLive = (chatId: string): void => {
          if (!commit.removedLiveIds.has(chatId)) return;
          activeText.delete(`${projectId}/${worktreeId}/${chatId}/live`);
          indexer.deleteChatDoc(projectId, worktreeId, chatId, 'live');
          mutated = true;
        };
        const removeArchived = (chatId: string): void => {
          if (!commit.removedArchiveIds.has(chatId)) return;
          indexer.deleteChatDoc(
            projectId,
            worktreeId,
            chatId,
            'worktree-archive',
          );
          mutated = true;
        };
        for (const chatId of commit.removedLiveIds)
          if (!commit.dirtyArchiveIds.has(chatId)) removeLive(chatId);
        for (const chatId of commit.removedArchiveIds)
          if (!commit.dirtyLiveIds.has(chatId)) removeArchived(chatId);
        const indexLive = async (chatId: string): Promise<void> => {
          if (activeOnly.has(chatId)) return;
          const state = await readChat(chatId);
          if (closed) return;
          const rawTab = state?.tabsFile.tabs.find((tab) => tab.id === chatId);
          if (!rawTab) {
            indexer.deleteChatDoc(projectId, worktreeId, chatId, 'live');
            removeArchived(chatId);
            mutated = true;
            return;
          }
          if ((rawTab.kind ?? 'chat') !== 'chat') {
            removeArchived(chatId);
            return;
          }
          const tab = repository
            ? await expandTabPagedBlocks(
                repository,
                { projectId, worktreeId },
                rawTab,
              )
            : rawTab;
          if (closed) return;
          indexer.upsertDoc(liveSearchDoc(projectId, worktreeId, tab));
          mutated = true;
          removeArchived(chatId);
          if (repository) {
            await reconcileParentChildDocuments(
              repository,
              indexer,
              projectId,
              worktreeId,
              'live',
              tab,
            );
          }
        };
        const indexArchived = async (chatId: string): Promise<void> => {
          const state = await readChat(chatId);
          if (closed) return;
          const rawEntry = state?.archivesFile.archived.find(
            (entry) => entry.tab.id === chatId,
          );
          if (!rawEntry) {
            indexer.deleteChatDoc(
              projectId,
              worktreeId,
              chatId,
              'worktree-archive',
            );
            removeLive(chatId);
            mutated = true;
            return;
          }
          if ((rawEntry.tab.kind ?? 'chat') !== 'chat') {
            removeLive(chatId);
            return;
          }
          const tab = repository
            ? await expandTabPagedBlocks(
                repository,
                { projectId, worktreeId },
                rawEntry.tab,
              )
            : rawEntry.tab;
          if (closed) return;
          indexer.upsertDoc(
            buildChatSearchDoc(
              projectId,
              worktreeId,
              'worktree-archive',
              tab,
              rawEntry.archivedAt,
            ),
          );
          mutated = true;
          removeLive(chatId);
          if (repository) {
            await reconcileParentChildDocuments(
              repository,
              indexer,
              projectId,
              worktreeId,
              'worktree-archive',
              tab,
              rawEntry.archivedAt,
            );
          }
        };
        const indexEach = async (
          chatIds: ReadonlySet<string>,
          index: (chatId: string) => Promise<void>,
        ): Promise<void> => {
          for (const chatId of chatIds) {
            if (closed) return;
            try {
              await index(chatId);
            } catch (error) {
              if (!isRetryableIndexingError(error)) throw error;
              failures.push(error);
            }
          }
        };
        await indexEach(commit.dirtyLiveIds, indexLive);
        await indexEach(commit.dirtyArchiveIds, indexArchived);
        if (closed) return;
        if (failures.length > 0) throw failures.shift();
        for (const chatId of [
          ...commit.dirtyLiveIds,
          ...commit.dirtyArchiveIds,
        ])
          confirmed.add(`chat:${scopeKey}/${chatId}`);
        advanceScopeMark(commit, before);
        if (mutated) {
          noteRevision();
        }
      } catch (error) {
        if (!closed) {
          if (mutated) noteRevision();
          if (isRetryableIndexingError(error))
            scheduleScopeReconciliation(scopeKey);
          else distrustScope(scopeKey);
          for (const failure of [error, ...failures])
            options.onError?.(failure, 'chat-host:index-commit');
        }
      }
    }, scopeKey);
    done.then(removalsDone, removalsDone);
    const update: WaitingUpdate = { commit: waiting, done };
    if (joinable) {
      waitingUpdates.set(scopeKey, update);
      newestUpdate = update;
    }
    return done;
  };

  const latestChildDirty = new Map<string, symbol>();
  const indexChildSearchDirty = (
    event: ChildSearchDirtyNotification,
  ): Promise<void> => {
    if (closed || !isWriteAllowed()) {
      return Promise.resolve();
    }
    const scopeKey = `${event.scope.projectId}/${event.scope.worktreeId}`;
    bumpScopeGeneration(scopeKey);
    const parentKey = `${scopeKey}/${event.parentChatId}`;
    const turn = Symbol(parentKey);
    latestChildDirty.set(parentKey, turn);
    return enqueueIndexWork(async (): Promise<void> => {
      if (latestChildDirty.get(parentKey) !== turn) return;
      latestChildDirty.delete(parentKey);
      if (closed || !isWriteAllowed()) return;
      const { projectId, worktreeId } = event.scope;
      if (isWorkflowAssistantScope(projectId, worktreeId)) return;
      const repository = options.getRepository?.();
      if (!repository) return;
      try {
        await readSearchScope(canonicalDataRoot, projectId, worktreeId);
        validateChatWorktreeId(worktreeId);
        await assertScopeStorageConfined({ projectId, worktreeId });
        const before = scopeRowsRevision(projectId, worktreeId);
        const rawState = await repository.getState(
          { projectId, worktreeId },
          { chatIds: [event.parentChatId], fullTranscript: true },
        );
        if (closed) return;
        const rawLiveTab = rawState.tabsFile.tabs.find(
          (tab) => tab.id === event.parentChatId,
        );
        const rawArchivedEntry = rawState.archivesFile.archived.find(
          (entry) => entry.tab.id === event.parentChatId,
        );
        const indexer = openIndexer();
        if (rawLiveTab && (rawLiveTab.kind ?? 'chat') === 'chat') {
          const liveTab = await expandTabPagedBlocks(
            repository,
            { projectId, worktreeId },
            rawLiveTab,
          );
          if (closed) return;
          indexer.upsertLiveTab(projectId, worktreeId, liveTab);
          await reconcileParentChildDocuments(
            repository,
            indexer,
            projectId,
            worktreeId,
            'live',
            liveTab,
          );
          noteRevision();
        }
        if (
          rawArchivedEntry &&
          (rawArchivedEntry.tab.kind ?? 'chat') === 'chat'
        ) {
          const archivedTab = await expandTabPagedBlocks(
            repository,
            { projectId, worktreeId },
            rawArchivedEntry.tab,
          );
          if (closed) return;
          await reconcileParentChildDocuments(
            repository,
            indexer,
            projectId,
            worktreeId,
            'worktree-archive',
            archivedTab,
            rawArchivedEntry.archivedAt,
          );
          noteRevision();
        }
        if (closed) return;
        childPending.delete(scopeKey);
        if (before !== null && !distrusted.has(scopeKey))
          openIndexer().setScopeMark(projectId, worktreeId, before);
      } catch (error) {
        if (!closed) {
          if (isRetryableIndexingError(error))
            scheduleScopeReconciliation(scopeKey);
          else distrustScope(scopeKey);
          options.onError?.(error, 'chat-host:index-child-search');
        }
      }
    }, scopeKey);
  };

  const isScopeUnchanged = async (
    repository: ChatStateV2Repository,
    scope: { readonly projectId: string; readonly worktreeId: string },
  ): Promise<boolean> => {
    const { projectId, worktreeId } = scope;
    const scopeKey = `${projectId}/${worktreeId}`;
    if (
      distrusted.has(scopeKey) ||
      openIndexer().getScopeMark(projectId, worktreeId) === null
    )
      return false;
    try {
      await assertScopeStorageConfined(scope);
      const stored = await readStoredScope(repository, scope);
      if (closed) return false;
      const indexer = openIndexer();
      return (
        stored.revision !== undefined &&
        !distrusted.has(scopeKey) &&
        indexer.getScopeMark(projectId, worktreeId) === stored.revision &&
        indexer.hasScopeMembers(projectId, worktreeId, stored.members)
      );
    } catch (error) {
      if (isStorageEscapeError(error)) throw error;
      return false;
    }
  };

  const ensureInitialSync = async (): Promise<void> => {
    if (initialSyncDone || halted() || !isWriteAllowed()) return;
    const repository = options.getRepository?.();
    if (!repository) {
      initialSyncDone = true;
      return;
    }
    if (initialSyncPromise) {
      await initialSyncPromise;
      return;
    }
    const currentTime = now();
    if (
      rootDiscoveryRetry !== null &&
      currentTime < rootDiscoveryRetry.nextRetryAt
    ) {
      return;
    }
    const report = (error: unknown, context: string): void => {
      if (error instanceof ChatSearchIndexPurgeError || !halted())
        reportSyncError(error, context);
    };
    const runSync = async (): Promise<void> => {
      try {
        const backedOffWorkspaceIds = new Set<string>();
        for (const [workspaceId, retry] of workspaceDiscoveryRetries) {
          if (currentTime < retry.nextRetryAt) {
            backedOffWorkspaceIds.add(workspaceId);
          }
        }
        const discoveryGenerationSnapshot = new Map(scopeGenerations);
        const {
          scopes,
          plans,
          coworkWorkspaceIds,
          unservedWorkspaceIds,
          incompleteWorkspaceIds,
          rootDiscoveryIncomplete,
        } = await listServedWorkspaceWorktrees(
          canonicalDataRoot,
          backedOffWorkspaceIds,
          {
            ...(options.customBotProjectIds && {
              customBotProjectIds: options.customBotProjectIds,
            }),
          },
        );
        const activeScopeKeys = new Set(
          scopes.map((scope) => `${scope.projectId}/${scope.worktreeId}`),
        );
        const existingIndex =
          writeDb !== null ||
          (await inspectConfinedIndexPathAsync(canonicalDataRoot)).state ===
            'present';
        if (rootDiscoveryIncomplete) {
          rootDiscoveryRetry = nextRetryBackoff(
            rootDiscoveryRetry ?? undefined,
            currentTime,
          );
          report(
            new Error('Incomplete workspace root discovery.'),
            'chat-host:initial-search-sync-discovery',
          );
        } else {
          rootDiscoveryRetry = null;
        }
        for (const workspaceId of Array.from(
          workspaceDiscoveryRetries.keys(),
        )) {
          if (!incompleteWorkspaceIds.has(workspaceId)) {
            workspaceDiscoveryRetries.delete(workspaceId);
          }
        }
        for (const workspaceId of incompleteWorkspaceIds) {
          if (backedOffWorkspaceIds.has(workspaceId)) continue;
          workspaceDiscoveryRetries.set(
            workspaceId,
            nextRetryBackoff(
              workspaceDiscoveryRetries.get(workspaceId),
              currentTime,
            ),
          );
          report(
            new Error('Incomplete workspace worktree discovery.'),
            'chat-host:initial-search-sync-discovery',
          );
        }
        for (const scope of scopes) {
          if (halted()) return;
          const scopeKey = `${scope.projectId}/${scope.worktreeId}`;
          if (indexedScopes.has(scopeKey)) continue;
          const pendingRetry = scopeSyncRetries.get(scopeKey);
          if (pendingRetry && currentTime < pendingRetry.nextRetryAt) {
            continue;
          }
          const generationBefore = scopeGenerations.get(scopeKey) ?? 0;
          const missesBefore = distrusted.get(scopeKey);
          const isCurrentRead = (): boolean =>
            (scopeGenerations.get(scopeKey) ?? 0) === generationBefore &&
            distrusted.get(scopeKey) === missesBefore;
          if (
            existingIndex &&
            (await isScopeUnchanged(repository, scope)) &&
            isCurrentRead()
          ) {
            confirmScope(scopeKey);
            scopeSyncRetries.delete(scopeKey);
            continue;
          }
          if (halted()) return;
          let metadata: CanonicalChatState;
          try {
            await assertScopeStorageConfined(scope);
            if (halted()) return;
            metadata = await repository.getState(
              scope,
              { chatIds: [] },
              { initializeIfMissing: false },
            );
          } catch (error) {
            if (isStorageEscapeError(error)) throw error;
            scopeSyncRetries.set(
              scopeKey,
              nextRetryBackoff(pendingRetry, currentTime),
            );
            report(error, 'chat-host:initial-search-sync-scope');
            continue;
          }
          if (halted()) return;
          const isEmptyScope =
            repository.isAbsentScope(scope) ||
            (metadata.tabsFile.tabs.length === 0 &&
              metadata.archivesFile.archived.length === 0);
          if (isEmptyScope) {
            let superseded = false;
            if (existingIndex || writeDb !== null) {
              await enqueueIndexWork(() => {
                if (closed || indexedScopes.has(scopeKey)) {
                  return Promise.resolve();
                }
                if (!isCurrentRead()) {
                  superseded = true;
                  return Promise.resolve();
                }
                clearIndexedScope(
                  scope.projectId,
                  scope.worktreeId,
                  repository.isAbsentScope(scope)
                    ? undefined
                    : metadata.tabsFile.revision,
                );
                return Promise.resolve();
              });
            } else if (!isCurrentRead()) {
              superseded = true;
            } else {
              confirmScope(scopeKey);
            }
            if (superseded) {
              scopeSyncRetries.set(scopeKey, {
                failures: 0,
                nextRetryAt: currentTime,
              });
            } else {
              scopeSyncRetries.delete(scopeKey);
            }
            continue;
          }
          let hydrated: CanonicalChatState;
          try {
            hydrated = await hydrateScopeState(repository, scope, metadata);
          } catch (error) {
            if (isStorageEscapeError(error)) throw error;
            scopeSyncRetries.set(
              scopeKey,
              nextRetryBackoff(pendingRetry, currentTime),
            );
            report(error, 'chat-host:initial-search-sync-scope');
            continue;
          }
          if (halted()) return;
          if (indexedScopes.has(scopeKey)) continue;
          let superseded = false;
          let projectionFailed = false;
          await enqueueIndexWork(async () => {
            if (closed || indexedScopes.has(scopeKey)) return;
            if (!isCurrentRead()) {
              superseded = true;
              return;
            }
            try {
              superseded = !(await projectScopeStateIntoIndex(
                scope.projectId,
                scope.worktreeId,
                hydrated,
                repository,
                metadata.tabsFile.revision,
              ));
            } catch (error) {
              distrustScope(scopeKey);
              if (isStorageEscapeError(error)) throw error;
              report(error, 'chat-host:initial-search-sync-scope');
              projectionFailed = true;
              scopeSyncRetries.set(
                scopeKey,
                nextRetryBackoff(pendingRetry, currentTime),
              );
            }
          });
          if (superseded) {
            scopeSyncRetries.set(scopeKey, {
              failures: 0,
              nextRetryAt: currentTime,
            });
          } else if (!projectionFailed) {
            scopeSyncRetries.delete(scopeKey);
          }
        }
        for (const plan of plans) {
          if (halted()) return;
          await indexPlans(
            plan.projectId,
            plan.worktreeId,
            plan.storageKey,
            existingIndex || writeDb !== null,
          ).catch((error: unknown) =>
            report(error, 'chat-host:initial-search-sync-plans'),
          );
        }
        for (const workspaceId of coworkWorkspaceIds) {
          if (halted()) return;
          await indexCoworkArchives(workspaceId).catch((error: unknown) =>
            report(error, 'chat-host:initial-search-sync-cowork'),
          );
        }
        let pruneDeferredForConcurrentCommit = false;
        if (
          !halted() &&
          !rootDiscoveryIncomplete &&
          !staleScopesPruned &&
          (existingIndex || writeDb !== null)
        ) {
          await enqueueIndexWork(() => {
            if (closed) return Promise.resolve();
            const db = openWritableDatabase();
            for (const staleScope of listIndexedChatScopes(db)) {
              if (closed) return Promise.resolve();
              if (
                isUnservedSentinelProjectId(staleScope.projectId) ||
                unservedWorkspaceIds.has(staleScope.projectId) ||
                incompleteWorkspaceIds.has(staleScope.projectId) ||
                isWorkflowAssistantScope(
                  staleScope.projectId,
                  staleScope.worktreeId,
                )
              ) {
                continue;
              }
              const key = `${staleScope.projectId}/${staleScope.worktreeId}`;
              if (activeScopeKeys.has(key) || indexedScopes.has(key)) continue;
              if (
                (scopeGenerations.get(key) ?? 0) !==
                (discoveryGenerationSnapshot.get(key) ?? 0)
              ) {
                pruneDeferredForConcurrentCommit = true;
                continue;
              }
              clearIndexedScope(staleScope.projectId, staleScope.worktreeId);
            }
            if (
              incompleteWorkspaceIds.size === 0 &&
              !pruneDeferredForConcurrentCommit
            ) {
              staleScopesPruned = true;
            }
            return Promise.resolve();
          });
        }
        if (
          !halted() &&
          !pruneDeferredForConcurrentCommit &&
          rootDiscoveryRetry === null &&
          workspaceDiscoveryRetries.size === 0 &&
          scopeSyncRetries.size === 0
        ) {
          initialSyncDone = true;
          if (writeDb)
            new ChatSearchIndexer(writeDb).setMetadata(
              INDEX_COMPLETE_KEY,
              String(currentTime),
            );
        }
      } catch (error) {
        if (isStorageEscapeError(error)) throw error;
        report(error, 'chat-host:initial-search-sync');
      } finally {
        firstPassDone = true;
      }
    };
    const pending = runSync();
    initialSyncPromise = pending;
    try {
      await pending;
    } finally {
      if (initialSyncPromise === pending) {
        initialSyncPromise = null;
      }
    }
  };

  const wasCompleteOnDisk = async (): Promise<boolean> => {
    if (completeOnDisk !== undefined) return completeOnDisk;
    if (!isWriteAllowed() || !options.getRepository?.()) return false;
    const present =
      writeDb !== null ||
      (await inspectConfinedIndexPathAsync(canonicalDataRoot)).state ===
        'present';
    if (closed) return false;
    const indexer = present ? openIndexer() : undefined;
    completeOnDisk ??=
      indexer !== undefined &&
      [INDEX_COMPLETE_KEY, MAIN_INDEX_COMPLETE_KEY].some(
        (key) => indexer.getMetadata(key) !== null,
      );
    return completeOnDisk;
  };

  const cancelDelayedSync = (): boolean => {
    if (delayedSync === null) return false;
    clearTimeout(delayedSync);
    delayedSync = null;
    return true;
  };

  const syncIndex = (): Promise<void> => {
    cancelDelayedSync();
    const run = (async (): Promise<void> => {
      await ensureInitialSync();
      if (!syncStopped) await reconcileArchivedContainers();
    })();
    indexSync ??= run;
    const done = (): void => {
      if (indexSync === run) indexSync = null;
    };
    run.then(done, done);
    return run;
  };

  const reportSyncFailure = (error: unknown): void => {
    if (!closed) options.onError?.(error, 'chat-host:initial-search-sync');
  };

  const settleIndex = async (asksOnce = false): Promise<void> => {
    if ((await wasCompleteOnDisk()) && !firstPassDone) {
      const synced = syncIndex().catch(reportSyncFailure);
      if (asksOnce) await waitBriefly(synced);
      return;
    }
    await waitBriefly(syncIndex().then(() => indexTail));
  };

  const startDelayedSync = (): void => {
    if (cancelDelayedSync()) void syncIndex().catch(reportSyncFailure);
  };

  const startInitialSync = async (): Promise<void> => {
    try {
      const complete = await wasCompleteOnDisk();
      if (halted()) return;
      if (complete && !firstPassDone && indexSync === null) {
        delayedSync = setTimeout(startDelayedSync, FIRST_SYNC_DELAY_MS);
        delayedSync.unref?.();
        return;
      }
      await syncIndex();
    } catch (error) {
      reportSyncFailure(error);
    }
  };

  const stopInitialSync = async (): Promise<void> => {
    syncStopped = true;
    cancelDelayedSync();
    await waitBriefly(
      initialSyncPromise?.catch(() => undefined),
      SYNC_STOP_WAIT_MS,
    );
  };

  function visibleOwner(
    owner: VerifiedWorkspaceScope['owner'],
    context: WorkspaceContext,
    linked: boolean,
  ): boolean {
    return (
      workspaceOwnerMatchesContext(owner, context) ||
      (context.kind === 'organization' && owner === undefined && linked)
    );
  }

  function visibleScope(
    scope: SearchScope,
    context: WorkspaceContext,
    linked: boolean,
  ): boolean {
    if (scope.visibility !== 'owner') return scope.visibility === 'always';
    return visibleOwner(scope.owner, context, linked);
  }

  function visibleWorkspace(
    context: WorkspaceContext,
    linked: readonly string[] = [],
  ): (id: string) => Promise<boolean> {
    const cache = new Map<string, Promise<boolean>>();
    const personal = new Set(linked);
    return (id) => {
      const cached = cache.get(id);
      if (cached) return cached;
      const check = readSearchScope(canonicalDataRoot, id).then(
        (scope) => visibleScope(scope, context, personal.has(id)),
        () => false,
      );
      cache.set(id, check);
      return check;
    };
  }

  const storedScopeOf = (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): Promise<StoredScope | null> => {
    const scopeKey = `${scope.projectId}/${scope.worktreeId}`;
    const cached = storedScopes.get(scopeKey);
    if (cached) return cached;
    const repository = options.getRepository?.();
    const read = repository
      ? readStoredScope(repository, scope).catch((error: unknown) => {
          if (isStorageEscapeError(error)) throw error;
          return null;
        })
      : Promise.resolve(null);
    storedScopes.set(scopeKey, read);
    const forgetUnread = (stored: StoredScope | null): void => {
      if (stored === null && storedScopes.get(scopeKey) === read)
        storedScopes.delete(scopeKey);
    };
    void read.then(forgetUnread, () => forgetUnread(null));
    return read;
  };

  const checkScopeStorage = (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): Promise<void> => {
    const scopeKey = `${scope.projectId}/${scope.worktreeId}`;
    const running = scopeChecks.get(scopeKey);
    if (running) return running;
    const walk = assertScopeStorageConfined(scope);
    const done = (): void => {
      scopeChecks.delete(scopeKey);
    };
    scopeChecks.set(scopeKey, walk);
    walk.then(done, done);
    return walk;
  };

  interface RowCheckRequest {
    readonly remainingMs: () => number;
    readonly storedScope: (scope: {
      readonly projectId: string;
      readonly worktreeId: string;
    }) => Promise<StoredScope | null>;
    readonly customBots: () => Promise<ReadonlySet<string> | undefined>;
  }

  const rowCheckRequest = (): RowCheckRequest => {
    const until = Date.now() + STORED_SCOPE_CHECK_MS;
    const stored = new Map<string, Promise<StoredScope | null>>();
    let bots: Promise<ReadonlySet<string> | undefined> | undefined;
    return {
      remainingMs: () => Math.max(0, until - Date.now()),
      storedScope: (scope) => {
        const scopeKey = `${scope.projectId}/${scope.worktreeId}`;
        let read = stored.get(scopeKey);
        if (!read) {
          read = checkScopeStorage(scope).then(() => storedScopeOf(scope));
          stored.set(scopeKey, read);
        }
        return read;
      },
      customBots: () =>
        (bots ??= options.customBotProjectIds
          ? options.customBotProjectIds().then((ids) => new Set(ids))
          : Promise.resolve(undefined)),
    };
  };

  const isRowGone = async (
    row: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly source: ChatSearchSource;
      readonly chatId: string;
    },
    list: RemovedWorktrees,
    request: RowCheckRequest,
  ): Promise<boolean> => {
    const { projectId, worktreeId, source, chatId } = row;
    if (!isWriteAllowed() || !options.getRepository?.()) return false;
    const scopeKey = `${projectId}/${worktreeId}`;
    const read = async (): Promise<boolean> => {
      if (
        isCustomBotProject(projectId) &&
        (await request.customBots())?.has(projectId) === false
      )
        return true;
      if (source === 'archived-container')
        return !(await containers.isRetained(projectId, worktreeId));
      if (source === 'cowork-archive')
        return !(await isCoworkArchiveRetained(
          sourceReader,
          canonicalDataRoot,
          projectId,
          chatId,
          options.ownership,
        ));
      if (source === 'plan') {
        const plans = await readTrackedPlansForIndex(
          sourceReader,
          projectId,
          worktreeStorageKey(projectId, worktreeId),
        );
        return !plans?.some((plan) => plan.id === chatId && !plan.hidden);
      }
      const stored = await request.storedScope({ projectId, worktreeId });
      if (!stored) return list.authoritative;
      return !stored.members.some(
        (member) => member.chatId === chatId && member.source === source,
      );
    };
    if (
      source === 'archived-container' &&
      confirmed.has(`containers:${projectId}`) &&
      !containers.isUnread(projectId, worktreeId)
    )
      return false;
    if (source === 'cowork-archive' && confirmed.has(`cowork:${projectId}`))
      return false;
    if (source === 'plan' && confirmed.has(`plans:${scopeKey}`)) return false;
    if (
      (source === 'live' || source === 'worktree-archive') &&
      !distrusted.has(scopeKey) &&
      !pendingRemovals.has(`${source}:${scopeKey}/${chatId}`) &&
      (confirmed.has(`chats:${scopeKey}`) ||
        confirmed.has(`chat:${scopeKey}/${chatId}`))
    )
      return false;
    const gone = read().catch((error: unknown) => {
      if (isStorageEscapeError(error)) throw error;
      return true;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        gone,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            void gone.then(
              (late) => {
                if (!late && !closed) noteRevision();
              },
              () => undefined,
            );
            resolve(true);
          }, request.remainingMs());
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
      gone.catch(() => undefined);
    }
  };

  function hiddenRow(): (row: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly source: ChatSearchSource;
    readonly chatId: string;
  }) => Promise<boolean> {
    const removed = new Map<string, Promise<RemovedWorktrees>>();
    const request = rowCheckRequest();
    type Row = Parameters<ReturnType<typeof hiddenRow>>[0];
    const check = async (row: Row): Promise<boolean> => {
      const { projectId, worktreeId, source } = row;
      if (source === 'archived-container' || source === 'cowork-archive')
        return isRowGone(row, NO_REMOVED_WORKTREES, request);
      if (options.isScopeFenced?.({ projectId, worktreeId }) === true)
        return true;
      let read = removed.get(projectId);
      if (!read) {
        read = readRemovedWorktrees(canonicalDataRoot, projectId);
        removed.set(projectId, read);
      }
      const list = await read;
      return list.removed(worktreeId) || (await isRowGone(row, list, request));
    };
    const answers = new Map<string, Promise<boolean>>();
    return (row) => {
      const key = `${row.source}/${row.projectId}/${row.worktreeId}/${row.chatId}`;
      const known = answers.get(key);
      if (known) return known;
      const answer = check(row);
      answers.set(key, answer);
      return answer;
    };
  }

  const catalog = async (params: CatalogParams): Promise<CatalogResult> => {
    const entries: CatalogResult['entries'] = [];
    const { chatIds } = params;
    if (chatIds?.length === 0) return { entries };
    const run = async (): Promise<CatalogResult> => {
      const ready = (): void => {
        if (closed)
          throw new CanopyOperationError({
            kind: 'unavailable',
            message: 'The daemon chat search host is not ready.',
            retry: { kind: 'never' },
          });
      };
      ready();
      await inspectConfinedIndexPathAsync(canonicalDataRoot);
      await settleIndex();
      const inspection = await inspectConfinedIndexPathAsync(canonicalDataRoot);
      ready();
      const db =
        writeDb ??
        (inspection.state === 'present'
          ? ensureReadDatabase(inspection)
          : null);
      if (!db) return { entries };
      const visible = visibleWorkspace(
        visibilityContext(params.scope),
        params.linkedPersonalWorkspaceIds,
      );
      const hidden = hiddenRow();
      const filter = chatIds
        ? ' AND chat_id IN (' + chatIds.map(() => '?').join(',') + ')'
        : '';
      const statement =
        db.prepare(`SELECT doc_id, project_id, worktree_id, chat_id, source, title,
        document_kind, description, provider_type, updated_at, archived_at, expires_at, message_count, review_status
        FROM chat_docs WHERE document_kind != 'chat-child' AND (expires_at IS NULL OR expires_at > ?)${filter}
        ORDER BY updated_at DESC, doc_id LIMIT ? OFFSET ?`);
      const at = now();
      for (let offset = 0; entries.length < 2000; offset += SQLITE_PAGE_LIMIT) {
        ready();
        const rows = statement.all(
          at,
          ...(chatIds ?? []),
          SQLITE_PAGE_LIMIT,
          offset,
        );
        const page = rows.map((row) =>
          mapChatSearchCatalogRow(requireSqliteRow(row)),
        );
        await Promise.allSettled(page.map(hidden));
        for (const entry of page) {
          if (
            !isWorkflowAssistantScope(entry.projectId, entry.worktreeId) &&
            (await visible(entry.projectId)) &&
            !(await hidden(entry))
          )
            entries.push(entry);
          if (entries.length === 2000) break;
        }
        if (rows.length < SQLITE_PAGE_LIMIT) break;
      }
      return { entries };
    };
    const pending = run();
    activeQueries.add(pending);
    try {
      return await pending;
    } catch (error) {
      if (error instanceof ChatScopePathEscapeError) closeReadHandle();
      return translateSearchError(error);
    } finally {
      activeQueries.delete(pending);
    }
  };

  const withoutBotMemory = async (
    hits: readonly ChatSearchResult[],
    text: string,
  ): Promise<CoreSearchQueryResult> => {
    const inspection = await inspectConfinedIndexPathAsync(canonicalDataRoot);
    if (closed) throw notReadyError();
    const database =
      writeDb ??
      (inspection.state === 'present' ? ensureReadDatabase(inspection) : null);
    const readBodies = (docId: string): string[] => {
      const rows: unknown[] =
        database
          ?.prepare(
            `SELECT f.body, d.document_kind FROM chat_docs d
             JOIN chat_fts f ON f.rowid IN (d.body_fts_rowid, d.active_fts_rowid)
             WHERE d.doc_id = ?`,
          )
          .all(docId) ?? [];
      if (rows.length === 0) throw new Error('No indexed text.');
      return rows.map((row) => {
        const { body, document_kind: kind } = requireSqliteRow(row);
        if (typeof body !== 'string' || kind === 'chat-child')
          throw new Error('No text a paired device may receive.');
        return body;
      });
    };
    const results = hits.flatMap((hit): ChatSearchResult[] => {
      const kept = withoutBotMemorySearchMatches(
        readBodies,
        { results: [hit] },
        text,
      );
      const [first] =
        isRecord(kept) && Array.isArray(kept.results)
          ? (kept.results as unknown[])
          : [];
      if (!isRecord(first)) return [];
      return [
        Object.is(first, hit) ? hit : { ...hit, snippet: '', matchRanges: [] },
      ];
    });
    return { indexRevision, hits: [], nextCursor: null, results };
  };

  const query = (
    params: CoreSearchQueryParams,
    authorityId: string,
    agent?: AgentChatSearchFilter,
  ): Promise<CoreSearchQueryResult> => {
    const runQuery = async (): Promise<CoreSearchQueryResult> => {
      if (closed) {
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'The daemon chat search host is not ready.',
          retry: { kind: 'never' },
        });
      }
      const { query: rawQuery, scope, sources, cursor, limit } = params;
      if (
        scope.targetId !== undefined ||
        (scope.authorityId !== undefined && scope.authorityId !== authorityId)
      ) {
        throw canopyCapabilityUnavailableError(
          'The selected search authority or target is unavailable.',
        );
      }
      if (cursor !== null) {
        throw canopyInvalidArgumentError(
          'Search results have one page; send cursor null.',
        );
      }
      if (isWorkflowAssistantScope(scope.workspaceId, scope.worktreeId)) {
        throw new CanopyOperationError({
          kind: 'permission_denied',
          message: 'Workflow assistant chats are not read here.',
          retry: { kind: 'never' },
        });
      }
      try {
        if (params.palette?.withoutBotMemory)
          return await withoutBotMemory(
            params.palette.withoutBotMemory,
            rawQuery,
          );
        const context = visibilityContext(scope);
        let scopedWorkspace: SearchScope | undefined;
        if (scope.workspaceId !== undefined) {
          scopedWorkspace = await readSearchScope(
            canonicalDataRoot,
            scope.workspaceId,
            scope.worktreeId,
          );
        }
        if (scope.worktreeId !== undefined) {
          validateChatWorktreeId(scope.worktreeId);
        }
        if (
          scope.workspaceId !== undefined &&
          scope.worktreeId !== undefined &&
          options.getRepository?.() !== undefined
        ) {
          await assertScopeStorageConfined({
            projectId: scope.workspaceId,
            worktreeId: scope.worktreeId,
          });
        }
        await inspectConfinedIndexPathAsync(canonicalDataRoot);
        await settleIndex(
          agent ? agent.documentId === undefined : params.palette === undefined,
        );
        if (closed) {
          throw new CanopyOperationError({
            kind: 'unavailable',
            message: 'The daemon chat search host is not ready.',
            retry: { kind: 'never' },
          });
        }
        const inspection =
          await inspectConfinedIndexPathAsync(canonicalDataRoot);
        if (closed) {
          throw new CanopyOperationError({
            kind: 'unavailable',
            message: 'The daemon chat search host is not ready.',
            retry: { kind: 'never' },
          });
        }
        if (sources.length === 0) {
          return { indexRevision, hits: [], nextCursor: null };
        }
        if (
          scopedWorkspace !== undefined &&
          !visibleScope(
            scopedWorkspace,
            context,
            scope.workspaceId !== undefined &&
              params.palette?.linkedPersonalWorkspaceIds.includes(
                scope.workspaceId,
              ) === true,
          )
        ) {
          return { indexRevision, hits: [], nextCursor: null };
        }
        if (inspection.state === 'absent' && writeDb === null) {
          closeReadHandle();
          return { indexRevision, hits: [], nextCursor: null };
        }
        if (normalizeQueryRequest({ query: rawQuery, limit }) === null) {
          return { indexRevision, hits: [], nextCursor: null };
        }
        const database =
          writeDb ??
          (inspection.state === 'present'
            ? ensureReadDatabase(inspection)
            : null);
        if (!database) {
          return { indexRevision, hits: [], nextCursor: null };
        }
        const wanted = new Set<CoreSearchSource>(sources);
        const queryTime = now();
        const narrowed =
          scope.workspaceId === undefined ||
          scope.worktreeId !== undefined ||
          scope.chatId !== undefined ||
          wanted.size < CORE_SEARCH_SOURCES.length;
        const pageLimit = narrowed
          ? SQLITE_PAGE_LIMIT
          : Math.min(limit, SQLITE_PAGE_LIMIT);
        const isProjectVisible = visibleWorkspace(
          context,
          params.palette?.linkedPersonalWorkspaceIds,
        );
        const isRowHidden = hiddenRow();
        const results: ChatSearchResult[] = [];
        const hits: CoreSearchHit[] = [];
        let offset = 0;
        while ((params.palette ? results.length : hits.length) < limit) {
          if (closed) {
            throw new CanopyOperationError({
              kind: 'unavailable',
              message: 'The daemon chat search host is not ready.',
              retry: { kind: 'never' },
            });
          }
          const page = queryChatSearchDatabase(
            database,
            {
              query: rawQuery,
              limit: pageLimit,
              ...(scope.workspaceId !== undefined
                ? { projectId: scope.workspaceId }
                : {}),
            },
            queryTime,
            offset,
            agent,
          );
          if (page.length === 0) break;
          offset += page.length;
          await Promise.allSettled(page.map(isRowHidden));
          for (const result of page) {
            if ((params.palette ? results.length : hits.length) >= limit) break;
            if (isWorkflowAssistantScope(result.projectId, result.worktreeId)) {
              continue;
            }
            const source = CORE_SOURCE_BY_INDEX_SOURCE[result.source];
            if (!source || !wanted.has(source)) continue;
            if (
              (scope.workspaceId !== undefined &&
                result.projectId !== scope.workspaceId) ||
              (scope.worktreeId !== undefined &&
                result.worktreeId !== scope.worktreeId) ||
              (scope.chatId !== undefined && result.chatId !== scope.chatId)
            ) {
              continue;
            }
            if (
              scope.workspaceId === undefined &&
              !(await isProjectVisible(result.projectId))
            )
              continue;
            if (await isRowHidden(result)) continue;
            if (params.palette) results.push(result);
            const hit = projectSearchHit(result, hits.length);
            if (hit) hits.push(hit);
          }
          if (page.length < pageLimit) break;
        }
        return {
          indexRevision,
          hits,
          nextCursor: null,
          ...(params.palette ? { results } : {}),
        };
      } catch (error) {
        if (error instanceof ChatScopePathEscapeError) {
          closeReadHandle();
        }
        translateSearchError(error);
      }
    };
    const pending = runQuery();
    activeQueries.add(pending);
    return pending.finally(() => {
      activeQueries.delete(pending);
    });
  };

  const scopesForChat = (
    chatId: string,
    limit: number,
    lookup?: { readonly requireCurrent: boolean },
  ): Promise<
    Array<{ readonly projectId: string; readonly worktreeId: string }>
  > => {
    const notReady = (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat search host is not ready.',
        retry: { kind: 'never' },
      });
    const cold = (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat search index is not loaded yet.',
        details: { reason: 'index_cold' },
        retry: { kind: 'same_request', delayMs: 1_000 },
      });
    const runLookup = async (): Promise<
      Array<{ readonly projectId: string; readonly worktreeId: string }>
    > => {
      if (closed) throw notReady();
      const bounded = Number.isFinite(limit)
        ? Math.min(Math.max(0, Math.trunc(limit)), SQLITE_PAGE_LIMIT)
        : 0;
      if (bounded === 0 || !isIdentifier(chatId)) return [];
      startDelayedSync();
      const fromFile =
        !lookup?.requireCurrent && completeOnDisk === true && !firstPassDone;
      if (!fromFile)
        await waitBriefly(initialSyncPromise?.catch(() => undefined));
      if (closed) throw notReady();
      if (isWriteAllowed() && !initialSyncDone && !fromFile) throw cold();
      try {
        await inspectConfinedIndexPathAsync(canonicalDataRoot);
        if (!fromFile) {
          const caughtUp = await waitBriefly(indexTail);
          if (
            lookup?.requireCurrent &&
            (!caughtUp || (isWriteAllowed() && !initialSyncDone))
          )
            throw cold();
        }
        if (closed) throw notReady();
        const inspection =
          await inspectConfinedIndexPathAsync(canonicalDataRoot);
        if (closed) throw notReady();
        if (inspection.state === 'absent' && writeDb === null)
          closeReadHandle();
        const readable =
          writeDb ??
          (inspection.state === 'present'
            ? ensureReadDatabase(inspection)
            : null);
        const readScopes = (): Array<{
          readonly projectId: string;
          readonly worktreeId: string;
        }> => {
          const database = writeDb ?? readable;
          if (!database) return [];
          const rows: unknown[] = database
            .prepare(
              `SELECT project_id, worktree_id
               FROM chat_docs
               WHERE document_kind != 'chat-child'
                 AND (expires_at IS NULL OR expires_at > ?)
                 AND chat_id = ?
               ORDER BY updated_at DESC
               LIMIT ?`,
            )
            .all(now(), chatId, lookup?.requireCurrent ? bounded + 1 : bounded);
          if (rows.length > bounded)
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              message:
                'Too many workspaces share this chat. Open it in the workspace you want to use.',
              retry: { kind: 'never' },
            });
          const scopes = new Map<
            string,
            { readonly projectId: string; readonly worktreeId: string }
          >();
          for (const row of rows) {
            if (
              !isSqliteRow(row) ||
              typeof row.project_id !== 'string' ||
              typeof row.worktree_id !== 'string'
            )
              continue;
            scopes.set(`${row.project_id}/${row.worktree_id}`, {
              projectId: row.project_id,
              worktreeId: row.worktree_id,
            });
          }
          return [...scopes.values()];
        };
        const incomplete = (): boolean =>
          fromFile || (isWriteAllowed() && !containers.isComplete());
        const found = readScopes();
        if (found.length > 0 || !incomplete()) return found;
        if (fromFile) throw cold();
        await waitBriefly(indexSync?.catch(() => undefined));
        if (closed) throw notReady();
        const later = readScopes();
        if (later.length === 0 && incomplete()) throw cold();
        return later;
      } catch (error) {
        if (error instanceof ChatScopePathEscapeError) closeReadHandle();
        translateSearchError(error);
      }
    };
    const pending = runLookup();
    activeQueries.add(pending);
    return pending.finally(() => {
      activeQueries.delete(pending);
    });
  };

  const admitIndexWrite = (params: CoreSearchIndexDeleteParams): void => {
    if (closed) throw notReadyError();
    assertStorageWriteAllowed('chat_search_index', 'daemon', options.ownership);
    if (params.containerId !== undefined)
      validateChatWorktreeId(params.containerId);
    if (isWorkflowAssistantScope(params.workspaceId, params.worktreeId))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Workflow assistant chats are not indexed.',
        retry: { kind: 'never' },
      });
    if (params.worktreeId !== undefined)
      validateChatWorktreeId(params.worktreeId);
  };

  const refresh = async (
    params: CoreSearchIndexRefreshParams,
  ): Promise<number> => {
    const { workspaceId, worktreeId, sources } = params;
    const wants = (
      source: CoreSearchIndexRefreshParams['sources'][number],
    ): boolean => sources.includes(source);
    try {
      admitIndexWrite(params);
      if (
        params.containerId !== undefined &&
        !sources.every((source) => source === 'archived_container')
      )
        throw canopyInvalidArgumentError(
          'containerId is for archived_container.',
        );
      const scope = await readSearchScope(
        canonicalDataRoot,
        workspaceId,
        worktreeId,
      );
      if (
        worktreeId === undefined &&
        !sources.every(
          (source) =>
            source === 'cowork_archive' || source === 'archived_container',
        )
      )
        throw canopyInvalidArgumentError('This refresh needs worktreeId.');
      if (
        worktreeId !== undefined &&
        (wants('live') || wants('archive') || wants('active_turn'))
      )
        scheduleScopeReconciliation(`${workspaceId}/${worktreeId}`);
      if (wants('archived_container')) {
        containersCheckedAt = null;
        if (params.containerId !== undefined)
          containers.retryNow(workspaceId, params.containerId);
        await reconcileArchivedContainers(true);
      }
      if (
        worktreeId !== undefined &&
        wants('plan') &&
        scope.visibility !== 'never'
      )
        await indexPlans(
          workspaceId,
          worktreeId,
          worktreeStorageKey(workspaceId, worktreeId),
          true,
        );
      if (wants('cowork_archive') && scope.cowork)
        await indexCoworkArchives(workspaceId);
      return indexRevision;
    } catch (error) {
      if (error instanceof ChatScopePathEscapeError) closeReadHandle();
      return translateSearchError(error);
    }
  };

  const deleteScope = async (
    params: CoreSearchIndexDeleteParams,
  ): Promise<number> => {
    const { workspaceId, worktreeId, containerId } = params;
    try {
      admitIndexWrite(params);
      if (classifyChatScopeProject(workspaceId) !== 'code_review')
        assertValidWorkspaceId(workspaceId);
      const keys =
        containerId !== undefined
          ? []
          : worktreeId === undefined
            ? [
                ...new Set([...scopeGenerations.keys(), ...indexedScopes]),
              ].filter((key) => key.startsWith(`${workspaceId}/`))
            : [`${workspaceId}/${worktreeId}`];
      for (const key of keys) bumpScopeGeneration(key);
      await enqueueIndexWork(() => {
        if (closed) return Promise.resolve();
        const indexer = openIndexer();
        if (containerId !== undefined) {
          indexer.deleteArchivedContainerDocs(workspaceId, containerId);
          indexer.deleteSourceFile(
            containers.manifestPath(workspaceId, containerId),
          );
        } else if (worktreeId === undefined)
          indexer.deleteWorkspaceDocs(workspaceId);
        else {
          indexer.deleteWorktreeDocs(workspaceId, worktreeId);
          indexer.deleteSourceFile(
            containers.manifestPath(workspaceId, worktreeId),
          );
        }
        noteRevision();
        return Promise.resolve();
      });
      return indexRevision;
    } catch (error) {
      return translateSearchError(error);
    }
  };

  const purgeLegacyIndex = async (): Promise<void> => {
    if (closed || !isWriteAllowed()) return;
    if (
      !(await assertNoSymlinkChainAsync(
        canonicalDataRoot,
        [DAEMON_CHAT_SEARCH_INDEX_DIR],
        'directory',
        await realpath(canonicalDataRoot),
      ))
    )
      return;
    await removeLegacyChatSearchIndexFiles(
      join(
        canonicalDataRoot,
        DAEMON_CHAT_SEARCH_INDEX_DIR,
        'chat-search.sqlite',
      ),
    );
  };

  return {
    dbPath,
    isWriteAllowed,
    refresh,
    deleteScope,
    purgeLegacyIndex,
    isClosed: () => closed,
    getIndexRevision: () => indexRevision,
    openIndexer,
    startInitialSync,
    stopInitialSync,
    noteIndexMutation: () => {
      noteRevision();
      return indexRevision;
    },
    indexCommit,
    indexChildSearchDirty,
    query,
    catalog,
    scopesForChat,
    close: (): Promise<void> => {
      if (closePromise) return closePromise;
      closed = true;
      cancelDelayedSync();
      if (changedTimer !== null) clearTimeout(changedTimer);
      changedTimer = null;
      closePromise = (async (): Promise<void> => {
        await initialSyncPromise?.catch(() => undefined);
        await waitBriefly(
          containerPass?.catch(() => undefined),
          SYNC_STOP_WAIT_MS,
        );
        await indexTail;
        await Promise.allSettled(Array.from(activeQueries));
        closeReadHandle();
        closeDatabaseQuietly(writeDb);
        writeDb = null;
      })();
      return closePromise;
    },
  };
}

function notReadyError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The daemon chat search host is not ready.',
    retry: { kind: 'never' },
  });
}

export interface DaemonChatSearchModuleOptions {
  readonly dataRoot: string;
  readonly getSearch: () => DaemonChatSearchEngine | undefined;
}

const REMOTE_SESSION = /^(remote-bridge:|remote-device:)/u;

function isLocalDesktopCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.principalId === 'local-desktop-user' &&
    !REMOTE_SESSION.test(caller.clientInstanceId)
  );
}

function reviewStillServed(
  dataRoot: string,
  {
    projectId,
    worktreeId,
  }: { readonly projectId: string; readonly worktreeId: string },
  workspaceId: string,
): boolean {
  if (projectId !== CODE_REVIEW_CHAT_PROJECT_ID) return true;
  const scope = readDaemonCodeReviewScope(
    dataRoot,
    worktreeId,
    readNodeW5FileSync,
  );
  return scope.served && scope.live && scope.projectId === workspaceId;
}

function createDaemonMemoryChats(
  options: DaemonChatSearchModuleOptions,
  everyChat: boolean,
): MemoryChatsHandlers {
  const policy = createDaemonLocalMemoryPolicy({
    dataRoot: options.dataRoot,
    ...(everyChat && {
      isBotsEnabled: createLabsChoicesBotsGate(options.dataRoot).refresh,
    }),
  });
  return createMemoryChatsHandlers(
    {
      now: Date.now,
      enabled: () => policy.enabled(),
      policy: async (location) => {
        if (isWorkflowAssistantScope(location.projectId, location.worktreeId))
          throw new CanopyOperationError({
            kind: 'permission_denied',
            message: 'Workflow assistant chats are not read here.',
            retry: { kind: 'never' },
          });
        validateChatWorktreeId(location.worktreeId);
        try {
          const admitted = await policy.policy(location);
          if (admitted.kind === 'scoped') {
            if (
              everyChat
                ? reviewStillServed(
                    options.dataRoot,
                    location,
                    admitted.workspaceId,
                  )
                : admitted.workspaceId === location.projectId
            ) {
              await readConfinedWorkspaceManifest(
                options.dataRoot,
                admitted.workspaceId,
                everyChat,
              );
              return admitted;
            }
          } else if (everyChat) return admitted;
        } catch {}
        return { kind: 'blocked', workspaceId: location.projectId };
      },
      query: async (request, context, filter) => {
        const search = options.getSearch();
        if (!search)
          throw new CanopyOperationError({
            kind: 'unavailable',
            message: 'The daemon chat search host is not ready.',
            retry: { kind: 'never' },
          });
        const result = await search.query(
          {
            scope: {
              workspaceId: filter.projectId,
              ...(context.kind === 'organization'
                ? { organizationId: context.organizationId }
                : {}),
            },
            query: request.query,
            limit: request.limit ?? 5,
            cursor: null,
            sources: [...CORE_SEARCH_SOURCES],
            palette: { linkedPersonalWorkspaceIds: [] },
          },
          '',
          filter,
        );
        return result.results ?? [];
      },
    },
    everyChat ? { personalWorkspaceId: DEFAULT_COWORK_WORKSPACE_ID } : {},
  );
}

export function createDaemonChatSearchModule(
  options: DaemonChatSearchModuleOptions,
): RuntimeModule {
  const everyChat = createDaemonMemoryChats(options, true);
  const repositoryChats = createDaemonMemoryChats(options, false);
  const memoryFor = (context: CanopyHandlerContext): MemoryChatsHandlers =>
    isLocalDesktopCaller(context.caller) ? everyChat : repositoryChats;
  return defineRuntimeModule({
    name: 'core.daemon.chat-search',
    plane: 'core',
    definitions: {
      queries: {
        'core.memory.chats.search':
          CORE_MEMORY_QUERY_DEFINITIONS['core.memory.chats.search'],
        'core.memory.chats.excerpt':
          CORE_MEMORY_QUERY_DEFINITIONS['core.memory.chats.excerpt'],
        'core.search.catalog':
          CORE_SEARCH_QUERY_DEFINITIONS['core.search.catalog'],
        'core.search.query': CORE_SEARCH_QUERY_DEFINITIONS['core.search.query'],
      },
      instructions: {
        'core.search.index.refresh':
          CORE_SEARCH_INSTRUCTION_DEFINITIONS['core.search.index.refresh'],
        'core.search.index.delete':
          CORE_SEARCH_INSTRUCTION_DEFINITIONS['core.search.index.delete'],
      },
      streams: {},
    },
    handlers: {
      queries: {
        'core.memory.chats.search': (params, context) =>
          memoryFor(context)['core.memory.chats.search'](params, context),
        'core.memory.chats.excerpt': (params, context) =>
          memoryFor(context)['core.memory.chats.excerpt'](params, context),
        'core.search.catalog': async (params) => {
          const search = options.getSearch();
          if (!search)
            throw new CanopyOperationError({
              kind: 'unavailable',
              message: 'The daemon chat search host is not ready.',
              retry: { kind: 'never' },
            });
          return search.catalog(params);
        },
        'core.search.query': async (
          params,
          context,
        ): Promise<CoreSearchQueryResult> => {
          const search = options.getSearch();
          if (!search) {
            throw new CanopyOperationError({
              kind: 'unavailable',
              message: 'The daemon chat search host is not ready.',
              retry: { kind: 'never' },
            });
          }
          return search.query(params, context.caller.authorityId);
        },
      },
      instructions: {
        'core.search.index.refresh': async (params) => {
          const search = options.getSearch();
          if (!search) throw notReadyError();
          return { indexRevision: await search.refresh(params) };
        },
        'core.search.index.delete': async (params) => {
          const search = options.getSearch();
          if (!search) throw notReadyError();
          return { indexRevision: await search.deleteScope(params) };
        },
      },
      streams: {},
    },
  });
}

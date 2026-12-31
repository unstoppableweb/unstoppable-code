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
  type RuntimeModule,
} from '@canopy/core-runtime';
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
  type ChatSearchDoc,
} from '@canopy/core-runtime/node/chat/search/indexer';
import {
  createMemoryChatsHandlers,
  normalizeQueryRequest,
  mapChatSearchCatalogRow,
  type AgentChatSearchFilter,
  type MemoryChatsHandlers,
  queryChatSearchDatabase,
} from '@canopy/core-runtime/node/chat/search/query';
import {
  CHAT_SEARCH_SCHEMA_VERSION,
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
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
} from '@canopy/protocol/chat-targets';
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
import { readDaemonCodeReviewScope } from './chat-code-review-registry';
import {
  type ConfinedSearchSourceReader,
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

/** The `core.search.*` queries this module registers on the daemon chat host. */
export const DAEMON_CHAT_SEARCH_OPERATIONS = [
  'core.search.catalog',
  'core.search.query',
  'core.memory.chats.search',
  'core.memory.chats.excerpt',
  // CAN-9199 B1: the desktop peer's index writes.
  'core.search.index.refresh',
  'core.search.index.delete',
] as const;

export const DAEMON_CHAT_SEARCH_INDEX_DIR = 'derived';
/** CAN-9199 B2: index writes within this window share one change notice. */
export const DAEMON_CHAT_SEARCH_CHANGED_DEBOUNCE_MS = 50;
export const DAEMON_CHAT_SEARCH_INDEX_FILENAME = 'chat-search-v11.sqlite';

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

interface RetryBackoffState {
  readonly failures: number;
  readonly nextRetryAt: number;
}

function nextRetryBackoff(
  previous: RetryBackoffState | undefined,
  currentTime: number,
): RetryBackoffState {
  const failures = (previous?.failures ?? 0) + 1;
  // Retry the first transient failure immediately on the next query; apply
  // bounded exponential backoff thereafter without ever permanently giving up.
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

/** Chats whose only changes in `mutations` are message upserts. */
function upsertOnlyChatIds(
  mutations: readonly ChatCommitMutation[],
): Set<string> {
  const upserted = new Set<string>();
  const other = new Set<string>();
  for (const mutation of mutations) {
    if (mutation.type === 'message.upserted') upserted.add(mutation.chatId);
    else if ('chatId' in mutation) other.add(mutation.chatId);
    else if ('tabId' in mutation) other.add(mutation.tabId);
    else if (mutation.type === 'tab.created') other.add(mutation.tab.id);
  }
  for (const chatId of other) upserted.delete(chatId);
  return upserted;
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

type UnservedSearchScopeCode =
  | 'app_advisor_scope_parked'
  | 'bot_scope_unserved'
  | 'code_review_scope_unserved'
  | 'cowork_scope_unserved'
  | 'plan_explore_scope_unserved'
  | 'workspace_scope_unverified';

const UNSERVED_SCOPE_MESSAGES: Record<UnservedSearchScopeCode, string> = {
  // CAN-4735 (Val) parks the default Bot's turns and commits.
  app_advisor_scope_parked: 'The default Bot is not indexed by the daemon.',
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

/** Canonical SQLite path for the daemon's chat search index under `dataRoot`. */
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

/**
 * Search indexes workspace chats only (`workspaces/<id>`): every other kind
 * refuses typed, Bot scopes included, though core-daemon serves their queue
 * and storage (chat-targets.ts `DAEMON_SERVED_CHAT_SCOPE_KINDS`).
 */
function assertServedSentinel(projectId: string): void {
  const kind = classifyChatScopeProject(projectId);
  if (kind !== 'workspace')
    throw new UnservedSearchScopeError(CHAT_SCOPE_UNSERVED_CODES[kind]);
}

function isUnservedSentinelProjectId(projectId: string): boolean {
  const kind = classifyChatScopeProject(projectId);
  return !(
    kind === 'workspace' ||
    kind === 'code_review' ||
    (kind === 'bot' && projectId !== APP_ADVISOR_PROJECT_ID)
  );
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
  /** A cowork workspace; only an `admitCowork` read returns one. */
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

/**
 * A scope the index covers (CAN-9199 B1): a workspace (cowork too; standalone
 * chats are its `home`), a custom Bot (shown in every context, as main does)
 * or a registered code review (never shown: it has no owner). App Advisor is
 * parked with Val's CAN-4735.
 */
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
  if (projectId === APP_ADVISOR_PROJECT_ID)
    throw new UnservedSearchScopeError('app_advisor_scope_parked');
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

/** Reads under the data root that refuse any symlink or escape. */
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
  /** Tracked plans files, by worktree storage key (CAN-9199 B1). */
  readonly plans: ReadonlyArray<{
    readonly projectId: string;
    readonly worktreeId: string;
    readonly storageKey: string;
  }>;
  /** Workspaces whose legacy cowork archives are indexed. */
  readonly coworkWorkspaceIds: readonly string[];
  readonly unservedWorkspaceIds: ReadonlySet<string>;
  readonly incompleteWorkspaceIds: ReadonlySet<string>;
  readonly rootDiscoveryIncomplete: boolean;
  /** Workspaces whose manifest the daemon serves, with or without worktrees. */
  readonly servedWorkspaceIds?: readonly string[];
}

/** The rowless scopes main indexes besides workspaces (CAN-9199 B1). */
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
  if (!workspacesExists) {
    return {
      scopes: [],
      plans,
      coworkWorkspaceIds,
      unservedWorkspaceIds,
      incompleteWorkspaceIds,
      rootDiscoveryIncomplete: false,
    };
  }
  let workspaceNames: string[];
  try {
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
  for (const workspaceId of workspaceNames.sort()) {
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
      // A Work Entry keys as itself; standalone chats are the `home` scope.
      coworkWorkspaceIds.push(workspaceId);
      await addRowlessScopes(workspaceId, ['workspaces', workspaceId]);
      for (const name of (await reader
        .list(['workspaces', workspaceId, 'plans'], 'file')
        .catch(() => null)) ?? [])
        if (name.endsWith('.json')) {
          const key = name.slice(0, -'.json'.length);
          plans.push({
            projectId: workspaceId,
            worktreeId: key,
            storageKey: key,
          });
        }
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
  for (const projectId of bots)
    await addRowlessScopes(projectId, ['app-workspaces', projectId]);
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

/**
 * Whether a workspace's worktree list authoritatively omits a worktree: the
 * list is present, readable and complete and names no such row, which is the
 * rule the startup prune removes a scope's rows by. A missing, unreadable or
 * incomplete list hides nothing; a list that escapes the data root hides
 * every row (#13487 review run 1).
 */
async function readRemovedWorktrees(
  canonicalDataRoot: string,
  workspaceId: string,
): Promise<(worktreeId: string) => boolean> {
  const keep = (): boolean => false;
  try {
    const realDataRoot = await realpath(canonicalDataRoot);
    const exists = await assertNoSymlinkChainAsync(
      canonicalDataRoot,
      ['workspaces', workspaceId, 'worktrees.json'],
      'file',
      realDataRoot,
    );
    if (!exists) return keep;
    const list = readWorktreeList(
      {
        state: 'present',
        raw: await readConfinedUtf8File(
          join(canonicalDataRoot, 'workspaces', workspaceId, 'worktrees.json'),
        ),
      },
      workspaceId,
    );
    if (list.authority !== 'ok' || !list.complete) return keep;
    const listed = new Set(list.worktrees.map(worktreeIdOfRow));
    return (worktreeId) => !listed.has(worktreeId);
  } catch (error) {
    if (error instanceof ChatScopePathEscapeError) return () => true;
    return keep;
  }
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

/**
 * Translates search engine and confinement errors into fixed-message typed
 * operation errors conforming to `CoreSearchErrorSchema` (no `code` field,
 * no raw host paths or SQLite internals across the portable wire boundary).
 */
function translateSearchError(error: unknown): never {
  if (error instanceof CanopyOperationError) throw error;
  if (error instanceof UnservedSearchScopeError) {
    throw new CanopyOperationError(
      {
        kind: 'capability_unavailable',
        message: UNSERVED_SCOPE_MESSAGES[error.code],
        details: {
          reason: error.code,
          ...(error.code === 'app_advisor_scope_parked' && {
            residual: 'CAN-4735',
          }),
        },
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
    error instanceof ChatScopePathEscapeError ||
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
    error instanceof DerivedChatStorageConfinementTransientError ||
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
  /** Canonical daemon data root. */
  readonly dataRoot: string;
  /** Ownership rows that govern whether the daemon may write `chat_search_index`. */
  readonly ownership: readonly StorageOwnershipRow[];
  /** Supplies the chat repository for transcript hydration, child docs, and startup scans. */
  readonly getRepository?: () => ChatStateV2Repository | undefined;
  /**
   * Whether a deletion fence holds a chat scope; its live rows are hidden
   * while its cleanup is pending (#13487 review run 1).
   */
  readonly isScopeFenced?: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => boolean;
  /** Clock for expiry checks; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Non-fatal background indexing error observer. */
  readonly onError?: (error: unknown, context: string) => void;
  /** The custom Bots a sync covers (CAN-9199 B1). */
  readonly customBotProjectIds?: () => Promise<readonly string[]>;
  /**
   * CAN-9199 B2: told the new `indexRevision` once per burst of index writes
   * (debounced), so the host can publish `core.search.indexChanged`.
   */
  readonly onIndexChanged?: (indexRevision: number) => void;
}

/**
 * Daemon-owned chat search engine composed once per daemon lifetime in chat
 * host `start` and closed in `stop` (CAN-9199 S13 / CAN-7728).
 *
 * Index writes obey the compiled ownership rows: while `chat_search_index`
 * does not select `daemon`, no writer or schema rebuild is ever opened,
 * `indexCommit()`, `indexChildSearchDirty()`, and initial scans are no-ops,
 * and `openIndexer()` refuses with `StorageWriteRefusedError`. Read queries
 * under unflipped rows open cleanly checkpointed SQLite files with
 * `mode=ro&immutable=1` so SQLite never creates or mutates `-wal`/`-shm`
 * sidecars, and fail closed with `unavailable` when an active uncheckpointed
 * WAL is present or the schema mismatches. When ownership selects `daemon`,
 * durable repository commits and child-search dirty notifications project
 * parent and canonical delegation child documents directly into the index,
 * and the first query reconciles served, empty, and removed scopes.
 */
export interface DaemonChatSearchEngine {
  readonly dbPath: string;
  isWriteAllowed(): boolean;
  isClosed(): boolean;
  getIndexRevision(): number;
  /**
   * Opens the writable SQLite index and returns a `ChatSearchIndexer`.
   * Fails closed with `StorageWriteRefusedError` unless `chat_search_index`
   * admits `'daemon'` under the host's ownership rows, and refuses any symlink
   * escape under `dataRoot`.
   */
  openIndexer(): ChatSearchIndexer;
  /** Records a completed write to advance the reported `indexRevision`. */
  noteIndexMutation(): number;
  /** Projects a durable `ChatStateV2Repository` commit into the index when write-admitted. */
  indexCommit(commit: ChatStateCommitEvent): Promise<void>;
  /** Reconciles canonical delegation child search documents when write-admitted. */
  indexChildSearchDirty(event: ChildSearchDirtyNotification): Promise<void>;
  catalog(params: CatalogParams): Promise<CatalogResult>;
  query(
    params: CoreSearchQueryParams,
    authorityId: string,
    agent?: AgentChatSearchFilter,
  ): Promise<CoreSearchQueryResult>;
  /**
   * The scopes whose live or archived catalog rows hold `chatId`, newest
   * first, at most `limit` (CAN-9199 S32a): the desktop chat search
   * service's `getCatalog(limit, [chatId])`. Workflow assistant rows answer
   * too, so the caller can classify them (it never reads them); search
   * results still never list them. Each scope is only a candidate: the
   * caller verifies it against the chat repository.
   *
   * A lookup never writes: it never starts the index's initial sync (which
   * hydrates workspaces and writes or prunes index rows). While this daemon
   * writes the index and that sync has not completed, the index is cold and
   * the lookup rejects `unavailable` with `details.reason: 'index_cold'`
   * before any I/O. Rejects `unavailable` when the index is closed or
   * unreadable.
   */
  scopesForChat(
    chatId: string,
    limit: number,
  ): Promise<
    Array<{ readonly projectId: string; readonly worktreeId: string }>
  >;
  /** `core.search.index.refresh` (CAN-9199 B1); resolves the index revision. */
  refresh(params: CoreSearchIndexRefreshParams): Promise<number>;
  /** `core.search.index.delete`: drops a deleted workspace's or worktree's rows. */
  deleteScope(params: CoreSearchIndexDeleteParams): Promise<number>;
  /** Deletes the pre-schema-12 index files once the daemon is the writer. */
  purgeLegacyIndex(): Promise<void>;
  close(): Promise<void>;
}

function closeDatabaseQuietly(db: DatabaseSync | null): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // Ignore close errors on an already-closed or damaged handle.
  }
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

  const scheduleScopeReconciliation = (scopeKey: string): void => {
    indexedScopes.delete(scopeKey);
    scopeSyncRetries.set(
      scopeKey,
      nextRetryBackoff(scopeSyncRetries.get(scopeKey), now()),
    );
    initialSyncDone = false;
  };

  const isStorageEscapeError = (error: unknown): boolean =>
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
  /** Advances `indexRevision` and schedules one debounced change notice. */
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
      // Under unflipped rows, opening a WAL DB with active uncheckpointed
      // frames in standard WAL read mode would create or update `-shm` inside
      // the unflipped namespace. Fail closed instead of mutating sidecars.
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

  const reconcileParentChildDocuments = async (
    repository: ChatStateV2Repository,
    indexer: ChatSearchIndexer,
    projectId: string,
    worktreeId: string,
    source: 'live' | 'worktree-archive',
    tab: PersistedTab,
    archivedAt?: string,
  ): Promise<void> => {
    if (closed || (tab.kind ?? 'chat') !== 'chat') return;
    await assertScopeStorageConfined({ projectId, worktreeId });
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
    repository?: ChatStateV2Repository,
  ): Promise<void> => {
    if (closed) return;
    const indexer = openIndexer();
    indexer.replaceLiveTabs(projectId, worktreeId, state.tabsFile);
    indexer.replaceWorktreeArchives(projectId, worktreeId, state.archivesFile);
    if (repository && !closed) {
      for (const tab of state.tabsFile.tabs) {
        if (closed) return;
        await reconcileParentChildDocuments(
          repository,
          indexer,
          projectId,
          worktreeId,
          'live',
          tab,
        );
      }
      for (const entry of state.archivesFile.archived) {
        if (closed) return;
        await reconcileParentChildDocuments(
          repository,
          indexer,
          projectId,
          worktreeId,
          'worktree-archive',
          entry.tab,
          entry.archivedAt,
        );
      }
    }
    noteRevision();
    indexedScopes.add(`${projectId}/${worktreeId}`);
  };

  const clearIndexedScope = (projectId: string, worktreeId: string): void => {
    if (closed) return;
    const indexer = openIndexer();
    indexer.replaceLiveTabs(projectId, worktreeId, EMPTY_LIVE_TABS);
    indexer.replaceWorktreeArchives(projectId, worktreeId, EMPTY_ARCHIVES);
    noteRevision();
    indexedScopes.add(`${projectId}/${worktreeId}`);
  };

  /** In-flight row text of live chats, as Electron main's search keeps it. */
  const activeText = new ActiveTurnSearchText((message, key) =>
    extractChatSearchBody([message], key.slice(0, key.indexOf('/'))),
  );
  /**
   * A live chat's doc with its committed prefix as the body and its
   * in-flight rows as `activeBody`, caching those rows so the turn's next
   * upserts re-extract only the rows they change.
   */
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
  /**
   * A message upsert inside a running turn: the rows it changed since the
   * cached revision, from the repository's journal in memory, replace only
   * the chat's in-flight row. False means the whole chat must be projected.
   */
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

  const enqueueIndexWork = (work: () => Promise<void>): Promise<void> => {
    const next = indexTail.then(work, work);
    indexTail = next.catch(() => undefined);
    return next;
  };

  const sourceReader = createConfinedSourceReader(canonicalDataRoot);

  /** A worktree's tracked plans; a missing file clears them only if asked. */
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
      noteRevision();
      return Promise.resolve();
    });
  };

  /** A workspace's legacy cowork archives; an unreadable one keeps its rows. */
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
    isEscape: (error) => isStorageEscapeError(error),
    ...(options.onError && { onError: options.onError }),
  });
  let containersCheckedAt: number | null = null;
  /**
   * Archived containers have no commit stream into this host, so the first
   * read after an initial sync, and then at most every
   * ARCHIVED_CONTAINER_RECONCILE_MS, re-checks them on disk.
   */
  const reconcileArchivedContainers = async (): Promise<void> => {
    if (closed || !initialSyncDone || !isWriteAllowed()) return;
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
      await enqueueIndexWork(async () => {
        if (closed || !isWriteAllowed()) return;
        const db = openWritableDatabase();
        if (
          await containers.reconcile(
            new ChatSearchIndexer(db),
            db,
            discovery.servedWorkspaceIds ?? [],
            discovery.incompleteWorkspaceIds,
            () => !closed,
          )
        )
          noteRevision();
      });
    } catch (error) {
      if (isStorageEscapeError(error)) throw error;
      // Retried on the next read; the rows already indexed stay served.
      containersCheckedAt = null;
      options.onError?.(error, 'chat-host:search-archived-containers');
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
    const hydrated = await repository.getState(scope, {
      chatIds,
      fullTranscript: true,
    });
    if (closed) return hydrated;
    return expandStatePagedBlocks(repository, scope, hydrated);
  };

  const indexCommit = (commit: ChatStateCommitEvent): Promise<void> => {
    if (!commit.applied || closed || !isWriteAllowed()) {
      return Promise.resolve();
    }
    const delta = collectCommitSearchDelta(commit.record.mutations);
    if (
      delta.dirtyLiveIds.size === 0 &&
      delta.removedLiveIds.size === 0 &&
      delta.dirtyArchiveIds.size === 0 &&
      delta.removedArchiveIds.size === 0
    ) {
      return Promise.resolve();
    }
    const scopeKey = `${commit.projectId}/${commit.worktreeId}`;
    bumpScopeGeneration(scopeKey);
    return enqueueIndexWork(async (): Promise<void> => {
      if (closed || !isWriteAllowed()) return;
      const { projectId, worktreeId } = commit;
      if (
        isWorkflowAssistantScope(projectId, worktreeId) ||
        projectId === APP_ADVISOR_PROJECT_ID
      )
        return;
      try {
        await readSearchScope(canonicalDataRoot, projectId, worktreeId);
        validateChatWorktreeId(worktreeId);
        const repository = options.getRepository?.();
        if (repository) {
          await assertScopeStorageConfined({ projectId, worktreeId });
        }
        // CAN-9199 B2: in-progress turn text without re-reading the chat.
        const activeOnly = new Set<string>();
        if (repository)
          for (const chatId of upsertOnlyChatIds(commit.record.mutations)) {
            const tab = commit.state.tabsFile.tabs.find(
              (each) => each.id === chatId,
            );
            if (
              tab &&
              (tab.kind ?? 'chat') === 'chat' &&
              (await replaceActiveText(repository, projectId, worktreeId, tab))
            )
              activeOnly.add(chatId);
            if (closed) return;
          }
        const chatIdsToHydrate = Array.from(
          new Set([...delta.dirtyLiveIds, ...delta.dirtyArchiveIds]),
        ).filter((chatId) => !activeOnly.has(chatId));
        const hydratedState =
          repository && chatIdsToHydrate.length > 0 && !closed
            ? await repository.getState(
                { projectId, worktreeId },
                { chatIds: chatIdsToHydrate, fullTranscript: true },
              )
            : commit.state;
        if (closed) return;
        const indexer = openIndexer();
        let mutated = activeOnly.size > 0;
        for (const chatId of delta.removedLiveIds) {
          if (closed) return;
          activeText.delete(`${projectId}/${worktreeId}/${chatId}/live`);
          indexer.deleteChatDoc(projectId, worktreeId, chatId, 'live');
          mutated = true;
        }
        for (const chatId of delta.removedArchiveIds) {
          if (closed) return;
          indexer.deleteChatDoc(
            projectId,
            worktreeId,
            chatId,
            'worktree-archive',
          );
          mutated = true;
        }
        for (const chatId of delta.dirtyLiveIds) {
          if (closed) return;
          if (activeOnly.has(chatId)) continue;
          const rawTab = hydratedState.tabsFile.tabs.find(
            (tab) => tab.id === chatId,
          );
          if (!rawTab) {
            indexer.deleteChatDoc(projectId, worktreeId, chatId, 'live');
            mutated = true;
            continue;
          }
          if ((rawTab.kind ?? 'chat') !== 'chat') continue;
          const tab = repository
            ? await expandTabPagedBlocks(
                repository,
                { projectId, worktreeId },
                rawTab,
              )
            : rawTab;
          if (closed) return;
          indexer.upsertDoc(liveSearchDoc(projectId, worktreeId, tab));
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
          mutated = true;
        }
        for (const chatId of delta.dirtyArchiveIds) {
          if (closed) return;
          const rawEntry = hydratedState.archivesFile.archived.find(
            (entry) => entry.tab.id === chatId,
          );
          if (!rawEntry) {
            indexer.deleteChatDoc(
              projectId,
              worktreeId,
              chatId,
              'worktree-archive',
            );
            mutated = true;
            continue;
          }
          if ((rawEntry.tab.kind ?? 'chat') !== 'chat') continue;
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
          mutated = true;
        }
        if (mutated) {
          noteRevision();
        }
      } catch (error) {
        if (!closed && isRetryableIndexingError(error)) {
          scheduleScopeReconciliation(scopeKey);
        }
        options.onError?.(error, 'chat-host:index-commit');
      }
    });
  };

  const indexChildSearchDirty = (
    event: ChildSearchDirtyNotification,
  ): Promise<void> => {
    if (closed || !isWriteAllowed()) {
      return Promise.resolve();
    }
    const scopeKey = `${event.scope.projectId}/${event.scope.worktreeId}`;
    bumpScopeGeneration(scopeKey);
    return enqueueIndexWork(async (): Promise<void> => {
      if (closed || !isWriteAllowed()) return;
      const { projectId, worktreeId } = event.scope;
      if (
        isWorkflowAssistantScope(projectId, worktreeId) ||
        projectId === APP_ADVISOR_PROJECT_ID
      )
        return;
      const repository = options.getRepository?.();
      if (!repository) return;
      try {
        await readSearchScope(canonicalDataRoot, projectId, worktreeId);
        validateChatWorktreeId(worktreeId);
        await assertScopeStorageConfined({ projectId, worktreeId });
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
      } catch (error) {
        if (!closed && isRetryableIndexingError(error)) {
          scheduleScopeReconciliation(scopeKey);
        }
        options.onError?.(error, 'chat-host:index-child-search');
      }
    });
  };

  const ensureInitialSync = async (): Promise<void> => {
    if (initialSyncDone || closed || !isWriteAllowed()) return;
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
          options.onError?.(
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
          options.onError?.(
            new Error('Incomplete workspace worktree discovery.'),
            'chat-host:initial-search-sync-discovery',
          );
        }
        for (const scope of scopes) {
          if (closed) return;
          const scopeKey = `${scope.projectId}/${scope.worktreeId}`;
          if (indexedScopes.has(scopeKey)) continue;
          const pendingRetry = scopeSyncRetries.get(scopeKey);
          if (pendingRetry && currentTime < pendingRetry.nextRetryAt) {
            continue;
          }
          const generationBefore = scopeGenerations.get(scopeKey) ?? 0;
          let metadata: CanonicalChatState;
          try {
            await assertScopeStorageConfined(scope);
            metadata = await repository.getState(scope, { chatIds: [] });
          } catch (error) {
            if (isStorageEscapeError(error)) throw error;
            scopeSyncRetries.set(
              scopeKey,
              nextRetryBackoff(pendingRetry, currentTime),
            );
            options.onError?.(error, 'chat-host:initial-search-sync-scope');
            continue;
          }
          if (closed) return;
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
                if (
                  (scopeGenerations.get(scopeKey) ?? 0) !== generationBefore
                ) {
                  superseded = true;
                  return Promise.resolve();
                }
                clearIndexedScope(scope.projectId, scope.worktreeId);
                return Promise.resolve();
              });
            } else if (
              (scopeGenerations.get(scopeKey) ?? 0) !== generationBefore
            ) {
              superseded = true;
            } else {
              indexedScopes.add(scopeKey);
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
            options.onError?.(error, 'chat-host:initial-search-sync-scope');
            continue;
          }
          if (closed || indexedScopes.has(scopeKey)) continue;
          let superseded = false;
          let projectionFailed = false;
          await enqueueIndexWork(async () => {
            if (closed || indexedScopes.has(scopeKey)) return;
            if ((scopeGenerations.get(scopeKey) ?? 0) !== generationBefore) {
              superseded = true;
              return;
            }
            try {
              await projectScopeStateIntoIndex(
                scope.projectId,
                scope.worktreeId,
                hydrated,
                repository,
              );
            } catch (error) {
              if (isStorageEscapeError(error)) throw error;
              projectionFailed = true;
              scopeSyncRetries.set(
                scopeKey,
                nextRetryBackoff(pendingRetry, currentTime),
              );
              options.onError?.(error, 'chat-host:initial-search-sync-scope');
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
        // CAN-9199 B1: an unreadable plans file or archive keeps its rows.
        for (const plan of plans) {
          if (closed) return;
          await indexPlans(
            plan.projectId,
            plan.worktreeId,
            plan.storageKey,
            existingIndex || writeDb !== null,
          ).catch((error: unknown) =>
            options.onError?.(error, 'chat-host:initial-search-sync-plans'),
          );
        }
        for (const workspaceId of coworkWorkspaceIds) {
          if (closed) return;
          await indexCoworkArchives(workspaceId).catch((error: unknown) =>
            options.onError?.(error, 'chat-host:initial-search-sync-cowork'),
          );
        }
        // Prune any previously indexed live/archive scopes whose workspace or
        // worktree was authoritatively removed before this daemon started.
        // Never prune scopes for workspaces with incomplete or failed discovery,
        // or scopes that received a commit/child-dirty event after discovery
        // started (e.g. a newly created worktree committed during hydration).
        let pruneDeferredForConcurrentCommit = false;
        if (
          !closed &&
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
          !closed &&
          !pruneDeferredForConcurrentCommit &&
          rootDiscoveryRetry === null &&
          workspaceDiscoveryRetries.size === 0 &&
          scopeSyncRetries.size === 0
        ) {
          initialSyncDone = true;
        }
      } catch (error) {
        if (isStorageEscapeError(error)) throw error;
        options.onError?.(error, 'chat-host:initial-search-sync');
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

  /**
   * Hides a worktree scope's rows (live, worktree archive, plans) while its
   * removal is pending, as the desktop reader hides a deleted or archived
   * worktree before its index cleanup: a deletion fence holds the scope, or
   * its workspace's list no longer names it. An archived container's rows
   * stay visible. Checked per request, before results are counted.
   */
  function hiddenScope(): (
    projectId: string,
    worktreeId: string,
    source: ChatSearchSource,
  ) => Promise<boolean> {
    const removed = new Map<string, Promise<(id: string) => boolean>>();
    return async (projectId, worktreeId, source) => {
      if (source === 'archived-container' || source === 'cowork-archive')
        return false;
      if (options.isScopeFenced?.({ projectId, worktreeId }) === true)
        return true;
      let check = removed.get(projectId);
      if (!check) {
        check = readRemovedWorktrees(canonicalDataRoot, projectId);
        removed.set(projectId, check);
      }
      return (await check)(worktreeId);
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
      await ensureInitialSync();
      await reconcileArchivedContainers();
      await indexTail;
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
      const hidden = hiddenScope();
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
        for (const row of rows) {
          const entry = mapChatSearchCatalogRow(requireSqliteRow(row));
          if (
            !isWorkflowAssistantScope(entry.projectId, entry.worktreeId) &&
            (await visible(entry.projectId)) &&
            !(await hidden(entry.projectId, entry.worktreeId, entry.source))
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
        // Verify index path confinement before any startup scan or database read.
        await inspectConfinedIndexPathAsync(canonicalDataRoot);
        await ensureInitialSync();
        await reconcileArchivedContainers();
        await indexTail;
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
        const isScopeHidden = hiddenScope();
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
            if (
              await isScopeHidden(
                result.projectId,
                result.worktreeId,
                result.source,
              )
            )
              continue;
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
  ): Promise<
    Array<{ readonly projectId: string; readonly worktreeId: string }>
  > => {
    const notReady = (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat search host is not ready.',
        retry: { kind: 'never' },
      });
    const runLookup = async (): Promise<
      Array<{ readonly projectId: string; readonly worktreeId: string }>
    > => {
      if (closed) throw notReady();
      const bounded = Number.isFinite(limit)
        ? Math.min(Math.max(0, Math.trunc(limit)), SQLITE_PAGE_LIMIT)
        : 0;
      if (bounded === 0 || !isIdentifier(chatId)) return [];
      // A sync another call started may finish first; this one starts none.
      await initialSyncPromise?.catch(() => undefined);
      if (closed) throw notReady();
      if (isWriteAllowed() && !initialSyncDone)
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'The daemon chat search index is not loaded yet.',
          details: { reason: 'index_cold' },
          retry: { kind: 'same_request', delayMs: 1_000 },
        });
      try {
        // Index path confinement before any database read.
        await inspectConfinedIndexPathAsync(canonicalDataRoot);
        await indexTail;
        if (closed) throw notReady();
        const inspection =
          await inspectConfinedIndexPathAsync(canonicalDataRoot);
        if (closed) throw notReady();
        if (inspection.state === 'absent' && writeDb === null) {
          closeReadHandle();
          return [];
        }
        const database =
          writeDb ??
          (inspection.state === 'present'
            ? ensureReadDatabase(inspection)
            : null);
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
          .all(now(), chatId, bounded);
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

  /** The admission both index writes share; nothing is written on refusal. */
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
      // Live and archive rows come from commits: re-read the scope at the next sync.
      if (
        worktreeId !== undefined &&
        (wants('live') || wants('archive') || wants('active_turn'))
      )
        scheduleScopeReconciliation(`${workspaceId}/${worktreeId}`);
      // CAN-9199 B2: containers are re-checked on disk now, not in 5 s.
      if (wants('archived_container')) {
        containersCheckedAt = null;
        await reconcileArchivedContainers();
      }
      // A code review scope keeps no tracked plans.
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
      // The workspace may be gone already: only its ids are checked.
      if (workspaceId === APP_ADVISOR_PROJECT_ID)
        throw new UnservedSearchScopeError('app_advisor_scope_parked');
      if (classifyChatScopeProject(workspaceId) !== 'code_review')
        assertValidWorkspaceId(workspaceId);
      // A sync or refresh already reading the scope does not write it back.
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
          // An archive forward deletes the old worktree id, which is also the
          // container id, so this drops the container's rows too. Its
          // fingerprint goes with them, or the next refresh skips it.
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
    // A linked `derived` directory is never followed.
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
      if (changedTimer !== null) clearTimeout(changedTimer);
      changedTimer = null;
      closePromise = (async (): Promise<void> => {
        await initialSyncPromise?.catch(() => undefined);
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
  /** Supplies the composed chat search engine once the chat host starts. */
  readonly getSearch: () => DaemonChatSearchEngine | undefined;
}

/**
 * The daemon chat host's `core.search.query` runtime module (CAN-9199 S13 /
 * CAN-7728). Serves chat search over the daemon's confined SQLite index while
 * obeying the ownership rows for index writes and failing closed on unserved
 * scopes, symlink escapes, and unreadable or mismatched schemas.
 */
export function createDaemonChatSearchModule(
  options: DaemonChatSearchModuleOptions,
): RuntimeModule {
  const policy = createDaemonLocalMemoryPolicy({ dataRoot: options.dataRoot });
  const memory: MemoryChatsHandlers = createMemoryChatsHandlers(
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
          await readConfinedWorkspaceManifest(
            options.dataRoot,
            location.projectId,
          );
          const admitted = await policy.policy(location);
          if (
            admitted.kind === 'scoped' &&
            admitted.workspaceId === location.projectId
          )
            return admitted;
        } catch {
          // A missing, unreadable or unserved workspace never widens the search.
        }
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
    {},
  );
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
        'core.memory.chats.search': memory['core.memory.chats.search'],
        'core.memory.chats.excerpt': memory['core.memory.chats.excerpt'],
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

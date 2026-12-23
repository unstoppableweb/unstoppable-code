import { lstat, readdir, realpath } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { ChatScopePathEscapeError } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  projectChatRuntimeEvidence,
  chatQueuedInputs,
  projectChatTabFacts,
} from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import { ChatStateRepositoryLoadError } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import { ChildPageRowTooLargeError } from '@canopy/core-runtime/node/chat/state/lib/child-page-budget';
import { fitDaemonBoundedBlockPage } from './chat-host-bounded-block-page';
import {
  DAEMON_CHILD_PAGE_RESULT_BYTES,
  portableDaemonArchivedTab,
  portableDaemonTranscriptPage,
  portableDaemonTranscriptBlocks,
} from './chat-host-transcript-projection';
import { isDaemonWorkflowChatScope } from './chat-host-events';
import {
  IdentifierValidationError,
  isValidId,
} from '@canopy/core-runtime/node/identifiers';
import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';
import { getProviderForModel } from './chat-repository-port';
import { chatDisplayLabel, chatTabLabel } from '@canopy/protocol';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import {
  CORE_CHAT_SCOPE_GRANTS,
  CORE_CHAT_SECRET_REQUEST_MAX_SECRETS,
  CORE_CHAT_TRANSCRIPT_SEARCH_SCHEMA_REVISION,
  CORE_QUERY_DEFINITIONS,
  CoreChatSnapshotGetResultSchema,
  CoreChatTranscriptBlocksPageResultSchema,
  type CanopyQueryParams,
  type CanopyQueryResult,
  type CanopyStreamCursor,
  type CoreChatNoBillingSource,
  type CoreChatRefusedInput,
  type CoreChatTabSettings,
  type CoreChatTabUsage,
  type CoreChatTodoItem,
  type CoreChatTranscriptSearchResult,
  type CoreChatUsageLimit,
} from '@canopy/protocol/canopy-core';
import { isAgentSecretName } from '@canopy/protocol/agent-secrets';
import {
  daemonToArchivedChatSummary,
  isChatScopeWriterLockError,
  isChatTranscriptInvalidStateError,
  resolveDaemonChatTabsFilePath,
} from './chat-host-ports';
import {
  DaemonRepositoryPortRefusalError,
  type DaemonRepositoryPortRefusalCode,
} from './chat-repository-port';
import {
  DaemonWorkspacePathTransientError,
  DaemonWorkspaceScopeUnservedError,
  type DaemonWorkspaceScopeUnservedCode,
} from './chat-workspace-port';
import {
  DaemonWorkspacePathConfinementError,
  DaemonWorkspaceS2ScopeUnservedError,
  DaemonWorkspaceWorktreeUnknownError,
  type DaemonWorkspaceS2ScopeUnservedCode,
} from './chat-workspace-port-s2';

/** The `core.chat.*` queries this module registers on the daemon chat host. */
export const DAEMON_CHAT_READ_OPERATIONS = [
  'core.chat.list',
  'core.chat.snapshot.get',
  'core.chat.transcript.page',
  'core.chat.transcript.blocks.page',
  'core.chat.transcript.search',
  'core.chat.archive.get',
  'core.chat.archives.list',
] as const;

type CoreChatSnapshotGetResult = CanopyQueryResult<'core.chat.snapshot.get'>;
type CoreChatListResult = CanopyQueryResult<'core.chat.list'>;
type CanonicalChatState = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>;
type PersistedTab = CanonicalChatState['tabsFile']['tabs'][number];
type PersistedRuntime = CanonicalChatState['runtimeByChatId'][string];
type PersistedUsage = NonNullable<PersistedTab['usage']>;

export type UnservedScopeCode =
  | DaemonWorkspaceScopeUnservedCode
  | DaemonWorkspaceS2ScopeUnservedCode
  | Exclude<DaemonRepositoryPortRefusalCode, 'invalid_project_id'>;

const UNSERVED_SCOPE_MESSAGES: Record<UnservedScopeCode, string> = {
  code_review_scope_unserved:
    'Code review chat scopes are not served by the daemon.',
  bot_scope_unserved: 'Bot chat scopes are not served by the daemon.',
  bot_storage_unavailable:
    "This Bot's chat storage is not available to the daemon.",
  cowork_scope_unserved: 'Cowork chat scopes are not served by the daemon.',
  plan_explore_scope_unserved:
    'Plan explore chat scopes are not served by the daemon.',
  standalone_alias_uncanonical:
    'Standalone chat scopes are served by their cowork workspace scope only.',
  workspace_scope_unverified:
    'Workspace chat scope could not be verified as a served workspace.',
  legacy_shutdown_record_unserved:
    'Legacy chat migration requires shutdown records not served by the daemon.',
  model_catalog_unhydrated:
    'Legacy chat migration requires a hydrated model catalog.',
};

const MAX_TODO_ID_LENGTH = 512;

/**
 * Canonical filenames inside `chat-storage-v2/<scopeId>` reached by load,
 * journal replay/recovery, and checkpointing.
 */
const DERIVED_STORAGE_ENTRY_FILES = [
  'live-index.json',
  'archive-index.json',
  'recovery-index.json',
  'delta-journal.log',
  'delta-journal-v2.log',
  'delta-checkpoint.json',
  'metadata-journal.jsonl',
  'legacy-sources.json',
] as const;

const DERIVED_STORAGE_SUBDIRECTORIES = [
  'visual-staging',
  'delta-checkpoint-work',
  'pending-transcripts',
  'recovery-evidence',
  'transcripts',
] as const;

const TRANSIENT_CONFINEMENT_FS_ERROR_CODES = new Set([
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EIO',
  'EMFILE',
  'ENFILE',
  'EPERM',
]);

function errorCodeOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function isTransientConfinementFsError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return (
    typeof code === 'string' && TRANSIENT_CONFINEMENT_FS_ERROR_CODES.has(code)
  );
}

/**
 * Thrown when derived chat storage confinement cannot be established due to a
 * transient filesystem error (for example `EACCES`/`EAGAIN`/`EBUSY`/`EIO`/
 * `EMFILE`/`ENFILE`/`EPERM` or a concurrent vanish race) rather than a real
 * symlink or path-escape violation. Callers still fail closed for the read,
 * while background indexers may schedule a guarded retry.
 */
export class DerivedChatStorageConfinementTransientError extends Error {
  readonly fsCause: unknown;
  constructor(cause: unknown) {
    super(
      'Transient filesystem error while verifying chat storage confinement.',
    );
    this.name = 'DerivedChatStorageConfinementTransientError';
    this.fsCause = cause;
  }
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

async function resolveRealPathConfined(
  entryPath: string,
  realScopeRoot: string,
): Promise<'ok' | 'vanished'> {
  let resolved: string;
  try {
    resolved = await realpath(entryPath);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') {
      // Confirm the entry genuinely vanished (for example, an atomic
      // checkpoint temp file renamed away) rather than being replaced by a
      // dangling symlink.
      try {
        const rechecked = await lstat(entryPath);
        if (rechecked.isSymbolicLink()) throw new ChatScopePathEscapeError();
      } catch (recheckError) {
        if (errorCodeOf(recheckError) === 'ENOENT') return 'vanished';
        if (recheckError instanceof ChatScopePathEscapeError)
          throw recheckError;
        if (isTransientConfinementFsError(recheckError)) {
          throw new DerivedChatStorageConfinementTransientError(recheckError);
        }
        throw new ChatScopePathEscapeError();
      }
      return 'vanished';
    }
    if (isTransientConfinementFsError(error)) {
      throw new DerivedChatStorageConfinementTransientError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  if (!isStrictlyInside(realScopeRoot, resolved)) {
    throw new ChatScopePathEscapeError();
  }
  return 'ok';
}

export async function assertNoSymlinkChain(
  baseDir: string,
  segments: readonly string[],
  finalKind: 'directory' | 'file',
  realScopeRoot: string,
): Promise<boolean> {
  let current = baseDir;
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]);
    let stats: Awaited<ReturnType<typeof lstat>>;
    try {
      stats = await lstat(current);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return false;
      if (isTransientConfinementFsError(error)) {
        throw new DerivedChatStorageConfinementTransientError(error);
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
    const status = await resolveRealPathConfined(current, realScopeRoot);
    if (status === 'vanished') return false;
  }
  return true;
}

/**
 * Traversal cap for symlink confinement under a scope's `chat-storage-v2/<scope>`
 * tree. Every symlink is rejected before descending, so directory cycles are
 * impossible; 32 accommodates the deepest supported storage layouts (such as
 * `transcripts/delegations/<chatId>/registry/<ownerDigest>/index/<category>/<key>.json`
 * at 7 nested directories) with generous headroom while bounding pathological trees.
 */
const MAX_DERIVED_STORAGE_CONFINEMENT_DEPTH = 32;

async function assertDirectoryEntriesConfined(
  directory: string,
  realScopeRoot: string,
  remainingDepth: number,
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return;
    if (isTransientConfinementFsError(error)) {
      throw new DerivedChatStorageConfinementTransientError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  for (const name of names) {
    const entryPath = join(directory, name);
    let stats: Awaited<ReturnType<typeof lstat>>;
    try {
      stats = await lstat(entryPath);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') continue;
      if (isTransientConfinementFsError(error)) {
        throw new DerivedChatStorageConfinementTransientError(error);
      }
      throw new ChatScopePathEscapeError();
    }
    if (stats.isSymbolicLink()) {
      throw new ChatScopePathEscapeError();
    }
    const status = await resolveRealPathConfined(entryPath, realScopeRoot);
    if (status === 'vanished') continue;
    if (stats.isDirectory()) {
      if (remainingDepth <= 0) {
        throw new ChatScopePathEscapeError();
      }
      await assertDirectoryEntriesConfined(
        entryPath,
        realScopeRoot,
        remainingDepth - 1,
      );
    }
  }
}

async function assertScopeSiblingFilesConfined(
  workspaceRoot: string,
  directoryName: string,
  scopeId: string,
  realWorkspaceRoot: string,
): Promise<void> {
  const dirExists = await assertNoSymlinkChain(
    workspaceRoot,
    [directoryName],
    'directory',
    realWorkspaceRoot,
  );
  if (!dirExists) return;
  const dirPath = join(workspaceRoot, directoryName);
  let names: string[];
  try {
    names = await readdir(dirPath);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return;
    if (isTransientConfinementFsError(error)) {
      throw new DerivedChatStorageConfinementTransientError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  const prefix = `${scopeId}.`;
  for (const name of names) {
    if (name !== scopeId && !name.startsWith(prefix)) continue;
    const entryPath = join(dirPath, name);
    let stats: Awaited<ReturnType<typeof lstat>>;
    try {
      stats = await lstat(entryPath);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') continue;
      if (isTransientConfinementFsError(error)) {
        throw new DerivedChatStorageConfinementTransientError(error);
      }
      throw new ChatScopePathEscapeError();
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new ChatScopePathEscapeError();
    }
    await resolveRealPathConfined(entryPath, realWorkspaceRoot);
  }
}

/**
 * Re-verifies symlink confinement on the workspace ancestors and the sibling
 * `chat-storage-v2` and `chat-storage-manifests` paths that
 * `ChatStorageV2.fromLegacyPaths` derives from `resolveChatTabsFilePath`,
 * preventing an in-workspace symlink from escaping `dataRoot` or redirecting
 * into an unserved scope before repository I/O runs.
 */
export async function assertDerivedChatStorageConfined(
  dataRoot: string,
  scope: { readonly workspaceId: string; readonly worktreeId: string },
): Promise<void> {
  if (!isAbsolute(dataRoot)) throw new ChatScopePathEscapeError();
  const canonicalDataRoot = resolve(dataRoot);
  const tabsPath = resolveDaemonChatTabsFilePath(
    scope.workspaceId,
    scope.worktreeId,
  );
  // CAN-9908 G7: a plan explore scope's tabs and store sit in the data root.
  if (classifyChatScopeProject(scope.workspaceId) === 'plan_explore') {
    await confinePlanExploreChatPaths(canonicalDataRoot, tabsPath);
    return;
  }
  await confineChatIndexPaths(
    canonicalDataRoot,
    // A Bot's and code review's chats live in their app-managed folder
    // (CAN-9909 8a-H SC-1, SC-5a).
    ['bot', 'code_review'].includes(classifyChatScopeProject(scope.workspaceId))
      ? 'app-workspaces'
      : 'workspaces',
    scope.workspaceId,
    tabsPath,
  );
}

export async function confineChatIndexPaths(
  canonicalDataRoot: string,
  namespaceRoot: 'workspaces' | 'app-workspaces',
  workspaceId: string,
  tabsPath: string,
): Promise<void> {
  const tabsParent = dirname(tabsPath);
  const namespace = basename(tabsParent);
  const workspaceRoot = resolve(
    namespace === 'chats' || namespace === 'plan-explore-chats'
      ? dirname(tabsParent)
      : tabsParent,
  );
  const expectedWorkspaceRoot = resolve(
    canonicalDataRoot,
    namespaceRoot,
    workspaceId,
  );
  if (
    workspaceRoot !== expectedWorkspaceRoot ||
    !isStrictlyInside(canonicalDataRoot, workspaceRoot)
  ) {
    throw new ChatScopePathEscapeError();
  }
  const scopeId = basename(tabsPath, '.json');
  if (
    scopeId.length === 0 ||
    scopeId === '.' ||
    scopeId === '..' ||
    /[/\\\0]/.test(scopeId)
  ) {
    throw new ChatScopePathEscapeError();
  }
  let realDataRoot: string;
  try {
    realDataRoot = await realpath(canonicalDataRoot);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return;
    if (isTransientConfinementFsError(error)) {
      throw new DerivedChatStorageConfinementTransientError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  const workspaceExists = await assertNoSymlinkChain(
    canonicalDataRoot,
    [namespaceRoot, workspaceId],
    'directory',
    realDataRoot,
  );
  if (!workspaceExists) return;
  let realWorkspaceRoot: string;
  try {
    realWorkspaceRoot = await realpath(workspaceRoot);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') {
      try {
        const rechecked = await lstat(workspaceRoot);
        if (rechecked.isSymbolicLink()) throw new ChatScopePathEscapeError();
      } catch (recheckError) {
        if (recheckError instanceof ChatScopePathEscapeError)
          throw recheckError;
        if (
          errorCodeOf(recheckError) === 'ENOENT' ||
          isTransientConfinementFsError(recheckError)
        ) {
          throw new DerivedChatStorageConfinementTransientError(recheckError);
        }
        throw new ChatScopePathEscapeError();
      }
      throw new DerivedChatStorageConfinementTransientError(error);
    }
    if (isTransientConfinementFsError(error)) {
      throw new DerivedChatStorageConfinementTransientError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  if (!isStrictlyInside(realDataRoot, realWorkspaceRoot)) {
    throw new ChatScopePathEscapeError();
  }
  await confineScopeStorage(workspaceRoot, scopeId, realWorkspaceRoot);
}

/**
 * CAN-9908 G7: a plan explore scope's legacy tabs file is
 * `<data>/plan-explore-chats/{planId}.json` and its store
 * `<data>/chat-storage-v2/plan-explore-chats-{planId}`
 * (ChatStorageV2.fromLegacyPaths), all confined to the real data root.
 */
async function confinePlanExploreChatPaths(
  canonicalDataRoot: string,
  tabsPath: string,
): Promise<void> {
  const folder = resolve(canonicalDataRoot, 'plan-explore-chats');
  const planId = basename(tabsPath, '.json');
  if (
    resolve(dirname(tabsPath)) !== folder ||
    planId.length === 0 ||
    planId === '.' ||
    planId === '..' ||
    /[/\\\0]/.test(planId)
  )
    throw new ChatScopePathEscapeError();
  let realDataRoot: string;
  try {
    realDataRoot = await realpath(canonicalDataRoot);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return;
    if (isTransientConfinementFsError(error)) {
      throw new DerivedChatStorageConfinementTransientError(error);
    }
    throw new ChatScopePathEscapeError();
  }
  await assertNoSymlinkChain(
    canonicalDataRoot,
    ['plan-explore-chats', `${planId}.json`],
    'file',
    realDataRoot,
  );
  await confineScopeStorage(
    canonicalDataRoot,
    `plan-explore-chats-${planId}`,
    realDataRoot,
  );
}

async function confineScopeStorage(
  workspaceRoot: string,
  scopeId: string,
  realWorkspaceRoot: string,
): Promise<void> {
  const storageDirExists = await assertNoSymlinkChain(
    workspaceRoot,
    ['chat-storage-v2', scopeId],
    'directory',
    realWorkspaceRoot,
  );
  if (storageDirExists) {
    const storageDir = join(workspaceRoot, 'chat-storage-v2', scopeId);
    for (const fileName of DERIVED_STORAGE_ENTRY_FILES) {
      await assertNoSymlinkChain(
        workspaceRoot,
        ['chat-storage-v2', scopeId, fileName],
        'file',
        realWorkspaceRoot,
      );
    }
    for (const dirName of DERIVED_STORAGE_SUBDIRECTORIES) {
      await assertNoSymlinkChain(
        workspaceRoot,
        ['chat-storage-v2', scopeId, dirName],
        'directory',
        realWorkspaceRoot,
      );
    }
    await assertDirectoryEntriesConfined(
      storageDir,
      realWorkspaceRoot,
      MAX_DERIVED_STORAGE_CONFINEMENT_DEPTH,
    );
  }
  for (const siblingDir of [
    'chat-storage-manifests',
    'chats',
    'chat-archives',
    'chat-journals',
  ] as const) {
    await assertScopeSiblingFilesConfined(
      workspaceRoot,
      siblingDir,
      scopeId,
      realWorkspaceRoot,
    );
  }
}

function unservedRevision(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Daemon chats do not serve this revision.',
    details: { unsupported: ['revision'], reason: 'unserved' },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

export function unservedScope(
  code: UnservedScopeCode,
  cause: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'capability_unavailable',
      message: UNSERVED_SCOPE_MESSAGES[code],
      details: { reason: code },
      retry: { kind: 'never' },
    },
    cause,
  );
}

export function unwrapCauseChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    chain.push(current);
    if (!(current instanceof Error)) break;
    current = Reflect.get(current, 'cause');
  }
  return chain;
}

/**
 * Translates repository, port, and storage errors into fixed-message typed
 * operation errors. Never copies raw filesystem or storage messages across the
 * portable wire boundary.
 */
export function translateChatReadError(
  error: unknown,
  operation:
    | 'snapshot'
    | 'list'
    | TranscriptOperation
    | ArchiveGetOperation
    | 'core.chat.visual.stage',
  chatId?: string,
): never {
  for (const candidate of unwrapCauseChain(error)) {
    if (candidate instanceof CanopyOperationError) throw candidate;
    if (
      candidate instanceof DaemonWorkspaceScopeUnservedError ||
      candidate instanceof DaemonWorkspaceS2ScopeUnservedError
    ) {
      throw unservedScope(candidate.code, error);
    }
    if (candidate instanceof DaemonRepositoryPortRefusalError) {
      if (candidate.code === 'invalid_project_id') {
        throw canopyInvalidArgumentError('Invalid chat workspace identifier.');
      }
      throw unservedScope(candidate.code, error);
    }
    if (candidate instanceof DaemonWorkspaceWorktreeUnknownError) {
      if (candidate.code === 'invalid_worktree_id') {
        throw canopyInvalidArgumentError('Invalid chat worktree identifier.');
      }
      if (candidate.code === 'worktree_unknown') {
        throw new CanopyOperationError(
          {
            kind: 'not_found',
            code:
              operation === 'snapshot'
                ? 'core.chat.snapshot.notFound'
                : operation === 'list'
                  ? 'core.chat.notFound'
                  : `${operation}.notFound`,
            message: 'Chat worktree scope was not found.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          message: 'Workspace worktree registry is unreadable.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (
      candidate instanceof DerivedChatStorageConfinementTransientError ||
      candidate instanceof DaemonWorkspacePathTransientError
    ) {
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Chat storage is temporarily unavailable.',
          retry: { kind: 'same_request', delayMs: 1_000 },
        },
        error,
      );
    }
    if (
      candidate instanceof IdentifierValidationError ||
      candidate instanceof ChatScopePathEscapeError ||
      candidate instanceof DaemonWorkspacePathConfinementError ||
      (candidate instanceof Error &&
        candidate.message === 'W5 record workspace ID is invalid')
    ) {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    if (candidate instanceof StorageWriteRefusedError) {
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          message: 'Chat storage writes are refused for this host.',
          details: { reason: candidate.reason },
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (isChatScopeWriterLockError(candidate)) {
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Chat storage writer lock is unavailable.',
          details: { reason: candidate.code },
          retry: { kind: 'never' },
        },
        error,
      );
    }
  }
  if (operation === 'core.chat.visual.stage') {
    const io =
      error instanceof Error && typeof Reflect.get(error, 'code') === 'string';
    throw new CanopyOperationError(
      {
        kind: io ? 'unavailable' : 'failed_precondition',
        code: 'core.chat.visual.stage.unavailable',
        message: 'The visual could not be staged for this chat.',
        retry: io
          ? { kind: 'same_idempotency_key', delayMs: 1000 }
          : { kind: 'never' },
      },
      error,
    );
  }
  if (operation !== 'snapshot' && operation !== 'list') {
    translateTranscriptRepositoryError(error, operation, chatId);
  }
  throw new CanopyOperationError(
    {
      kind: 'internal',
      message: 'Chat state read failed.',
      retry: { kind: 'never' },
    },
    error,
  );
}

type TranscriptOperation =
  | 'core.chat.transcript.page'
  | 'core.chat.transcript.blocks.page'
  | 'core.chat.transcript.search';

type ArchiveGetOperation = 'core.chat.archive.get';

/** Repository failures have fixed messages so host paths never reach the wire. */
function translateTranscriptRepositoryError(
  error: unknown,
  operation: TranscriptOperation | ArchiveGetOperation,
  chatId: string | undefined,
): void {
  for (const candidate of unwrapCauseChain(error)) {
    if (candidate instanceof CanopyOperationError) throw candidate;
    if (!(candidate instanceof Error)) continue;
    const message = candidate.message;
    // search and archive.get have no staleCursor code; only pages carry it.
    const stale =
      operation !== 'core.chat.transcript.search' &&
      operation !== 'core.chat.archive.get' &&
      (message === 'Stale transcript stream cursor' ||
        message === 'Stale transcript blocks cursor');
    const missing =
      message === `Unknown chat: ${chatId}` ||
      message === 'Unknown child stream' ||
      message === 'Transcript message not found';
    const invalidState =
      candidate instanceof ChatStateRepositoryLoadError ||
      isChatTranscriptInvalidStateError(candidate) ||
      message === "Couldn't load messages.";
    if (stale || missing || invalidState) {
      throw new CanopyOperationError(
        {
          kind: missing ? 'not_found' : 'failed_precondition',
          code: `${operation}.${stale ? 'staleCursor' : missing ? 'notFound' : 'invalidState'}`,
          message: stale
            ? 'The transcript changed; read the newest page.'
            : missing
              ? 'The chat transcript was not found.'
              : 'The chat transcript could not be loaded.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (candidate instanceof ChildPageRowTooLargeError) {
      throw new CanopyOperationError(
        {
          kind: 'resource_exhausted',
          message: 'The child transcript page is too large to return.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (
      message === 'Invalid transcript page cursor' ||
      message === 'Unknown transcript turn' ||
      message === 'Invalid turn page cursor' ||
      message === 'Invalid transcript block range'
    ) {
      throw canopyInvalidArgumentError('Invalid transcript page range.');
    }
    if (candidate.name === 'AbortError') {
      throw new CanopyOperationError(
        {
          kind: 'cancelled',
          message: 'The transcript read was cancelled.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
  }
}

/** Archive containers require a host adapter; never read the live store in their place. */
export function assertTranscriptSourceServed(params: {
  archivedContainerId?: string;
  standaloneHistory?: true;
}): void {
  if (
    params.archivedContainerId !== undefined ||
    params.standaloneHistory !== undefined
  ) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Archived transcript containers are not served by the daemon.',
      details: { reason: 'archive_source_unserved' },
      retry: { kind: 'never' },
    });
  }
}

function isInternalQueuedRequest(request: {
  managedDelegationDeliveryId?: string;
}): boolean {
  return (
    typeof request.managedDelegationDeliveryId === 'string' &&
    request.managedDelegationDeliveryId.length > 0
  );
}

function projectRuntime(
  runtime: PersistedRuntime,
): CoreChatSnapshotGetResult['runtimeByChatId'][string] {
  const internalIds = new Set(
    (runtime.queuedMessages ?? [])
      .filter((message) => isInternalQueuedRequest(message.request))
      .map((message) => message.id),
  );
  return {
    status: runtime.status,
    queuedMessageIds: runtime.queuedMessageIds.filter(
      (id) => !internalIds.has(id),
    ),
    queuedInputs: chatQueuedInputs(runtime),
    ...(runtime.transientRetry && { transientRetry: runtime.transientRetry }),
    ...(runtime.lastActivityAt === undefined
      ? {}
      : { lastActivityAt: runtime.lastActivityAt }),
    evidence: projectChatRuntimeEvidence(runtime),
    ...projectRuntimeTurn(runtime.turn),
  };
}

/**
 * CAN-9908: the canonical turn's summary facts for a sidebar row, never the
 * reducer state itself. An unrecorded turn is left out.
 */
function projectRuntimeTurn(
  turn: PersistedRuntime['turn'],
): Pick<CoreChatSnapshotGetResult['runtimeByChatId'][string], 'turn'> {
  if (!turn) return {};
  const started = turn.current?.startedAtMs;
  const nonnegative = (value: number): number =>
    Number.isSafeInteger(value) && value > 0 ? value : 0;
  return {
    turn: {
      phase: turn.phase,
      ...(turn.phase === 'foreground' &&
      typeof started === 'number' &&
      Number.isSafeInteger(started) &&
      started >= 0
        ? { startedAtMs: started }
        : {}),
      background: {
        delegations: {
          live: nonnegative(turn.background.managed.live),
          queued: nonnegative(turn.background.managed.queued),
        },
        tasks: turn.background.native.length,
      },
    },
  };
}

function projectTabSettings(tab: PersistedTab): CoreChatTabSettings {
  const speed = tab.modelConfig?.speed;
  const fastMode = tab.modelConfig?.fastMode ?? tab.codexFastModeEnabled;
  return {
    model: tab.model ?? null,
    providerId: tab.providerType ?? null,
    executionHarness: tab.executionHarness ?? null,
    modelSelectionMode: tab.modelSelectionMode === 'auto' ? 'auto' : 'manual',
    thinkingLevel: tab.modelConfig?.thinkingLevel ?? tab.thinkingLevel ?? null,
    speed:
      typeof speed === 'string'
        ? speed
        : fastMode === true
          ? 'fast'
          : fastMode === false
            ? 'standard'
            : null,
    planMode: tab.planMode === true,
    approvalMode: tab.approvalMode ?? null,
    interfaceMode: tab.interfaceMode ?? null,
    customTitle: tab.customTitle ?? null,
  };
}

function projectTodos(
  items:
    | readonly {
        id: string;
        content: string;
        status: 'pending' | 'in_progress' | 'completed';
      }[]
    | undefined,
): CoreChatTodoItem[] | undefined {
  if (items === undefined) return undefined;
  return items
    .filter(({ id }) => id.length > 0 && id.length <= MAX_TODO_ID_LENGTH)
    .map(({ id, content, status }) => ({ id, content, status }));
}

function usageCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function isUsageProvider(provider: string): provider is 'claude' | 'codex' {
  return provider === 'claude' || provider === 'codex';
}

function projectTabUsage(
  usage: PersistedUsage | undefined,
): CoreChatTabUsage | undefined {
  if (usage === undefined) return undefined;
  return {
    contextTokens: usageCount(usage.contextTokens),
    contextWindow: usageCount(usage.contextWindow),
    maxOutputTokens: usageCount(usage.maxOutputTokens),
    inputTokens: usageCount(usage.inputTokens),
    outputTokens: usageCount(usage.outputTokens),
    cacheReadInputTokens: usageCount(usage.cacheReadInputTokens),
    cacheCreationInputTokens: usageCount(usage.cacheCreationInputTokens),
    totalCostUsd:
      Number.isFinite(usage.totalCostUsd) && usage.totalCostUsd >= 0
        ? usage.totalCostUsd
        : 0,
    durationMs: usageCount(usage.durationMs),
    durationApiMs: usageCount(usage.durationApiMs),
    numTurns: usageCount(usage.numTurns),
    model: typeof usage.model === 'string' ? usage.model.slice(0, 256) : '',
  };
}

function persistedTabProvider(tab: PersistedTab): string | undefined {
  if (tab.kind === 'file') return undefined;
  return (
    tab.providerType ?? (tab.model ? getProviderForModel(tab.model) : undefined)
  );
}

function projectUsageLimit(tab: PersistedTab): CoreChatUsageLimit | undefined {
  const banner = tab.llmProviderUsageLimitBanner;
  if (
    !banner ||
    !isUsageProvider(banner.provider) ||
    persistedTabProvider(tab) === 'antigravity'
  )
    return undefined;
  return {
    provider: banner.provider,
    detectedAt: usageCount(banner.detectedAt),
    ...(banner.resetsAt === undefined
      ? {}
      : { resetsAt: usageCount(banner.resetsAt) }),
    dismissed:
      tab.dismissedLlmProviderUsageLimitBannerKey === banner.dismissKey,
  };
}

function projectNoBillingSource(
  tab: PersistedTab,
): CoreChatNoBillingSource | undefined {
  const state = tab.aiCreditsNoBillingSource;
  if (!state || !isUsageProvider(state.provider)) return undefined;
  return {
    provider: state.provider,
    detectedAt: usageCount(state.detectedAt),
    // CAN-5727: the refused input, so a reader ties the mark to its turn.
    ...(typeof state.userMessageId === 'string' && state.userMessageId !== ''
      ? { userMessageId: state.userMessageId }
      : {}),
    ...(state.signInResolves === true ? { signInResolves: true } : {}),
    ...ownerOf(state.billingOwner),
    ...(state.stamped === true ? { stamped: true } : {}),
  };
}

function projectRefusedInputs(
  tab: PersistedTab,
): CoreChatRefusedInput[] | undefined {
  const entries = (tab.aiCreditsRefusedInputs ?? []).flatMap((entry) =>
    typeof entry.userMessageId === 'string' &&
    entry.userMessageId !== '' &&
    typeof entry.detectedAt === 'number' &&
    isUsageProvider(entry.provider)
      ? [
          {
            userMessageId: entry.userMessageId,
            provider: entry.provider,
            detectedAt: usageCount(entry.detectedAt),
            ...(entry.signInResolves === true
              ? { signInResolves: true as const }
              : {}),
            ...ownerOf(entry.billingOwner),
          },
        ]
      : [],
  );
  return entries.length === 0 ? undefined : entries.slice(-16);
}

function projectTabExtras(
  tab: PersistedTab,
): Pick<
  CoreChatSnapshotGetResult['tabs']['items'][number],
  | 'settings'
  | 'todos'
  | 'taskTodos'
  | 'usage'
  | 'usageLimit'
  | 'noBillingSource'
  | 'refusedInputs'
  | 'facts'
> {
  if ((tab.kind ?? 'chat') !== 'chat') return {};
  const todos = projectTodos(tab.transcript?.todos);
  const taskTodos = projectTodos(tab.transcript?.taskTodos);
  const usage = projectTabUsage(tab.usage);
  const usageLimit = projectUsageLimit(tab);
  const noBillingSource = projectNoBillingSource(tab);
  const refusedInputs = projectRefusedInputs(tab);
  return {
    settings: projectTabSettings(tab),
    ...(todos === undefined ? {} : { todos }),
    ...(taskTodos === undefined ? {} : { taskTodos }),
    ...(usage === undefined ? {} : { usage }),
    ...(usageLimit === undefined ? {} : { usageLimit }),
    ...(noBillingSource === undefined ? {} : { noBillingSource }),
    ...(refusedInputs === undefined ? {} : { refusedInputs }),
    facts: projectChatTabFacts(tab),
  };
}

export function listState(
  status: PersistedRuntime['status'] | undefined,
): CoreChatListResult['items'][number]['state'] {
  switch (status) {
    case 'queued':
      return 'queued';
    case 'starting':
    case 'streaming':
    case 'completing':
      return 'running';
    case 'awaiting_input':
      return 'awaiting_user';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    default:
      return 'idle';
  }
}

const PENDING_QUESTION =
  CoreChatSnapshotGetResultSchema.shape.pendingQuestions.unwrap().element;

const isString = (value: unknown): boolean => typeof value === 'string';
const isBoolean = (value: unknown): boolean => typeof value === 'boolean';
const isStringList = (value: unknown): boolean =>
  Array.isArray(value) && value.every(isString);
const isPlainObject = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const QUESTION_CONTROLS = new Set([
  'buttons',
  'select',
  'text',
  'textarea',
  'number',
  'date',
]);

/**
 * Whether `value` is an object holding only the given members, each passing
 * its check, and every required member present.
 */
function isStoredRecord(
  value: unknown,
  members: Readonly<Record<string, (member: unknown) => boolean>>,
  required: readonly string[],
): boolean {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !isPlainObject(value)
  )
    return false;
  if (!required.every((key) => Reflect.get(value, key) !== undefined))
    return false;
  return Object.entries(value).every(([key, member]) => {
    const check = Object.prototype.hasOwnProperty.call(members, key)
      ? members[key]
      : undefined;
    return (
      check !== undefined && (member === undefined || check(member) === true)
    );
  });
}

const isNonEmptyString = (value: unknown): boolean =>
  typeof value === 'string' && value.length > 0;

/** One requested secret a stored RequestSecrets form shows (`McpSecretRequestItem`). */
const STORED_SECRET_ITEM_MEMBERS: Readonly<
  Record<string, (value: unknown) => boolean>
> = {
  name: isNonEmptyString,
  label: isString,
  description: isString,
  kind: (value) =>
    value === 'password' || value === 'token' || value === 'multiline',
  required: isBoolean,
  hint: (value) =>
    isStoredRecord(
      value,
      {
        prefix: isString,
        minLength: (length) =>
          typeof length === 'number' && Number.isFinite(length),
      },
      [],
    ),
  held: isBoolean,
};

/**
 * Codex p8 (meth I2): a stored form's secrets under the canonical
 * RequestSecrets bounds: 1 to CORE_CHAT_SECRET_REQUEST_MAX_SECRETS items,
 * each a known-shape record whose name is a valid, unique secret name.
 */
function isStoredSecretList(secrets: unknown): boolean {
  if (
    !Array.isArray(secrets) ||
    secrets.length === 0 ||
    secrets.length > CORE_CHAT_SECRET_REQUEST_MAX_SECRETS
  )
    return false;
  const list: readonly unknown[] = secrets;
  const names = new Set<string>();
  for (const item of list) {
    if (!isStoredRecord(item, STORED_SECRET_ITEM_MEMBERS, ['name']))
      return false;
    const name: unknown = Reflect.get(Object(item), 'name');
    if (typeof name !== 'string' || !isAgentSecretName(name) || names.has(name))
      return false;
    names.add(name);
  }
  return true;
}

/**
 * CAN-7865 (Codex p7 I3): a stored RequestSecrets form (`McpSecretRequest`):
 * its reason, agent, access and storage modes, and a list of requested
 * secrets, each named. The desktop's form maps the secrets, so anything else
 * is malformed and never reaches it.
 */
function isStoredSecretRequest(value: unknown): boolean {
  return isStoredRecord(
    value,
    {
      reason: isString,
      agentName: isString,
      accessMode: (mode) =>
        mode === 'ask' || mode === 'full' || mode === 'cloud',
      storage: (mode) => mode === 'encrypted' || mode === 'session',
      secrets: isStoredSecretList,
    },
    ['reason', 'agentName', 'accessMode', 'storage', 'secrets'],
  );
}

/**
 * The members of a stored question (`McpQuestion`) and the type each takes.
 * A question stored before CAN-9908 may also be a secret prompt or a
 * RequestSecrets form (`secret: true`, `secretRequest`), which only its own
 * form settles. A question wait stores what it opened, so the ingest bounds
 * (`CORE_CHAT_PENDING_QUESTION_LIMITS`) don't apply to stored rows.
 */
const STORED_QUESTION_MEMBERS: Readonly<
  Record<string, (value: unknown) => boolean>
> = {
  id: isString,
  header: isString,
  question: (value) => typeof value === 'string' && value.length > 0,
  options: isStringList,
  multiSelect: isBoolean,
  optionDescriptions: isStringList,
  allowOther: isBoolean,
  secret: isBoolean,
  keepTextOnPick: isBoolean,
  control: (value) => typeof value === 'string' && QUESTION_CONTROLS.has(value),
  required: isBoolean,
  placeholder: isString,
  secretRequest: isStoredSecretRequest,
};

/**
 * CAN-7865 (Codex p6 I3): whether a stored pending question's `questions`
 * are questions: at least one item, each with question text and a list of
 * string options, and no member a stored question doesn't have. Anything
 * else (an empty list, `{}`, options with no question text, unknown
 * members) is malformed: never read or settled as an ordinary question.
 */
export function isStoredQuestionList(items: unknown): boolean {
  if (!Array.isArray(items) || items.length < 1) return false;
  return items.every((item: unknown) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      return false;
    if (
      STORED_QUESTION_MEMBERS.question?.(Reflect.get(item, 'question')) !==
        true ||
      STORED_QUESTION_MEMBERS.options?.(Reflect.get(item, 'options')) !== true
    )
      return false;
    return Object.entries(item).every(([key, value]) => {
      const check = Object.prototype.hasOwnProperty.call(
        STORED_QUESTION_MEMBERS,
        key,
      )
        ? STORED_QUESTION_MEMBERS[key]
        : undefined;
      return (
        check !== undefined && (value === undefined || check(value) === true)
      );
    });
  });
}

/** A chat read whose stored unanswered question can't be read (CAN-7865). */
function unreadablePendingQuestion(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'internal',
    code: 'core.chat.snapshot.invalidState',
    message: "This chat's questions could not be read.",
    retry: { kind: 'never' },
  });
}

function projectSnapshot(
  scope: { workspaceId: string; worktreeId: string },
  state: CanonicalChatState,
  now: number,
  chatId?: string,
  eventsCursor?: CanopyStreamCursor,
): CoreChatSnapshotGetResult {
  const revision = state.tabsFile.revision ?? 0;
  const selectedTabs = chatId
    ? state.tabsFile.tabs.filter((tab) => tab.id === chatId)
    : state.tabsFile.tabs;
  const archives = state.archivesFile.archived.map((entry) =>
    daemonToArchivedChatSummary(entry, now),
  );
  const selectedArchives = chatId
    ? archives.filter((archive) => archive.chatId === chatId)
    : archives;
  const runtimeByChatId: CoreChatSnapshotGetResult['runtimeByChatId'] = {};
  const queue: CoreChatSnapshotGetResult['queue'] = [];
  for (const [id, runtime] of Object.entries(state.runtimeByChatId)) {
    if (chatId && id !== chatId) continue;
    const projected = projectRuntime(runtime);
    runtimeByChatId[id] = projected;
    const visibleQueuedIds = new Set(projected.queuedMessageIds);
    const visibleEntries = (runtime.queuedMessages ?? []).filter(
      (entry) =>
        !isInternalQueuedRequest(entry.request) &&
        visibleQueuedIds.has(entry.id) &&
        entry.dispatching !== true &&
        entry.admitting !== true,
    );
    if (visibleEntries.length > 0) {
      queue.push({
        chatId: id,
        entries: visibleEntries.map((entry) => ({
          id: entry.id,
          origin: entry.origin,
          enqueuedAtMs: entry.enqueuedAtMs,
          revision:
            typeof entry.revision === 'number' &&
            Number.isInteger(entry.revision) &&
            entry.revision >= 1
              ? entry.revision
              : 1,
        })),
      });
    }
  }
  // Unanswered questions of the selected live chats in the wire shape, less
  // the host-only fact; a routed answer looks its question up by request id.
  // A stored row that isn't one is never dropped as if the chat had none
  // (CAN-7865: a settlement would skip its remote-answer refusal): a chat
  // read fails, and a task-scope read names the chat in
  // `unreadQuestionChatIds` and leaves every other chat's questions as read.
  const selectedIds = new Set(selectedTabs.map((tab) => tab.id));
  const unreadQuestionChatIds = new Set<string>();
  const pendingQuestions = (state.tabsFile.pendingQuestions ?? []).flatMap(
    (pending) => {
      if (
        !selectedIds.has(pending.chatId) ||
        pending.answeredAt !== undefined ||
        pending.dismissedAt !== undefined
      )
        return [];
      // Plain JSON first: stored rows may be structured clones.
      let plain: unknown;
      try {
        plain = JSON.parse(
          JSON.stringify({ ...pending, remoteAnswerTurnId: undefined }),
        );
      } catch {
        plain = undefined;
      }
      const parsed = PENDING_QUESTION.safeParse(plain);
      if (parsed.success && isStoredQuestionList(parsed.data.questions))
        return [parsed.data];
      if (chatId) throw unreadablePendingQuestion();
      unreadQuestionChatIds.add(pending.chatId);
      return [];
    },
  );
  const unread = [...unreadQuestionChatIds];
  // The other questions of a chat whose questions can't all be read are
  // left out too: a client keeps the ones it shows (CAN-6319).
  const readable = pendingQuestions.filter(
    (question) => !unreadQuestionChatIds.has(question.chatId),
  );
  return {
    workspaceId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    revision,
    ...(eventsCursor ? { eventsCursor } : {}),
    ...(readable.length > 0 && { pendingQuestions: readable }),
    ...(unread.length > 0 && { unreadQuestionChatIds: unread }),
    tabs: {
      activeTabId: state.tabsFile.activeTabId,
      items: selectedTabs.map((tab) => ({
        ...(tab.trackedPlanImplementation === undefined
          ? {}
          : { trackedPlanImplementation: tab.trackedPlanImplementation }),
        chatId: tab.id,
        title: chatDisplayLabel({
          customTitle: tab.customTitle,
          fallback: tab.title,
        }),
        kind: tab.kind ?? 'chat',
        createdAt: tab.createdAt,
        ...(tab.unread === undefined ? {} : { unread: tab.unread }),
        ...(tab.providerType === undefined
          ? {}
          : { providerId: tab.providerType }),
        ...projectTabExtras(tab),
        ...(tab.transcript?.transcriptRevision === undefined
          ? {}
          : { transcriptRevision: tab.transcript.transcriptRevision }),
        storedTitle: tab.title,
        ...(tab.readOnly === undefined ? {} : { readOnly: tab.readOnly }),
      })),
    },
    archives: selectedArchives.map((archive) => ({
      chatId: archive.chatId,
      title: chatDisplayLabel({
        customTitle: archive.customTitle,
        fallback: archive.title,
      }),
      archivedAt: archive.archivedAt,
      createdAt: archive.createdAt,
      turnCount: archive.turnCount,
      unread: archive.unread,
      restorable: archive.restorable,
      storedTitle: archive.title,
      ...(archive.customTitle === undefined
        ? {}
        : { customTitle: archive.customTitle }),
      ...(archive.description === undefined
        ? {}
        : { description: archive.description }),
      ...(archive.providerType === undefined
        ? {}
        : { providerId: archive.providerType }),
      ...(archive.model === undefined ? {} : { modelId: archive.model }),
    })),
    runtimeByChatId,
    queue,
  };
}

function projectChatList(
  scope: { workspaceId: string; worktreeId: string },
  state: CanonicalChatState,
  now: number,
  params: CanopyQueryParams<'core.chat.list'>,
): CoreChatListResult {
  const revision = state.tabsFile.revision ?? 0;
  const cursorParts = params.cursor?.match(/^(0|[1-9]\d*):(0|[1-9]\d*)$/);
  const cursorRevision = cursorParts ? Number(cursorParts[1]) : 0;
  const offset = cursorParts ? Number(cursorParts[2]) : 0;
  if (
    (params.cursor !== undefined && cursorParts === null) ||
    !Number.isSafeInteger(cursorRevision) ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {
    throw canopyInvalidArgumentError('Invalid chat list cursor.');
  }
  if (cursorParts && cursorRevision !== revision) {
    throw new CanopyOperationError({
      kind: 'conflict',
      message: 'Chat list changed; restart from the first page.',
      retry: { kind: 'never' },
    });
  }
  const pageSize = params.pageSize ?? 100;
  const archives = state.archivesFile.archived.map((entry) =>
    daemonToArchivedChatSummary(entry, now),
  );
  const items: CoreChatListResult['items'] = [
    ...state.tabsFile.tabs
      .filter((tab) => (tab.kind ?? 'chat') === 'chat')
      .map((tab) => ({
        chatId: tab.id,
        workspaceId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        title: chatDisplayLabel({
          customTitle: tab.customTitle,
          fallback: tab.title,
        }),
        tabLabel: chatTabLabel(tab),
        state: listState(state.runtimeByChatId[tab.id]?.status),
        revision,
        createdAt: tab.createdAt,
        ...(tab.providerType === undefined
          ? {}
          : { providerId: tab.providerType }),
        ...(tab.model === undefined ? {} : { modelId: tab.model }),
      })),
    ...archives.map((archive) => ({
      chatId: archive.chatId,
      workspaceId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      title: chatDisplayLabel({
        customTitle: archive.customTitle,
        fallback: archive.title,
      }),
      state: 'archived' as const,
      revision,
      createdAt: archive.createdAt,
    })),
  ];
  const page = items.slice(offset, offset + pageSize);
  const nextOffset = offset + page.length;
  return {
    items: page,
    nextCursor: nextOffset < items.length ? `${revision}:${nextOffset}` : null,
  };
}

/**
 * Live searches one caller session may run at once (CAN-9199). A search
 * leaves the count when it ends or its signal aborts, so a cancelled search
 * still waiting for its scope never blocks the next one; this bounds only
 * live scans, each of which holds its scope's serial queue.
 */
export const DAEMON_TRANSCRIPT_SEARCHES_PER_CALLER = 2;
/**
 * The launching desktop's proven peer forwards every window's and main
 * feature's search on one session, after its own admission, so it has its
 * own larger allowance that no other caller can take.
 */
export const DAEMON_TRANSCRIPT_SEARCHES_PER_PEER = 8;

/**
 * Who may read which chat scope (CAN-9199: search under the Ruling 13:04
 * Dec 12 park conditions, every other scoped chat read under Ruling 17:46
 * Dec 13). A worker target or another authority is refused like
 * `core.search.query` refuses it; a workflow assistant chat only for the
 * launching desktop's proven peer, whose own workflow guard runs before it
 * forwards. Every other unserved scope is refused by the repository's
 * served-scope checks. The authority is compared with the caller's own; the
 * composed daemon's `guardChatReadScope` (daemon.ts) checks the scope against
 * the daemon's authority first, so this is the module's own floor beneath it.
 */
export function admitChatReadScope(
  scope: {
    workspaceId: string;
    worktreeId: string;
    authorityId?: string;
    targetId?: string;
  },
  caller: { authorityId: string; grants: readonly string[] },
): void {
  if (
    scope.targetId !== undefined ||
    (scope.authorityId !== undefined &&
      scope.authorityId !== caller.authorityId)
  )
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The selected chat authority or target is unavailable.',
      retry: { kind: 'never' },
    });
  if (
    isDaemonWorkflowChatScope(scope.workspaceId, scope.worktreeId) &&
    !caller.grants.includes(CORE_CHAT_SCOPE_GRANTS.host)
  )
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Workflow assistant chats are not read here.',
      retry: { kind: 'never' },
    });
}

export interface DaemonChatReadsModuleOptions {
  /** Supplies the composed chat repository once the chat host starts. */
  readonly getRepository: () => ChatStateV2Repository | undefined;
  /** Canonical daemon data root for derived storage path confinement. */
  readonly dataRoot: string;
  /**
   * The chat host's `core.chat.events` replay (CAN-9199 S26): called before
   * the snapshot's read, its result takes the read's revision and returns the
   * cursor that resumes the scope's events right after it.
   */
  readonly beginEventsSnapshot?: (scope: {
    projectId: string;
    worktreeId: string;
  }) => ((revision: number) => CanopyStreamCursor) | undefined;
  /** Clock for archive restore-window projection; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * CAN-9199 CQ-2a: the host's admission around the composed module (scope
   * deletion fences, scope-load recovery), as the queue module takes it.
   */
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
}

/**
 * The daemon chat host's state and transcript read module
 * (CAN-9199 S11b/S12, design C6/C7). Reads committed chat state
 * from the daemon's `ChatStateV2Repository` and translates unserved scope
 * refusals into typed `capability_unavailable` errors.
 */
export function createDaemonChatReadsModule(
  options: DaemonChatReadsModuleOptions,
): RuntimeModule {
  const now = options.now ?? Date.now;
  // In-flight searches by caller session; an entry leaves at zero.
  const searches = new Map<string, number>();
  const requireRepository = (): ChatStateV2Repository => {
    const repository = options.getRepository();
    if (!repository) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat state host is not ready.',
        retry: { kind: 'never' },
      });
    }
    return repository;
  };
  const built = defineRuntimeModule({
    name: 'core.daemon.chat-reads',
    plane: 'core',
    definitions: {
      queries: {
        'core.chat.list': CORE_QUERY_DEFINITIONS['core.chat.list'],
        'core.chat.transcript.page':
          CORE_QUERY_DEFINITIONS['core.chat.transcript.page'],
        'core.chat.transcript.blocks.page':
          CORE_QUERY_DEFINITIONS['core.chat.transcript.blocks.page'],
        'core.chat.transcript.search':
          CORE_QUERY_DEFINITIONS['core.chat.transcript.search'],
        'core.chat.snapshot.get':
          CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'],
        'core.chat.archives.list':
          CORE_QUERY_DEFINITIONS['core.chat.archives.list'],
        'core.chat.archive.get':
          CORE_QUERY_DEFINITIONS['core.chat.archive.get'],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.chat.transcript.page': async (
          params,
          context,
        ): Promise<CanopyQueryResult<'core.chat.transcript.page'>> => {
          admitChatReadScope(params.scope, context.caller);
          if (params.revision !== undefined) throw unservedRevision();
          assertTranscriptSourceServed(params);
          const repository = requireRepository();
          try {
            await assertDerivedChatStorageConfined(
              options.dataRoot,
              params.scope,
            );
            const page = await repository.page(
              {
                projectId: params.scope.workspaceId,
                worktreeId: params.scope.worktreeId,
              },
              params.scope.chatId,
              params.before,
              params.transcriptRevision,
              {
                ...params,
                projectId: params.scope.workspaceId,
                worktreeId: params.scope.worktreeId,
                chatId: params.scope.chatId,
              },
            );
            const portable = portableDaemonTranscriptPage(
              page,
              params.view === undefined && params.target?.kind !== 'delegation',
            );
            if (
              params.target?.kind === 'delegation' &&
              Buffer.byteLength(JSON.stringify(portable), 'utf8') >
                DAEMON_CHILD_PAGE_RESULT_BYTES
            ) {
              throw new CanopyOperationError({
                kind: 'resource_exhausted',
                message: 'The child transcript page is too large to return.',
                retry: { kind: 'never' },
              });
            }
            return portable;
          } catch (error) {
            return translateChatReadError(
              error,
              'core.chat.transcript.page',
              params.scope.chatId,
            );
          }
        },
        'core.chat.transcript.blocks.page': async (
          params,
          context,
        ): Promise<CanopyQueryResult<'core.chat.transcript.blocks.page'>> => {
          admitChatReadScope(params.scope, context.caller);
          assertTranscriptSourceServed(params);
          const repository = requireRepository();
          try {
            await assertDerivedChatStorageConfined(
              options.dataRoot,
              params.scope,
            );
            const request = {
              ...params,
              projectId: params.scope.workspaceId,
              worktreeId: params.scope.worktreeId,
              chatId: params.scope.chatId,
            };
            if (params.projection === 'bounded-v1') {
              return await fitDaemonBoundedBlockPage(
                request,
                repository.blocks.bind(repository),
                context.signal,
              );
            }
            const result = await repository.blocks(request, context.signal);
            return CoreChatTranscriptBlocksPageResultSchema.parse({
              ...result,
              blocks: portableDaemonTranscriptBlocks(result.blocks),
            });
          } catch (error) {
            return translateChatReadError(
              error,
              'core.chat.transcript.blocks.page',
              params.scope.chatId,
            );
          }
        },
        'core.chat.snapshot.get': async (
          params,
          context,
        ): Promise<CoreChatSnapshotGetResult> => {
          admitChatReadScope(params.scope, context.caller);
          if (params.revision !== undefined) throw unservedRevision();
          const repository = requireRepository();
          try {
            await assertDerivedChatStorageConfined(
              options.dataRoot,
              params.scope,
            );
            const finishCursor = options.beginEventsSnapshot?.({
              projectId: params.scope.workspaceId,
              worktreeId: params.scope.worktreeId,
            });
            const state = await repository.getState(
              {
                projectId: params.scope.workspaceId,
                worktreeId: params.scope.worktreeId,
              },
              { chatIds: [] },
              { initializeIfMissing: false },
            );
            return projectSnapshot(
              params.scope,
              state,
              now(),
              params.chatId,
              finishCursor?.(state.tabsFile.revision ?? 0),
            );
          } catch (error) {
            translateChatReadError(error, 'snapshot');
          }
        },
        'core.chat.list': async (
          params,
          context,
        ): Promise<CoreChatListResult> => {
          admitChatReadScope(params.scope, context.caller);
          const repository = requireRepository();
          try {
            await assertDerivedChatStorageConfined(
              options.dataRoot,
              params.scope,
            );
            const state = await repository.getState(
              {
                projectId: params.scope.workspaceId,
                worktreeId: params.scope.worktreeId,
              },
              { chatIds: [] },
              { initializeIfMissing: false },
            );
            return projectChatList(params.scope, state, now(), params);
          } catch (error) {
            translateChatReadError(error, 'list');
          }
        },
        'core.chat.archives.list': async (params) => {
          if (isDaemonWorkflowChatScope(params.projectId, params.worktreeId))
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'Workflow assistant chats are not read here.',
              retry: { kind: 'never' },
            });
          try {
            await assertDerivedChatStorageConfined(options.dataRoot, {
              workspaceId: params.projectId,
              worktreeId: params.worktreeId,
            });
            const { archivesFile } = await requireRepository().getState(
              params,
              {},
              { initializeIfMissing: false },
            );
            const at = now();
            return {
              archives: archivesFile.archived.map((entry) =>
                daemonToArchivedChatSummary(entry, at),
              ),
            };
          } catch (error) {
            return translateChatReadError(error, 'list');
          }
        },
        // CAN-9199 S39: the desktop `chat:read-archive` read. Omitted
        // `fullTranscript` reads the newest page only, as that channel does.
        'core.chat.archive.get': async (
          params,
        ): Promise<CanopyQueryResult<'core.chat.archive.get'>> => {
          if (isDaemonWorkflowChatScope(params.projectId, params.worktreeId))
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'Workflow assistant chats are not read here.',
              retry: { kind: 'never' },
            });
          // The desktop channel's chat ID check, before any storage access:
          // a cold load can migrate the scope.
          if (!isValidId(params.chatId))
            throw canopyInvalidArgumentError('Invalid chat identifier.');
          const repository = requireRepository();
          const scope = {
            projectId: params.projectId,
            worktreeId: params.worktreeId,
          };
          try {
            await assertDerivedChatStorageConfined(options.dataRoot, {
              workspaceId: params.projectId,
              worktreeId: params.worktreeId,
            });
            const fullTranscript = params.fullTranscript === true;
            const state = await repository.getState(
              scope,
              {
                chatIds: [params.chatId],
                fullTranscript,
                pageOnly: !fullTranscript,
              },
              { initializeIfMissing: false },
            );
            const entry = state.archivesFile.archived.find(
              (archived) => archived.tab.id === params.chatId,
            );
            if (!entry)
              throw new CanopyOperationError({
                kind: 'not_found',
                code: 'core.chat.archive.get.notFound',
                message: 'The archived chat was not found.',
                retry: { kind: 'never' },
              });
            const tab = portableDaemonArchivedTab(entry.tab);
            if (!tab)
              throw new CanopyOperationError({
                kind: 'failed_precondition',
                code: 'core.chat.archive.get.invalidState',
                message: 'The archived chat could not be loaded.',
                retry: { kind: 'never' },
              });
            return { tab };
          } catch (error) {
            return translateChatReadError(
              error,
              'core.chat.archive.get',
              params.chatId,
            );
          }
        },
        'core.chat.transcript.search': async (
          params,
          context,
        ): Promise<CoreChatTranscriptSearchResult> => {
          admitChatReadScope(params.scope, context.caller);
          const repository = requireRepository();
          // The peer's grant is daemon-issued, so no caller can pose as it.
          const peer = context.caller.grants.includes(
            CORE_CHAT_SCOPE_GRANTS.host,
          );
          const session = peer
            ? '\0peer'
            : `${context.caller.principalId}\0${context.caller.clientInstanceId}`;
          const running = searches.get(session) ?? 0;
          if (
            running >=
            (peer
              ? DAEMON_TRANSCRIPT_SEARCHES_PER_PEER
              : DAEMON_TRANSCRIPT_SEARCHES_PER_CALLER)
          )
            throw new CanopyOperationError({
              kind: 'resource_exhausted',
              message: 'Too many transcript searches are running.',
              retry: { kind: 'same_request', delayMs: 100 },
            });
          searches.set(session, running + 1);
          let counted = true;
          const leave = (): void => {
            if (!counted) return;
            counted = false;
            const left = (searches.get(session) ?? 1) - 1;
            if (left > 0) searches.set(session, left);
            else searches.delete(session);
          };
          context.signal.addEventListener('abort', leave, { once: true });
          try {
            context.signal.throwIfAborted();
            await assertDerivedChatStorageConfined(
              options.dataRoot,
              params.scope,
            );
            const scopeKey = {
              projectId: params.scope.workspaceId,
              worktreeId: params.scope.worktreeId,
            };
            // Only a registered child stream is searched; a legacy child read
            // would expand the whole parent transcript before it can stop.
            if (
              params.target?.kind === 'delegation' &&
              !(await repository.hasRegisteredChildStream(
                scopeKey,
                params.target,
                context.signal,
              ))
            )
              throw new Error('Unknown child stream');
            return await repository.search(
              {
                projectId: params.scope.workspaceId,
                worktreeId: params.scope.worktreeId,
                chatId: params.scope.chatId,
                ...(params.target !== undefined
                  ? { target: params.target }
                  : {}),
                query: params.query,
                requestId: context.requestId,
              },
              context.signal,
            );
          } catch (error) {
            if (context.signal.aborted)
              throw new CanopyOperationError(
                {
                  kind: 'cancelled',
                  message: 'The transcript read was cancelled.',
                  retry: { kind: 'never' },
                },
                error,
              );
            return translateChatReadError(
              error,
              'core.chat.transcript.search',
              params.scope.chatId,
            );
          } finally {
            context.signal.removeEventListener('abort', leave);
            leave();
          }
        },
      },
      instructions: {},
      streams: {},
    },
    // CAN-9199: revision 2 honors `core.chat.transcript.search.cancel`.
    schemaRevisions: {
      'core.chat.transcript.search':
        CORE_CHAT_TRANSCRIPT_SEARCH_SCHEMA_REVISION,
    },
  });
  return options.admit ? options.admit(built) : built;
}

/** CAN-5727: a refusal's billed wallet, when it is within the wire bound. */
function ownerOf(owner: unknown): { billingOwner?: string } {
  return typeof owner === 'string' && owner.length > 0 && owner.length <= 80
    ? { billingOwner: owner }
    : {};
}

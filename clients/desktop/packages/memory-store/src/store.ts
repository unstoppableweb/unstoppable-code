import { watch, type FSWatcher } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isRecord } from '@canopy/execution-engine/node/lib/type-guards';
import {
  clipAtBoundaries,
  LOCAL_MEMORY_MORE_MARKER,
  type BoundaryClip,
} from '@canopy/memory-consolidation/boundary-truncation';
import { fitMemoryIndex } from '@canopy/memory-consolidation/memory-index';
import {
  clipMemoryReadContent,
  MEMORY_SEARCH_MAX_ARCHIVED_HITS,
  MEMORY_SEARCH_MAX_HITS,
  memoryContentLines,
  memorySearchHit,
  type MemorySearchTerms,
  memorySearchTerms,
} from '@canopy/memory-consolidation/search';
import { redactMemoryContent } from '@canopy/memory-consolidation/redaction';
import { normalizeMemoryText as normalizeText } from '@canopy/memory-consolidation/text';
import { normalizeTopicName } from '@canopy/memory-consolidation/topic-identity';
import { withMemoryWriteLock } from './edit-coordination';
import {
  assertBotMemoryScopePathContained,
  ensureOwnerOnlyMemoryDir,
  isMemoryMarkdownFileName,
  isMemoryPathContained,
  isNodeError,
  isBotMemoryScopeDir,
  MemoryPathNotContainedError,
  readMemoryFileBytes,
  writeMemoryFileAtomicallyUnlocked,
  writeNewMemoryFile,
  assertMemoryAccessContained,
  runWithMemoryWriteAdmission,
} from './memory-files';
import {
  memoryNoteCreatedMs,
  memoryNoteFileName,
  memoryNoteIdAt,
  withMemoryNoteId,
} from './note-identity';
import { LocalMemoryScopeLockLostError } from './scope-lock';
import { LocalMemoryScopeReadOnlyError } from './scope-manifest';

export interface MemoryNoteSource {
  provider: string;
  chatId: string;
  sessionId?: string;
}

export interface LocalMemoryNoteOrigin {
  projectId?: string;
  organizationId?: string;
}

export interface InboxNoteInput {
  text: string;
  source: MemoryNoteSource;
  /** Where the note was saved; recorded only in a synced replica. */
  origin?: LocalMemoryNoteOrigin;
}

export interface PreparedInboxNote {
  filename: string;
  noteId: string;
  content: string;
  origin?: LocalMemoryNoteOrigin;
}

const MAX_NOTE_TEXT_CHARS = 2_000;
const MAX_SOURCE_FIELD_CHARS = 500;

function normalizeSource(source: MemoryNoteSource): MemoryNoteSource {
  const normalized: MemoryNoteSource = {
    provider: normalizeText(source.provider).slice(0, MAX_SOURCE_FIELD_CHARS),
    chatId: normalizeText(source.chatId).slice(0, MAX_SOURCE_FIELD_CHARS),
  };
  const sessionId = normalizeText(source.sessionId ?? '').slice(
    0,
    MAX_SOURCE_FIELD_CHARS,
  );
  return sessionId ? { ...normalized, sessionId } : normalized;
}

export function prepareInboxNote(
  note: InboxNoteInput,
): PreparedInboxNote | null {
  // Normalize BEFORE redacting so obfuscated secrets like `api\0_key=...`
  // cannot slip past redaction regexes.
  const redactedText = redactMemoryContent(normalizeText(note.text)).slice(
    0,
    MAX_NOTE_TEXT_CHARS,
  );
  if (!redactedText) return null;
  const redactedSource = normalizeSource({
    provider: redactMemoryContent(normalizeText(note.source.provider)),
    chatId: redactMemoryContent(normalizeText(note.source.chatId)),
    ...(note.source.sessionId !== undefined
      ? { sessionId: redactMemoryContent(normalizeText(note.source.sessionId)) }
      : {}),
  });
  const createdMs = Date.now();
  const noteId = memoryNoteIdAt(createdMs);
  const created = new Date(createdMs).toISOString();
  const sourceLines = [
    'source:',
    `  provider: ${yamlString(redactedSource.provider)}`,
    `  chatId: ${yamlString(redactedSource.chatId)}`,
    ...(redactedSource.sessionId
      ? [`  sessionId: ${yamlString(redactedSource.sessionId)}`]
      : []),
  ];
  const redactedContent = withMemoryNoteId(
    redactMemoryContent(
      [
        '---',
        ...sourceLines,
        `created: ${yamlString(created)}`,
        `modified: ${yamlString(created)}`,
        'type: inbox',
        '---',
        '',
        redactedText,
        '',
      ].join('\n'),
    ),
    noteId,
  );
  return {
    filename: memoryNoteFileName(createdMs, redactedText, noteId),
    noteId,
    content: redactedContent,
    ...(note.origin ? { origin: note.origin } : {}),
  };
}

export interface MemoryStoreSearchHit {
  fileKey: string;
  scope: 'user' | 'workspace' | 'bot';
  heading?: string;
  snippet: string;
  archived?: boolean;
  savedAt?: string;
}

export interface MemoryStoreReplicaHooks {
  noteFields(scopeDir: string): Readonly<Record<string, string>> | null;
  queueNoteChange(
    scopeDir: string,
    change: { kind: 'put'; fileKey: string; content: string },
  ): Promise<void>;
  dropNoteChange(scopeDir: string, noteId: string): Promise<void>;
  noteChanged(scopeDir: string): void;
}

export interface SaveInboxNoteOptions {
  readonly replicaHooks?: () => MemoryStoreReplicaHooks | null;
  readonly replicaUnavailableError?: () => Error;
  /** The account awaiting its first replica projection at startup. */
  readonly routingAccountId?: () => string | null;
  /** Check ownership under the device-local lock before publishing a note. */
  readonly confirmDeviceLocal?: () => Promise<void>;
  /**
   * Resolves once the host knows where the signed-in account's synced scopes
   * live, and rejects when it cannot learn that in time. Electron main waits
   * here for core-daemon's replica routing, so a save never falls back to
   * the device-local folder of a scope the account syncs.
   */
  readonly routingSettled?: () => Promise<void>;
  /**
   * Whether that routing is being re-read now (a first enable, a binding
   * change). Checked under the folder's lock; a save then lets the lock go,
   * waits for {@link routingSettled} and resolves its folder again.
   */
  readonly routingPending?: () => boolean;
  /**
   * Admits a user or project save at the scope lock and at each write it
   * makes (outbox, inbox file), as `maySave` does for a Bot (CAN-9910).
   */
  readonly writeAdmission?: () => boolean | Promise<boolean>;
}

type MemoryStoreReplicaSaveOptionsProvider = () => SaveInboxNoteOptions | null;

let defaultSaveInboxNoteOptionsProvider: MemoryStoreReplicaSaveOptionsProvider | null =
  null;

/**
 * Registers the default replica save options used when a caller does not pass
 * explicit `options` (Electron main's M3 sync bridge). `core-daemon` leaves
 * this unset so device-local writes run without replica hooks.
 */
export function setMemoryStoreReplicaSaveOptionsProvider(
  provider: MemoryStoreReplicaSaveOptionsProvider | null,
): void {
  defaultSaveInboxNoteOptionsProvider = provider;
}

const DEFAULT_RECENT_MAX_NOTES = 5;
const DEFAULT_RECENT_MAX_CHARS_PER_NOTE = 1_000;
const ARCHIVE_READ_BATCH_SIZE = 16;

function clampInteger(
  value: number | undefined,
  fallback: number,
  maximum: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(0, Math.floor(value)));
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

async function readNormalizedFile(
  scopeDir: string,
  path: string,
): Promise<string> {
  try {
    const bytes = await readMemoryFileBytes(path, scopeDir);
    return bytes === null ? '' : normalizeText(bytes.toString('utf8'));
  } catch (error) {
    if (error instanceof MemoryPathNotContainedError) throw error;
    return '';
  }
}

async function listMarkdownFiles(
  scopeDir: string,
  directory: string,
): Promise<string[]> {
  await assertMemoryAccessContained(scopeDir, directory);
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && isMemoryMarkdownFileName(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

/** A shared search hit for one file of a scope. */
function searchHitForFile(options: {
  fileKey: string;
  scope: MemoryStoreSearchHit['scope'];
  content: string;
  terms: MemorySearchTerms;
}): MemoryStoreSearchHit | undefined {
  const hit = memorySearchHit(options);
  if (!hit) return undefined;
  const found: MemoryStoreSearchHit = {
    fileKey: hit.fileKey,
    scope: options.scope,
    snippet: hit.snippet,
  };
  return hit.heading === undefined ? found : { ...found, heading: hit.heading };
}

/**
 * The scope's index within its line and byte limits, and whether those
 * limits cut it, so recall can say more is saved even when the clipped text
 * is small.
 */
export async function readMemoryIndex(scopeDir: string): Promise<BoundaryClip> {
  const content = await readNormalizedFile(
    scopeDir,
    join(scopeDir, 'MEMORY.md'),
  );
  return content ? fitMemoryIndex(content) : { text: '', truncated: false };
}

/** Whether `readMemoryFile` opens a file key, before containment checks. */
export function isAllowedMemoryFileKey(fileKey: string): boolean {
  if (fileKey === 'MEMORY.md') return true;
  if (fileKey.includes('..') || fileKey.includes('\\')) return false;
  if (/^(?:topics|inbox)\/[^/\\]+\.md$/.test(fileKey)) return true;
  const archive = /^(inbox|imported)\/\.consolidated\/([^/\\]+\.md)$/.exec(
    fileKey,
  );
  return (
    archive !== null &&
    isMemoryMarkdownFileName(archive[2]) &&
    !(archive[1] === 'inbox' && archive[2].toLowerCase().startsWith('topic-'))
  );
}

function isInsideDirectory(directory: string, path: string): boolean {
  const relativePath = relative(directory, path);
  return (
    relativePath.length > 0 &&
    relativePath !== '..' &&
    !relativePath.startsWith(`..${sep}`) &&
    !isAbsolute(relativePath)
  );
}

/**
 * Read one exact file key returned by searchMemory. Both lexical and real paths
 * must remain under the scope directory so direct calls cannot escape through
 * traversal segments or symlinks.
 */
export async function readMemoryFile(
  scopeDir: string,
  fileKey: string,
): Promise<string | undefined> {
  const content = await readContainedMemoryFile(scopeDir, fileKey);
  return content === undefined ? undefined : clipMemoryReadContent(content);
}

/** The full file for search; tool reads apply their own output budget. */
async function readContainedMemoryFile(
  scopeDir: string,
  fileKey: string,
  canonicalScopePath?: string,
): Promise<string | undefined> {
  if (!isAllowedMemoryFileKey(fileKey)) return undefined;
  const scopePath = resolve(scopeDir);
  const filePath = resolve(scopePath, fileKey);
  if (!isInsideDirectory(scopePath, filePath)) return undefined;

  try {
    const [realScopePath, realFilePath] = await Promise.all([
      canonicalScopePath === undefined
        ? realpath(scopePath)
        : Promise.resolve(canonicalScopePath),
      realpath(filePath),
    ]);
    if (!isInsideDirectory(realScopePath, realFilePath)) return undefined;
    const bytes = await readMemoryFileBytes(filePath, scopeDir);
    return bytes === null ? undefined : normalizeText(bytes.toString('utf8'));
  } catch (error) {
    if (error instanceof MemoryPathNotContainedError) throw error;
    return undefined;
  }
}

const MAX_NOTE_NAME_ATTEMPTS = 100;

/**
 * Writes a new note create-only and whole, under the next free name. A
 * `synced` note is queued first; when its replica stopped syncing meanwhile,
 * queuing it rejects and nothing is written.
 */
async function writeNewInboxNote(
  scopeDir: string,
  filename: string,
  content: string,
  noteId: string,
  synced: boolean,
  options?: SaveInboxNoteOptions,
): Promise<string> {
  const inboxDir = join(scopeDir, 'inbox');
  const stem = filename.slice(0, -'.md'.length);
  for (let attempt = 1; attempt <= MAX_NOTE_NAME_ATTEMPTS; attempt += 1) {
    const name = attempt === 1 ? filename : `${stem}-${attempt}.md`;
    const fileKey = `inbox/${name}`;
    // A synced note is queued under its final name before it is written.
    if (synced && (await isNameTaken(join(inboxDir, name)))) continue;
    if (synced) {
      const hooks = options?.replicaHooks?.() ?? null;
      if (hooks === null) {
        throw (
          options?.replicaUnavailableError?.() ??
          new Error(
            'Memory changed since you opened it. Refresh and try again.',
          )
        );
      }
      await hooks.queueNoteChange(scopeDir, { kind: 'put', fileKey, content });
    }
    try {
      await writeNewMemoryFile(scopeDir, join(inboxDir, name), content);
      return fileKey;
    } catch (error) {
      if (synced) {
        // Undoing the queued note is admitted even when the write was not.
        await runWithMemoryWriteAdmission(undefined, async () =>
          options?.replicaHooks?.()?.dropNoteChange(scopeDir, noteId),
        );
      }
      if (!isNodeError(error, 'EEXIST')) throw error;
    }
  }
  return '';
}

async function isNameTaken(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return false;
    throw error;
  }
}

/** A synced note's device and origin, after the front matter it has. */
function withReplicaNoteFields(
  content: string,
  fields: Readonly<Record<string, string>>,
  origin: LocalMemoryNoteOrigin | undefined,
): string {
  const lines = [
    ...Object.entries(fields).map(
      ([name, value]) => `${name}: ${yamlString(value)}`,
    ),
    ...(origin?.projectId === undefined && origin?.organizationId === undefined
      ? []
      : [
          'origin:',
          ...(origin.projectId === undefined
            ? []
            : [`  projectId: ${yamlString(origin.projectId)}`]),
          ...(origin.organizationId === undefined
            ? []
            : [`  organizationId: ${yamlString(origin.organizationId)}`]),
        ]),
  ];
  return content.replace('\n---\n', `\n${lines.join('\n')}\n---\n`);
}

/**
 * Saves a note into the scope's inbox under a new ID and returns its file
 * key, or '' when it could not be written. A scope a newer build made
 * read-only rejects with `LocalMemoryScopeReadOnlyError`, and a scope lock
 * another process took over before the note was written with
 * `LocalMemoryScopeLockLostError`.
 */
export function appendInboxNote(
  scopeDir: string,
  note: InboxNoteInput,
  options?: SaveInboxNoteOptions,
): Promise<string> {
  const target: InboxNoteTarget = {
    dir: scopeDir,
    location: 'device-local',
    signedInAccountId: null,
  };
  return saveInboxNote(() => target, note, undefined, options);
}

/** Where a save writes, and the signed-in account it was resolved for. */
export interface InboxNoteTarget {
  dir: string;
  location: 'device-local' | 'account-replica';
  signedInAccountId: string | null;
}

function sameInboxTarget(from: InboxNoteTarget, to: InboxNoteTarget): boolean {
  return (
    from.dir === to.dir &&
    from.location === to.location &&
    from.signedInAccountId === to.signedInAccountId
  );
}

/**
 * Whether a save may follow its scope from `from` to `to`: only into the
 * replica of the account it was saved for, from that account's device-local
 * folder (its first registration) or from the copy a re-enable served
 * meanwhile (that first enable finishing). It never crosses accounts.
 */
function followsScopeMove(from: InboxNoteTarget, to: InboxNoteTarget): boolean {
  return (
    (from.location === 'device-local' || from.location === 'account-replica') &&
    to.location === 'account-replica' &&
    from.signedInAccountId !== null &&
    to.signedInAccountId === from.signedInAccountId
  );
}

/** Folder moves a save follows before it gives up. */
const MAX_SCOPE_MOVES = 2;
/** Routing re-reads a save waits out before it gives up. */
const MAX_ROUTING_WAITS = 2;

/**
 * {@link appendInboxNote} into the folder `resolveTarget()` names once that
 * folder's write lock is held. A save is bound to the folder and signed-in
 * account it started with: when the scope has moved meanwhile, it follows
 * only into that same account's replica (see {@link followsScopeMove}). Any
 * other move, such as a switch to another account, drops the note and
 * resolves '', so a note never reaches another account's replica or outbox.
 */
export async function saveInboxNote(
  resolveTarget: () => InboxNoteTarget,
  note: InboxNoteInput,
  maySave?: () => boolean | Promise<boolean>,
  options?: SaveInboxNoteOptions,
): Promise<string> {
  const prepared = prepareInboxNote(note);
  return prepared
    ? savePreparedInboxNote(resolveTarget, prepared, maySave, options)
    : '';
}

/** Already rendered by the trusted learning thread, with the same canonical save writer. */
export async function savePreparedInboxNote(
  resolveTarget: () => InboxNoteTarget,
  note: PreparedInboxNote,
  maySave?: () => boolean | Promise<boolean>,
  options?: SaveInboxNoteOptions,
): Promise<string> {
  const effectiveOptions =
    options ?? defaultSaveInboxNoteOptionsProvider?.() ?? undefined;
  const { noteId, content: redactedContent, filename } = note;
  let target = resolveTarget();
  // Bot memory is always this device's own; only account scopes wait.
  if (effectiveOptions?.routingSettled && !isBotMemoryScopeDir(target.dir)) {
    // At launch the desktop knows the account before the daemon knows its
    // folders. Pin it before yielding, even for a shared device-local path.
    const start = {
      ...target,
      signedInAccountId:
        target.signedInAccountId ??
        effectiveOptions.routingAccountId?.() ??
        null,
    };
    await effectiveOptions.routingSettled();
    target = resolveTarget();
    if (!sameInboxTarget(start, target) && !followsScopeMove(start, target))
      return '';
  }
  let routingWaits = 0;
  let routingFailure: unknown;
  for (let move = 0; move < MAX_SCOPE_MOVES; move += 1) {
    const { dir } = target;
    const botScope = isBotMemoryScopeDir(dir);
    const replicaFields = botScope
      ? null
      : (effectiveOptions?.replicaHooks?.()?.noteFields(dir) ?? null);
    const fileContent =
      replicaFields === null
        ? redactedContent
        : withReplicaNoteFields(redactedContent, replicaFields, note.origin);
    try {
      const outcome = await withMemoryWriteLock(
        dir,
        async (): Promise<
          | { moved: InboxNoteTarget }
          | { moved: null; fileKey: string }
          | { moved: null; routing: 'pending' }
        > => {
          if (!botScope && effectiveOptions?.routingPending?.()) {
            return { moved: null, routing: 'pending' };
          }
          if (!botScope && target.location === 'device-local') {
            await effectiveOptions?.confirmDeviceLocal?.();
          }
          const current = resolveTarget();
          if (
            botScope ? current.dir !== dir : !sameInboxTarget(target, current)
          )
            return { moved: current };
          await assertBotMemoryScopePathContained(dir);
          // A Bot save is admitted before it creates anything in the Bot's
          // folder, so a refused save leaves it as it was (BOTS-25 R7-D08).
          if (botScope && maySave && !(await maySave()))
            return { moved: null, fileKey: '' };
          await ensureOwnerOnlyMemoryDir(dir, join(dir, 'inbox'));
          if (!botScope && maySave && !(await maySave()))
            return { moved: null, fileKey: '' };
          if (!botScope && !sameInboxTarget(target, resolveTarget()))
            return { moved: null, fileKey: '' };
          const fileKey = await writeNewInboxNote(
            dir,
            filename,
            fileContent,
            noteId,
            replicaFields !== null,
            effectiveOptions,
          );
          if (fileKey) {
            // Not awaited: the scope cache lock can be held by a long cold
            // index build, which must never stall the memory write lock. The
            // write-through is best-effort and reads reconcile from disk.
            void recordInboxNoteWritten(
              dir,
              fileKey.slice('inbox/'.length),
            ).catch(() => undefined);
          }
          return { moved: null, fileKey };
        },
        // For a Bot, the lock checks admission before it prepares the
        // scope's manifest as well.
        botScope ? maySave : effectiveOptions?.writeAdmission,
      );
      if (outcome === undefined) return '';
      if ('routing' in outcome) {
        if (routingWaits >= MAX_ROUTING_WAITS) return '';
        routingWaits += 1;
        // Not a move yet: wait outside the lock, then resolve again.
        move -= 1;
        try {
          await effectiveOptions?.routingSettled?.();
        } catch (error) {
          routingFailure = error;
          throw error;
        }
        const current = resolveTarget();
        if (
          !sameInboxTarget(target, current) &&
          !followsScopeMove(target, current)
        ) {
          process.emitWarning(
            'A memory note was not saved: its scope moved while the save waited',
            { code: 'LOCAL_MEMORY_SAVE_SCOPE_MOVED' },
          );
          return '';
        }
        target = current;
        continue;
      }
      if (outcome.moved !== null) {
        if (!followsScopeMove(target, outcome.moved)) {
          process.emitWarning(
            'A memory note was not saved: its scope moved while the save waited',
            { code: 'LOCAL_MEMORY_SAVE_SCOPE_MOVED' },
          );
          return '';
        }
        target = outcome.moved;
        continue;
      }
      if (outcome.fileKey && replicaFields !== null) {
        effectiveOptions?.replicaHooks?.()?.noteChanged(dir);
      }
      return outcome.fileKey;
    } catch (error) {
      if (
        error instanceof LocalMemoryScopeReadOnlyError ||
        error instanceof LocalMemoryScopeLockLostError ||
        (botScope && error instanceof MemoryPathNotContainedError) ||
        (routingFailure !== undefined && error === routingFailure)
      ) {
        throw error;
      }
      return '';
    }
  }
  return '';
}

const INBOX_MANIFEST_FILENAME = '.inbox-manifest.json';
const INBOX_MANIFEST_VERSION = 2;
/** Minimum gap between rewrites of one scope's persisted search index. */
const SEARCH_INDEX_PERSIST_INTERVAL_MS = 5_000;
const SEARCH_INDEX_FILENAME = '.search-index.json';
// Bump when tokenization, normalization or archive-key rules change: the
// persisted index is trusted per file by metadata, so old tokens would persist.
const SEARCH_INDEX_VERSION = 2;
const MAX_CACHED_INBOX_SCOPES = 32;
const MAX_CACHED_SEARCH_SCOPES = 16;
const STAT_BATCH_SIZE = 64;
const SEARCH_INDEX_READ_BATCH_SIZE = 32;
const SEARCH_TOKEN_PATTERN = /[a-z0-9_-]{2,}/g;
const VALID_SEARCH_TOKEN = /^[a-z0-9_-]{2,}$/;

type SearchIndexFolder =
  | 'topics'
  | 'inbox'
  | 'inbox/.consolidated'
  | 'imported/.consolidated';

const SEARCH_INDEX_FOLDERS: readonly SearchIndexFolder[] = [
  'topics',
  'inbox',
  'inbox/.consolidated',
  'imported/.consolidated',
];

interface InboxManifestEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}

interface CachedInboxManifest {
  observation?: DirectoryObservation;
  dirMtimeMs: number;
  dirCtimeMs: number;
  entries: Map<string, InboxManifestEntry>;
  sortedFilenames: string[] | null;
  existedOnDisk: boolean;
  needsPersist: boolean;
}

interface IndexedDoc {
  readonly id: number;
  readonly folder: SearchIndexFolder;
  readonly filename: string;
  readonly fileKey: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  tokenIds: number[];
}

interface CachedSearchFolder {
  observation?: DirectoryObservation;
  dirMtimeMs: number;
  dirCtimeMs: number;
  docsByFilename: Map<string, IndexedDoc>;
}

interface CachedSearchIndex {
  nextDocId: number;
  /** tokenId -> token string ('' once all docs referencing it are removed). */
  vocab: string[];
  freeTokenIds: number[];
  vocabIndex: Map<string, number>;
  postings: Map<number, Set<number>>;
  /** Built lazily on first 2-char query token to save cold-start CPU and RAM. */
  bigrams: Map<string, Set<number>> | null;
  trigrams: Map<string, Set<number>>;
  docsById: Map<number, IndexedDoc>;
  folders: Map<SearchIndexFolder, CachedSearchFolder>;
  existedOnDisk: boolean;
  dirty: boolean;
  /** When the index was last written, to throttle rewrites after edits. */
  persistedAt: number;
  /** Resolved scope directory this index belongs to (set when cached). */
  scopeDir: string;
  /** Captured at load time under the active AsyncLocalStorage dataDir. */
  isBotScope: boolean;
}

const inboxManifestCache = new Map<string, CachedInboxManifest>();
const searchIndexCache = new Map<string, CachedSearchIndex>();
const persistChains = new Map<string, Promise<boolean>>();

/** A bounded journal shared by the inbox manifest and search index readers. */
interface DirectoryMonitor {
  watcher: FSWatcher | null;
  identity: string;
  revision: number;
  rescanRevision: number;
  changes: Map<string, number>;
}

interface DirectoryObservation {
  monitor: DirectoryMonitor;
  revision: number;
  /** When every file's metadata was last validated for this consumer. */
  fullValidatedAt: number;
}

/** Bound on staleness if a watcher exists but never delivers events. */
const FULL_REVALIDATION_INTERVAL_MS = 60_000;

const directoryMonitors = new Map<string, DirectoryMonitor>();
const cacheOperations = new Map<string, Promise<unknown>>();
// Large enough that eviction (a synchronous watcher close, which can stall
// Electron main on macOS) is rare: about five folders per scope.
const MAX_MONITORED_DIRECTORIES = 512;
const MAX_DIRECTORY_CHANGES = 1_024;

/** Serialize cache loads, reconciliation and write-through within each scope. */
async function withScopeCacheLock<T>(
  scopeDir: string,
  action: () => Promise<T>,
): Promise<T> {
  const key = resolve(scopeDir);
  const previous = cacheOperations.get(key) ?? Promise.resolve();
  const pending = previous.catch(() => undefined).then(action);
  cacheOperations.set(key, pending);
  try {
    return await pending;
  } finally {
    if (cacheOperations.get(key) === pending) cacheOperations.delete(key);
  }
}

function getDirectoryMonitor(directory: string): DirectoryMonitor {
  const key = resolve(directory);
  const cached = getLru(directoryMonitors, key);
  if (cached?.watcher) return cached;
  const monitor: DirectoryMonitor = {
    watcher: null,
    identity: '',
    revision: 0,
    rescanRevision: 0,
    changes: new Map(),
  };
  try {
    const watcher = watch(
      directory,
      { persistent: false },
      (_event, filename): void => {
        monitor.revision += 1;
        if (
          filename === null ||
          (monitor.changes.size >= MAX_DIRECTORY_CHANGES &&
            !monitor.changes.has(filename))
        ) {
          monitor.changes.clear();
          monitor.rescanRevision = monitor.revision;
        } else {
          monitor.changes.set(filename, monitor.revision);
        }
      },
    );
    watcher.on('error', (): void => {
      watcher.close();
      monitor.watcher = null;
    });
    monitor.watcher = watcher;
  } catch {
    // Unwatchable filesystems are correct via metadata validation on every read.
  }
  // A directory that cannot be watched (missing, or no inotify capacity) is
  // not cached, so it never evicts a working watcher from the bounded LRU.
  if (monitor.watcher === null) return monitor;
  setLru(
    directoryMonitors,
    key,
    monitor,
    MAX_MONITORED_DIRECTORIES,
    (old): void => {
      old.watcher?.close();
      old.watcher = null;
    },
  );
  return monitor;
}

function changedDirectoryFiles(
  listing: { filenames: string[]; observation: DirectoryObservation },
  previous: DirectoryObservation | undefined,
): string[] {
  const { monitor, revision } = listing.observation;
  if (
    previous?.monitor !== monitor ||
    monitor.watcher === null ||
    monitor.rescanRevision > previous.revision ||
    Date.now() - previous.fullValidatedAt > FULL_REVALIDATION_INTERVAL_MS
  ) {
    // A persisted cache cannot see edits made while this process was stopped.
    // Validate all metadata once after restart or watcher eviction/failure,
    // and periodically, since some filesystems (network, synced folders)
    // create a watcher that never delivers events.
    listing.observation.fullValidatedAt = Date.now();
    return listing.filenames;
  }
  listing.observation.fullValidatedAt = previous.fullValidatedAt;
  return listing.filenames.filter((filename) => {
    const changedAt = monitor.changes.get(filename);
    return (
      changedAt !== undefined &&
      changedAt > previous.revision &&
      changedAt <= revision
    );
  });
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isSafeMarkdownFilename(name: string): boolean {
  return (
    isMemoryMarkdownFileName(name) &&
    !name.includes('/') &&
    !name.includes('\\')
  );
}

function isSearchIndexFolder(value: string): value is SearchIndexFolder {
  return (
    value === 'topics' ||
    value === 'inbox' ||
    value === 'inbox/.consolidated' ||
    value === 'imported/.consolidated'
  );
}

function getLru<V>(cache: Map<string, V>, key: string): V | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function setLru<V>(
  cache: Map<string, V>,
  key: string,
  value: V,
  maxEntries: number,
  dispose?: (value: V) => void,
): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    const removed = cache.get(oldest);
    cache.delete(oldest);
    if (removed !== undefined) dispose?.(removed);
  }
}

/**
 * Best-effort atomic persistence for derived scope caches (`.inbox-manifest.json`,
 * `.search-index.json`), serialized per scope and filename so an older write
 * cannot overwrite a newer state. Never fails a read.
 */
async function persistScopeCache(
  scopeDir: string,
  filename: string,
  serialize: () => string,
): Promise<boolean> {
  // Derived caches skip the Bot write-admission path, so a Bot folder is never
  // written by a read; its caches live in memory only.
  if (isBotMemoryScopeDir(scopeDir)) return true;
  const key = `${resolve(scopeDir)}\0${filename}`;
  const previous = persistChains.get(key) ?? Promise.resolve(true);
  const next = previous
    .catch(() => undefined)
    .then(async (): Promise<boolean> => {
      try {
        // Never re-create a scope that was deleted since it was cached.
        await stat(scopeDir);
        const targetPath = join(scopeDir, filename);
        const payload = serialize();
        await writeMemoryFileAtomicallyUnlocked(scopeDir, targetPath, payload);
        return true;
      } catch {
        // Derived cache writes are best-effort: read-only scopes or unavailable
        // Bot folder commits still serve live results from in-memory state.
        return false;
      }
    });
  persistChains.set(key, next);
  try {
    return await next;
  } finally {
    if (persistChains.get(key) === next) persistChains.delete(key);
  }
}

async function readScopeCacheText(
  scopeDir: string,
  filename: string,
): Promise<string | null> {
  const cachePath = join(scopeDir, filename);
  try {
    if (!(await isMemoryPathContained(scopeDir, cachePath))) return null;
    const bytes = await readMemoryFileBytes(cachePath, scopeDir);
    return bytes === null ? null : bytes.toString('utf8');
  } catch {
    return null;
  }
}

function compareInboxEntries(
  leftName: string,
  leftMtimeMs: number,
  rightName: string,
  rightMtimeMs: number,
): number {
  return rightMtimeMs - leftMtimeMs || rightName.localeCompare(leftName);
}

function sortInboxFilenames(
  entries: Map<string, InboxManifestEntry>,
): string[] {
  return Array.from(entries.entries())
    .sort(([leftName, leftEntry], [rightName, rightEntry]) =>
      compareInboxEntries(
        leftName,
        leftEntry.mtimeMs,
        rightName,
        rightEntry.mtimeMs,
      ),
    )
    .map(([filename]) => filename);
}

function insertSortedInboxFilename(
  sorted: string[],
  entries: Map<string, InboxManifestEntry>,
  filename: string,
  mtimeMs: number,
): void {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const midName = sorted[mid];
    if (midName === undefined) break;
    const midMtime = entries.get(midName)?.mtimeMs ?? 0;
    if (compareInboxEntries(filename, mtimeMs, midName, midMtime) < 0) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  sorted.splice(low, 0, filename);
}

function parseInboxManifest(raw: string): CachedInboxManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== INBOX_MANIFEST_VERSION ||
    !isNonNegativeFinite(parsed.dirMtimeMs) ||
    !isNonNegativeFinite(parsed.dirCtimeMs) ||
    !isRecord(parsed.entries)
  ) {
    return null;
  }
  const entries = new Map<string, InboxManifestEntry>();
  for (const [filename, value] of Object.entries(parsed.entries)) {
    if (
      !isSafeMarkdownFilename(filename) ||
      !Array.isArray(value) ||
      value.length !== 3 ||
      !isNonNegativeFinite(value[0]) ||
      !isNonNegativeFinite(value[1]) ||
      !isNonNegativeFinite(value[2])
    ) {
      return null;
    }
    entries.set(filename, {
      mtimeMs: value[0],
      size: value[1],
      ctimeMs: value[2],
    });
  }
  return {
    dirMtimeMs: parsed.dirMtimeMs,
    dirCtimeMs: parsed.dirCtimeMs,
    entries,
    sortedFilenames: null,
    existedOnDisk: true,
    needsPersist: false,
  };
}

function serializeInboxManifest(manifest: CachedInboxManifest): string {
  const entries: Record<string, [number, number, number]> = {};
  for (const [filename, entry] of manifest.entries) {
    entries[filename] = [entry.mtimeMs, entry.size, entry.ctimeMs];
  }
  return JSON.stringify({
    v: INBOX_MANIFEST_VERSION,
    dirMtimeMs: manifest.dirMtimeMs,
    dirCtimeMs: manifest.dirCtimeMs,
    entries,
  });
}

async function statRegularFileMetadata(
  filePath: string,
): Promise<
  | { mtimeMs: number; ctimeMs: number; size: number }
  | 'not-file'
  | 'missing'
  | 'error'
> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile()) return 'not-file';
    return { mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size };
  } catch (error) {
    if (isNodeError(error, 'ENOENT') || isNodeError(error, 'ENOTDIR')) {
      return 'missing';
    }
    // Transient failure (EMFILE, EACCES, EIO): keep any existing entry.
    return 'error';
  }
}

async function listDirectoryMarkdownWithMeta(
  scopeDir: string,
  directory: string,
): Promise<
  | {
      filenames: string[];
      dirMtimeMs: number;
      dirCtimeMs: number;
      observation: DirectoryObservation;
    }
  | null
  | 'error'
> {
  await assertMemoryAccessContained(scopeDir, directory);
  try {
    let monitor = getDirectoryMonitor(directory);
    // The stat below yields to the event loop, so queued watch notifications
    // run first; the periodic full revalidation bounds anything it misses.
    const dirStat = await stat(directory);
    const identity = `${dirStat.dev}:${dirStat.ino}:${dirStat.birthtimeMs}`;
    if (monitor.identity && monitor.identity !== identity) {
      monitor.watcher?.close();
      monitor.watcher = null;
      monitor = getDirectoryMonitor(directory);
    }
    monitor.identity = identity;
    const observation: DirectoryObservation = {
      monitor,
      revision: monitor.revision,
      fullValidatedAt: 0,
    };
    const entries = await readdir(directory, { withFileTypes: true });
    return {
      filenames: entries
        .filter(
          (entry) => entry.isFile() && isMemoryMarkdownFileName(entry.name),
        )
        .map((entry) => entry.name),
      dirMtimeMs: dirStat.mtimeMs,
      dirCtimeMs: dirStat.ctimeMs,
      observation,
    };
  } catch (error) {
    if (isNodeError(error, 'ENOENT') || isNodeError(error, 'ENOTDIR')) {
      return null;
    }
    // Transient failure (EMFILE, EACCES, EIO): callers keep their cache.
    return 'error';
  }
}

async function reconcileInboxManifest(
  scopeDir: string,
  inboxDir: string,
): Promise<string[]> {
  const cacheKey = resolve(scopeDir);
  const listing = await listDirectoryMarkdownWithMeta(scopeDir, inboxDir);
  if (listing === 'error') {
    const cached = inboxManifestCache.get(cacheKey);
    return cached?.sortedFilenames ?? [];
  }
  if (listing === null) {
    inboxManifestCache.delete(cacheKey);
    return [];
  }

  let manifest = getLru(inboxManifestCache, cacheKey);
  let dirty = false;
  if (manifest === undefined) {
    const raw = await readScopeCacheText(scopeDir, INBOX_MANIFEST_FILENAME);
    const loaded = raw === null ? null : parseInboxManifest(raw);
    if (loaded !== null) {
      manifest = loaded;
    } else {
      manifest = {
        dirMtimeMs: -1,
        dirCtimeMs: -1,
        entries: new Map(),
        sortedFilenames: null,
        existedOnDisk: raw !== null,
        needsPersist: true,
      };
      dirty = true;
    }
    setLru(inboxManifestCache, cacheKey, manifest, MAX_CACHED_INBOX_SCOPES);
  }

  const currentSet = new Set(listing.filenames);
  let removedCount = 0;
  for (const filename of manifest.entries.keys()) {
    if (!currentSet.has(filename)) {
      manifest.entries.delete(filename);
      removedCount += 1;
    }
  }
  if (removedCount > 0) {
    dirty = true;
    if (manifest.sortedFilenames !== null) {
      manifest.sortedFilenames = manifest.sortedFilenames.filter((name) =>
        currentSet.has(name),
      );
    }
  }

  const refresh = new Set(changedDirectoryFiles(listing, manifest.observation));
  for (const filename of listing.filenames) {
    const entry = manifest.entries.get(filename);
    // Placeholder metadata (from a transient stat error) is always retried.
    if (
      entry === undefined ||
      (entry.mtimeMs === 0 && entry.ctimeMs === 0 && entry.size === 0)
    ) {
      refresh.add(filename);
    }
  }
  let hadTransientError = false;
  const filenamesToRefresh = Array.from(refresh);
  for (
    let start = 0;
    start < filenamesToRefresh.length;
    start += STAT_BATCH_SIZE
  ) {
    const stats = await Promise.all(
      filenamesToRefresh
        .slice(start, start + STAT_BATCH_SIZE)
        .map(async (filename) => ({
          filename,
          result: await statRegularFileMetadata(join(inboxDir, filename)),
        })),
    );
    for (const { filename, result } of stats) {
      const existing = manifest.entries.get(filename);
      if (result === 'error') {
        // Keep the note listed (as the old stat fallback did); the periodic
        // revalidation replaces these placeholder metadata.
        if (existing === undefined) {
          manifest.entries.set(filename, { mtimeMs: 0, ctimeMs: 0, size: 0 });
          manifest.sortedFilenames = null;
        }
        hadTransientError = true;
        continue;
      }
      if (result === 'not-file' || result === 'missing') {
        if (manifest.entries.delete(filename)) {
          dirty = true;
          manifest.sortedFilenames = null;
        }
      } else if (
        existing === undefined ||
        existing.mtimeMs !== result.mtimeMs ||
        existing.ctimeMs !== result.ctimeMs ||
        existing.size !== result.size
      ) {
        manifest.entries.set(filename, result);
        dirty = true;
        if (existing === undefined && manifest.sortedFilenames !== null) {
          insertSortedInboxFilename(
            manifest.sortedFilenames,
            manifest.entries,
            filename,
            result.mtimeMs,
          );
        } else {
          manifest.sortedFilenames = null;
        }
      }
    }
  }
  manifest.observation = listing.observation;
  // Re-validate every file on the next read instead of waiting for the
  // periodic pass, so a file whose stat failed is retried promptly.
  if (hadTransientError) manifest.observation.fullValidatedAt = 0;

  manifest.sortedFilenames ??= sortInboxFilenames(manifest.entries);

  if (dirty || manifest.needsPersist) {
    manifest.dirMtimeMs = listing.dirMtimeMs;
    manifest.dirCtimeMs = listing.dirCtimeMs;
    manifest.needsPersist = false;
    if (manifest.entries.size > 0 || manifest.existedOnDisk) {
      manifest.existedOnDisk = true;
      const snapshot = manifest;
      const saved = await persistScopeCache(
        scopeDir,
        INBOX_MANIFEST_FILENAME,
        () => serializeInboxManifest(snapshot),
      );
      if (!saved) manifest.needsPersist = true;
    }
  }

  return manifest.sortedFilenames;
}

function createEmptySearchIndex(existedOnDisk: boolean): CachedSearchIndex {
  return {
    nextDocId: 1,
    vocab: [],
    freeTokenIds: [],
    vocabIndex: new Map(),
    postings: new Map(),
    bigrams: null,
    trigrams: new Map(),
    docsById: new Map(),
    folders: new Map(),
    existedOnDisk,
    dirty: false,
    persistedAt: 0,
    scopeDir: '',
    isBotScope: false,
  };
}

function addTokenToBigrams(
  bigrams: Map<string, Set<number>>,
  token: string,
  tokenId: number,
): void {
  for (let i = 0; i <= token.length - 2; i += 1) {
    const bigram = token.slice(i, i + 2);
    let bucket = bigrams.get(bigram);
    if (bucket === undefined) {
      bucket = new Set();
      bigrams.set(bigram, bucket);
    }
    bucket.add(tokenId);
  }
}

function ensureSearchBigrams(
  index: CachedSearchIndex,
): Map<string, Set<number>> {
  if (index.bigrams !== null) return index.bigrams;
  const bigrams = new Map<string, Set<number>>();
  for (let tokenId = 0; tokenId < index.vocab.length; tokenId += 1) {
    const token = index.vocab[tokenId];
    if (token) addTokenToBigrams(bigrams, token, tokenId);
  }
  index.bigrams = bigrams;
  return bigrams;
}

function addTokenToNgrams(
  index: CachedSearchIndex,
  token: string,
  tokenId: number,
): void {
  if (index.bigrams !== null) {
    addTokenToBigrams(index.bigrams, token, tokenId);
  }
  for (let i = 0; i <= token.length - 3; i += 1) {
    const trigram = token.slice(i, i + 3);
    let bucket = index.trigrams.get(trigram);
    if (bucket === undefined) {
      bucket = new Set();
      index.trigrams.set(trigram, bucket);
    }
    bucket.add(tokenId);
  }
}

function removeTokenFromNgrams(
  index: CachedSearchIndex,
  token: string,
  tokenId: number,
): void {
  if (index.bigrams !== null) {
    for (let i = 0; i <= token.length - 2; i += 1) {
      const bigram = token.slice(i, i + 2);
      const bucket = index.bigrams.get(bigram);
      if (bucket !== undefined) {
        bucket.delete(tokenId);
        if (bucket.size === 0) index.bigrams.delete(bigram);
      }
    }
  }
  for (let i = 0; i <= token.length - 3; i += 1) {
    const trigram = token.slice(i, i + 3);
    const bucket = index.trigrams.get(trigram);
    if (bucket !== undefined) {
      bucket.delete(tokenId);
      if (bucket.size === 0) index.trigrams.delete(trigram);
    }
  }
}

function internSearchToken(index: CachedSearchIndex, token: string): number {
  const existing = index.vocabIndex.get(token);
  if (existing !== undefined) return existing;
  const tokenId = index.freeTokenIds.pop() ?? index.vocab.length;
  index.vocab[tokenId] = token;
  index.vocabIndex.set(token, tokenId);
  addTokenToNgrams(index, token, tokenId);
  return tokenId;
}

function extractSearchTokens(fileKey: string, content: string): string[] {
  if (!content) return [];
  const lines = memoryContentLines(content);
  const searchable = `${fileKey}\n${lines.join('\n')}`.toLowerCase();
  const matches = searchable.match(SEARCH_TOKEN_PATTERN);
  if (!matches) return [];
  return Array.from(new Set(matches));
}

function removeDocFromSearchIndex(
  index: CachedSearchIndex,
  doc: IndexedDoc,
): void {
  index.docsById.delete(doc.id);
  for (const tokenId of doc.tokenIds) {
    const posting = index.postings.get(tokenId);
    if (posting === undefined) continue;
    posting.delete(doc.id);
    if (posting.size === 0) {
      index.postings.delete(tokenId);
      const token = index.vocab[tokenId];
      if (token) {
        index.vocabIndex.delete(token);
        removeTokenFromNgrams(index, token, tokenId);
        index.vocab[tokenId] = '';
        index.freeTokenIds.push(tokenId);
      }
    }
  }
}

function upsertDocInSearchIndex(
  index: CachedSearchIndex,
  folderState: CachedSearchFolder,
  folder: SearchIndexFolder,
  filename: string,
  mtimeMs: number,
  ctimeMs: number,
  size: number,
  tokens: readonly string[],
): void {
  const existing = folderState.docsByFilename.get(filename);
  if (existing !== undefined) {
    removeDocFromSearchIndex(index, existing);
  }
  const id = index.nextDocId;
  index.nextDocId += 1;
  const tokenIds: number[] = [];
  for (const token of tokens) {
    const tokenId = internSearchToken(index, token);
    tokenIds.push(tokenId);
    let posting = index.postings.get(tokenId);
    if (posting === undefined) {
      posting = new Set();
      index.postings.set(tokenId, posting);
    }
    posting.add(id);
  }
  const doc: IndexedDoc = {
    id,
    folder,
    filename,
    fileKey: `${folder}/${filename}`,
    mtimeMs,
    ctimeMs,
    size,
    tokenIds,
  };
  index.docsById.set(id, doc);
  folderState.docsByFilename.set(filename, doc);
}

function parseSearchIndex(raw: string): CachedSearchIndex | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== SEARCH_INDEX_VERSION ||
    !Array.isArray(parsed.vocab) ||
    !isRecord(parsed.folders)
  ) {
    return null;
  }

  const index = createEmptySearchIndex(true);
  const diskIdToTokenId: number[] = [];
  for (const item of parsed.vocab) {
    if (typeof item !== 'string' || !VALID_SEARCH_TOKEN.test(item)) return null;
    diskIdToTokenId.push(internSearchToken(index, item));
  }

  for (const [folderKey, rawFolder] of Object.entries(parsed.folders)) {
    if (
      !isSearchIndexFolder(folderKey) ||
      !isRecord(rawFolder) ||
      !isNonNegativeFinite(rawFolder.dirMtimeMs) ||
      !isNonNegativeFinite(rawFolder.dirCtimeMs) ||
      !isRecord(rawFolder.docs)
    ) {
      return null;
    }
    const folderState: CachedSearchFolder = {
      dirMtimeMs: rawFolder.dirMtimeMs,
      dirCtimeMs: rawFolder.dirCtimeMs,
      docsByFilename: new Map(),
    };
    index.folders.set(folderKey, folderState);
    const isArchive =
      folderKey === 'inbox/.consolidated' ||
      folderKey === 'imported/.consolidated';
    for (const [filename, rawDoc] of Object.entries(rawFolder.docs)) {
      if (
        !isSafeMarkdownFilename(filename) ||
        (isArchive && !isAllowedMemoryFileKey(`${folderKey}/${filename}`)) ||
        !Array.isArray(rawDoc) ||
        rawDoc.length !== 4 ||
        !isNonNegativeFinite(rawDoc[0]) ||
        !isNonNegativeFinite(rawDoc[1]) ||
        !isNonNegativeFinite(rawDoc[2]) ||
        !Array.isArray(rawDoc[3])
      ) {
        return null;
      }
      const id = index.nextDocId;
      index.nextDocId += 1;
      const tokenIds: number[] = [];
      const seenIds = new Set<number>();
      for (const rawId of rawDoc[3]) {
        if (
          typeof rawId !== 'number' ||
          !Number.isInteger(rawId) ||
          rawId < 0 ||
          rawId >= diskIdToTokenId.length
        ) {
          return null;
        }
        const tokenId = diskIdToTokenId[rawId];
        if (tokenId === undefined || seenIds.has(tokenId)) continue;
        seenIds.add(tokenId);
        tokenIds.push(tokenId);
        let posting = index.postings.get(tokenId);
        if (posting === undefined) {
          posting = new Set();
          index.postings.set(tokenId, posting);
        }
        posting.add(id);
      }
      const doc: IndexedDoc = {
        id,
        folder: folderKey,
        filename,
        fileKey: `${folderKey}/${filename}`,
        mtimeMs: rawDoc[0],
        size: rawDoc[1],
        ctimeMs: rawDoc[2],
        tokenIds,
      };
      index.docsById.set(id, doc);
      folderState.docsByFilename.set(filename, doc);
    }
  }
  // Remove any unreferenced vocabulary entries left by a stale/hand-edited file.
  for (let tokenId = 0; tokenId < index.vocab.length; tokenId += 1) {
    const posting = index.postings.get(tokenId);
    if (posting !== undefined && posting.size > 0) continue;
    const token = index.vocab[tokenId];
    if (token) {
      index.vocabIndex.delete(token);
      removeTokenFromNgrams(index, token, tokenId);
      index.vocab[tokenId] = '';
      index.freeTokenIds.push(tokenId);
    }
  }
  index.dirty = false;
  return index;
}

function serializeSearchIndex(index: CachedSearchIndex): string {
  // Compact vocabulary so tombstoned tokens from deleted notes never accumulate.
  const compactVocab: string[] = [];
  const remap = new Map<number, number>();
  for (let oldId = 0; oldId < index.vocab.length; oldId += 1) {
    const token = index.vocab[oldId];
    if (!token) continue;
    const posting = index.postings.get(oldId);
    if (posting === undefined || posting.size === 0) continue;
    remap.set(oldId, compactVocab.length);
    compactVocab.push(token);
  }
  const folders: Record<
    string,
    {
      dirMtimeMs: number;
      dirCtimeMs: number;
      docs: Record<string, [number, number, number, number[]]>;
    }
  > = {};
  for (const folder of SEARCH_INDEX_FOLDERS) {
    const folderState = index.folders.get(folder);
    if (folderState === undefined) continue;
    const docs: Record<string, [number, number, number, number[]]> = {};
    for (const [filename, doc] of folderState.docsByFilename) {
      const compactIds: number[] = [];
      for (const oldId of doc.tokenIds) {
        const mapped = remap.get(oldId);
        if (mapped !== undefined) compactIds.push(mapped);
      }
      docs[filename] = [doc.mtimeMs, doc.size, doc.ctimeMs, compactIds];
    }
    folders[folder] = {
      dirMtimeMs: folderState.dirMtimeMs,
      dirCtimeMs: folderState.dirCtimeMs,
      docs,
    };
  }
  return JSON.stringify({
    v: SEARCH_INDEX_VERSION,
    vocab: compactVocab,
    folders,
  });
}

async function readRegularFileForIndexing(
  scopeDir: string,
  filePath: string,
): Promise<
  | {
      content: string;
      mtimeMs: number;
      ctimeMs: number;
      size: number;
    }
  | null
  | 'error'
> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile()) return null;
    // Use the ordinary memory reader, including Bot ancestor/handle containment.
    const bytes = await readMemoryFileBytes(filePath, scopeDir);
    if (bytes === null) return null;
    return {
      content: normalizeText(bytes.toString('utf8')),
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      size: info.size,
    };
  } catch (error) {
    if (error instanceof MemoryPathNotContainedError) throw error;
    if (isNodeError(error, 'ENOENT') || isNodeError(error, 'ENOTDIR')) {
      return null;
    }
    // Transient failure (EMFILE, EACCES, EIO): callers keep the cached doc.
    return 'error';
  }
}

async function loadOrGetSearchIndex(
  scopeDir: string,
): Promise<CachedSearchIndex> {
  const cacheKey = resolve(scopeDir);
  const cached = getLru(searchIndexCache, cacheKey);
  if (cached !== undefined) return cached;
  const raw = await readScopeCacheText(scopeDir, SEARCH_INDEX_FILENAME);
  const loaded = raw === null ? null : parseSearchIndex(raw);
  const index = loaded ?? createEmptySearchIndex(raw !== null);
  if (loaded === null && raw !== null) index.dirty = true;
  index.scopeDir = cacheKey;
  index.isBotScope = isBotMemoryScopeDir(cacheKey);
  setLru(
    searchIndexCache,
    cacheKey,
    index,
    MAX_CACHED_SEARCH_SCOPES,
    (evicted): void => {
      // Do not lose throttled work when an index is evicted from the LRU.
      // Never persist Bot indexes on eviction (independent of ambient dataDir).
      if (!evicted.dirty || evicted.scopeDir === '' || evicted.isBotScope)
        return;
      evicted.dirty = false;
      void persistScopeCache(evicted.scopeDir, SEARCH_INDEX_FILENAME, () =>
        serializeSearchIndex(evicted),
      );
    },
  );
  return index;
}

function dropSearchFolder(
  index: CachedSearchIndex,
  folder: SearchIndexFolder,
): void {
  const existing = index.folders.get(folder);
  if (existing === undefined) return;
  for (const doc of existing.docsByFilename.values()) {
    removeDocFromSearchIndex(index, doc);
  }
  index.folders.delete(folder);
  index.dirty = true;
}

async function reconcileSearchFolder(
  scopeDir: string,
  index: CachedSearchIndex,
  folder: SearchIndexFolder,
  canonicalScopePath?: string,
): Promise<boolean> {
  const folderDir =
    folder === 'inbox/.consolidated'
      ? join(scopeDir, 'inbox', '.consolidated')
      : folder === 'imported/.consolidated'
        ? join(scopeDir, 'imported', '.consolidated')
        : join(scopeDir, folder);
  const isArchive =
    folder === 'inbox/.consolidated' || folder === 'imported/.consolidated';

  const listing = await listDirectoryMarkdownWithMeta(scopeDir, folderDir);
  if (listing === 'error') {
    // Keep the cached folder; a transient failure must not wipe the index.
    return (index.folders.get(folder)?.docsByFilename.size ?? 0) > 0;
  }
  if (listing === null) {
    dropSearchFolder(index, folder);
    return false;
  }

  if (isArchive && canonicalScopePath !== undefined) {
    const realFolderDir = await realpath(folderDir).catch(() => undefined);
    if (
      realFolderDir === undefined ||
      !isInsideDirectory(canonicalScopePath, realFolderDir)
    ) {
      dropSearchFolder(index, folder);
      return false;
    }
  }

  const currentFilenames = isArchive
    ? listing.filenames.filter((filename) =>
        isAllowedMemoryFileKey(`${folder}/${filename}`),
      )
    : listing.filenames;

  let folderState = index.folders.get(folder);
  if (folderState === undefined) {
    folderState = {
      dirMtimeMs: listing.dirMtimeMs,
      dirCtimeMs: listing.dirCtimeMs,
      docsByFilename: new Map(),
    };
    index.folders.set(folder, folderState);
    if (currentFilenames.length > 0) index.dirty = true;
  }

  const currentSet = new Set(currentFilenames);
  for (const [filename, doc] of folderState.docsByFilename) {
    if (!currentSet.has(filename)) {
      removeDocFromSearchIndex(index, doc);
      folderState.docsByFilename.delete(filename);
      index.dirty = true;
    }
  }

  const refresh = new Set(
    changedDirectoryFiles(listing, folderState.observation),
  );
  // Only a full pass may trust size and timestamps: a file the journal names
  // may have been rewritten within the timestamp granularity at the same size.
  const trustMetadata =
    folderState.observation === undefined ||
    listing.observation.fullValidatedAt !==
      folderState.observation.fullValidatedAt;
  let hadTransientError = false;
  for (const filename of currentFilenames) {
    if (!folderState.docsByFilename.has(filename)) refresh.add(filename);
  }
  const filenamesToRefresh = currentFilenames.filter((filename) =>
    refresh.has(filename),
  );
  for (
    let start = 0;
    start < filenamesToRefresh.length;
    start += SEARCH_INDEX_READ_BATCH_SIZE
  ) {
    const reads = await Promise.all(
      filenamesToRefresh
        .slice(start, start + SEARCH_INDEX_READ_BATCH_SIZE)
        .map(async (filename) => {
          const existing = folderState.docsByFilename.get(filename);
          // Validate metadata first (restart, periodic revalidation, journal
          // overflow) and retain tokens for files that did not change.
          if (existing !== undefined && trustMetadata) {
            const meta = await statRegularFileMetadata(
              join(folderDir, filename),
            );
            if (
              meta !== 'missing' &&
              meta !== 'not-file' &&
              meta !== 'error' &&
              meta.mtimeMs === existing.mtimeMs &&
              meta.ctimeMs === existing.ctimeMs &&
              meta.size === existing.size
            ) {
              return { filename, read: undefined };
            }
            // Transient stat failure: keep the cached doc and retry next time.
            if (meta === 'error') {
              hadTransientError = true;
              return { filename, read: undefined };
            }
          }
          return {
            filename,
            read: await readRegularFileForIndexing(
              scopeDir,
              join(folderDir, filename),
            ),
          };
        }),
    );
    for (const { filename, read } of reads) {
      if (read === 'error') hadTransientError = true;
      if (read === undefined || read === 'error') continue;
      if (read === null) {
        const existing = folderState.docsByFilename.get(filename);
        if (existing !== undefined) {
          removeDocFromSearchIndex(index, existing);
          folderState.docsByFilename.delete(filename);
          index.dirty = true;
        }
      } else {
        upsertDocInSearchIndex(
          index,
          folderState,
          folder,
          filename,
          read.mtimeMs,
          read.ctimeMs,
          read.size,
          extractSearchTokens(`${folder}/${filename}`, read.content),
        );
        index.dirty = true;
      }
    }
  }
  folderState.observation = listing.observation;
  if (hadTransientError) folderState.observation.fullValidatedAt = 0;
  folderState.dirMtimeMs = listing.dirMtimeMs;
  folderState.dirCtimeMs = listing.dirCtimeMs;

  return folderState.docsByFilename.size > 0;
}

function matchingTokenIdsForQueryToken(
  index: CachedSearchIndex,
  qToken: string,
): number[] {
  if (qToken.length === 2) {
    const bucket = ensureSearchBigrams(index).get(qToken);
    return bucket === undefined ? [] : Array.from(bucket);
  }
  const seenTrigrams = new Set<string>();
  const buckets: Set<number>[] = [];
  for (let i = 0; i <= qToken.length - 3; i += 1) {
    const trigram = qToken.slice(i, i + 3);
    if (seenTrigrams.has(trigram)) continue;
    seenTrigrams.add(trigram);
    const bucket = index.trigrams.get(trigram);
    if (bucket === undefined || bucket.size === 0) return [];
    buckets.push(bucket);
  }
  buckets.sort((left, right) => left.size - right.size);
  const smallest = buckets[0];
  if (smallest === undefined) return [];
  const matched: number[] = [];
  for (const tokenId of smallest) {
    let inAll = true;
    for (let i = 1; i < buckets.length; i += 1) {
      if (!buckets[i]?.has(tokenId)) {
        inAll = false;
        break;
      }
    }
    if (!inAll) continue;
    const word = index.vocab[tokenId];
    if (word !== undefined && word.includes(qToken)) {
      matched.push(tokenId);
    }
  }
  return matched;
}

function querySearchFolder(
  index: CachedSearchIndex,
  folder: SearchIndexFolder,
  terms: MemorySearchTerms,
): string[] {
  const folderState = index.folders.get(folder);
  if (folderState === undefined || folderState.docsByFilename.size === 0) {
    return [];
  }

  const tokenMatches: Array<{ tokenIds: number[]; estimatedDocs: number }> = [];
  for (const qToken of terms.tokens) {
    const tokenIds = matchingTokenIdsForQueryToken(index, qToken);
    if (tokenIds.length === 0) return [];
    let estimatedDocs = 0;
    for (const tokenId of tokenIds) {
      estimatedDocs += index.postings.get(tokenId)?.size ?? 0;
    }
    if (estimatedDocs === 0) return [];
    tokenMatches.push({ tokenIds, estimatedDocs });
  }
  if (tokenMatches.length === 0) return [];

  tokenMatches.sort((left, right) => left.estimatedDocs - right.estimatedDocs);

  let candidates = new Set<number>();
  const first = tokenMatches[0];
  if (first === undefined) return [];
  for (const tokenId of first.tokenIds) {
    const posting = index.postings.get(tokenId);
    if (posting === undefined) continue;
    for (const docId of posting) {
      if (index.docsById.get(docId)?.folder === folder) {
        candidates.add(docId);
      }
    }
  }
  if (candidates.size === 0) return [];

  for (let i = 1; i < tokenMatches.length; i += 1) {
    const nextMatch = tokenMatches[i];
    if (nextMatch === undefined) break;
    const nextCandidates = new Set<number>();
    for (const docId of candidates) {
      for (const tokenId of nextMatch.tokenIds) {
        if (index.postings.get(tokenId)?.has(docId)) {
          nextCandidates.add(docId);
          break;
        }
      }
    }
    candidates = nextCandidates;
    if (candidates.size === 0) return [];
  }

  const filenames: string[] = [];
  for (const docId of candidates) {
    const doc = index.docsById.get(docId);
    if (doc !== undefined) filenames.push(doc.filename);
  }
  filenames.sort((left, right) => left.localeCompare(right));
  return filenames;
}

/**
 * Write-through update for the inbox manifest after a new inbox note is written.
 * Best-effort: if the manifest is not loaded or stat fails, the next read's
 * directory diff reconciles cleanly.
 */
async function recordInboxNoteWritten(
  scopeDir: string,
  filename: string,
): Promise<void> {
  return withScopeCacheLock(scopeDir, () =>
    recordInboxNoteWrittenUnlocked(scopeDir, filename),
  );
}

async function recordInboxNoteWrittenUnlocked(
  scopeDir: string,
  filename: string,
): Promise<void> {
  const manifest = inboxManifestCache.get(resolve(scopeDir));
  if (manifest === undefined) return;
  try {
    const inboxDir = join(scopeDir, 'inbox');
    const [fileMeta, dirStat] = await Promise.all([
      statRegularFileMetadata(join(inboxDir, filename)),
      stat(inboxDir),
    ]);
    if (
      fileMeta === 'not-file' ||
      fileMeta === 'missing' ||
      fileMeta === 'error'
    ) {
      return;
    }
    // The search index is deliberately not updated here: tokens from the
    // content captured at save time could outlive a later edit that this
    // metadata then hides. A new file is read by the next search reconcile.
    const hadEntry = manifest.entries.has(filename);
    manifest.entries.set(filename, fileMeta);
    manifest.dirMtimeMs = dirStat.mtimeMs;
    manifest.dirCtimeMs = dirStat.ctimeMs;
    manifest.needsPersist = true;
    if (manifest.sortedFilenames !== null) {
      if (hadEntry) {
        manifest.sortedFilenames = null;
      } else {
        insertSortedInboxFilename(
          manifest.sortedFilenames,
          manifest.entries,
          filename,
          fileMeta.mtimeMs,
        );
      }
    }
  } catch {
    // Best-effort write-through; next read reconciles from disk.
  }
}

export interface RecentInboxNote {
  fileKey: string;
  text: string;
}

/**
 * The newest inbox note bodies, each fitted to `maxCharsPerNote` at line or
 * sentence boundaries with a pointer to the full note when shortened.
 */
export async function readRecentInboxNotes(
  scopeDir: string,
  opts?: { maxNotes?: number; maxCharsPerNote?: number },
): Promise<string[]> {
  return (await readRecentInboxNoteEntries(scopeDir, opts)).map(
    (note) => note.text,
  );
}

/** {@link readRecentInboxNotes} with each note's file key. */
export async function readRecentInboxNoteEntries(
  scopeDir: string,
  opts?: { maxNotes?: number; maxCharsPerNote?: number },
): Promise<RecentInboxNote[]> {
  return withScopeCacheLock(scopeDir, () =>
    readRecentInboxNoteEntriesUnlocked(scopeDir, opts),
  );
}

async function readRecentInboxNoteEntriesUnlocked(
  scopeDir: string,
  opts?: { maxNotes?: number; maxCharsPerNote?: number },
): Promise<RecentInboxNote[]> {
  await assertBotMemoryScopePathContained(scopeDir);
  const maxNotes = clampInteger(opts?.maxNotes, DEFAULT_RECENT_MAX_NOTES, 100);
  const maxCharsPerNote = clampInteger(
    opts?.maxCharsPerNote,
    DEFAULT_RECENT_MAX_CHARS_PER_NOTE,
    100_000,
  );
  if (maxNotes === 0 || maxCharsPerNote === 0) return [];
  const inboxDir = join(scopeDir, 'inbox');
  // Filename timestamps only have second precision, so lexical order can
  // drop or misorder notes created within the same second; sort by mtime
  // via the incremental inbox manifest.
  const sortedFilenames = await reconcileInboxManifest(scopeDir, inboxDir);
  const filenames = sortedFilenames.slice(0, maxNotes);
  const notes: RecentInboxNote[] = [];
  for (const filename of filenames) {
    const content = await readNormalizedFile(
      scopeDir,
      join(inboxDir, filename),
    );
    if (!content) continue;
    const body = memoryContentLines(content).join('\n').trim();
    if (!body) continue;
    const clipped = clipAtBoundaries(
      body,
      { maxChars: maxCharsPerNote },
      { marker: LOCAL_MEMORY_MORE_MARKER, sentences: true },
    ).text;
    if (clipped) notes.push({ fileKey: `inbox/${filename}`, text: clipped });
  }
  return notes;
}

async function searchMemoryFullScan(
  scopeDirs: { scope: MemoryStoreSearchHit['scope']; dir: string }[],
  terms: MemorySearchTerms,
): Promise<MemoryStoreSearchHit[]> {
  const hits: MemoryStoreSearchHit[] = [];
  for (const scopeDir of scopeDirs) {
    await assertBotMemoryScopePathContained(scopeDir.dir);
    const index = (await readMemoryIndex(scopeDir.dir)).text;
    const candidates: { fileKey: string; content: string }[] = index
      ? [{ fileKey: 'MEMORY.md', content: index }]
      : [];
    for (const folder of ['topics', 'inbox']) {
      const filenames = await listMarkdownFiles(
        scopeDir.dir,
        join(scopeDir.dir, folder),
      );
      for (const filename of filenames) {
        const content = await readNormalizedFile(
          scopeDir.dir,
          join(scopeDir.dir, folder, filename),
        );
        if (content)
          candidates.push({ fileKey: `${folder}/${filename}`, content });
      }
    }
    for (const candidate of candidates) {
      const hit = searchHitForFile({
        fileKey: candidate.fileKey,
        scope: scopeDir.scope,
        content: candidate.content,
        terms,
      });
      if (hit) hits.push(hit);
      if (hits.length >= MEMORY_SEARCH_MAX_HITS) return hits;
    }
  }
  const archiveLimit = Math.min(
    MEMORY_SEARCH_MAX_ARCHIVED_HITS,
    MEMORY_SEARCH_MAX_HITS - hits.length,
  );
  let archivedCount = 0;
  for (const scopeDir of scopeDirs) {
    const canonicalScopePath = await realpath(scopeDir.dir).catch(
      () => undefined,
    );
    if (canonicalScopePath === undefined) continue;
    for (const folder of ['inbox', 'imported']) {
      const archiveDir = join(scopeDir.dir, folder, '.consolidated');
      const filenames = (
        await listMarkdownFiles(scopeDir.dir, archiveDir)
      ).filter((filename) =>
        isAllowedMemoryFileKey(`${folder}/.consolidated/${filename}`),
      );
      for (
        let start = 0;
        start < filenames.length;
        start += ARCHIVE_READ_BATCH_SIZE
      ) {
        const batch = await Promise.all(
          filenames
            .slice(start, start + ARCHIVE_READ_BATCH_SIZE)
            .map(async (filename) => {
              const fileKey = `${folder}/.consolidated/${filename}`;
              const content = await readContainedMemoryFile(
                scopeDir.dir,
                fileKey,
                canonicalScopePath,
              );
              if (!content) return undefined;
              const hit = searchHitForFile({
                fileKey,
                scope: scopeDir.scope,
                content,
                terms,
              });
              if (!hit) return undefined;
              try {
                const path = join(archiveDir, filename);
                await assertMemoryAccessContained(scopeDir.dir, path);
                const savedMs =
                  memoryNoteCreatedMs(content) ?? (await stat(path)).mtimeMs;
                return {
                  ...hit,
                  archived: true,
                  savedAt: new Date(savedMs).toISOString(),
                };
              } catch {
                return undefined;
              }
            }),
        );
        for (const hit of batch) {
          if (hit) {
            hits.push(hit);
            archivedCount += 1;
            if (archivedCount >= archiveLimit) return hits;
          }
        }
      }
    }
  }
  return hits;
}

async function persistDirtySearchIndexes(
  touched: Map<string, { scopeDir: string; index: CachedSearchIndex }>,
): Promise<void> {
  for (const { scopeDir, index } of touched.values()) {
    if (!index.dirty) continue;
    // Serializing the whole index is synchronous in the main process: after
    // the first write, coalesce rapid edit-then-search bursts. It stays dirty
    // and is written by a later search.
    if (Date.now() - index.persistedAt < SEARCH_INDEX_PERSIST_INTERVAL_MS) {
      continue;
    }
    index.dirty = false;
    index.persistedAt = Date.now();
    if (index.docsById.size > 0 || index.existedOnDisk) {
      index.existedOnDisk = true;
      const saved = await persistScopeCache(
        scopeDir,
        SEARCH_INDEX_FILENAME,
        () => serializeSearchIndex(index),
      );
      // Retry on a later search instead of staying unpersisted until an edit.
      if (!saved) index.dirty = true;
    }
  }
}

export async function searchMemory(
  scopeDirs: { scope: MemoryStoreSearchHit['scope']; dir: string }[],
  query: string,
): Promise<MemoryStoreSearchHit[]> {
  const keys = Array.from(
    new Set(scopeDirs.map(({ dir }) => resolve(dir))),
  ).sort();
  const run = (position: number): Promise<MemoryStoreSearchHit[]> => {
    const key = keys[position];
    return key === undefined
      ? searchMemoryUnlocked(scopeDirs, query)
      : withScopeCacheLock(key, () => run(position + 1));
  };
  return run(0);
}

async function searchMemoryUnlocked(
  scopeDirs: { scope: MemoryStoreSearchHit['scope']; dir: string }[],
  query: string,
): Promise<MemoryStoreSearchHit[]> {
  const terms = memorySearchTerms(query);
  if (terms === null) return [];
  // Queries without any >=2-char ASCII word token (for example single-character
  // or non-ASCII queries) fall back to the full scan so substring semantics
  // stay identical.
  if (terms.tokens.length === 0) {
    return searchMemoryFullScan(scopeDirs, terms);
  }

  const hits: MemoryStoreSearchHit[] = [];
  const touchedIndexes = new Map<
    string,
    { scopeDir: string; index: CachedSearchIndex }
  >();

  let threw = false;
  try {
    for (const scopeDir of scopeDirs) {
      await assertBotMemoryScopePathContained(scopeDir.dir);
      const indexText = (await readMemoryIndex(scopeDir.dir)).text;
      if (indexText) {
        const hit = searchHitForFile({
          fileKey: 'MEMORY.md',
          scope: scopeDir.scope,
          content: indexText,
          terms,
        });
        if (hit) hits.push(hit);
        if (hits.length >= MEMORY_SEARCH_MAX_HITS) return hits;
      }

      const searchIndex = await loadOrGetSearchIndex(scopeDir.dir);
      touchedIndexes.set(resolve(scopeDir.dir), {
        scopeDir: scopeDir.dir,
        index: searchIndex,
      });

      const liveFolders: readonly ('topics' | 'inbox')[] = ['topics', 'inbox'];
      for (const folder of liveFolders) {
        const hasDocs = await reconcileSearchFolder(
          scopeDir.dir,
          searchIndex,
          folder,
        );
        if (!hasDocs) continue;
        const candidateFilenames = querySearchFolder(
          searchIndex,
          folder,
          terms,
        );
        for (const filename of candidateFilenames) {
          const content = await readNormalizedFile(
            scopeDir.dir,
            join(scopeDir.dir, folder, filename),
          );
          if (!content) continue;
          const hit = searchHitForFile({
            fileKey: `${folder}/${filename}`,
            scope: scopeDir.scope,
            content,
            terms,
          });
          if (hit) hits.push(hit);
          if (hits.length >= MEMORY_SEARCH_MAX_HITS) return hits;
        }
      }
    }

    // Visit every live scope first: an archive in user memory must never
    // displace a live workspace match. Archives share the total result budget.
    const archiveLimit = Math.min(
      MEMORY_SEARCH_MAX_ARCHIVED_HITS,
      MEMORY_SEARCH_MAX_HITS - hits.length,
    );
    let archivedCount = 0;
    for (const scopeDir of scopeDirs) {
      // Resolve the trusted scope root once for this call, while still resolving
      // and checking every file. Never retain this across searches or accounts.
      const canonicalScopePath = await realpath(scopeDir.dir).catch(
        () => undefined,
      );
      if (canonicalScopePath === undefined) continue;
      const scopeKey = resolve(scopeDir.dir);
      const searchIndex =
        touchedIndexes.get(scopeKey)?.index ??
        (await loadOrGetSearchIndex(scopeDir.dir));
      touchedIndexes.set(scopeKey, {
        scopeDir: scopeDir.dir,
        index: searchIndex,
      });

      const archiveFolders: readonly ('inbox' | 'imported')[] = [
        'inbox',
        'imported',
      ];
      for (const folder of archiveFolders) {
        const archiveFolder: SearchIndexFolder =
          folder === 'inbox' ? 'inbox/.consolidated' : 'imported/.consolidated';
        const hasDocs = await reconcileSearchFolder(
          scopeDir.dir,
          searchIndex,
          archiveFolder,
          canonicalScopePath,
        );
        if (!hasDocs) continue;
        const candidateFilenames = querySearchFolder(
          searchIndex,
          archiveFolder,
          terms,
        );
        const archiveDir = join(scopeDir.dir, folder, '.consolidated');
        for (
          let start = 0;
          start < candidateFilenames.length;
          start += ARCHIVE_READ_BATCH_SIZE
        ) {
          const batch = await Promise.all(
            candidateFilenames
              .slice(start, start + ARCHIVE_READ_BATCH_SIZE)
              .map(async (filename) => {
                const fileKey = `${archiveFolder}/${filename}`;
                const content = await readContainedMemoryFile(
                  scopeDir.dir,
                  fileKey,
                  canonicalScopePath,
                );
                if (!content) return undefined;
                const hit = searchHitForFile({
                  fileKey,
                  scope: scopeDir.scope,
                  content,
                  terms,
                });
                if (!hit) return undefined;
                try {
                  // Imports and legacy notes may have no created field. Archive
                  // moves preserve mtime, so it is a stable fallback, not prune time.
                  const path = join(archiveDir, filename);
                  await assertMemoryAccessContained(scopeDir.dir, path);
                  const savedMs =
                    memoryNoteCreatedMs(content) ?? (await stat(path)).mtimeMs;
                  return {
                    ...hit,
                    archived: true,
                    savedAt: new Date(savedMs).toISOString(),
                  };
                } catch {
                  return undefined;
                }
              }),
          );
          for (const hit of batch) {
            if (hit) {
              hits.push(hit);
              archivedCount += 1;
              if (archivedCount >= archiveLimit) return hits;
            }
          }
        }
      }
    }
    return hits;
  } catch (error) {
    threw = true;
    throw error;
  } finally {
    if (!threw) {
      await persistDirtySearchIndexes(touchedIndexes);
    }
  }
}

export async function listTopics(scopeDir: string): Promise<string[]> {
  // Only list names that are ALREADY in normalized form, so every listed
  // name round-trips through readTopic to the same file (a stem like
  // "release.md" from "release.md.md" normalizes to a different file and
  // must not be listed).
  return (await listMarkdownFiles(scopeDir, join(scopeDir, 'topics')))
    .map((filename) => filename.slice(0, -3))
    .filter((name) => normalizeTopicName(name) === name);
}

export async function readTopic(
  scopeDir: string,
  topic: string,
): Promise<string | undefined> {
  const normalizedTopic = normalizeTopicName(topic);
  if (!normalizedTopic) return undefined;
  const content = await readNormalizedFile(
    scopeDir,
    join(scopeDir, 'topics', `${normalizedTopic}.md`),
  );
  return content || undefined;
}

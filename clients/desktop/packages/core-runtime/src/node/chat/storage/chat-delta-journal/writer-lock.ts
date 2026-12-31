/**
 * The chat scope's cross-process writer lock (CAN-6995).
 *
 * A delta-journal writer keeps its journal's verified prefix, chain digest
 * and checkpoint progress in memory, so two processes appending to one scope
 * would interleave frames and break the chain. Before a writer reads or
 * recovers anything, its process takes this lock: one SQLite file per scope,
 * opened with `locking_mode=EXCLUSIVE` and an empty `BEGIN EXCLUSIVE`, so SQLite holds the
 * operating system's exclusive file lock until the connection closes, as the
 * W5 commit log does (`w5/commit-log/database.ts`). The operating system
 * drops the lock when the holder exits or is killed, so a crashed writer
 * never strands its scope, and the next writer recovers the journal.
 *
 * The lock belongs to the process, not to one writer object: a process
 * reopens writers on one scope (after a failed write, a promotion or a
 * demotion), and every such writer already shares the process's in-memory
 * authority checks (`manifestGeneration`). The lock is taken on the first
 * write and kept until the process exits, the scope is deleted, or a private
 * scratch copy is done with it ({@link releaseChatScopeWriterLock}).
 *
 * The file lives outside the scope tree (`chat-storage-writer-locks/` beside
 * `chat-storage-v2/`), so tree digests, scope copies and namespace
 * reconciliation never see it.
 *
 * Never open the lock file outside this module: SQLite's POSIX record lock
 * belongs to the process and is released when the process closes any
 * descriptor of the file, so a stray read (a backup, a digest, a copy) in
 * the holding process would silently drop it. Portable copies exclude the
 * lock directory for that reason.
 *
 * A held lock is re-verified on every admission: if its file was unlinked or
 * replaced, another process could lock the new inode, so the stale
 * connection is dropped and the lock taken again, or the write refused.
 *
 * Admission happens when a writer opens and on every version 2 commit; a
 * delta-journal writer then appends under the lock its open took, without
 * re-admitting per record. Deleting a scope removes its lock file; other
 * lock files stay, one small database per scope name, harmless and reused.
 *
 * The lock file is only ever created by publishing it complete: SQLite opens
 * it with `mode=rw`, so a lock attempt on a file that went away fails and
 * republishes rather than creating an empty one in place. Identities are
 * compared as bigint dev/ino, exact on every platform.
 *
 * Contention never blocks the event loop: each attempt runs with
 * `busy_timeout = 0` and a busy lock is retried after a short async delay.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  realpath,
  rm,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { StorageOwnershipRow } from '../../../../storage';
import {
  assertChatStorageWriteAllowed,
  type ChatStorageWriterPrincipal,
} from '../../../agent/hosting';
import { setTimeout as delay } from 'node:timers/promises';

export type ChatScopeWriterLockErrorCode =
  /** Another process holds the scope's writer lock. Nothing was written. */
  | 'WRITER_UNAVAILABLE'
  /** The lock file could not be created, opened or trusted. */
  | 'STORAGE_UNAVAILABLE';

export class ChatScopeWriterLockError extends Error {
  public constructor(
    public readonly code: ChatScopeWriterLockErrorCode,
    message: string,
    /** The storage error behind this one, when there is one. */
    public readonly underlying?: unknown,
  ) {
    super(message);
    this.name = 'ChatScopeWriterLockError';
  }
}

export function isChatScopeWriterUnavailable(
  error: unknown,
): error is ChatScopeWriterLockError {
  return (
    error instanceof ChatScopeWriterLockError &&
    error.code === 'WRITER_UNAVAILABLE'
  );
}

export const CHAT_SCOPE_WRITER_LOCKS_DIRECTORY = 'chat-storage-writer-locks';

/** How long an open keeps retrying a holder that may be exiting. */
const DEFAULT_ACQUIRE_TIMEOUT_MS = 1_000;
/** A database file is at least its 100-byte header; ours is one page. */
const SQLITE_HEADER_BYTES = 100;
const RETRY_INTERVAL_MS = 25;

/** A file's identity, exact on every platform (Windows file IDs exceed 2^53). */
interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface HeldLock extends FileIdentity {
  readonly db: DatabaseSync;
}

/** The identity of the file at `path`, or undefined when there is none. */
async function identityOf(path: string): Promise<FileIdentity | undefined> {
  try {
    const stat = await lstat(path, { bigint: true });
    return { dev: stat.dev, ino: stat.ino };
  } catch {
    return undefined;
  }
}

function sameFile(
  a: FileIdentity | undefined,
  b: FileIdentity | undefined,
): boolean {
  return (
    a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino
  );
}

interface LockRegistry {
  /**
   * Held locks of this process, by canonical lock file path. Paths that name
   * one inode share one entry (a renamed root); closing it releases all.
   */
  readonly held: Map<string, HeldLock>;
  /** Acquisitions in flight, so two opens in one process never contend. */
  readonly acquiring: Map<string, Promise<void>>;
}

/** Versioned: a registry of another shape is never mistaken for this one. */
const REGISTRY_KEY = Symbol.for(
  '@canopy/core-runtime/chat-scope-writer-locks/v1',
);
const REGISTRY_VERSION = 1;

function isLockRegistry(value: unknown): value is LockRegistry {
  return (
    typeof value === 'object' &&
    value !== null &&
    Reflect.get(value, 'version') === REGISTRY_VERSION &&
    Reflect.get(value, 'held') instanceof Map &&
    Reflect.get(value, 'acquiring') instanceof Map
  );
}

/**
 * The OS lock belongs to the process, so the registry does too: every copy
 * of this module in one realm (a relaunch in an isolated module registry, a
 * bundle that duplicates it) shares it, and none contends with another.
 * Worker threads have their own realm and contend through SQLite, as
 * separate writers must.
 */
function processLockRegistry(): LockRegistry {
  const existing: unknown = Reflect.get(globalThis, REGISTRY_KEY);
  if (isLockRegistry(existing)) return existing;
  const created: LockRegistry & { readonly version: number } = {
    version: REGISTRY_VERSION,
    held: new Map(),
    acquiring: new Map(),
  };
  Reflect.set(globalThis, REGISTRY_KEY, created);
  return created;
}

const { held, acquiring } = processLockRegistry();
/** Resolved lock paths by scope directory, so a commit costs one lstat. */
const resolved = new Map<string, string>();

function storageUnavailable(message: string, error?: unknown): never {
  throw new ChatScopeWriterLockError('STORAGE_UNAVAILABLE', message, error);
}

/**
 * The lock file for a scope directory,
 * `<root>/chat-storage-v2/<scopeId>` locking
 * `<root>/chat-storage-writer-locks/<scopeId>.lock`. The root is resolved
 * through symlinks, so two processes that spell it differently share one
 * lock. Any other layout is refused: every chat store uses this one.
 */
export async function chatScopeWriterLockPath(
  scopeDirectory: string,
  /** Create the root the lock is resolved from, for a first write. */
  create = false,
): Promise<string> {
  const cached = resolved.get(scopeDirectory);
  if (cached) return cached;
  const parent = dirname(scopeDirectory);
  if (basename(parent) !== 'chat-storage-v2')
    storageUnavailable('A chat scope must live under chat-storage-v2.');
  const anchor = dirname(parent);
  if (create) await mkdir(anchor, { recursive: true });
  const path = join(
    await realpath(anchor),
    CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
    `${basename(scopeDirectory)}.lock`,
  );
  resolved.set(scopeDirectory, path);
  return path;
}

function isLockedError(error: unknown): boolean {
  // Structural: node:sqlite may raise from another realm.
  if (typeof error !== 'object' || error === null) return false;
  const code: unknown = Reflect.get(error, 'errcode');
  return typeof code === 'number' && (code & 0xff) >= 5 && (code & 0xff) <= 6;
}

function errnoCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function closeQuietly(db: DatabaseSync): void {
  try {
    if (db.isOpen) db.close();
  } catch {
    // Discarded after a failure.
  }
}

/**
 * POSIX ownership and mode bits apply: `process.getuid` exists only there,
 * a feature test rather than a platform read.
 */
const POSIX = typeof process.getuid === 'function';

function ownedByThisUser(uid: number): boolean {
  return !POSIX || uid === process.getuid?.();
}

/**
 * The lock directory must be a real directory this user owns that no one
 * else can write: whoever could replace a file in it could take or fake
 * the lock.
 */
async function ensurePrivateLockDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    !ownedByThisUser(stat.uid) ||
    (POSIX && (stat.mode & 0o022) !== 0)
  )
    storageUnavailable(
      'The chat writer lock directory is not private to this user.',
    );
}

/**
 * Publishes a complete, synced SQLite database at `path` unless one is there.
 * It is built in a private temporary file and linked into place, so the lock
 * file is never written where it is locked: locking a complete database
 * writes nothing, while locking an empty file would initialize it in place
 * (page 1 and a journal), which a crash could leave damaged. A concurrent
 * creator that links first wins; this one then uses its file.
 */
async function publishLockDatabase(path: string): Promise<void> {
  try {
    await lstat(path);
    return;
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') throw error;
  }
  const temporary = `${path}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    await (await open(temporary, 'wx', 0o600)).close();
    const db = new DatabaseSync(temporary);
    try {
      db.exec('PRAGMA journal_mode = OFF');
      db.exec('PRAGMA user_version = 1');
    } finally {
      closeQuietly(db);
    }
    const handle = await open(temporary, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(temporary, path);
    } catch (error) {
      if (errnoCode(error) !== 'EEXIST') throw error;
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Whether `pid` names a live process; unknown counts as live. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) !== 'ESRCH';
  }
}

/**
 * The publish temporaries of one lock file in the private lock directory:
 * `<lock>.<pid>.<uuid>.tmp`. A temporary sharing the lock's inode is a
 * second name for the published database, left by a creator that linked it
 * and has not removed it yet, or crashed first; removing that name changes
 * neither the database nor anyone's lock, since `link` only ever succeeded
 * for it. Other temporaries of an exited creator are swept. Anything else
 * still counts against the lock, and the caller refuses it.
 */
async function removePublishingNames(
  path: string,
  lock: FileIdentity,
): Promise<void> {
  const directory = dirname(path);
  const prefix = `${basename(path)}.`;
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return;
  }
  for (const name of names) {
    const match = /^(\d+)\.[0-9a-f-]{36}\.tmp$/.exec(
      name.startsWith(prefix) ? name.slice(prefix.length) : '',
    );
    if (!match) continue;
    const candidate = join(directory, name);
    try {
      const stat = await lstat(candidate);
      if (
        stat.isFile() &&
        (sameFile(await identityOf(candidate), lock) ||
          !processAlive(Number(match[1])))
      )
        await rm(candidate, { force: true });
    } catch {
      // Gone already: its creator removed it.
    }
  }
}

/**
 * Publishes the lock file private to this user and refuses one it can't
 * trust: a symlink, a hard link, another user's file (POSIX), or anything
 * but a complete database, which this module never writes in place. An own
 * file with loose permissions, after a restore or a copy, is tightened
 * rather than refused for good. Returns the file's identity.
 */
async function ensurePrivateLockFile(path: string): Promise<FileIdentity> {
  await ensurePrivateLockDirectory(dirname(path));
  await publishLockDatabase(path);
  // One stat answers both the trust checks and the identity returned, so a
  // file swapped in between is never adopted.
  let stat = await lstat(path, { bigint: true });
  if (stat.isFile() && stat.nlink > 1n) {
    await removePublishingNames(path, { dev: stat.dev, ino: stat.ino });
    stat = await lstat(path, { bigint: true });
  }
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1n ||
    stat.size < BigInt(SQLITE_HEADER_BYTES) ||
    !ownedByThisUser(Number(stat.uid))
  )
    storageUnavailable(
      'The chat writer lock file is not a private regular file.',
    );
  if (POSIX && (stat.mode & 0o077n) !== 0n) {
    const before = { dev: stat.dev, ino: stat.ino };
    await chmod(path, 0o600);
    stat = await lstat(path, { bigint: true });
    if (!sameFile(stat, before) || (stat.mode & 0o077n) !== 0n)
      storageUnavailable('The chat writer lock file is not private.');
  }
  return { dev: stat.dev, ino: stat.ino };
}

/**
 * Where SQLite opens the lock. Never create: a `file:` URI with `mode=rw`
 * fails CANTOPEN on a missing file instead of creating it empty in place.
 * SQLite refuses a URI with an authority, which a Windows UNC path
 * (`\\server\share`, or any `\\`-prefixed path) becomes, so such a path
 * opens as a plain filename. If its file went away in between, SQLite
 * creates it empty in place: the opened file then fails the identity check
 * ({@link acquire}), which removes that empty leftover and publishes a
 * complete file again before retrying.
 */
function lockLocation(path: string): string | URL {
  if (path.startsWith('\\\\')) return path;
  const location = pathToFileURL(path);
  location.searchParams.set('mode', 'rw');
  return location;
}

/** SQLite's "unable to open": the file to open with `mode=rw` is gone. */
function isCantOpenError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code: unknown = Reflect.get(error, 'errcode');
  return typeof code === 'number' && (code & 0xff) === 14;
}

/**
 * One attempt: the exclusive lock, or a busy error. `BEGIN EXCLUSIVE` takes
 * SQLite's exclusive file lock outright, and in exclusive locking mode the
 * connection keeps it after the empty transaction ends, until it closes. On
 * the complete database {@link publishLockDatabase} placed, the empty
 * transaction writes nothing: no page, no journal and no sync on the
 * caller's thread, and the file's bytes never change. The lock is the open
 * connection.
 */
function tryLock(path: string): DatabaseSync {
  const db = new DatabaseSync(lockLocation(path));
  try {
    db.exec('PRAGMA busy_timeout = 0');
    const mode = db.prepare('PRAGMA locking_mode = EXCLUSIVE').get()?.[
      'locking_mode'
    ];
    if (typeof mode !== 'string' || mode.toLowerCase() !== 'exclusive')
      storageUnavailable('Exclusive locking is unavailable.');
    db.exec('BEGIN EXCLUSIVE');
    db.exec('COMMIT');
    return db;
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
}

async function publishedIdentity(path: string): Promise<FileIdentity> {
  try {
    return await ensurePrivateLockFile(path);
  } catch (error) {
    if (error instanceof ChatScopeWriterLockError) throw error;
    storageUnavailable('Could not create the chat writer lock.', error);
  }
}

async function acquire(path: string, timeoutMs: number): Promise<void> {
  let identity = await publishedIdentity(path);
  // A root renamed while this process wrote it (a migration's staging
  // published as the destination) carries this process's lock under a new
  // path: the same inode is the same lock, so the path joins it, once the
  // path is confirmed to still name that inode.
  for (const lock of held.values())
    if (lock.db.isOpen && sameFile(lock, identity)) {
      if (!sameFile(await identityOf(path), identity)) break;
      held.set(path, lock);
      return;
    }
  const deadline = performance.now() + Math.max(0, timeoutMs);
  // Set when the file went away or was replaced: publish and check it again
  // before the next attempt. Every retry waits on the one delay below.
  let republish = false;
  for (;;) {
    if (republish) {
      identity = await publishedIdentity(path);
      republish = false;
    }
    let db: DatabaseSync | undefined;
    try {
      db = tryLock(path);
    } catch (error) {
      if (error instanceof ChatScopeWriterLockError) throw error;
      if (isCantOpenError(error)) {
        // Removed (a deleted scope) while this attempt waited: publish a
        // complete file again and retry, never create an empty one.
        if (performance.now() >= deadline)
          storageUnavailable('Could not open the chat writer lock.', error);
        republish = true;
      } else {
        if (!isLockedError(error))
          storageUnavailable('Could not take the chat writer lock.', error);
        if (performance.now() >= deadline)
          throw new ChatScopeWriterLockError(
            'WRITER_UNAVAILABLE',
            'Another process is writing this chat storage scope.',
            error,
          );
      }
    }
    if (db) {
      // The file SQLite opened must be the one checked. Replaced between the
      // check and the open (a scope deleted and written again), this
      // connection would lock a file nobody else uses: publish and check
      // again, within the same deadline.
      if (sameFile(await identityOf(path), identity)) {
        held.set(path, { db, dev: identity.dev, ino: identity.ino });
        return;
      }
      closeQuietly(db);
      // An open by plain filename (a UNC path) creates a missing file empty
      // in place; publishing never does, so a file under a header's size is
      // that leftover and goes before the next publish, never wedging the
      // scope. Any other opener of it fails this same check.
      const now = await lstat(path, { bigint: true }).catch(() => undefined);
      if (now?.isFile() && now.size < BigInt(SQLITE_HEADER_BYTES))
        await rm(path, { force: true });
      if (performance.now() >= deadline)
        storageUnavailable('The chat writer lock file changed while opening.');
      republish = true;
    }
    await delay(RETRY_INTERVAL_MS);
  }
}

/** Whether the held lock still guards the file at its path. */
async function stillHeld(path: string, lock: HeldLock): Promise<boolean> {
  return lock.db.isOpen && sameFile(await identityOf(path), lock);
}

/**
 * Takes the scope's writer lock for this process, or confirms it still
 * holds it. Rejects `WRITER_UNAVAILABLE` when another process holds it after
 * `timeoutMs`, having written nothing to the scope.
 */
export async function acquireChatScopeWriterLock(
  scopeDirectory: string,
  options: { readonly timeoutMs?: number } = {},
): Promise<void> {
  let path: string;
  try {
    path = await chatScopeWriterLockPath(scopeDirectory, true);
  } catch (error) {
    if (error instanceof ChatScopeWriterLockError) throw error;
    storageUnavailable('Could not resolve the chat writer lock.', error);
  }
  const inFlight = acquiring.get(path);
  if (inFlight) return inFlight;
  const current = held.get(path);
  // Still held, and not released while it was checked.
  if (current && (await stillHeld(path, current)) && held.get(path) === current)
    return;
  // Another admission may have re-acquired while this one checked.
  const again = acquiring.get(path);
  if (again) return again;
  if (current && held.get(path) === current) {
    // Unlinked or replaced at this path: drop this path's claim. The
    // connection still guards its inode under any other path naming it.
    held.delete(path);
    if (![...held.values()].includes(current)) closeQuietly(current.db);
  } else if (held.has(path)) return;
  const attempt = acquire(
    path,
    options.timeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS,
  ).finally(() => {
    acquiring.delete(path);
  });
  acquiring.set(path, attempt);
  return attempt;
}

/** Whether this process holds the scope's writer lock. */
export async function holdsChatScopeWriterLock(
  scopeDirectory: string,
): Promise<boolean> {
  try {
    const path = await chatScopeWriterLockPath(scopeDirectory);
    const lock = held.get(path);
    return lock !== undefined && (await stillHeld(path, lock));
  } catch {
    return false;
  }
}

/**
 * Releases the scope's lock. Only for a scope this process has deleted, or
 * a private scratch copy it has finished with: a writer on a live scope
 * keeps the lock until the process exits. Other paths naming the same lock
 * file (a renamed root) are released with it. Never call it while an admission
 * on the same scope may be running; every caller is serialized per scope or
 * owns a private copy.
 */
export async function releaseChatScopeWriterLock(
  scopeDirectory: string,
): Promise<void> {
  let path: string;
  try {
    path = await chatScopeWriterLockPath(scopeDirectory);
  } catch {
    return;
  }
  await acquiring.get(path)?.catch(() => undefined);
  const lock = held.get(path);
  resolved.delete(scopeDirectory);
  if (!lock) return;
  forgetAll(lock);
  closeQuietly(lock.db);
}

/** Drops every path that names `lock`. */
function forgetAll(lock: HeldLock): void {
  for (const [key, value] of [...held]) if (value === lock) held.delete(key);
}

/**
 * Releases a deleted scope's lock and removes the lock file it guards, so a
 * deleted scope leaves no file behind. Only for a scope this process has
 * just deleted under its own admission: it held the lock exclusively, so no
 * other process holds this inode, and a later writer publishes a new file.
 * Without a held lock, or when the path names another file, nothing is
 * removed.
 */
export async function removeChatScopeWriterLock(
  scopeDirectory: string,
): Promise<void> {
  let path: string;
  try {
    path = await chatScopeWriterLockPath(scopeDirectory);
  } catch {
    return;
  }
  await acquiring.get(path)?.catch(() => undefined);
  const lock = held.get(path);
  resolved.delete(scopeDirectory);
  if (!lock) return;
  try {
    // Unlink while the lock is still held, so nobody locks this inode in
    // between, and only the file this lock guards: a replacement at the
    // path belongs to whoever published it. Best effort: a file left behind
    // (a Windows sharing violation) is harmless and reused.
    if (sameFile(await identityOf(path), lock)) await rm(path, { force: true });
  } catch {
    // Kept; the release below still happens.
  } finally {
    forgetAll(lock);
    closeQuietly(lock.db);
  }
}

/** Who writes a chat scope: its principal, and the rows to check it against. */
export interface ChatStorageWriterAdmission {
  /**
   * The process writing the scope. Electron main is every production caller
   * today; the daemon chat host passes `daemon`. A missing principal can't
   * widen authority: once a row names the daemon, Electron main is refused.
   */
  readonly writerPrincipal?: ChatStorageWriterPrincipal;
  /** Test seam: the ownership rows to check; the compiled rows otherwise. */
  readonly ownershipRows?: readonly StorageOwnershipRow[];
}

/**
 * Every write to a chat storage scope starts here, the version 2
 * transaction and the delta journal alike: the principal must be admitted by
 * the chat storage rows, then this process takes the scope's cross-process
 * writer lock. A refusal writes nothing; a second process fails
 * `WRITER_UNAVAILABLE` having written nothing (CAN-6995).
 */
export async function admitChatStorageWriter(
  scopeDirectory: string,
  admission: ChatStorageWriterAdmission = {},
): Promise<void> {
  assertChatStorageWriteAllowed(
    admission.writerPrincipal ?? 'electron_main',
    admission.ownershipRows,
  );
  await acquireChatScopeWriterLock(scopeDirectory);
}

// A Work Entry capture spans two processes. Main keeps its existing archive
// operation and mutation locks while the daemon writes. The atomic rename
// competes with cancellation (unlink), so even a lost RPC reply cannot let a
// late writer start after main returns its locks to reset, restore or purge.
function archiveTicket(root: string, key: string): string {
  return join(
    root,
    '.capture-' + createHash('sha256').update(key).digest('hex'),
  );
}

export async function withArchiveCaptureReservation<T>(
  root: string,
  key: string,
  send: () => Promise<T>,
): Promise<T> {
  const ticket = archiveTicket(root, key);
  await waitForActiveArchiveCaptureWriters(root, { cancelUnclaimed: true });
  // Pre-seed one byte so truncating the already-open file to 0 bytes signals
  // writer settlement in place without creating another directory entry.
  const handle = await open(ticket, 'wx');
  try {
    await handle.writeFile('1');
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(ticket, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    return await send();
  } finally {
    await settleArchiveCapture(root, ticket);
  }
}

// Secondary fallback settlement marker if in-place truncation ever fails.
const SETTLED_SUFFIX = '.settled';
const UNCLAIMED_ARCHIVE_TICKET_PATTERN = /^\.capture-[0-9a-f]{64}$/;
const CLAIMED_ARCHIVE_TICKET_PATTERN =
  /^(\.capture-[0-9a-f]{64})\.writing-(\d+)$/;

function isSharingErrno(code: unknown): boolean {
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

const PREFLIGHT_SHARING_RETRIES = 5;

async function readArchiveDirectoryEntries(
  root: string,
  maxSharingRetries?: number,
): Promise<string[]> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readdir(root);
    } catch (error) {
      const code = errnoCode(error);
      // Neither a missing directory nor an overlong path can hold capture
      // tickets; let the caller's own read/write surface ENAMETOOLONG.
      if (code === 'ENOENT' || code === 'ENAMETOOLONG') return [];
      if (
        isSharingErrno(code) &&
        (maxSharingRetries === undefined || attempt < maxSharingRetries)
      ) {
        await delay(
          maxSharingRetries === undefined
            ? RETRY_INTERVAL_MS
            : 50 * (attempt + 1),
        );
        continue;
      }
      throw error;
    }
  }
}

async function cancelUnclaimedArchiveTicket(
  ticket: string,
  maxSharingRetries?: number,
): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await unlink(ticket);
      return true;
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ENOENT') return false;
      if (
        isSharingErrno(code) &&
        (maxSharingRetries === undefined || attempt < maxSharingRetries)
      ) {
        await delay(
          maxSharingRetries === undefined
            ? RETRY_INTERVAL_MS
            : 50 * (attempt + 1),
        );
        continue;
      }
      throw error;
    }
  }
}

function isClaimedPidAlive(pid: number): boolean {
  return (
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    pid <= 2147483647 &&
    processAlive(pid)
  );
}

async function isClaimedTicketSettled(
  root: string,
  name: string,
  entries: ReadonlySet<string>,
  pid: number,
  options?: {
    readonly maxSharingRetries?: number;
    readonly sharingErrors?: Map<string, number>;
  },
): Promise<boolean> {
  if (entries.has(name + SETTLED_SUFFIX)) {
    options?.sharingErrors?.delete(name);
    return true;
  }
  if (!isClaimedPidAlive(pid)) {
    options?.sharingErrors?.delete(name);
    return true;
  }
  try {
    const stats = await lstat(join(root, name));
    options?.sharingErrors?.delete(name);
    if (stats.isFile() && stats.size === 0) return true;
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT') {
      options?.sharingErrors?.delete(name);
      return true;
    }
    if (!isClaimedPidAlive(pid)) {
      options?.sharingErrors?.delete(name);
      return true;
    }
    const maxSharingRetries = options?.maxSharingRetries;
    if (maxSharingRetries !== undefined) {
      if (isSharingErrno(code)) {
        const failures = (options?.sharingErrors?.get(name) ?? 0) + 1;
        options?.sharingErrors?.set(name, failures);
        if (failures <= maxSharingRetries) return false;
      }
      throw error;
    }
    // Sharing or transient error during settleArchiveCapture: keep waiting for
    // an already-dispatched writer until it settles or exits.
    return false;
  }
  return !isClaimedPidAlive(pid);
}

async function settleArchiveCapture(
  root: string,
  ticket: string,
): Promise<void> {
  // Cancel the unclaimed ticket. While it still exists, the daemon could
  // claim it after main releases its archive locks; keep the reservation
  // through sharing errors until cancellation is confirmed or the daemon
  // claims it (ENOENT).
  if (await cancelUnclaimedArchiveTicket(ticket)) return;
  // The writer claimed the ticket. Its pid is local to this host, and
  // process exit releases the reservation even after a hard crash. A
  // settled writer truncates its ticket to 0 bytes (or marks it .settled)
  // and releases the reservation at once, whatever is left of its ticket.
  const prefix = basename(ticket) + '.writing-';
  let names: string[];
  for (;;) {
    names = await readArchiveDirectoryEntries(root);
    const entries = new Set(names);
    let active = false;
    for (const name of names) {
      if (!name.startsWith(prefix) || name.endsWith(SETTLED_SUFFIX)) continue;
      const pid = Number(name.slice(prefix.length));
      if (!(await isClaimedTicketSettled(root, name, entries, pid))) {
        active = true;
        break;
      }
    }
    if (!active) break;
    await delay(RETRY_INTERVAL_MS);
  }
  // Best effort: a ticket still held stays behind; its key is never reused.
  for (const name of names) {
    if (!name.startsWith(prefix) || name.endsWith(SETTLED_SUFFIX)) continue;
    try {
      await removeArchiveTicket(join(root, name));
      await rm(join(root, name + SETTLED_SUFFIX), {
        recursive: true,
        force: true,
      });
    } catch {
      // Left for the next reservation of this archive.
    }
  }
}

/**
 * Waits for any live cross-process daemon capture writer in `root` to settle
 * and clears settled or dead tickets left by a prior Electron process.
 * Pass `cancelUnclaimed: true` only while holding the archive workspace
 * mutation lock so no concurrent in-process reservation owns an unclaimed
 * ticket in `root`.
 */
export async function waitForActiveArchiveCaptureWriters(
  root: string,
  options: { readonly cancelUnclaimed?: boolean } = {},
): Promise<void> {
  if (options.cancelUnclaimed) {
    const initial = await readArchiveDirectoryEntries(
      root,
      PREFLIGHT_SHARING_RETRIES,
    );
    for (const name of initial) {
      if (!UNCLAIMED_ARCHIVE_TICKET_PATTERN.test(name)) continue;
      await cancelUnclaimedArchiveTicket(
        join(root, name),
        PREFLIGHT_SHARING_RETRIES,
      );
    }
  }
  let names: string[];
  const lstatSharingErrors = new Map<string, number>();
  for (;;) {
    names = await readArchiveDirectoryEntries(root, PREFLIGHT_SHARING_RETRIES);
    const entries = new Set(names);
    let active = false;
    for (const name of names) {
      const match = CLAIMED_ARCHIVE_TICKET_PATTERN.exec(name);
      if (!match) continue;
      const pid = Number(match[2]);
      if (
        !(await isClaimedTicketSettled(root, name, entries, pid, {
          maxSharingRetries: PREFLIGHT_SHARING_RETRIES,
          sharingErrors: lstatSharingErrors,
        }))
      ) {
        active = true;
        break;
      }
    }
    if (!active) break;
    await delay(RETRY_INTERVAL_MS);
  }
  for (const name of names) {
    if (!CLAIMED_ARCHIVE_TICKET_PATTERN.test(name)) continue;
    try {
      await removeArchiveTicket(join(root, name));
      await rm(join(root, name + SETTLED_SUFFIX), {
        recursive: true,
        force: true,
      });
    } catch {
      // Still held; a later reservation tries again.
    }
  }
}

async function openArchiveTicketForSettlement(
  path: string,
): Promise<FileHandle> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await open(path, 'r+');
    } catch (error) {
      if (attempt >= 5 || !isSharingErrno(errnoCode(error))) throw error;
      await delay(50 * (attempt + 1));
    }
  }
}

function isOwnedSingleLinkTicketFile(stats: {
  isFile(): boolean;
  nlink: number;
  uid: number;
}): boolean {
  if (!stats.isFile() || stats.nlink !== 1) return false;
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid())
    return false;
  return true;
}

export async function withArchiveCaptureWriter<T>(
  root: string,
  key: string,
  write: () => Promise<T>,
): Promise<T> {
  const ticket = archiveTicket(root, key);
  const claimed = ticket + '.writing-' + process.pid;
  const ticketStats = await lstat(ticket);
  if (ticketStats.size === 0 || !isOwnedSingleLinkTicketFile(ticketStats))
    storageUnavailable('Invalid archive reservation.');
  await rename(ticket, claimed);
  let handle: FileHandle | undefined;
  let verifiedIdentity = false;
  try {
    handle = await openArchiveTicketForSettlement(claimed);
    const openedStats = await handle.stat();
    if (
      !isOwnedSingleLinkTicketFile(openedStats) ||
      openedStats.dev !== ticketStats.dev ||
      openedStats.ino !== ticketStats.ino
    ) {
      storageUnavailable('Invalid archive reservation.');
    }
    verifiedIdentity = true;
    return await write();
  } finally {
    // Signal settlement in place by truncating the verified open ticket to 0
    // bytes (requires no new directory entry or disk blocks, so it succeeds
    // even on a full volume or while a scanner blocks unlink). Re-verify
    // single-link ownership before truncating; never truncate an unverified
    // path. Cleanup never replaces the write's outcome.
    let settledInPlace = false;
    if (handle) {
      if (verifiedIdentity) {
        try {
          const finalStats = await handle.stat();
          if (
            isOwnedSingleLinkTicketFile(finalStats) &&
            finalStats.dev === ticketStats.dev &&
            finalStats.ino === ticketStats.ino
          ) {
            await handle.truncate(0);
            settledInPlace = true;
          }
        } catch {
          // Fall through to remove or marker fallback.
        }
      }
      await handle.close().catch(() => undefined);
    }
    try {
      await removeArchiveTicket(claimed);
    } catch {
      if (!settledInPlace) {
        await mkdir(claimed + SETTLED_SUFFIX).catch(() => undefined);
      }
    }
  }
}

async function removeArchiveTicket(path: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      const stats = await lstat(path);
      if (stats.isDirectory()) await rmdir(path);
      else await unlink(path);
      return;
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ENOENT') return;
      if (attempt >= 5 || !isSharingErrno(code)) throw error;
      await delay(50 * (attempt + 1));
    }
  }
}

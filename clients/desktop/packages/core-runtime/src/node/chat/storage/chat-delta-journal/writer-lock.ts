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
  | 'WRITER_UNAVAILABLE'
  | 'STORAGE_UNAVAILABLE';

export class ChatScopeWriterLockError extends Error {
  public constructor(
    public readonly code: ChatScopeWriterLockErrorCode,
    message: string,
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

const DEFAULT_ACQUIRE_TIMEOUT_MS = 1_000;
const SQLITE_HEADER_BYTES = 100;
const RETRY_INTERVAL_MS = 25;

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface HeldLock extends FileIdentity {
  readonly db: DatabaseSync;
}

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
  readonly held: Map<string, HeldLock>;
  readonly acquiring: Map<string, Promise<void>>;
}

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
const resolved = new Map<string, string>();

function storageUnavailable(message: string, error?: unknown): never {
  throw new ChatScopeWriterLockError('STORAGE_UNAVAILABLE', message, error);
}

export async function chatScopeWriterLockPath(
  scopeDirectory: string,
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
  } catch {}
}

const POSIX = typeof process.getuid === 'function';

function ownedByThisUser(uid: number): boolean {
  return !POSIX || uid === process.getuid?.();
}

async function replaceEmptyLockDirectory(directory: string): Promise<void> {
  const fresh = `${directory}.${randomUUID()}.tmp`;
  await mkdir(fresh, { mode: 0o700 });
  try {
    await rename(fresh, directory);
  } catch (error) {
    await rmdir(fresh);
    const code = errnoCode(error);
    if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR') return;
    throw error;
  }
  const parent = await open(dirname(directory), 'r');
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

export async function ensureChatWriterLockDirectory(
  directory: string,
): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let stat = await lstat(directory);
  if (
    POSIX &&
    stat.isDirectory() &&
    ownedByThisUser(stat.uid) &&
    (stat.mode & 0o020) !== 0
  ) {
    try {
      await replaceEmptyLockDirectory(directory);
    } catch (error) {
      storageUnavailable(
        'Could not make the chat writer lock directory private.',
        error,
      );
    }
    stat = await lstat(directory);
  }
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

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) !== 'ESRCH';
  }
}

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
    } catch {}
  }
}

async function ensurePrivateLockFile(path: string): Promise<FileIdentity> {
  await ensureChatWriterLockDirectory(dirname(path));
  await publishLockDatabase(path);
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

function lockLocation(path: string): string | URL {
  if (path.startsWith('\\\\')) return path;
  const location = pathToFileURL(path);
  location.searchParams.set('mode', 'rw');
  return location;
}

function isCantOpenError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code: unknown = Reflect.get(error, 'errcode');
  return typeof code === 'number' && (code & 0xff) === 14;
}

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
  for (const lock of held.values())
    if (lock.db.isOpen && sameFile(lock, identity)) {
      if (!sameFile(await identityOf(path), identity)) break;
      held.set(path, lock);
      return;
    }
  const deadline = performance.now() + Math.max(0, timeoutMs);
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
      if (sameFile(await identityOf(path), identity)) {
        held.set(path, { db, dev: identity.dev, ino: identity.ino });
        return;
      }
      closeQuietly(db);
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

async function stillHeld(path: string, lock: HeldLock): Promise<boolean> {
  return lock.db.isOpen && sameFile(await identityOf(path), lock);
}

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
  if (current && (await stillHeld(path, current)) && held.get(path) === current)
    return;
  const again = acquiring.get(path);
  if (again) return again;
  if (current && held.get(path) === current) {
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

function forgetAll(lock: HeldLock): void {
  for (const [key, value] of [...held]) if (value === lock) held.delete(key);
}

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
    if (sameFile(await identityOf(path), lock)) await rm(path, { force: true });
  } catch {
  } finally {
    forgetAll(lock);
    closeQuietly(lock.db);
  }
}

export interface ChatStorageWriterAdmission {
  readonly writerPrincipal?: ChatStorageWriterPrincipal;
  readonly ownershipRows?: readonly StorageOwnershipRow[];
}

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
    return false;
  }
  return !isClaimedPidAlive(pid);
}

async function settleArchiveCapture(
  root: string,
  ticket: string,
): Promise<void> {
  if (await cancelUnclaimedArchiveTicket(ticket)) return;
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
  for (const name of names) {
    if (!name.startsWith(prefix) || name.endsWith(SETTLED_SUFFIX)) continue;
    try {
      await removeArchiveTicket(join(root, name));
      await rm(join(root, name + SETTLED_SUFFIX), {
        recursive: true,
        force: true,
      });
    } catch {}
  }
}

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
    } catch {}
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
        } catch {}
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

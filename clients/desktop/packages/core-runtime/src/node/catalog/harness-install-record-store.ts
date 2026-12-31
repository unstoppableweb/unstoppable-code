// ---------------------------------------------------------------------------
// One record file for one Add for every harness: MCP servers (CAN-6815,
// `mcp-servers/harness-installs.json`) and plugins and skills (CAN-6816,
// `plugin-harness-installs.json`). Each file holds one collection of records
// keyed by item; the records are display data that sit on top of an install
// and never replace it.
//
// Portable since CAN-3166 S14: the core daemon writes the MCP record file and,
// since CAN-9911, the plugin one too; Electron main only reads that one.
// Every read-modify-write holds the disk's cross-process write fence
// (CAN-9911), so a second process on the same data root, such as another
// daemon or a CLI-hosted one, cannot interleave with it and write back a
// record another process removed.
// ---------------------------------------------------------------------------

import { mkdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const STORE_VERSION = 1;

/** Reads one record file; a process that never writes it holds only this. */
export interface HarnessInstallRecordReader<T> {
  read(): Promise<Record<string, T>>;
}

export interface HarnessInstallRecordStore<
  T,
> extends HarnessInstallRecordReader<T> {
  /** Replaces one item's record, or removes it with `undefined`. */
  write(key: string, record: T | undefined): Promise<void>;
  /**
   * Reads one item's current record and writes what `change` returns, in one
   * step no other write to this store can interleave with, so concurrent
   * changes to one item never restore each other's stale state. `change`
   * returning `undefined` removes the record. Resolves the written record.
   */
  update(
    key: string,
    change: (current: T | undefined) => T | undefined,
    options?: HarnessInstallUpdateOptions,
  ): Promise<T | undefined>;
  /**
   * Removes one item's record for good, after its item was uninstalled
   * (CAN-6817). A failed write is tried twice more; while it fails, every
   * read in this process leaves the record out and the next write that
   * succeeds drops it, so a record left on disk has no effect here. Resolves
   * whether the record is off the disk.
   */
  remove(key: string): Promise<boolean>;
  /** Waits until every write already queued on this store has settled. */
  drain(): Promise<void>;
}

/** Options for one `update`. */
export interface HarnessInstallUpdateOptions {
  /**
   * Runs under the write fence, before the record is read; a throw refuses
   * the write and nothing is written (CAN-9911 T14: a staged commit
   * re-checks its server file here, so a change can't land before it).
   */
  readonly precondition?: () => Promise<void>;
}

export interface HarnessInstallStoreDisk {
  readText(path: string): Promise<string | undefined>;
  writeText(path: string, text: string): Promise<void>;
  /**
   * Runs one read-modify-write of the record file at `path` holding a fence
   * every process writing that file takes, so no other process's write lands
   * between this one's read and its write. Every writer of one file must use
   * the same fence: on disk, `harnessInstallWriteLockPath(path)`.
   */
  withWriteLock<T>(path: string, operation: () => Promise<T>): Promise<T>;
}

/** The cross-process write lock beside a record file. */
export function harnessInstallWriteLockPath(recordPath: string): string {
  return join(
    dirname(recordPath),
    HARNESS_INSTALL_LOCK_DIRECTORY,
    `${basename(recordPath)}.lock`,
  );
}

/** The private folder, beside each record file, that holds its write lock. */
export const HARNESS_INSTALL_LOCK_DIRECTORY = '.harness-install-locks';

/**
 * How long a write waits for another process's write to the same record file.
 * A holder only reads and rewrites one small file; a dead holder's lock is
 * reclaimed at once.
 */
export const HARNESS_INSTALL_LOCK_MAX_WAIT_MS = 10_000;

/** The host platform's cross-process owner lock (`@canopy/core-platform`). */
export interface HarnessInstallLockPlatform {
  ensurePrivateLockDirectory(directory: string): Promise<void>;
  withOwnerLockFile<T>(
    lockPath: string,
    operation: () => Promise<T>,
    options: { maxWaitMs: number; timeoutMessage: string },
  ): Promise<T>;
}

/** Shared UTF-8 reader + cross-process write lock over a host's atomic writer. */
export function createHarnessInstallDisk(
  platform: HarnessInstallLockPlatform & {
    writeText(path: string, text: string): Promise<void>;
  },
): HarnessInstallStoreDisk {
  return {
    readText: async (file) => {
      try {
        return await readFile(file, 'utf8');
      } catch (error) {
        if (isRecord(error) && error.code === 'ENOENT') return undefined;
        throw error;
      }
    },
    writeText: async (file, text) => {
      await mkdir(dirname(file), { recursive: true });
      await platform.writeText(file, text);
    },
    withWriteLock: async (recordPath, operation) => {
      const lockPath = harnessInstallWriteLockPath(recordPath);
      await platform.ensurePrivateLockDirectory(dirname(lockPath));
      return platform.withOwnerLockFile(lockPath, operation, {
        maxWaitMs: HARNESS_INSTALL_LOCK_MAX_WAIT_MS,
        timeoutMessage:
          'Another app process is saving these install records. Try again in a moment.',
      });
    },
  };
}

/** A newer app wrote the MCP record file; this one only reads around it. */
export class McpHarnessInstallsNewerError extends Error {
  constructor() {
    super('A newer version of the app saved these install records.');
    this.name = 'McpHarnessInstallsNewerError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Attempts to remove a record whose write failed, back to back. */
const REMOVE_ATTEMPTS = 3;

// Records whose removal has not reached the disk yet, per record file, each
// with the marker of its latest removal. Module-wide, so every store
// instance on one file (the IPC handlers' and the Claude session resolver's)
// leaves them out. A write clears only the markers it saw when it started,
// so a removal made while a write is in flight is never cleared by it.
const pendingRemovals = new Map<string, Map<string, number>>();
let nextRemovalMarker = 1;

function pendingFor(path: string): Map<string, number> {
  let pending = pendingRemovals.get(path);
  if (pending === undefined) {
    pending = new Map();
    pendingRemovals.set(path, pending);
  }
  return pending;
}

/** Clears `key`'s marker only if it is still the one `seen` holds. */
function clearIfSeen(
  pending: Map<string, number>,
  seen: ReadonlyMap<string, number>,
  key: string,
): void {
  const marker = seen.get(key);
  if (marker !== undefined && pending.get(key) === marker) pending.delete(key);
}

async function readRecordEntries(
  readText: (path: string) => Promise<string | undefined>,
  file: string,
  collection: string,
): Promise<{ entries: Record<string, unknown>; newer: boolean }> {
  const text = await readText(file);
  if (text === undefined) return { entries: {}, newer: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Our own display data: an unreadable file starts over.
    return { entries: {}, newer: false };
  }
  if (!isRecord(parsed)) return { entries: {}, newer: false };
  if (typeof parsed.version === 'number' && parsed.version > STORE_VERSION)
    return { entries: {}, newer: true };
  const entries = parsed[collection];
  return {
    entries: isRecord(entries) ? { ...entries } : {},
    newer: false,
  };
}

async function readTextOrUndefined(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * A reader of a record file another process writes (CAN-9911: Electron main
 * reads the plugin records the core daemon writes). It takes no lock and
 * never writes; a file a newer app wrote reads as empty.
 */
export function createHarnessInstallRecordReader<T>(options: {
  readonly path: () => string;
  readonly collection: string;
  readonly parse: (value: unknown) => T | undefined;
}): HarnessInstallRecordReader<T> {
  return {
    async read() {
      const { entries } = await readRecordEntries(
        readTextOrUndefined,
        options.path(),
        options.collection,
      );
      const records: Record<string, T> = {};
      for (const [key, value] of Object.entries(entries)) {
        const record = options.parse(value);
        if (record !== undefined) records[key] = record;
      }
      return records;
    },
  };
}

/**
 * A record file. Writes rewrite only the named item's record and keep every
 * other entry as found, including ones this version cannot read. A file a
 * newer app wrote is read around and never written.
 */
export function createHarnessInstallRecordStore<T>(options: {
  readonly path: () => string;
  /** The top-level key holding the records, e.g. `servers`. */
  readonly collection: string;
  readonly parse: (value: unknown) => T | undefined;
  readonly newerError: () => Error;
  readonly disk: HarnessInstallStoreDisk;
}): HarnessInstallRecordStore<T> {
  const { path, collection, parse, newerError, disk } = options;
  let queue: Promise<unknown> = Promise.resolve();
  // The errors this store threw for a file a newer app wrote.
  const newerErrors = new WeakSet<Error>();
  const readRaw = (
    file: string,
  ): Promise<{
    entries: Record<string, unknown>;
    newer: boolean;
  }> => readRecordEntries((path) => disk.readText(path), file, collection);
  const performUpdate = (
    key: string,
    change: (current: T | undefined) => T | undefined,
    options?: HarnessInstallUpdateOptions,
  ): Promise<T | undefined> => {
    const file = path();
    return disk.withWriteLock(file, async () => {
      await options?.precondition?.();
      const pending = pendingFor(file);
      // Read under the fence: a write another process made is seen here.
      const { entries, newer } = await readRaw(file);
      if (newer) {
        const error = newerError();
        newerErrors.add(error);
        throw error;
      }
      // A removal that has not reached the disk yet goes with this write.
      const seen = new Map(pending);
      const flushed = [...seen.keys()].filter((removed) => removed in entries);
      for (const removed of flushed) delete entries[removed];
      // A key written again is a new install; it is no longer removed.
      const removedBefore = seen.has(key);
      const current =
        !removedBefore && Object.prototype.hasOwnProperty.call(entries, key)
          ? parse(entries[key])
          : undefined;
      const record = change(current);
      if (record === undefined) {
        if (!(key in entries) && flushed.length === 0) {
          clearIfSeen(pending, seen, key);
          return undefined;
        }
        delete entries[key];
      } else if (record === current && !removedBefore && flushed.length === 0) {
        clearIfSeen(pending, seen, key);
        return current;
      } else entries[key] = record;
      await disk.writeText(
        file,
        `${JSON.stringify({ version: STORE_VERSION, [collection]: entries }, null, 2)}\n`,
      );
      for (const removed of flushed) clearIfSeen(pending, seen, removed);
      clearIfSeen(pending, seen, key);
      return record;
    });
  };
  const update: HarnessInstallRecordStore<T>['update'] = (
    key,
    change,
    options,
  ) => {
    const run = queue.then(() => performUpdate(key, change, options));
    queue = run.catch(() => undefined);
    return run;
  };
  const remove: HarnessInstallRecordStore<T>['remove'] = (key) => {
    const file = path();
    // Left out of every read from now on, even if no write ever succeeds.
    pendingFor(file).set(key, nextRemovalMarker++);
    const run = queue.then(async () => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await performUpdate(key, () => undefined);
          return true;
        } catch (error) {
          // A file a newer app wrote is never written, so retrying cannot help.
          const newer = error instanceof Error && newerErrors.has(error);
          if (newer || attempt >= REMOVE_ATTEMPTS) return false;
        }
      }
    });
    queue = run.catch(() => undefined);
    return run;
  };
  return {
    async read() {
      const file = path();
      const { entries } = await readRaw(file);
      const pending = pendingFor(file);
      const records: Record<string, T> = {};
      for (const [key, value] of Object.entries(entries)) {
        if (pending.has(key)) continue;
        const record = parse(value);
        if (record !== undefined) records[key] = record;
      }
      return records;
    },
    write: (key, record) => update(key, () => record).then(() => undefined),
    update,
    remove,
    drain: () => queue.then(() => undefined),
  };
}

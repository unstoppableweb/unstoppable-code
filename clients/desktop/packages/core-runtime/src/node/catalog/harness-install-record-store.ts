import { mkdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const STORE_VERSION = 1;

export interface HarnessInstallRecordReader<T> {
  read(): Promise<Record<string, T>>;
}

export interface HarnessInstallRecordStore<
  T,
> extends HarnessInstallRecordReader<T> {
  write(key: string, record: T | undefined): Promise<void>;
  update(
    key: string,
    change: (current: T | undefined) => T | undefined,
    options?: HarnessInstallUpdateOptions,
  ): Promise<T | undefined>;
  remove(key: string): Promise<boolean>;
  drain(): Promise<void>;
}

export interface HarnessInstallUpdateOptions {
  readonly precondition?: () => Promise<void>;
}

export interface HarnessInstallStoreDisk {
  readText(path: string): Promise<string | undefined>;
  writeText(path: string, text: string): Promise<void>;
  withWriteLock<T>(path: string, operation: () => Promise<T>): Promise<T>;
}

export function harnessInstallWriteLockPath(recordPath: string): string {
  return join(
    dirname(recordPath),
    HARNESS_INSTALL_LOCK_DIRECTORY,
    `${basename(recordPath)}.lock`,
  );
}

export const HARNESS_INSTALL_LOCK_DIRECTORY = '.harness-install-locks';

export const HARNESS_INSTALL_LOCK_MAX_WAIT_MS = 10_000;

export interface HarnessInstallLockPlatform {
  ensurePrivateLockDirectory(directory: string): Promise<void>;
  withOwnerLockFile<T>(
    lockPath: string,
    operation: () => Promise<T>,
    options: { maxWaitMs: number; timeoutMessage: string },
  ): Promise<T>;
}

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

export class McpHarnessInstallsNewerError extends Error {
  constructor() {
    super('A newer version of the app saved these install records.');
    this.name = 'McpHarnessInstallsNewerError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const REMOVE_ATTEMPTS = 3;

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

export function createHarnessInstallRecordStore<T>(options: {
  readonly path: () => string;
  readonly collection: string;
  readonly parse: (value: unknown) => T | undefined;
  readonly newerError: () => Error;
  readonly disk: HarnessInstallStoreDisk;
}): HarnessInstallRecordStore<T> {
  const { path, collection, parse, newerError, disk } = options;
  let queue: Promise<unknown> = Promise.resolve();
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
      const { entries, newer } = await readRaw(file);
      if (newer) {
        const error = newerError();
        newerErrors.add(error);
        throw error;
      }
      const seen = new Map(pending);
      const flushed = [...seen.keys()].filter((removed) => removed in entries);
      for (const removed of flushed) delete entries[removed];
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
    pendingFor(file).set(key, nextRemovalMarker++);
    const run = queue.then(async () => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await performUpdate(key, () => undefined);
          return true;
        } catch (error) {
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

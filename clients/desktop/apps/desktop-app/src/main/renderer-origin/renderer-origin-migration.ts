import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export type RendererOrigin = 'file' | 'scheme';

export type RendererOriginMigrationOutcome =
  | 'copied'
  | 'empty-source'
  | 'abandoned';

export interface RendererOriginMigrationEntry {
  from: RendererOrigin;
  to: RendererOrigin;
  completedAt: string;
  outcome: RendererOriginMigrationOutcome;
  keyCount: number;
}

export interface RendererOriginRecord {
  version: 1;
  lastUsedOrigin: RendererOrigin;
  pendingMigration?: {
    from: RendererOrigin;
    to: RendererOrigin;
    startedAt: string;
    mergeBase?: Array<[string, string]>;
  };
  migrations: RendererOriginMigrationEntry[];
  lastFallback?: { at: string; reason: string };
}

export interface RendererOriginRecordStore {
  read(): Promise<RendererOriginRecord | null>;
  write(record: RendererOriginRecord): Promise<void>;
}

export interface OriginStorageSnapshot {
  localStorage: Array<[string, string]>;
  indexedDbNames: string[];
}

export interface OriginStorageChanges {
  set: Array<[string, string]>;
  remove: string[];
}

export interface OriginStorageBridge {
  read(origin: RendererOrigin): Promise<OriginStorageSnapshot>;
  replace(
    origin: RendererOrigin,
    entries: ReadonlyArray<readonly [string, string]>,
  ): Promise<void>;
  update(origin: RendererOrigin, changes: OriginStorageChanges): Promise<void>;
  flush(): Promise<void>;
  abort(): void;
}

export const RENDERER_ORIGIN_RECORD_FILE = 'renderer-origin-state.json';

const MAX_MIGRATION_HISTORY = 20;

const DEFAULT_MIGRATION_TIMEOUT_MS = 10_000;

function isOrigin(value: unknown): value is RendererOrigin {
  return value === 'file' || value === 'scheme';
}

function isStorageEntries(value: unknown): value is Array<[string, string]> {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === 'string' &&
        typeof entry[1] === 'string',
    )
  );
}

function mergeOverBase(
  theirs: ReadonlyArray<readonly [string, string]>,
  ours: ReadonlyArray<readonly [string, string]>,
  base: ReadonlyArray<readonly [string, string]>,
): Array<[string, string]> {
  const merged = new Map<string, string>(theirs);
  const ourValues = new Map<string, string>(ours);
  const baseValues = new Map<string, string>(base);
  const keys = new Set([
    ...Array.from(ourValues.keys()),
    ...Array.from(baseValues.keys()),
  ]);
  for (const key of Array.from(keys)) {
    const ourValue = ourValues.get(key);
    if (ourValue === baseValues.get(key)) continue;
    if (ourValue === undefined) merged.delete(key);
    else merged.set(key, ourValue);
  }
  return Array.from(merged);
}

function storageChanges(
  current: ReadonlyArray<readonly [string, string]>,
  next: ReadonlyArray<readonly [string, string]>,
): OriginStorageChanges {
  const currentValues = new Map<string, string>(current);
  const nextValues = new Map<string, string>(next);
  return {
    set: Array.from(nextValues).filter(
      ([key, value]) => currentValues.get(key) !== value,
    ),
    remove: Array.from(currentValues.keys()).filter(
      (key) => !nextValues.has(key),
    ),
  };
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeEntry(value: unknown): RendererOriginMigrationEntry | null {
  if (!isRecordObject(value)) return null;
  const { from, to, completedAt, outcome, keyCount } = value;
  if (
    !isOrigin(from) ||
    !isOrigin(to) ||
    typeof completedAt !== 'string' ||
    (outcome !== 'copied' &&
      outcome !== 'empty-source' &&
      outcome !== 'abandoned') ||
    typeof keyCount !== 'number' ||
    !Number.isInteger(keyCount) ||
    keyCount < 0
  ) {
    return null;
  }
  return { from, to, completedAt, outcome, keyCount };
}

export function normalizeRendererOriginRecord(
  value: unknown,
): RendererOriginRecord | null {
  if (!isRecordObject(value) || value['version'] !== 1) return null;
  const lastUsedOrigin = value['lastUsedOrigin'];
  const migrations = value['migrations'];
  if (!isOrigin(lastUsedOrigin) || !Array.isArray(migrations)) return null;
  const record: RendererOriginRecord = {
    version: 1,
    lastUsedOrigin,
    migrations: migrations
      .map(normalizeEntry)
      .filter((entry): entry is RendererOriginMigrationEntry => entry !== null)
      .slice(-MAX_MIGRATION_HISTORY),
  };
  const pending = value['pendingMigration'];
  if (
    isRecordObject(pending) &&
    isOrigin(pending['from']) &&
    isOrigin(pending['to']) &&
    typeof pending['startedAt'] === 'string'
  ) {
    const mergeBase = pending['mergeBase'];
    record.pendingMigration = {
      from: pending['from'],
      to: pending['to'],
      startedAt: pending['startedAt'],
      ...(isStorageEntries(mergeBase) ? { mergeBase } : {}),
    };
  }
  const fallback = value['lastFallback'];
  if (
    isRecordObject(fallback) &&
    typeof fallback['at'] === 'string' &&
    typeof fallback['reason'] === 'string'
  ) {
    record.lastFallback = { at: fallback['at'], reason: fallback['reason'] };
  }
  return record;
}

export function createFileRendererOriginRecordStore(
  filePath: string,
): RendererOriginRecordStore {
  return {
    async read(): Promise<RendererOriginRecord | null> {
      try {
        const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
        return normalizeRendererOriginRecord(parsed);
      } catch {
        return null;
      }
    },
    async write(record: RendererOriginRecord): Promise<void> {
      await mkdir(dirname(filePath), { recursive: true });
      const temporary = `${filePath}.${String(process.pid)}.tmp`;
      await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, {
        encoding: 'utf8',
        flush: true,
      });
      await rename(temporary, filePath);
    },
  };
}

function emptyRecord(): RendererOriginRecord {
  return { version: 1, lastUsedOrigin: 'file', migrations: [] };
}

function withoutPending(record: RendererOriginRecord): RendererOriginRecord {
  return {
    version: 1,
    lastUsedOrigin: record.lastUsedOrigin,
    migrations: record.migrations,
    ...(record.lastFallback ? { lastFallback: record.lastFallback } : {}),
  };
}

function withMigration(
  record: RendererOriginRecord,
  entry: RendererOriginMigrationEntry,
): RendererOriginRecord {
  return {
    ...withoutPending(record),
    lastUsedOrigin: entry.to,
    migrations: [...record.migrations, entry].slice(-MAX_MIGRATION_HISTORY),
  };
}

function sameEntries(
  left: ReadonlyArray<readonly [string, string]>,
  right: ReadonlyArray<readonly [string, string]>,
): boolean {
  if (left.length !== right.length) return false;
  const expected = new Map(left);
  if (expected.size !== left.length) return false;
  return right.every(([key, value]) => expected.get(key) === value);
}

function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new Error('Copying renderer storage timed out.'));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function writeMerged(
  bridge: OriginStorageBridge,
  origin: RendererOrigin,
  current: ReadonlyArray<readonly [string, string]>,
  merged: Array<[string, string]>,
): Promise<number> {
  const changes = storageChanges(current, merged);
  const changed = changes.set.length + changes.remove.length;
  if (changed === 0) return 0;
  await bridge.update(origin, changes);
  const written = await bridge.read(origin);
  if (!sameEntries(merged, written.localStorage)) {
    throw new Error('Renderer storage did not read back after the merge.');
  }
  return changed;
}

function degradedFileWritesBase(
  record: RendererOriginRecord | null,
): Array<[string, string]> | undefined {
  const pending = record?.pendingMigration;
  return record?.lastUsedOrigin === 'scheme' &&
    pending?.from === 'scheme' &&
    pending.to === 'file'
    ? pending.mergeBase
    : undefined;
}

export class OriginStorageSourceReadError extends Error {
  readonly sourceError: unknown;
  constructor(sourceError: unknown) {
    super("Could not read the source origin's renderer storage.");
    this.name = 'OriginStorageSourceReadError';
    this.sourceError = sourceError;
  }
}

export interface MigrateOriginStorageOptions {
  from: RendererOrigin;
  to: RendererOrigin;
  bridge: OriginStorageBridge;
  store: RendererOriginRecordStore;
  record: RendererOriginRecord | null;
  now: () => Date;
}

export interface MigrateOriginStorageResult {
  record: RendererOriginRecord;
  outcome: 'copied' | 'empty-source';
  keyCount: number;
  indexedDbNames: string[];
}

export async function migrateOriginStorage(
  options: MigrateOriginStorageOptions,
): Promise<MigrateOriginStorageResult> {
  const { from, to, bridge, store, now } = options;
  if (from === to) {
    throw new Error(`Cannot migrate renderer storage from ${from} to itself.`);
  }
  const base = options.record ?? emptyRecord();
  const previous = base.pendingMigration;
  const mergeBase =
    previous?.from === from && previous.to === to
      ? previous.mergeBase
      : undefined;
  const pending: RendererOriginRecord = {
    ...base,
    lastUsedOrigin: from,
    pendingMigration: {
      from,
      to,
      startedAt: now().toISOString(),
      ...(mergeBase ? { mergeBase } : {}),
    },
  };
  await store.write(pending);

  let source: OriginStorageSnapshot = { localStorage: [], indexedDbNames: [] };
  let sourceRead = false;
  const copy = async (): Promise<'copied' | 'empty-source'> => {
    try {
      source = await bridge.read(from);
    } catch (error) {
      throw new OriginStorageSourceReadError(error);
    }
    sourceRead = true;
    if (source.localStorage.length === 0) return 'empty-source';
    if (!mergeBase) {
      await bridge.replace(to, source.localStorage);
      const written = await bridge.read(to);
      if (!sameEntries(source.localStorage, written.localStorage)) {
        throw new Error('Renderer storage did not read back after the copy.');
      }
      return 'copied';
    }
    const current = (await bridge.read(to)).localStorage;
    await writeMerged(
      bridge,
      to,
      current,
      mergeOverBase(source.localStorage, current, mergeBase),
    );
    return 'copied';
  };
  let outcome: 'copied' | 'empty-source';
  try {
    outcome = await withDeadline(copy(), DEFAULT_MIGRATION_TIMEOUT_MS, () => {
      bridge.abort();
    });
  } catch (error) {
    if (!sourceRead && !(error instanceof OriginStorageSourceReadError)) {
      throw new OriginStorageSourceReadError(error);
    }
    throw error;
  }
  await bridge.flush();

  const completed = withMigration(pending, {
    from,
    to,
    completedAt: now().toISOString(),
    outcome,
    keyCount: source.localStorage.length,
  });
  await store.write(completed);
  return {
    record: completed,
    outcome,
    keyCount: source.localStorage.length,
    indexedDbNames: source.indexedDbNames,
  };
}

export interface PrepareRendererLaunchOriginOptions {
  schemeEnabled: boolean;
  record: RendererOriginRecord | null;
  store: RendererOriginRecordStore;
  createBridge: () => OriginStorageBridge;
  registerHandler: () => void;
  now: () => Date;
}

export interface RendererLaunchOriginDecision {
  origin: RendererOrigin;
  disableSetting: boolean;
  reenableSetting: boolean;
  record: RendererOriginRecord | null;
  migration?: MigrateOriginStorageResult & {
    from: RendererOrigin;
    to: RendererOrigin;
  };
  migrationError?: unknown;
}

export async function prepareRendererLaunchOrigin(
  options: PrepareRendererLaunchOriginOptions,
): Promise<RendererLaunchOriginDecision> {
  const { record, store, now } = options;
  const target: RendererOrigin = options.schemeEnabled ? 'scheme' : 'file';
  const lastUsed: RendererOrigin = record?.lastUsedOrigin ?? 'file';
  const settled = {
    disableSetting: false,
    reenableSetting: false,
  };

  if (target === 'file' && lastUsed === 'file') {
    return {
      ...settled,
      origin: 'file',
      record: await withoutStalePending(record, store),
    };
  }

  try {
    options.registerHandler();
  } catch (error) {
    if (lastUsed === 'file') {
      return {
        ...settled,
        origin: 'file',
        disableSetting: true,
        record: await withoutStalePending(record, store),
        migrationError: error,
      };
    }
    return {
      ...settled,
      origin: 'file',
      disableSetting: target === 'scheme',
      record: await abandonSchemeStorage(record, store, now, 'handler-error'),
      migrationError: error,
    };
  }

  if (lastUsed === target) {
    const mergeBase = degradedFileWritesBase(record);
    if (record && mergeBase) {
      try {
        return {
          ...settled,
          origin: 'scheme',
          record: await foldDegradedFileWrites({
            bridge: options.createBridge(),
            store,
            record,
            mergeBase,
            now,
          }),
        };
      } catch (error) {
        return {
          ...settled,
          origin: 'file',
          disableSetting: true,
          record,
          migrationError: error,
        };
      }
    }
    return {
      ...settled,
      origin: target,
      record: await withoutStalePending(record, store),
    };
  }

  try {
    const migration = await migrateOriginStorage({
      from: lastUsed,
      to: target,
      bridge: options.createBridge(),
      store,
      record,
      now,
    });
    return {
      ...settled,
      origin: target,
      record: migration.record,
      migration: { ...migration, from: lastUsed, to: target },
    };
  } catch (error) {
    const latest = (await store.read().catch(() => null)) ?? record;
    if (degradedFileWritesBase(latest)) {
      return {
        ...settled,
        origin: 'file',
        disableSetting: true,
        record:
          error instanceof OriginStorageSourceReadError
            ? await abandonSchemeStorage(
                latest,
                store,
                now,
                'scheme-storage-unreadable',
              )
            : latest,
        migrationError: error,
      };
    }
    return {
      ...settled,
      origin: lastUsed,
      disableSetting: target === 'scheme',
      reenableSetting: target === 'file',
      record: latest,
      migrationError: error,
    };
  }
}

async function foldDegradedFileWrites(options: {
  bridge: OriginStorageBridge;
  store: RendererOriginRecordStore;
  record: RendererOriginRecord;
  mergeBase: ReadonlyArray<readonly [string, string]>;
  now: () => Date;
}): Promise<RendererOriginRecord> {
  const { bridge, store, record, mergeBase, now } = options;
  const fold = async (): Promise<number> => {
    const scheme = await bridge.read('scheme');
    const file = await bridge.read('file');
    return writeMerged(
      bridge,
      'scheme',
      scheme.localStorage,
      mergeOverBase(scheme.localStorage, file.localStorage, mergeBase),
    );
  };
  const keyCount = await withDeadline(
    fold(),
    DEFAULT_MIGRATION_TIMEOUT_MS,
    () => {
      bridge.abort();
    },
  );
  await bridge.flush();
  const next = withMigration(withoutPending(record), {
    from: 'file',
    to: 'scheme',
    completedAt: now().toISOString(),
    outcome: 'copied',
    keyCount,
  });
  await store.write(next);
  return next;
}

async function withoutStalePending(
  record: RendererOriginRecord | null,
  store: RendererOriginRecordStore,
): Promise<RendererOriginRecord | null> {
  if (!record?.pendingMigration) return record;
  const cleared = withoutPending(record);
  await store.write(cleared).catch(() => undefined);
  return cleared;
}

async function abandonSchemeStorage(
  record: RendererOriginRecord | null,
  store: RendererOriginRecordStore,
  now: () => Date,
  reason: string,
): Promise<RendererOriginRecord> {
  const next: RendererOriginRecord = {
    ...withMigration(record ?? emptyRecord(), {
      from: 'scheme',
      to: 'file',
      completedAt: now().toISOString(),
      outcome: 'abandoned',
      keyCount: 0,
    }),
    lastFallback: { at: now().toISOString(), reason },
  };
  await store.write(next).catch(() => undefined);
  return next;
}

export interface FallBackToFileOriginOptions {
  record: RendererOriginRecord | null;
  store: RendererOriginRecordStore;
  bridge: OriginStorageBridge;
  createBridge: () => OriginStorageBridge;
  reason: string;
  now: () => Date;
}

export interface FallBackToFileOriginResult {
  record: RendererOriginRecord;
  migrated: boolean;
}

export async function fallBackToFileOrigin(
  options: FallBackToFileOriginOptions,
): Promise<FallBackToFileOriginResult> {
  const { store, now, reason } = options;
  const lastFallback = { at: now().toISOString(), reason };
  const record = options.record ?? emptyRecord();
  if (record.lastUsedOrigin === 'file') {
    const next: RendererOriginRecord = {
      ...withoutPending(record),
      lastFallback,
    };
    await store.write(next).catch(() => undefined);
    return { record: next, migrated: false };
  }
  try {
    const migration = await migrateOriginStorage({
      from: 'scheme',
      to: 'file',
      bridge: options.bridge,
      store,
      record,
      now,
    });
    const next: RendererOriginRecord = { ...migration.record, lastFallback };
    await store.write(next).catch(() => undefined);
    return { record: next, migrated: true };
  } catch (error) {
    if (error instanceof OriginStorageSourceReadError) {
      const next = await abandonSchemeStorage(record, store, now, reason);
      return { record: next, migrated: false };
    }
    const previous = record.pendingMigration;
    const existingBase =
      previous?.from === 'scheme' && previous.to === 'file'
        ? previous.mergeBase
        : undefined;
    const baseBridge = options.createBridge();
    const mergeBase =
      existingBase ??
      (await withDeadline(
        baseBridge.read('file'),
        DEFAULT_MIGRATION_TIMEOUT_MS,
        () => {
          baseBridge.abort();
        },
      ).then(
        (snapshot) => snapshot.localStorage,
        () => undefined,
      ));
    const next: RendererOriginRecord = {
      ...record,
      lastUsedOrigin: 'scheme',
      pendingMigration: {
        from: 'scheme',
        to: 'file',
        startedAt: now().toISOString(),
        ...(mergeBase ? { mergeBase } : {}),
      },
      lastFallback,
    };
    await store.write(next).catch(() => undefined);
    return { record: next, migrated: false };
  }
}

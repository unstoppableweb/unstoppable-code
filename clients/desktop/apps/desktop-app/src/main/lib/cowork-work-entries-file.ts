/**
 * Leaf reader/parser for the Work Entry registry file
 * (`workspaces/{workspaceId}/work-entries.json`).
 *
 * Deliberately split out of `cowork-work-entries.ts`: that module imports
 * `APP_ADVISOR_PROJECT_ID` as a *value* from `@canopy/desktop-shared/types`,
 * which pulls the whole types barrel (and, transitively, the brand runtime) in
 * at require time. The telemetry sync service only needs to read the registry,
 * and it runs in suites that stub the brand module, so importing the full
 * registry there would fail the suite at module load.
 *
 * Everything here is type-only at the boundary plus pure fs/path/validation
 * helpers, so the import graph stays narrow. `cowork-work-entries.ts`
 * re-exports both functions, which remain the single implementation.
 */
import {
  ContainedPathRefusedError,
  isPathInside,
  withContainedFile,
} from '@canopy/core-runtime/node/path-safety';
import {
  MAX_CACHED_WORK_ENTRIES_ENTRY_BYTES,
  MAX_CACHED_WORK_ENTRIES_TOTAL_BYTES,
  WORK_ENTRIES_STREAM_CHUNK_BYTES,
  WorkEntriesRegistryScanner,
  type WorkEntryIdentityProjection,
} from '@canopy/core-runtime/node/workspace/read-formats';
import { readTaskCreator } from '@canopy/desktop-shared/lib/task-creator';
import type { BigIntStats } from 'node:fs';
import { readFile, realpath, type FileHandle } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type {
  CoworkWorkEntriesFile,
  CoworkWorkEntryData,
  CoworkWorkEntrySummary,
} from '@canopy/desktop-shared/types';
import { getDataDir, getWorkspaceWorkEntriesFilePath } from './paths';
import { createStatIdentityFileCache } from './stat-identity-file-cache';
import { isRecord, isErrnoException } from './type-guards';

export const EMPTY_WORK_ENTRIES_FILE: CoworkWorkEntriesFile = {
  version: 1,
  entries: [],
};

/**
 * Mirrors `SAFE_ID_RE` in `./validation`. Inlined rather than imported because
 * `validation.ts` imports `@canopy/desktop-shared/types` as a value, which is
 * the exact require-time dependency this leaf module exists to avoid.
 */
const SAFE_WORK_ENTRY_ID = /^[a-z0-9][a-z0-9-]*$/;

export function isWorkEntryData(value: unknown): value is CoworkWorkEntryData {
  if (!isRecord(value) || typeof value.id !== 'string') return false;
  if (!SAFE_WORK_ENTRY_ID.test(value.id)) return false;
  return (
    typeof value.createdAt === 'string' &&
    (value.title === undefined || typeof value.title === 'string')
    // `status` is deliberately NOT validated here — `normalizeWorkEntryStatus`
    // narrows every unrecognized shape (unknown string, number, object) to
    // absent. Rejecting the row instead would make one bad status blank the
    // whole workspace, which is the failure this normalization exists to avoid.
  );
}

/**
 * Narrow a persisted `status` to the values this build understands, treating
 * anything else as absent (which reads as "active").
 *
 * `parseWorkEntriesFile` is all-or-nothing and `readWorkEntriesFile` swallows a
 * parse failure into an EMPTY registry, so rejecting an unrecognized status
 * would make a single row written by a NEWER build hide every Work Entry in the
 * workspace — a far worse outcome than ignoring a value this build cannot act
 * on.
 *
 * Scope of the guarantee: READS are lenient. WRITES are still lossy — every
 * mutation path (`updateWorkEntry`, `reorderWorkEntries`, `removeWorkEntryRow`,
 * `createWorkEntry`) reads the whole registry through this parser and rewrites
 * it, so an older build renaming entry A drops an unrecognized status on
 * untouched entry B. That is an accepted tradeoff, not an oversight: it
 * replaces a loud failure that hid every entry with a silent one that loses a
 * single field this build never understood. Revisit if `status` ever gains a
 * value old builds must preserve.
 */
function normalizeWorkEntryStatus(
  value: unknown,
): CoworkWorkEntryData['status'] {
  return value === 'active' || value === 'done' ? value : undefined;
}

function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : undefined;
}

function isProviderType(value: unknown): boolean {
  return (
    value === 'claude' ||
    value === 'codex' ||
    value === 'ollama' ||
    value === 'opencode'
  );
}

function isUnreadChatRef(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.chatId === 'string' &&
    (value.title === undefined || typeof value.title === 'string') &&
    (value.providerType === undefined || isProviderType(value.providerType)) &&
    (value.preview === undefined || typeof value.preview === 'string') &&
    (value.markedUnread === undefined ||
      typeof value.markedUnread === 'boolean')
  );
}

/** Shape check only; summaries are written already normalized. */
function isCompactPluginSelections(value: unknown): boolean {
  return (
    isRecord(value) &&
    Array.isArray(value.collectionIds) &&
    Array.isArray(value.skillRefs) &&
    Array.isArray(value.pluginRefs)
  );
}

function isWorkEntryChatSummary(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.title === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.lastMessageAt === 'string' &&
    (value.lastMessageRole === undefined ||
      value.lastMessageRole === 'user' ||
      value.lastMessageRole === 'assistant') &&
    (value.description === undefined ||
      typeof value.description === 'string') &&
    (value.providerType === undefined || isProviderType(value.providerType)) &&
    (value.model === undefined || typeof value.model === 'string') &&
    (value.unread === undefined || typeof value.unread === 'boolean') &&
    (value.pluginSelections === undefined ||
      isCompactPluginSelections(value.pluginSelections))
  );
}

function isWorkEntrySummary(value: unknown): value is CoworkWorkEntrySummary {
  return (
    isRecord(value) &&
    value.version === 1 &&
    (value.sourceMtimeNs === undefined ||
      typeof value.sourceMtimeNs === 'string') &&
    typeof value.title === 'string' &&
    Number.isInteger(value.chatCount) &&
    Number(value.chatCount) >= 0 &&
    (value.lastMessageAt === undefined ||
      typeof value.lastMessageAt === 'string') &&
    (value.providerType === undefined || isProviderType(value.providerType)) &&
    (value.sharedRun === undefined || isRecord(value.sharedRun)) &&
    (value.unreadChats === undefined ||
      (Array.isArray(value.unreadChats) &&
        value.unreadChats.every(isUnreadChatRef))) &&
    Array.isArray(value.chats) &&
    value.chats.every(isWorkEntryChatSummary)
  );
}

function parseWorkEntryRegistry(raw: string): CoworkWorkEntriesFile {
  const parsed: unknown = JSON.parse(raw);
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.entries) ||
    !parsed.entries.every(isWorkEntryData)
  ) {
    throw new Error('Invalid work-entry registry');
  }
  return {
    version: 1,
    entries: parsed.entries,
    ...(parsed.firstTaskCommitted === true ? { firstTaskCommitted: true } : {}),
  };
}

export function parseWorkEntriesFile(raw: string): CoworkWorkEntriesFile {
  const registry = parseWorkEntryRegistry(raw);
  return {
    ...registry,
    entries: registry.entries.map((entry) => {
      const normalized: CoworkWorkEntryData = { ...entry };
      if (entry.pinned !== true) {
        delete normalized.pinned;
      }
      if (entry.hasUserChanges !== true) {
        delete normalized.hasUserChanges;
      }
      // BOTS-21: a malformed creator is dropped, never projected.
      const createdBy = readTaskCreator(entry.createdBy);
      if (createdBy === undefined) delete normalized.createdBy;
      else normalized.createdBy = createdBy;
      const status = normalizeWorkEntryStatus(entry.status);
      if (status === undefined) {
        // Drop the key entirely rather than setting it to `undefined`, so the
        // parsed shape matches a row that never carried a status at all.
        delete normalized.status;
      } else {
        normalized.status = status;
      }
      const lastTouchedAt = normalizeIsoTimestamp(entry.lastTouchedAt);
      if (lastTouchedAt === undefined) {
        delete normalized.lastTouchedAt;
      } else {
        normalized.lastTouchedAt = lastTouchedAt;
      }
      delete (
        normalized as CoworkWorkEntryData & {
          autoArchiveLocked?: boolean;
        }
      ).autoArchiveLocked;
      // A malformed or newer summary must not blank the whole registry. It is
      // safe to discard because the list path can rebuild this derived field
      // from the owning chat file.
      if (!isWorkEntrySummary(entry.summary)) {
        delete normalized.summary;
      }
      return normalized;
    }),
  };
}

/**
 * Count registry rows without normalizing status or walking derived summaries.
 * The top-level shape and every row identity are still validated so corrupt
 * registries retain the same lenient zero-entry behavior as the full reader.
 */
export function parseWorkEntryCount(raw: string): number {
  return parseWorkEntryRegistry(raw).entries.length;
}

export interface WorkEntrySidebarSummary {
  count: number;
  /** Latest persisted activity across every entry in the workspace. */
  lastActivityAt?: string;
}

/**
 * Project the fields the top-level sidebar needs without hydrating chat files
 * or validating the full derived-summary payload.
 */
export function parseWorkEntrySidebarSummary(
  raw: string,
): WorkEntrySidebarSummary {
  const { entries } = parseWorkEntryRegistry(raw);
  let latestActivityMs: number | undefined;
  const record = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const parsed = Date.parse(value);
    if (
      Number.isFinite(parsed) &&
      (latestActivityMs === undefined || parsed > latestActivityMs)
    ) {
      latestActivityMs = parsed;
    }
  };

  for (const entry of entries) {
    record(entry.createdAt);
    record(entry.lastTouchedAt);
    if (isRecord(entry.summary)) {
      record(entry.summary.lastMessageAt);
    }
  }

  return {
    count: entries.length,
    ...(latestActivityMs === undefined
      ? {}
      : { lastActivityAt: new Date(latestActivityMs).toISOString() }),
  };
}

/** Lenient read: any read/validation failure yields an empty registry. */
export async function readWorkEntriesFile(
  workspaceId: string,
  options?: { strict?: boolean },
): Promise<CoworkWorkEntriesFile> {
  const filePath = getWorkspaceWorkEntriesFilePath(workspaceId);
  try {
    return parseWorkEntriesFile(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (
      options?.strict &&
      !(isErrnoException(error) && error.code === 'ENOENT')
    )
      throw error;
    return EMPTY_WORK_ENTRIES_FILE;
  }
}

export interface StrictWorkEntryIdentityIndex {
  readonly version: 1;
  readonly entries: readonly {
    readonly id: string;
    readonly createdAt: string;
  }[];
  readonly byId: ReadonlyMap<string, string>;
}

export type StrictWorkEntryIdentityLookup =
  | { readonly status: 'present'; readonly createdAt: string }
  | { readonly status: 'absent' }
  | { readonly status: 'missing_file' };

const MAX_STRICT_WORK_ENTRY_CACHE_ENTRIES = 32;
const STRICT_WORK_ENTRIES_YIELD_INTERVAL_CHUNKS = 16;
const strictWorkEntryIdentitiesCache = new Map<
  string,
  {
    readonly statKey: string;
    readonly value: StrictWorkEntryIdentityIndex;
    readonly approxBytes: number;
  }
>();
let strictWorkEntryIdentitiesCacheBytes = 0;
const strictWorkEntryIdentitiesInFlight = new Map<
  string,
  Promise<StrictWorkEntryIdentityIndex | null>
>();

function deleteStrictWorkEntryCacheKey(cacheKey: string): void {
  const existing = strictWorkEntryIdentitiesCache.get(cacheKey);
  if (existing !== undefined) {
    strictWorkEntryIdentitiesCache.delete(cacheKey);
    strictWorkEntryIdentitiesCacheBytes = Math.max(
      0,
      strictWorkEntryIdentitiesCacheBytes - existing.approxBytes,
    );
  }
}

/** A file version's identity: device, inode, size and change times. */
function statIdentityKey(stats: BigIntStats): string {
  return `${String(stats.dev)}:${String(stats.ino)}:${String(stats.size)}:${String(stats.mtimeNs)}:${String(stats.ctimeNs)}`;
}

const INVALID_WORK_ENTRIES_REGISTRY = 'Invalid work entries registry';

function workEntryIdentityLookup(
  createdAt: string | undefined,
): StrictWorkEntryIdentityLookup {
  return createdAt !== undefined
    ? { status: 'present', createdAt }
    : { status: 'absent' };
}

/** The workspace's registry path relative to `dataDir`; refused outside it. */
function workEntriesPathInDataDir(
  dataDir: string,
  workspaceId: string,
): string {
  const filePath = getWorkspaceWorkEntriesFilePath(workspaceId);
  if (!isPathInside(dataDir, filePath)) {
    throw new ContainedPathRefusedError('outside-root');
  }
  return relative(resolve(dataDir), resolve(filePath));
}

async function feedWorkEntriesScannerFromHandle(
  fh: FileHandle,
  scanner: WorkEntriesRegistryScanner,
): Promise<void> {
  const decoder = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  });
  const buf = Buffer.allocUnsafe(WORK_ENTRIES_STREAM_CHUNK_BYTES);
  let chunksRead = 0;
  for (;;) {
    const { bytesRead } = await fh.read(buf, 0, buf.length, null);
    if (bytesRead === 0) break;
    const text = decoder.decode(buf.subarray(0, bytesRead), {
      stream: true,
    });
    if (!scanner.feed(text)) {
      throw new Error(INVALID_WORK_ENTRIES_REGISTRY);
    }
    chunksRead += 1;
    if (chunksRead % STRICT_WORK_ENTRIES_YIELD_INTERVAL_CHUNKS === 0) {
      await new Promise<void>((resolveYield) => setImmediate(resolveYield));
    }
  }
  const tail = decoder.decode();
  if (tail.length > 0 && !scanner.feed(tail)) {
    throw new Error(INVALID_WORK_ENTRIES_REGISTRY);
  }
}

async function cacheStrictWorkEntryIdentityIndex(
  fh: FileHandle,
  cacheKey: string,
  statKey: string,
  projected: WorkEntryIdentityProjection,
): Promise<StrictWorkEntryIdentityIndex> {
  const value: StrictWorkEntryIdentityIndex = {
    version: 1,
    entries: projected.entries,
    byId: projected.byId,
  };
  const after = await fh.stat({ bigint: true }).catch(() => null);
  const afterStatKey = after === null ? null : statIdentityKey(after);
  const approxBytes =
    projected.approxBytes + (cacheKey.length + statKey.length) * 2 + 128;
  if (
    afterStatKey === statKey &&
    approxBytes <= MAX_CACHED_WORK_ENTRIES_ENTRY_BYTES &&
    approxBytes <= MAX_CACHED_WORK_ENTRIES_TOTAL_BYTES
  ) {
    deleteStrictWorkEntryCacheKey(cacheKey);
    while (
      strictWorkEntryIdentitiesCache.size >=
        MAX_STRICT_WORK_ENTRY_CACHE_ENTRIES ||
      strictWorkEntryIdentitiesCacheBytes + approxBytes >
        MAX_CACHED_WORK_ENTRIES_TOTAL_BYTES
    ) {
      const oldest = strictWorkEntryIdentitiesCache.keys().next().value;
      if (oldest === undefined) break;
      deleteStrictWorkEntryCacheKey(oldest);
    }
    strictWorkEntryIdentitiesCache.set(cacheKey, {
      statKey,
      value,
      approxBytes,
    });
    strictWorkEntryIdentitiesCacheBytes += approxBytes;
  }
  return value;
}

/**
 * Strict, confined single-entry lookup over `work-entries.json` that validates
 * the entire registry in bounded memory and resolves `entryId` even when a
 * valid registry contains too many rows to fit in the in-memory LRU cache.
 *
 * Returns `{ status: 'missing_file' }` on `ENOENT`, `{ status: 'present',
 * createdAt }` / `{ status: 'absent' }` for any validated on-disk registry, and
 * throws on unconfined, unreadable, or corrupt registries.
 */
export async function readExistingWorkEntryIdentityStrict(
  workspaceId: string,
  entryId: string,
): Promise<StrictWorkEntryIdentityLookup> {
  const dataDir = getDataDir();
  const relPath = workEntriesPathInDataDir(dataDir, workspaceId);
  let canonicalFilePath: string | null = null;
  try {
    const canonicalRoot = await realpath(dataDir);
    canonicalFilePath = join(canonicalRoot, relPath);
    const cacheKey = canonicalFilePath;
    return await withContainedFile(
      canonicalRoot,
      canonicalFilePath,
      async (fh) => {
        const stats = await fh.stat({ bigint: true });
        const statKey = statIdentityKey(stats);
        const cached = strictWorkEntryIdentitiesCache.get(cacheKey);
        if (cached?.statKey === statKey) {
          strictWorkEntryIdentitiesCache.delete(cacheKey);
          strictWorkEntryIdentitiesCache.set(cacheKey, cached);
          return workEntryIdentityLookup(cached.value.byId.get(entryId));
        }
        const inFlightKey = `${cacheKey}\0${statKey}`;
        const existingInFlight =
          strictWorkEntryIdentitiesInFlight.get(inFlightKey);
        if (existingInFlight) {
          const sharedIndex = await existingInFlight;
          if (sharedIndex !== null) {
            return workEntryIdentityLookup(sharedIndex.byId.get(entryId));
          }
          // Valid registry exceeded the cacheable projection budget; stream our
          // open handle in O(1) memory for this specific entryId.
          const fallbackScanner = new WorkEntriesRegistryScanner(entryId, {
            captureCreatedAt: true,
          });
          await feedWorkEntriesScannerFromHandle(fh, fallbackScanner);
          const target = fallbackScanner.finishTargetIdentity();
          if (target.state === 'uncertain') {
            throw new Error(INVALID_WORK_ENTRIES_REGISTRY);
          }
          return workEntryIdentityLookup(
            target.state === 'present' ? target.createdAt : undefined,
          );
        }
        let resolveShared!: (
          value: StrictWorkEntryIdentityIndex | null,
        ) => void;
        let rejectShared!: (reason: unknown) => void;
        const shared = new Promise<StrictWorkEntryIdentityIndex | null>(
          (resolvePromise, rejectPromise) => {
            resolveShared = resolvePromise;
            rejectShared = rejectPromise;
          },
        );
        shared.catch(() => {});
        strictWorkEntryIdentitiesInFlight.set(inFlightKey, shared);
        try {
          const scanner = new WorkEntriesRegistryScanner(entryId, {
            collectEntries: true,
            maxCollectedBytes: MAX_CACHED_WORK_ENTRIES_ENTRY_BYTES,
          });
          await feedWorkEntriesScannerFromHandle(fh, scanner);
          const target = scanner.finishTargetIdentity();
          if (target.state === 'uncertain') {
            throw new Error(INVALID_WORK_ENTRIES_REGISTRY);
          }
          const projected = scanner.cacheableIdentities();
          const index =
            projected === null
              ? null
              : await cacheStrictWorkEntryIdentityIndex(
                  fh,
                  cacheKey,
                  statKey,
                  projected,
                );
          resolveShared(index);
          return workEntryIdentityLookup(
            target.state === 'present' ? target.createdAt : undefined,
          );
        } catch (error) {
          rejectShared(error);
          throw error;
        } finally {
          if (strictWorkEntryIdentitiesInFlight.get(inFlightKey) === shared) {
            strictWorkEntryIdentitiesInFlight.delete(inFlightKey);
          }
        }
      },
    );
  } catch (error) {
    if (canonicalFilePath !== null) {
      deleteStrictWorkEntryCacheKey(canonicalFilePath);
    }
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return { status: 'missing_file' };
    }
    throw error;
  }
}

/**
 * Strict, confined regular-file read that distinguishes a validated on-disk
 * registry under `getDataDir()` (including an empty `{ version: 1, entries: [] }`
 * written when the final Work Entry is removed) from a missing file (`null`) or
 * a symlink/unconfined/unreadable/corrupt file (throws).
 *
 * Streams the open file handle in 64 KiB chunks through
 * {@link WorkEntriesRegistryScanner} (discarding embedded chat summaries in
 * bounded memory and yielding periodically to the event loop) and caches the
 * compact `{ id, createdAt }` projection under a bounded LRU byte budget keyed
 * by opened-handle stat identity while still verifying path confinement on
 * every call. Errors are never cached.
 */
export async function readExistingWorkEntriesFileStrict(
  workspaceId: string,
): Promise<StrictWorkEntryIdentityIndex | null> {
  const dataDir = getDataDir();
  const relPath = workEntriesPathInDataDir(dataDir, workspaceId);
  let canonicalFilePath: string | null = null;
  try {
    const canonicalRoot = await realpath(dataDir);
    canonicalFilePath = join(canonicalRoot, relPath);
    const cacheKey = canonicalFilePath;
    return await withContainedFile(
      canonicalRoot,
      canonicalFilePath,
      async (fh) => {
        const stats = await fh.stat({ bigint: true });
        const statKey = statIdentityKey(stats);
        const cached = strictWorkEntryIdentitiesCache.get(cacheKey);
        if (cached?.statKey === statKey) {
          strictWorkEntryIdentitiesCache.delete(cacheKey);
          strictWorkEntryIdentitiesCache.set(cacheKey, cached);
          return cached.value;
        }
        const inFlightKey = `${cacheKey}\0${statKey}`;
        const existingInFlight =
          strictWorkEntryIdentitiesInFlight.get(inFlightKey);
        if (existingInFlight) {
          const sharedIndex = await existingInFlight;
          if (sharedIndex !== null) {
            return sharedIndex;
          }
        }
        const load = (async (): Promise<StrictWorkEntryIdentityIndex> => {
          const scanner = new WorkEntriesRegistryScanner('', {
            collectEntries: true,
          });
          await feedWorkEntriesScannerFromHandle(fh, scanner);
          const projected = scanner.finishIdentities();
          if (projected === null) {
            throw new Error(INVALID_WORK_ENTRIES_REGISTRY);
          }
          return await cacheStrictWorkEntryIdentityIndex(
            fh,
            cacheKey,
            statKey,
            projected,
          );
        })();
        strictWorkEntryIdentitiesInFlight.set(inFlightKey, load);
        try {
          return await load;
        } finally {
          if (strictWorkEntryIdentitiesInFlight.get(inFlightKey) === load) {
            strictWorkEntryIdentitiesInFlight.delete(inFlightKey);
          }
        }
      },
    );
  } catch (error) {
    if (canonicalFilePath !== null) {
      deleteStrictWorkEntryCacheKey(canonicalFilePath);
    }
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

/*
 * The sidebar reads every cowork project's registry on each snapshot, and a
 * registry can be megabytes. These caches keep only the small projections,
 * keyed by the file's identity, and concurrent misses share one parse. They
 * record no work counters: they read no project config. A failure is never
 * cached; the lenient default is applied below, outside the cache.
 */
const workEntryCounts = createStatIdentityFileCache<number>({
  parse: (raw) => parseWorkEntryCount(raw),
  joinInFlight: true,
});
const workEntrySidebarSummaries =
  createStatIdentityFileCache<WorkEntrySidebarSummary>({
    parse: (raw) => parseWorkEntrySidebarSummary(raw),
    joinInFlight: true,
  });

/** Lenient count read: any read/validation failure yields zero entries. */
export async function readWorkEntryCount(workspaceId: string): Promise<number> {
  const filePath = getWorkspaceWorkEntriesFilePath(workspaceId);
  try {
    const read = await workEntryCounts.read(filePath);
    return read.state === 'present' ? read.value : 0;
  } catch {
    return 0;
  }
}

/** Lenient sidebar projection: any read/validation failure yields no activity. */
export async function readWorkEntrySidebarSummary(
  workspaceId: string,
): Promise<WorkEntrySidebarSummary> {
  const filePath = getWorkspaceWorkEntriesFilePath(workspaceId);
  try {
    const read = await workEntrySidebarSummaries.read(filePath);
    return read.state === 'present' ? read.value : { count: 0 };
  } catch {
    return { count: 0 };
  }
}

export function __resetWorkEntryFileCachesForTests(): void {
  strictWorkEntryIdentitiesCache.clear();
  strictWorkEntryIdentitiesCacheBytes = 0;
  workEntryCounts.clear();
  workEntrySidebarSummaries.clear();
}

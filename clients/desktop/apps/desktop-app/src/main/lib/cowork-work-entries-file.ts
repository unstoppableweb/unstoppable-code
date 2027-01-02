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
import * as registryCodec from '@canopy/core-runtime/node/work-entries/codec';
import type { BigIntStats } from 'node:fs';
import { readFile, realpath, type FileHandle } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type { CoworkWorkEntriesFile } from '@canopy/desktop-shared/types';
import { getDataDir, getWorkspaceWorkEntriesFilePath } from './paths';
import { createStatIdentityFileCache } from './stat-identity-file-cache';
import { isRecord, isErrnoException } from './type-guards';

export const EMPTY_WORK_ENTRIES_FILE: CoworkWorkEntriesFile = {
  version: 1,
  entries: [],
};

export function isWorkEntryData(
  value: unknown,
): value is registryCodec.WorkEntryRegistryRawRow {
  return registryCodec.isWorkEntryData(value);
}

export function parseWorkEntriesFile(raw: string): CoworkWorkEntriesFile {
  return registryCodec.parseWorkEntriesFile(raw);
}

function parseWorkEntryRegistry(
  raw: string,
): registryCodec.WorkEntryRegistryRawFile {
  return registryCodec.parseWorkEntryRegistry(raw);
}

export interface WorkEntrySidebarSummary {
  count: number;
  pinnedCount: number;
  lastActivityAt?: string;
}

export function parseWorkEntrySidebarSummary(
  raw: string,
): WorkEntrySidebarSummary {
  const { entries } = parseWorkEntryRegistry(raw);
  let pinnedCount = 0;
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
    if (entry.pinned === true) pinnedCount += 1;
    record(entry.createdAt);
    record(entry.lastTouchedAt);
    if (isRecord(entry.summary)) {
      record(entry.summary.lastMessageAt);
    }
  }

  return {
    count: entries.length,
    pinnedCount,
    ...(latestActivityMs === undefined
      ? {}
      : { lastActivityAt: new Date(latestActivityMs).toISOString() }),
  };
}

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
  readonly byId: WorkEntryIdentityProjection['byId'];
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

function statIdentityKey(stats: BigIntStats): string {
  return `${String(stats.dev)}:${String(stats.ino)}:${String(stats.size)}:${String(stats.mtimeNs)}:${String(stats.ctimeNs)}`;
}

const INVALID_WORK_ENTRIES_REGISTRY = 'Invalid work entries registry';

function workEntryIdentityLookup(
  createdAt: string | null | undefined,
): StrictWorkEntryIdentityLookup {
  if (createdAt === null) throw new Error(INVALID_WORK_ENTRIES_REGISTRY);
  return createdAt !== undefined
    ? { status: 'present', createdAt }
    : { status: 'absent' };
}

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

export async function readExistingWorkEntryIdentityStrict(
  workspaceId: string,
  entryId: string,
): Promise<StrictWorkEntryIdentityLookup> {
  const dataDir = getDataDir();
  const relPath = workEntriesPathInDataDir(dataDir, workspaceId);
  let createdAt: string | null | undefined;
  let canonicalFilePath: string | null = null;
  try {
    const canonicalRoot = await realpath(dataDir);
    canonicalFilePath = join(canonicalRoot, relPath);
    const cacheKey = canonicalFilePath;
    createdAt = await withContainedFile(
      canonicalRoot,
      canonicalFilePath,
      async (fh) => {
        const stats = await fh.stat({ bigint: true });
        const statKey = statIdentityKey(stats);
        const cached = strictWorkEntryIdentitiesCache.get(cacheKey);
        if (cached?.statKey === statKey) {
          strictWorkEntryIdentitiesCache.delete(cacheKey);
          strictWorkEntryIdentitiesCache.set(cacheKey, cached);
          return cached.value.byId.get(entryId);
        }
        const inFlightKey = `${cacheKey}\0${statKey}`;
        const existingInFlight =
          strictWorkEntryIdentitiesInFlight.get(inFlightKey);
        if (existingInFlight) {
          const sharedIndex = await existingInFlight;
          if (sharedIndex !== null) {
            return sharedIndex.byId.get(entryId);
          }
          const fallbackScanner = new WorkEntriesRegistryScanner(entryId, {
            captureCreatedAt: true,
          });
          await feedWorkEntriesScannerFromHandle(fh, fallbackScanner);
          const target = fallbackScanner.finishTargetIdentity();
          if (target.state === 'uncertain') {
            throw new Error(INVALID_WORK_ENTRIES_REGISTRY);
          }
          return target.state === 'present' ? target.createdAt : undefined;
        }
        const scanner = new WorkEntriesRegistryScanner(entryId, {
          collectEntries: true,
          maxCollectedBytes: MAX_CACHED_WORK_ENTRIES_ENTRY_BYTES,
        });
        const shared =
          (async (): Promise<StrictWorkEntryIdentityIndex | null> => {
            await feedWorkEntriesScannerFromHandle(fh, scanner);
            if (scanner.finish().state === 'uncertain') {
              throw new Error(INVALID_WORK_ENTRIES_REGISTRY);
            }
            const projected = scanner.cacheableIdentities();
            return projected === null
              ? null
              : cacheStrictWorkEntryIdentityIndex(
                  fh,
                  cacheKey,
                  statKey,
                  projected,
                );
          })();
        strictWorkEntryIdentitiesInFlight.set(inFlightKey, shared);
        try {
          const index = await shared;
          if (index !== null) return index.byId.get(entryId);
          const target = scanner.finishTargetIdentity();
          if (target.state === 'uncertain') return null;
          return target.state === 'present' ? target.createdAt : undefined;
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
  return workEntryIdentityLookup(createdAt);
}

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

const workEntrySidebarSummaries =
  createStatIdentityFileCache<WorkEntrySidebarSummary>({
    parse: (raw) => parseWorkEntrySidebarSummary(raw),
    joinInFlight: true,
  });

export async function readWorkEntrySidebarSummary(
  workspaceId: string,
): Promise<WorkEntrySidebarSummary> {
  const filePath = getWorkspaceWorkEntriesFilePath(workspaceId);
  try {
    const read = await workEntrySidebarSummaries.read(filePath);
    return read.state === 'present' ? read.value : { count: 0, pinnedCount: 0 };
  } catch {
    return { count: 0, pinnedCount: 0 };
  }
}

export function __resetWorkEntryFileCachesForTests(): void {
  strictWorkEntryIdentitiesCache.clear();
  strictWorkEntryIdentitiesCacheBytes = 0;
  workEntrySidebarSummaries.clear();
}

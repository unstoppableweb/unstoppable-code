import type { TranscriptTurnFile } from '@canopy/agent-transcript/transcript-storage';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { reconcileTurnFileRecords } from '@canopy/protocol/turn-files';
import type {
  FileTreeRoot,
  ShowFilesWorkspaceTarget,
} from '@canopy/desktop-shared/types';
import {
  locateTurnFile,
  type TurnFileLocation,
} from '@canopy/desktop-shared/lib/turn-files';

const ROOTS_CACHE_MS = 10_000;
const CHECK_CONCURRENCY = 8;
const rootsCache = new Map<
  string,
  { expiresAt: number; roots: Promise<readonly FileTreeRoot[]> }
>();

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async (): Promise<void> => {
      while (next < items.length) {
        const index = next;
        next += 1;
        const item = items[index];
        if (item !== undefined) results[index] = await task(item);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

function pruneExpired(
  cache: Map<string, { expiresAt: number }>,
  now: number,
): void {
  cache.forEach((entry, key) => {
    if (entry.expiresAt <= now) cache.delete(key);
  });
}

function rootsFor(
  target: ShowFilesWorkspaceTarget,
): Promise<readonly FileTreeRoot[]> {
  if (isPairedComputerId(target.projectId)) return Promise.resolve([]);
  const key = `${target.projectId}/${target.worktreeId}`;
  const now = Date.now();
  const cached = rootsCache.get(key);
  if (cached && cached.expiresAt > now) return cached.roots;
  const roots = window.api
    .getFileTreeRoots({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
    })
    .then((response) => response.roots);
  pruneExpired(rootsCache, now);
  const entry = { expiresAt: now + ROOTS_CACHE_MS, roots };
  rootsCache.set(key, entry);
  roots.catch(() => {
    if (rootsCache.get(key) === entry) rootsCache.delete(key);
  });
  return roots;
}

const existenceCache = new Map<
  string,
  { expiresAt: number; exists: Promise<boolean> }
>();

function existsAsFile(
  target: ShowFilesWorkspaceTarget,
  absolutePath: string,
): Promise<boolean> {
  if (isPairedComputerId(target.projectId)) return Promise.resolve(false);
  const key = `${target.projectId}/${target.worktreeId}|${absolutePath}`;
  const now = Date.now();
  const cached = existenceCache.get(key);
  if (cached && cached.expiresAt > now) return cached.exists;
  const filename = absolutePath.slice(absolutePath.lastIndexOf('/') + 1);
  const exists = window.api
    .resolveFileReference({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      baseFilePath: absolutePath,
      href: encodeURIComponent(filename),
    })
    .then((resolved) => resolved?.kind === 'file');
  pruneExpired(existenceCache, now);
  const entry = { expiresAt: now + ROOTS_CACHE_MS, exists };
  existenceCache.set(key, entry);
  exists.catch(() => {
    if (existenceCache.get(key) === entry) existenceCache.delete(key);
  });
  return exists;
}

type Located =
  | {
      location: TurnFileLocation;
      file: TranscriptTurnFile;
      identity: string;
      sourceIdentities: string[];
      available: boolean;
      failed?: boolean;
    }
  | { location?: undefined; failed: boolean };

async function locateExistingTurnFile(
  target: ShowFilesWorkspaceTarget,
  file: TranscriptTurnFile,
): Promise<Located> {
  let roots: readonly FileTreeRoot[];
  try {
    roots = await rootsFor(target);
  } catch {
    return { failed: true };
  }
  const location = locateTurnFile(file.path, roots);
  if (!location) return { failed: false };
  const identity = (entry: TurnFileLocation): string => {
    const path = /^(?:[a-z]:\/|\/\/)/i.test(entry.absolutePath)
      ? entry.absolutePath.toLowerCase()
      : entry.absolutePath;
    return `${target.projectId}/${target.worktreeId}:${path}`;
  };
  const sourceIdentities = (file.movedFrom ?? []).flatMap((path) => {
    const source = locateTurnFile(path, roots);
    return source ? [identity(source)] : [];
  });
  let available = false;
  let failed = false;
  if (file.state === 'ready' && !file.removed) {
    try {
      available = await existsAsFile(target, location.absolutePath);
    } catch {
      failed = true;
    }
  }
  return {
    location,
    file,
    identity: identity(location),
    sourceIdentities,
    available,
    failed,
  };
}

export interface TurnFileLocationsResolution {
  located: TurnFileLocation[];
  failed: boolean;
}

export async function resolveTurnFileLocations(
  target: ShowFilesWorkspaceTarget,
  files: readonly TranscriptTurnFile[],
  options: { fresh?: boolean } = {},
): Promise<TurnFileLocationsResolution> {
  if (
    options.fresh ||
    files.some((file) => file.removed || file.movedFrom?.length)
  ) {
    for (const file of files) {
      const scope = file.target ?? target;
      const prefix = `${scope.projectId}/${scope.worktreeId}`;
      if (options.fresh) rootsCache.delete(prefix);
      existenceCache.forEach((_entry, key) => {
        if (key.startsWith(`${prefix}|`)) existenceCache.delete(key);
      });
    }
  }
  const results = await mapWithConcurrency(files, CHECK_CONCURRENCY, (file) =>
    locateExistingTurnFile(file.target ?? target, file),
  );
  const located = reconcileTurnFileRecords(
    results.flatMap((result) => (result.location ? [result] : [])),
  );
  return {
    located: located
      .filter((entry) => entry.file.state === 'ready' && entry.available)
      .map(({ location, file }) => ({
        ...location,
        ...(file.target ? { target: file.target } : {}),
        ...(file.change ? { change: file.change } : {}),
        ...(file.saved ? { saved: true } : {}),
      })),
    failed: results.some((result) => result.failed === true),
  };
}

import { isWorktreeReadAvailable } from '../lib/worktree-read-availability';
import { rethrowGitReadOutage } from '../lib/git-error-classification';
import {
  getWorktreeDiffStatsOnly,
  statsReaderId,
  type WorktreeRepoDiffStatsReader,
} from '../lib/worktree-service';

export interface CachedWorktreeDiffStats {
  insertions: number;
  deletions: number;
  refreshedAt: number;
  generation: number;
}

interface RefreshFlight {
  generation: number;
  promise: Promise<CachedWorktreeDiffStats | undefined>;
}

let refreshRevision = 0;
const entries = new Map<
  string,
  CachedWorktreeDiffStats & { revision: number }
>();
const generations = new Map<string, number>();
const flights = new Map<string, RefreshFlight>();
const MIN_REFRESH_INTERVAL_MS = 5_000;

function key(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}\0${worktreeId}`;
}

function nextGeneration(cacheKey: string): number {
  const generation = (generations.get(cacheKey) ?? 0) + 1;
  generations.set(cacheKey, generation);
  return generation;
}

export function getCachedWorktreeDiffStats(
  workspaceId: string,
  worktreeId: string,
): CachedWorktreeDiffStats | undefined {
  return entries.get(key(workspaceId, worktreeId));
}

export function invalidateWorktreeDiffStats(
  workspaceId: string,
  worktreeId: string,
): number {
  return nextGeneration(key(workspaceId, worktreeId));
}

type CommitSample = (stats: {
  insertions: number;
  deletions: number;
}) => CachedWorktreeDiffStats | undefined;

function beginSample(
  cacheKey: string,
  generation = generations.get(cacheKey) ?? 0,
): CommitSample {
  generations.set(cacheKey, generation);
  const revision = ++refreshRevision;
  return ({ insertions, deletions }) => {
    if (
      generations.get(cacheKey) !== generation ||
      (entries.get(cacheKey)?.revision ?? 0) > revision
    )
      return undefined;
    const sample = {
      insertions,
      deletions,
      refreshedAt: Date.now(),
      generation,
      revision,
    };
    entries.set(cacheKey, sample);
    return sample;
  };
}

export function beginWorktreeDiffStatsPrime(
  workspaceId: string,
  worktreeId: string,
): CommitSample {
  return beginSample(key(workspaceId, worktreeId));
}

export function removeCachedWorktreeDiffStats(
  workspaceId: string,
  worktreeId: string,
): void {
  const cacheKey = key(workspaceId, worktreeId);
  nextGeneration(cacheKey);
  entries.delete(cacheKey);
}

export function removeCachedWorkspaceDiffStats(workspaceId: string): void {
  const prefix = `${workspaceId}\0`;
  generations.forEach((_, cacheKey): void => {
    if (cacheKey.startsWith(prefix)) {
      nextGeneration(cacheKey);
      entries.delete(cacheKey);
    }
  });
}

export function refreshWorktreeDiffStats(
  workspaceId: string,
  worktreeId: string,
  readDiffStats?: WorktreeRepoDiffStatsReader,
): Promise<CachedWorktreeDiffStats | undefined> {
  const cacheKey = key(workspaceId, worktreeId);
  const generation = generations.get(cacheKey) ?? 0;
  const flightKey = `${cacheKey}\0${statsReaderId(readDiffStats)}`;
  const flight = flights.get(flightKey);
  if (flight?.generation === generation) {
    return flight.promise;
  }
  const cached = entries.get(cacheKey);
  if (
    cached?.generation === generation &&
    Date.now() - cached.refreshedAt < MIN_REFRESH_INTERVAL_MS
  ) {
    return Promise.resolve(cached);
  }

  const commit = beginSample(cacheKey, generation);
  const promise = getWorktreeDiffStatsOnly(
    workspaceId,
    worktreeId,
    readDiffStats,
  )
    .then(async (stats) => {
      const available = await isWorktreeReadAvailable(workspaceId, worktreeId);
      const refreshed = available && commit(stats);
      return refreshed || entries.get(cacheKey);
    })
    .catch((error: unknown): CachedWorktreeDiffStats | undefined => {
      rethrowGitReadOutage(error);
      return entries.get(cacheKey);
    })
    .finally((): void => {
      if (flights.get(flightKey)?.promise === promise) {
        flights.delete(flightKey);
      }
    });
  flights.set(flightKey, { generation, promise });
  return promise;
}

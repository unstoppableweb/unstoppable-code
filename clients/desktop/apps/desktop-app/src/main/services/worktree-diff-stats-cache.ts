import { isWorktreeReadAvailable } from '../lib/worktree-read-availability';
import { rethrowGitReadOutage } from '../lib/git-error-classification';
import { remoteControlSnapshotWorkBudget } from '../remote-projection/worktree-work-budget';
import {
  getWorktreeDiffStatsOnly,
  statsReaderId,
  type WorktreeRepoDiffStatsReader,
} from '../lib/worktree-service';
import { readAllSidebarItems } from '../lib/sidebar-items';
import { mapWithConcurrency } from '../lib/concurrency';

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

interface DeferredSweep {
  timer: ReturnType<typeof setTimeout>;
  promise: Promise<void>;
  resolve: () => void;
}

interface SweepState {
  active: boolean;
  inFlight: Promise<void> | null;
  lastStartedAt: number | null;
  requestedAgain: boolean;
  deferred: DeferredSweep | null;
}

let refreshRevision = 0;
const entries = new Map<
  string,
  CachedWorktreeDiffStats & { revision: number }
>();
const generations = new Map<string, number>();
const flights = new Map<string, RefreshFlight>();
const lastRefreshAttemptAt = new Map<string, number>();
const REFRESH_CONCURRENCY = 4;
const MIN_REFRESH_INTERVAL_MS = 5_000;
const SWEEP_MIN_INTERVAL_MS = 30_000;
const ALL_WORKTREES_SWEEP_KEY = 'all';
const sweepStates = new Map<string, SweepState>();
let warmingEpoch = 0;

function key(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}\0${worktreeId}`;
}

function nextGeneration(cacheKey: string): number {
  const generation = (generations.get(cacheKey) ?? 0) + 1;
  generations.set(cacheKey, generation);
  return generation;
}

function getSweepState(sweepKey: string): SweepState {
  const existing = sweepStates.get(sweepKey);
  if (existing) return existing;
  const state: SweepState = {
    active: true,
    inFlight: null,
    lastStartedAt: null,
    requestedAgain: false,
    deferred: null,
  };
  sweepStates.set(sweepKey, state);
  return state;
}

function scheduleSweep(
  state: SweepState,
  refresh: () => Promise<void>,
): Promise<void> {
  if (state.deferred) return state.deferred.promise;
  const delay = Math.max(
    0,
    (state.lastStartedAt ?? Date.now()) + SWEEP_MIN_INTERVAL_MS - Date.now(),
  );
  let resolveDeferred!: () => void;
  let rejectDeferred!: (reason: unknown) => void;
  const promise = new Promise<void>((resolve, reject) => {
    resolveDeferred = resolve;
    rejectDeferred = reject;
  });
  const timer = setTimeout(() => {
    if (!state.active) {
      resolveDeferred();
      return;
    }
    state.deferred = null;
    startSweep(state, refresh).then(resolveDeferred, rejectDeferred);
  }, delay);
  timer.unref?.();
  state.deferred = {
    timer,
    promise,
    resolve: resolveDeferred,
  };
  return promise;
}

function startSweep(
  state: SweepState,
  refresh: () => Promise<void>,
): Promise<void> {
  state.lastStartedAt = Date.now();
  state.requestedAgain = false;
  const promise = Promise.resolve().then(refresh);
  state.inFlight = promise;
  const settle = (): void => {
    if (!state.active || state.inFlight !== promise) return;
    state.inFlight = null;
    if (state.requestedAgain) {
      state.requestedAgain = false;
      void scheduleSweep(state, refresh);
    }
  };
  void promise.then(settle, settle);
  return promise;
}

function requestSweep(
  sweepKey: string,
  refresh: () => Promise<void>,
): Promise<void> {
  const state = getSweepState(sweepKey);
  if (state.inFlight) {
    state.requestedAgain = true;
    return state.inFlight;
  }
  if (state.deferred) return state.deferred.promise;
  if (
    state.lastStartedAt !== null &&
    Date.now() - state.lastStartedAt < SWEEP_MIN_INTERVAL_MS
  ) {
    return scheduleSweep(state, refresh);
  }
  return startSweep(state, refresh);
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

// Full batches and diff-only refreshes share one start order. Only a
// successful write supersedes an older read in the same generation.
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
  lastRefreshAttemptAt.delete(cacheKey);
}

export function removeCachedWorkspaceDiffStats(workspaceId: string): void {
  const prefix = `${workspaceId}\0`;
  // Both writers register their generation before reading, even on a cold miss.
  generations.forEach((_, cacheKey): void => {
    if (cacheKey.startsWith(prefix)) {
      nextGeneration(cacheKey);
      entries.delete(cacheKey);
      lastRefreshAttemptAt.delete(cacheKey);
    }
  });
}

/**
 * Only join pending work from the same reader. A completed sample is
 * reusable even if a different reader supplied it.
 */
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
  // A routed failure must not throttle a direct background refresh.
  if (!readDiffStats) lastRefreshAttemptAt.set(cacheKey, Date.now());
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

/** Defer optional work without reviving removed or cancelled cache generations. */
export function warmWorktreeDiffStats(
  workspaceId: string,
  worktreeId: string,
): Promise<CachedWorktreeDiffStats | undefined> {
  return warmRegisteredWorktreeDiffStats(
    workspaceId,
    worktreeId,
    registerWarmTarget(workspaceId, worktreeId, warmingEpoch),
  );
}

interface WarmTarget {
  workspaceId: string;
  worktreeId: string;
  generation: number;
  epoch: number;
}

function registerWarmTarget(
  workspaceId: string,
  worktreeId: string,
  epoch: number,
): WarmTarget {
  const cacheKey = key(workspaceId, worktreeId);
  const generation = generations.get(cacheKey) ?? 0;
  // Register cold queued keys so workspace removal can invalidate them too.
  generations.set(cacheKey, generation);
  return { workspaceId, worktreeId, generation, epoch };
}

function registerWarmSweep(
  targets: Array<{ workspaceId: string; worktreeId: string }>,
): WarmTarget[] {
  const epoch = warmingEpoch;
  return targets.map(({ workspaceId, worktreeId }) =>
    registerWarmTarget(workspaceId, worktreeId, epoch),
  );
}

function warmRegisteredWorktreeDiffStats(
  workspaceId: string,
  worktreeId: string,
  { generation, epoch }: WarmTarget,
): Promise<CachedWorktreeDiffStats | undefined> {
  const cacheKey = key(workspaceId, worktreeId);
  return remoteControlSnapshotWorkBudget.warm(() =>
    epoch === warmingEpoch && generations.get(cacheKey) === generation
      ? refreshWorktreeDiffStats(workspaceId, worktreeId)
      : Promise.resolve(undefined),
  );
}

export async function refreshAllWorktreeDiffStats(): Promise<void> {
  const sidebar = await readAllSidebarItems().catch(() => null);
  if (!sidebar) return;
  const worktrees: Array<{ workspaceId: string; worktreeId: string }> = [];
  for (const item of sidebar.items) {
    if (item.type !== 'single-repo' && item.type !== 'multi-repo') continue;
    for (const worktree of item.worktrees) {
      worktrees.push({ workspaceId: item.id, worktreeId: worktree.uuid });
    }
  }
  await mapWithConcurrency(
    registerWarmSweep(worktrees),
    REFRESH_CONCURRENCY,
    (worktree): Promise<CachedWorktreeDiffStats | undefined> =>
      warmRegisteredWorktreeDiffStats(
        worktree.workspaceId,
        worktree.worktreeId,
        worktree,
      ),
  );
}

export function requestAllWorktreeDiffStatsRefresh(): Promise<void> {
  return requestSweep(ALL_WORKTREES_SWEEP_KEY, refreshAllWorktreeDiffStats);
}

export async function refreshMissingWorktreeDiffStats(): Promise<void> {
  const sidebar = await readAllSidebarItems().catch(() => null);
  if (!sidebar) return;
  const now = Date.now();
  const missing: Array<{ workspaceId: string; worktreeId: string }> = [];
  for (const item of sidebar.items) {
    if (item.type !== 'single-repo' && item.type !== 'multi-repo') continue;
    for (const worktree of item.worktrees) {
      const cacheKey = key(item.id, worktree.uuid);
      const attemptedAt = lastRefreshAttemptAt.get(cacheKey);
      if (
        !entries.has(cacheKey) &&
        (attemptedAt === undefined ||
          now - attemptedAt >= SWEEP_MIN_INTERVAL_MS)
      ) {
        missing.push({ workspaceId: item.id, worktreeId: worktree.uuid });
      }
    }
  }
  await mapWithConcurrency(
    registerWarmSweep(missing),
    REFRESH_CONCURRENCY,
    (worktree): Promise<CachedWorktreeDiffStats | undefined> =>
      warmRegisteredWorktreeDiffStats(
        worktree.workspaceId,
        worktree.worktreeId,
        worktree,
      ),
  );
}

export async function refreshWorkspaceWorktreeDiffStats(
  workspaceId: string,
): Promise<void> {
  const sidebar = await readAllSidebarItems().catch(() => null);
  if (!sidebar) return;
  for (const item of sidebar.items) {
    if (
      item.id !== workspaceId ||
      (item.type !== 'single-repo' && item.type !== 'multi-repo')
    ) {
      continue;
    }
    await mapWithConcurrency(
      registerWarmSweep(
        item.worktrees.map((worktree) => ({
          workspaceId,
          worktreeId: worktree.uuid,
        })),
      ),
      REFRESH_CONCURRENCY,
      (worktree): Promise<CachedWorktreeDiffStats | undefined> =>
        warmRegisteredWorktreeDiffStats(
          worktree.workspaceId,
          worktree.worktreeId,
          worktree,
        ),
    );
    return;
  }
}

export function requestWorkspaceWorktreeDiffStatsRefresh(
  workspaceId: string,
): Promise<void> {
  return requestSweep(`workspace\0${workspaceId}`, () =>
    refreshWorkspaceWorktreeDiffStats(workspaceId),
  );
}

export function cancelPendingWorktreeDiffStatsRefreshes(): void {
  warmingEpoch += 1;
  sweepStates.forEach((state): void => {
    state.active = false;
    state.requestedAgain = false;
    if (state.deferred) {
      clearTimeout(state.deferred.timer);
      state.deferred.resolve();
      state.deferred = null;
    }
  });
  sweepStates.clear();
}

export function resetWorktreeDiffStatsCacheForTests(): void {
  cancelPendingWorktreeDiffStatsRefreshes();
  entries.clear();
  generations.clear();
  flights.clear();
  lastRefreshAttemptAt.clear();
}

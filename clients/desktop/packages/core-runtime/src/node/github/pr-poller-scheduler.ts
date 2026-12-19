/*
 * CAN-9912 ghpoller S3c-1: the portable scheduler engine of the GitHub PR
 * poller, ported verbatim from apps/desktop-app/src/main/lib/github-poller.ts
 * (constants, tracked state, immediate queue, cadence, sweep coalescing,
 * foreground+focus cap, rate-limit pause, local-only gate, tick). The host
 * reads and the sweep arrive through injected ports, so this file imports
 * nothing from Electron and no protocol poller schema. Inert until S4: no
 * daemon module composes it yet. S3c-2 adds the tracking API (sidebar sync,
 * workspace reconcile, removal, skip-if-fresh) over the same ports.
 */
import type { PrStatusData } from './pr-tracking-model';

export const STALE_THRESHOLD = 30_000;
export const IMMEDIATE_TICK_DELAY = 1_000;
export const ACTIVE_CI_SWEEP_INTERVAL = 60_000;
export const KNOWN_PR_SWEEP_INTERVAL = 120_000;
export const SLOW_SWEEP_INTERVAL = 300_000;
export const MIN_SWEEP_SPACING = 30_000;
/** Worktrees due this soon join a sweep, so one document covers them. */
export const SWEEP_COALESCE_WINDOW = 30_000;
export const RATE_LIMIT_FALLBACK_BACKOFF = 60_000;
/** Longer timer delays fire at once; a capped timer re-arms on its tick. */
const MAX_TIMER_DELAY = 2_147_483_647;

/** The subset of the PR status a worktree row carries that cadence reads. */
export type PrPollerPrStatus = Pick<
  PrStatusData,
  'state' | 'checkStatus' | 'checkDetails'
>;

/** Structurally the desktop `WorktreePrStatus`, narrowed to what cadence reads. */
export interface PrPollerWorktreeStatus {
  repos: readonly { status: PrPollerPrStatus | null }[];
  lastCheckedAt: string;
}

export interface TrackedPrWorktree {
  storageKey?: string;
  projectId: string;
  worktreeId: string;
  lastCheckedAt: number;
  steadyDueAt: number;
  steadyHydrationGeneration: number;
  steadyHydrationPending: boolean;
  lastStatus: PrPollerWorktreeStatus | null;
  lastPersistedStatus: PrPollerWorktreeStatus | null | undefined;
  createdAt?: string;
}

/** The durable refresh ledger fields the tracking API reads. */
export interface PrPollerLedgerEntry {
  lastSuccessAt?: string;
  nextDueAt?: string;
  retryAfterAt?: string;
}

/** Structurally a desktop `WorktreeData` row, narrowed to what tracking reads. */
export interface PrPollerWorktreeRow {
  uuid: string;
  createdAt?: string;
  storageKey?: string;
  lastKnownPrStatus?: PrPollerWorktreeStatus | null;
}

/** Structurally a desktop `SidebarItem`, narrowed to what tracking reads. */
export type PrPollerSidebarItem =
  | { type: 'cowork'; id: string }
  | {
      type: 'single-repo' | 'multi-repo';
      id: string;
      worktrees: readonly PrPollerWorktreeRow[];
    };

export interface TrackedWorkspaceReconciliationResult {
  addedWorktreeIds: string[];
  removedWorktreeIds: string[];
}

/** A rate-limit failure; `retryAt` is when GitHub allows the next request. */
export interface PrPollerRateLimit {
  retryAt?: number;
}

/** A host timer handle: a Node `Timeout` or a browser timer id. */
export type PrPollerTimer = object | number;

export interface PrPollerSchedulerPorts {
  /**
   * One immediate refresh (desktop `checkWorktree`); failures are ignored.
   * Like the desktop read path, it rechecks removal before it reads.
   */
  refreshOne(entry: TrackedPrWorktree): Promise<void>;
  /**
   * One coalesced sweep; it calls `pauseSweep` on a rate limit and, like the
   * desktop read path, rechecks removal before each read.
   */
  sweep(entries: TrackedPrWorktree[]): Promise<void>;
  now(): number;
  setTimer(callback: () => Promise<void>, delayMs: number): PrPollerTimer;
  clearTimer(timer: PrPollerTimer): void;
  /** The app window is focused (desktop `isWindowFocused`). */
  isForegroundFocused(): boolean;
  /** False in a local-only build: no background sweep. */
  automaticPollAllowed(): boolean;
  isRemovalPending(projectId: string, worktreeId: string): boolean;
  /** Settles once a pending removal commits or rolls back. */
  whenRemovalSettled(projectId: string, worktreeId: string): Promise<void>;
  readRefreshLedgerEntry(
    projectId: string,
    worktreeId: string,
    createdAt?: string,
  ): Promise<PrPollerLedgerEntry | null>;
  /**
   * Like the desktop ledger client, it rechecks at commit time that no live
   * W5 row owns the worktree id or the legacy storage key before it deletes.
   */
  removeRefreshLedgerEntry(
    projectId: string,
    worktreeId: string,
    storageKey?: string,
  ): Promise<void>;
  /** The W5 row's `lastKnownPrStatus` (desktop `readWorkspaceWorktrees`). */
  readLastKnownPrStatus(
    projectId: string,
    worktreeId: string,
  ): Promise<PrPollerWorktreeStatus | null | undefined>;
  trackDetachedWork(start: () => PromiseLike<unknown>): void;
  /** A tracked key was dropped; the read path forgets its swept targets. */
  onTrackedKeyRemoved?(key: string): void;
}

export interface PrPollerScheduler {
  track(
    projectId: string,
    worktreeId: string,
    row?: Pick<TrackedPrWorktree, 'createdAt' | 'storageKey'>,
  ): TrackedPrWorktree | undefined;
  enqueueFastRefresh(
    projectId: string,
    worktreeId: string,
    skipIfFresh?: boolean,
  ): void;
  enqueueKnownPrFastRefresh(
    projectId: string,
    worktreeId: string,
  ): Promise<boolean>;
  requestRefresh(projectId: string, worktreeId: string, force?: boolean): void;
  syncTrackedWorktrees(
    items: readonly PrPollerSidebarItem[],
    preserveWorkspaceIds?: ReadonlySet<string>,
  ): void;
  reconcileTrackedWorkspaceWorktrees(
    workspaceId: string,
    worktrees: readonly PrPollerWorktreeRow[],
  ): TrackedWorkspaceReconciliationResult;
  /** Read-only inventory for the PR tracking owner's lazy snapshot index. */
  getTrackedPrSnapshotLocations(): readonly {
    projectId: string;
    worktreeId: string;
  }[];
  stopTracking(projectId: string, worktreeId: string): void;
  pauseSweep(error: PrPollerRateLimit): void;
  getForegroundWorktreeKey(): string | null;
  setForegroundWorktree(
    projectId: string | null,
    worktreeId: string | null,
  ): void;
  scheduleNext(): void;
  stop(): void;
}

export function worktreeKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

function removeFromQueue(queue: string[], key: string): void {
  let idx = queue.indexOf(key);
  while (idx !== -1) {
    queue.splice(idx, 1);
    idx = queue.indexOf(key);
  }
}

function moveToFront(queue: string[], key: string): void {
  removeFromQueue(queue, key);
  queue.unshift(key);
}

export function hasKnownOpenPr(status: PrPollerWorktreeStatus | null): boolean {
  if (status === null) {
    return false;
  }

  return status.repos.some(
    (repo) =>
      repo.status !== null &&
      (repo.status.state === 'open' || repo.status.state === 'draft'),
  );
}

export function hasKnownPr(status: PrPollerWorktreeStatus | null): boolean {
  if (status === null) {
    return false;
  }

  return status.repos.some((repo) => repo.status !== null);
}

export function hasKnownOpenPrWithActiveCi(
  status: PrPollerWorktreeStatus | null,
): boolean {
  if (status === null) {
    return false;
  }

  return status.repos.some((repo) => {
    const pr = repo.status;
    if (pr === null || (pr.state !== 'open' && pr.state !== 'draft')) {
      return false;
    }

    // Inspect individual checks because a failing check takes precedence in
    // the aggregate status and can otherwise hide another check that is still
    // queued or running. The aggregate fallback preserves older snapshots
    // that may not carry complete check details.
    return (
      (Array.isArray(pr.checkDetails) &&
        pr.checkDetails.some((check) => check.status === 'pending')) ||
      pr.checkStatus === 'pending'
    );
  });
}

export function getStatusCheckedAt(
  status: PrPollerWorktreeStatus | null,
): number {
  if (status === null) {
    return 0;
  }

  const parsed = Date.parse(status.lastCheckedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function getSteadyRefreshInterval(
  status: PrPollerWorktreeStatus | null,
): number {
  if (hasKnownOpenPrWithActiveCi(status)) {
    return ACTIVE_CI_SWEEP_INTERVAL;
  }
  if (hasKnownOpenPr(status)) {
    return KNOWN_PR_SWEEP_INTERVAL;
  }
  return SLOW_SWEEP_INTERVAL;
}

export function hasPendingChecks(status: PrPollerPrStatus | null): boolean {
  return (
    status !== null &&
    (status.checkStatus === 'pending' ||
      (Array.isArray(status.checkDetails) &&
        status.checkDetails.some((check) => check.status === 'pending')))
  );
}

export function createPrPollerScheduler(
  ports: PrPollerSchedulerPorts,
): PrPollerScheduler {
  const tracked = new Map<string, TrackedPrWorktree>();
  const immediateQueue: string[] = [];
  let pollTimeout: PrPollerTimer | null = null;
  let running = true;
  let ticking = false;
  let lastPollAt = 0;
  let lastSweepAt = 0;
  let sweepPausedUntil = 0;
  let foregroundKey: string | null = null;

  function ensureTracked(
    projectId: string,
    worktreeId: string,
    row?: Pick<TrackedPrWorktree, 'createdAt' | 'storageKey'>,
  ): TrackedPrWorktree | undefined {
    const createdAt = row?.createdAt;
    if (ports.isRemovalPending(projectId, worktreeId)) return undefined;
    const key = worktreeKey(projectId, worktreeId);
    let entry = tracked.get(key);

    if (!entry) {
      if (!createdAt) return undefined;
      entry = {
        projectId,
        worktreeId,
        lastCheckedAt: 0,
        steadyDueAt: 0,
        steadyHydrationGeneration: 0,
        steadyHydrationPending: false,
        lastStatus: null,
        lastPersistedStatus: undefined,
        createdAt,
      };
      tracked.set(key, entry);
    }
    // The W5 row can be gone by the time the daemon retries cleanup.
    if (
      row?.storageKey ||
      (createdAt !== undefined && createdAt !== entry.createdAt)
    )
      entry.storageKey = row?.storageKey;
    entry.createdAt = createdAt ?? entry.createdAt;

    return entry;
  }

  function pauseSweep(error: PrPollerRateLimit): void {
    // A non-finite retry time would poison the pause; the broker never sends
    // one, so this only guards the port.
    const retryAt =
      error.retryAt !== undefined && Number.isFinite(error.retryAt)
        ? error.retryAt
        : ports.now() + RATE_LIMIT_FALLBACK_BACKOFF;
    sweepPausedUntil = Math.max(sweepPausedUntil, retryAt);
  }

  function getNextImmediateKey(): string | null {
    while (immediateQueue.length > 0) {
      const key = immediateQueue.shift();
      if (key && tracked.has(key)) {
        return key;
      }
    }
    return null;
  }

  function getImmediateDueAt(): number | null {
    return immediateQueue.some((key) => tracked.has(key))
      ? lastPollAt + IMMEDIATE_TICK_DELAY
      : null;
  }

  function getEntrySweepDueAt(
    key: string,
    entry: TrackedPrWorktree,
  ): number | null {
    if (entry.steadyHydrationPending) {
      return null;
    }
    if (key === foregroundKey && ports.isForegroundFocused()) {
      return Math.min(
        entry.steadyDueAt,
        entry.lastCheckedAt + ACTIVE_CI_SWEEP_INTERVAL,
      );
    }
    return entry.steadyDueAt;
  }

  function getSweepDueAt(): number | null {
    // A local-only build has no background sweep; immediate refreshes the user
    // requests still run.
    if (!ports.automaticPollAllowed()) return null;
    let earliest: number | null = null;
    for (const [key, entry] of Array.from(tracked.entries())) {
      const dueAt = getEntrySweepDueAt(key, entry);
      if (dueAt !== null && (earliest === null || dueAt < earliest)) {
        earliest = dueAt;
      }
    }
    if (earliest === null) {
      return null;
    }
    return Math.max(
      earliest,
      lastPollAt + IMMEDIATE_TICK_DELAY,
      lastSweepAt + MIN_SWEEP_SPACING,
      sweepPausedUntil,
    );
  }

  function getSweepEntries(now: number): TrackedPrWorktree[] {
    const due: Array<{ entry: TrackedPrWorktree; dueAt: number }> = [];
    for (const [key, entry] of Array.from(tracked.entries())) {
      const dueAt = getEntrySweepDueAt(key, entry);
      if (dueAt !== null && dueAt <= now + SWEEP_COALESCE_WINDOW) {
        due.push({ entry, dueAt });
      }
    }
    return due
      .sort((left, right) => left.dueAt - right.dueAt)
      .map(({ entry }) => entry);
  }

  function getNextDueAt(): number | null {
    const dueTimes = [getImmediateDueAt(), getSweepDueAt()].filter(
      (value): value is number => value !== null,
    );

    if (dueTimes.length === 0) {
      return null;
    }

    return Math.min(...dueTimes);
  }

  function scheduleNext(): void {
    if (!running || ticking) {
      return;
    }

    const nextDueAt = getNextDueAt();
    if (nextDueAt === null) {
      if (pollTimeout !== null) {
        ports.clearTimer(pollTimeout);
        pollTimeout = null;
      }
      return;
    }

    if (pollTimeout !== null) {
      ports.clearTimer(pollTimeout);
    }

    pollTimeout = ports.setTimer(
      () => {
        pollTimeout = null;
        return tick();
      },
      Math.min(Math.max(nextDueAt - ports.now(), 0), MAX_TIMER_DELAY),
    );
  }

  async function tick(): Promise<void> {
    if (!running || ticking) {
      return;
    }

    ticking = true;

    try {
      const now = ports.now();

      const immediateDueAt = getImmediateDueAt();
      if (immediateDueAt !== null && immediateDueAt <= now) {
        const key = getNextImmediateKey();
        const entry = key ? tracked.get(key) : undefined;
        if (entry) {
          lastPollAt = ports.now();
          try {
            await ports.refreshOne(entry);
          } catch {
            // Silently ignore polling errors
          }
          return;
        }
      }

      const sweepDueAt = getSweepDueAt();
      if (sweepDueAt !== null && sweepDueAt <= now) {
        const entries = getSweepEntries(now);
        if (entries.length > 0) {
          lastPollAt = ports.now();
          // Desktop `runSweep` stamps this before its first await.
          lastSweepAt = ports.now();
          try {
            await ports.sweep(entries);
          } catch {
            // As desktop: a failed sweep waits for the next schedule.
          }
        }
      }
    } finally {
      ticking = false;
      scheduleNext();
    }
  }

  function enqueueFastRefresh(
    projectId: string,
    worktreeId: string,
    skipIfFresh = false,
  ): void {
    const entry = ensureTracked(projectId, worktreeId);
    if (!entry) return;
    const key = worktreeKey(projectId, worktreeId);

    if (skipIfFresh) {
      if (
        entry.lastCheckedAt > 0 &&
        ports.now() - entry.lastCheckedAt <= STALE_THRESHOLD
      ) {
        return;
      }
      ports.trackDetachedWork(() =>
        ports
          .readRefreshLedgerEntry(projectId, worktreeId, entry.createdAt)
          .catch(() => null)
          .then((ledgerEntry) => {
            if (tracked.get(key) !== entry) {
              return;
            }
            const durableSuccessAt = Date.parse(
              ledgerEntry?.lastSuccessAt ?? '',
            );
            const retryAfterAt = Date.parse(ledgerEntry?.retryAfterAt ?? '');
            const freshestSuccessAt = Math.max(
              entry.lastCheckedAt,
              Number.isFinite(durableSuccessAt) ? durableSuccessAt : 0,
            );
            if (
              ports.now() - freshestSuccessAt <= STALE_THRESHOLD ||
              (Number.isFinite(retryAfterAt) && retryAfterAt > ports.now())
            ) {
              return;
            }
            moveToFront(immediateQueue, key);
            scheduleNext();
          }),
      );
      return;
    }

    moveToFront(immediateQueue, key);
    scheduleNext();
  }

  async function enqueueKnownPrFastRefresh(
    projectId: string,
    worktreeId: string,
  ): Promise<boolean> {
    const key = worktreeKey(projectId, worktreeId);
    const trackedEntry = tracked.get(key);
    let status = trackedEntry?.lastStatus ?? null;

    if (!hasKnownPr(status)) {
      status =
        (await ports
          .readLastKnownPrStatus(projectId, worktreeId)
          .catch(() => undefined)) ?? null;
    }

    if (!hasKnownPr(status)) {
      return false;
    }

    const entry = ensureTracked(projectId, worktreeId);
    if (!entry) return false;
    entry.lastStatus = status;
    entry.lastPersistedStatus = status;
    entry.lastCheckedAt = getStatusCheckedAt(status);
    enqueueFastRefresh(projectId, worktreeId);
    return true;
  }

  function requestRefresh(
    projectId: string,
    worktreeId: string,
    force = false,
  ): void {
    if (!ensureTracked(projectId, worktreeId)) return;

    if (force) {
      enqueueFastRefresh(projectId, worktreeId);
      return;
    }

    scheduleNext();
  }

  function syncTrackedWorktrees(
    items: readonly PrPollerSidebarItem[],
    preserveWorkspaceIds: ReadonlySet<string> = new Set(),
  ): void {
    const nextKeys = new Set<string>();

    for (const item of items) {
      if (item.type === 'cowork') {
        continue;
      }

      for (const worktree of item.worktrees) {
        const key = worktreeKey(item.id, worktree.uuid);
        const entry = ensureTracked(item.id, worktree.uuid, worktree);
        if (!entry) continue;
        nextKeys.add(key);
        entry.steadyHydrationGeneration += 1;
        const hydrationGeneration = entry.steadyHydrationGeneration;
        entry.steadyHydrationPending = true;
        entry.lastStatus = worktree.lastKnownPrStatus ?? null;
        entry.lastPersistedStatus = worktree.lastKnownPrStatus ?? null;
        entry.lastCheckedAt = getStatusCheckedAt(entry.lastStatus);
        ports.trackDetachedWork(() =>
          ports
            .readRefreshLedgerEntry(item.id, worktree.uuid, worktree.createdAt)
            .catch(() => null)
            .then((ledgerEntry) => {
              const current = tracked.get(key);
              if (
                current !== entry ||
                current.steadyHydrationGeneration !== hydrationGeneration
              ) {
                return;
              }
              current.steadyHydrationPending = false;
              const durableSuccessAt = Date.parse(
                ledgerEntry?.lastSuccessAt ?? '',
              );
              if (Number.isFinite(durableSuccessAt)) {
                current.lastCheckedAt = Math.max(
                  current.lastCheckedAt,
                  durableSuccessAt,
                );
              }
              const durableNextDueAt = Date.parse(ledgerEntry?.nextDueAt ?? '');
              const retryAfterAt = Date.parse(ledgerEntry?.retryAfterAt ?? '');
              current.steadyDueAt = Math.max(
                current.steadyDueAt,
                Number.isFinite(durableNextDueAt) ? durableNextDueAt : 0,
                Number.isFinite(retryAfterAt) ? retryAfterAt : 0,
              );
              scheduleNext();
            }),
        );
      }
    }

    for (const [key, entry] of Array.from(tracked.entries())) {
      if (preserveWorkspaceIds.has(entry.projectId)) {
        nextKeys.add(key);
      }
    }

    for (const key of Array.from(tracked.keys())) {
      if (!nextKeys.has(key)) {
        removeTrackedKey(key);
      }
    }

    if (foregroundKey !== null && !nextKeys.has(foregroundKey)) {
      foregroundKey = null;
    }

    scheduleNext();
  }

  function scheduleLedgerRemoval(
    projectId: string,
    worktreeId: string,
    storageKey?: string,
  ): void {
    // While removal is pending, W5 still lists the worktree row; wait until
    // the removal settles so a committed archive removes the ledger entries
    // and a rolled-back archive keeps them.
    ports.trackDetachedWork(async () => {
      // Unsure the removal settled: keep the ledger rows (fail closed).
      if (
        !(await ports.whenRemovalSettled(projectId, worktreeId).then(
          () => true,
          () => false,
        ))
      )
        return;
      if (tracked.has(worktreeKey(projectId, worktreeId))) return;
      await ports
        .removeRefreshLedgerEntry(projectId, worktreeId, storageKey)
        .catch(() => undefined);
    });
  }

  function removeTrackedKey(key: string): void {
    const previous = tracked.get(key);
    tracked.delete(key);
    if (previous)
      // The ledger client retries latched removals once on recovery.
      scheduleLedgerRemoval(
        previous.projectId,
        previous.worktreeId,
        previous.storageKey,
      );
    removeFromQueue(immediateQueue, key);
    // Desktop drops the key's swept targets here; the read path owns them.
    ports.onTrackedKeyRemoved?.(key);
    if (foregroundKey === key) {
      foregroundKey = null;
    }
  }

  function reconcileTrackedWorkspaceWorktrees(
    workspaceId: string,
    worktrees: readonly PrPollerWorktreeRow[],
  ): TrackedWorkspaceReconciliationResult {
    const nextKeys = new Set(
      worktrees.map((worktree) => worktreeKey(workspaceId, worktree.uuid)),
    );
    const addedWorktreeIds: string[] = [];
    const removedWorktreeIds: string[] = [];

    for (const worktree of worktrees) {
      const key = worktreeKey(workspaceId, worktree.uuid);
      const isNew = !tracked.has(key);
      const entry = ensureTracked(workspaceId, worktree.uuid, worktree);
      if (!entry) continue;
      // Reconciliation snapshots carry identity only (id/branch/createdAt),
      // so status may only be seeded for NEW entries — overwriting an
      // existing entry would null-clobber live PR status and demote its
      // polling queue.
      if (isNew) {
        entry.lastStatus = worktree.lastKnownPrStatus ?? null;
        entry.lastPersistedStatus = worktree.lastKnownPrStatus ?? null;
        entry.lastCheckedAt = getStatusCheckedAt(entry.lastStatus);
        addedWorktreeIds.push(worktree.uuid);
        moveToFront(immediateQueue, key);
      }
    }

    for (const [key, entry] of Array.from(tracked.entries())) {
      if (entry.projectId === workspaceId && !nextKeys.has(key)) {
        removedWorktreeIds.push(entry.worktreeId);
        removeTrackedKey(key);
      }
    }
    scheduleNext();
    return { addedWorktreeIds, removedWorktreeIds };
  }

  return {
    track: ensureTracked,
    enqueueFastRefresh,
    enqueueKnownPrFastRefresh,
    requestRefresh,
    syncTrackedWorktrees,
    reconcileTrackedWorkspaceWorktrees,
    getTrackedPrSnapshotLocations: () =>
      Array.from(tracked.values(), ({ projectId, worktreeId }) => ({
        projectId,
        worktreeId,
      })),
    stopTracking(projectId, worktreeId) {
      removeTrackedKey(worktreeKey(projectId, worktreeId));
      scheduleNext();
    },
    pauseSweep,
    getForegroundWorktreeKey: () => foregroundKey,
    setForegroundWorktree(projectId, worktreeId) {
      foregroundKey = null;

      if (!projectId || !worktreeId) {
        scheduleNext();
        return;
      }

      if (!ensureTracked(projectId, worktreeId)) {
        scheduleNext();
        return;
      }
      foregroundKey = worktreeKey(projectId, worktreeId);
      scheduleNext();
    },
    scheduleNext,
    stop() {
      running = false;
      if (pollTimeout !== null) {
        ports.clearTimer(pollTimeout);
        pollTimeout = null;
      }
    },
  };
}

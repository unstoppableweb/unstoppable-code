import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';

import { CanopyOperationError } from '../../runtime/errors';

export interface BranchObserverWorktree {
  workspaceId: string;
  worktreeId: string;
}

export interface BranchCheckout extends BranchObserverWorktree {
  repoId?: string;
  fileRootId: string;
  persistedBranchName: string | null;
}

export interface BranchCheckoutListing<Checkout extends BranchCheckout> {
  checkouts: readonly Checkout[];
  pendingWorktrees: readonly BranchObserverWorktree[];
  preservedWorkspaceIds: ReadonlySet<string>;
}

export interface BranchReadyWorktree extends BranchObserverWorktree {
  workspaceKind: 'single-repo' | 'multi-repo';
  branchName: string;
}

export interface BranchObservation extends BranchObserverWorktree {
  branchName: string;
  repoId?: string;
}

export interface GitHeadWatchHandle {
  close(): void;
}

export interface GitHeadWatchListener {
  onChange(): void;
  onEnd(error: CanopyErrorPayload | null): void;
}

export interface BranchObserverLog {
  debug(message: string, fields: Record<string, unknown>): void;
  info(message: string, fields: Record<string, unknown>): void;
  warn(message: string, fields: Record<string, unknown>): void;
}

export interface BranchObserverPorts<Checkout extends BranchCheckout> {
  listCheckouts(): Promise<BranchCheckoutListing<Checkout>>;
  listReadyWorktreeCheckouts(target: BranchReadyWorktree): Promise<Checkout[]>;
  readStartBranch(checkout: Checkout): Promise<string | null>;
  readBranch(checkout: Checkout): Promise<string | null>;
  record(observation: BranchObservation): Promise<void>;
  watchHead(
    checkout: Checkout,
    listener: GitHeadWatchListener,
  ): Promise<GitHeadWatchHandle>;
  log?: BranchObserverLog;
}

export interface BranchObserverOptions {
  refreshDelayMs?: number;
  syncDebounceMs?: number;
  pollIntervalMs?: number;
  watchRetryMs?: number;
  reopenDelayMs?: number;
}

export interface BranchObserverSnapshot {
  watching: number;
  polling: number;
}

export interface BranchObserver {
  sync(): Promise<void>;
  requestSync(): void;
  ensureWorktree(target: BranchReadyWorktree): Promise<void>;
  noteRecorded(observation: BranchObservation): void;
  stop(): void;
  snapshot(): BranchObserverSnapshot;
}

export const BRANCH_OBSERVER_REFRESH_DELAY_MS = 100;
export const BRANCH_OBSERVER_SYNC_DEBOUNCE_MS = 250;
export const BRANCH_OBSERVER_POLL_INTERVAL_MS = 2_000;
export const BRANCH_OBSERVER_WATCH_RETRY_MS = 30_000;
export const BRANCH_OBSERVER_REOPEN_DELAY_MS = 100;

type Timer = ReturnType<typeof setTimeout>;

interface Entry<Checkout extends BranchCheckout> {
  key: string;
  checkout: Checkout;
  state: 'starting' | 'active' | 'disposed';
  branchName: string | null;
  watch: GitHeadWatchHandle | null;
  watchToken: number;
  endedWhileStarting: boolean;
  refreshTimer: Timer | null;
  refreshInFlight: Promise<void> | null;
  refreshQueued: boolean;
  reopenTimer: Timer | null;
  reopenDelayMs: number;
  pollTimer: ReturnType<typeof setInterval> | null;
  retryTimer: Timer | null;
}

const NOOP_LOG: BranchObserverLog = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
};

function checkoutKey(
  ref: BranchObserverWorktree & { repoId?: string },
): string {
  return `${ref.workspaceId}/${ref.worktreeId}/${ref.repoId ?? 'root'}`;
}

function worktreeKey(ref: BranchObserverWorktree): string {
  return `${ref.workspaceId}/${ref.worktreeId}`;
}

function isBranchName(branchName: string | null): branchName is string {
  return branchName !== null && branchName !== '' && branchName !== 'HEAD';
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pollsAfterFailure(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  return (
    error.payload.kind === 'internal' ||
    error.payload.kind === 'resource_exhausted'
  );
}

export function createBranchObserver<Checkout extends BranchCheckout>(
  ports: BranchObserverPorts<Checkout>,
  options: BranchObserverOptions = {},
): BranchObserver {
  const log = ports.log ?? NOOP_LOG;
  const refreshDelayMs =
    options.refreshDelayMs ?? BRANCH_OBSERVER_REFRESH_DELAY_MS;
  const syncDebounceMs =
    options.syncDebounceMs ?? BRANCH_OBSERVER_SYNC_DEBOUNCE_MS;
  const pollIntervalMs =
    options.pollIntervalMs ?? BRANCH_OBSERVER_POLL_INTERVAL_MS;
  const watchRetryMs = options.watchRetryMs ?? BRANCH_OBSERVER_WATCH_RETRY_MS;
  const reopenDelayMs =
    options.reopenDelayMs ?? BRANCH_OBSERVER_REOPEN_DELAY_MS;

  const entries = new Map<string, Entry<Checkout>>();
  const pendingStarts = new Map<string, Promise<boolean>>();
  let syncGeneration = 0;
  let stopEpoch = 0;
  let syncTimer: Timer | null = null;

  const current = (entry: Entry<Checkout>): boolean =>
    entry.state === 'active' && entries.get(entry.key) === entry;

  const clearTimers = (entry: Entry<Checkout>): void => {
    if (entry.refreshTimer) clearTimeout(entry.refreshTimer);
    if (entry.reopenTimer) clearTimeout(entry.reopenTimer);
    if (entry.pollTimer) clearInterval(entry.pollTimer);
    if (entry.retryTimer) clearTimeout(entry.retryTimer);
    entry.refreshTimer = null;
    entry.reopenTimer = null;
    entry.pollTimer = null;
    entry.retryTimer = null;
  };

  const dispose = (entry: Entry<Checkout>): void => {
    entry.state = 'disposed';
    entry.watchToken += 1;
    clearTimers(entry);
    const watch = entry.watch;
    entry.watch = null;
    try {
      watch?.close();
    } catch {}
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
  };

  const readAndRecord = async (entry: Entry<Checkout>): Promise<void> => {
    const branchName = await ports.readBranch(entry.checkout).catch(() => null);
    if (!current(entry)) return;
    if (!isBranchName(branchName) || branchName === entry.branchName) {
      log.debug('Worktree branch unchanged', { key: entry.key });
      return;
    }
    entry.branchName = branchName;
    const { workspaceId, worktreeId, repoId } = entry.checkout;
    await ports.record({
      workspaceId,
      worktreeId,
      branchName,
      ...(repoId ? { repoId } : {}),
    });
  };

  const refresh = (entry: Entry<Checkout>): Promise<void> => {
    if (entry.state === 'starting') {
      entry.refreshQueued = true;
      return Promise.resolve();
    }
    if (entry.refreshInFlight) {
      entry.refreshQueued = true;
      return entry.refreshInFlight;
    }
    entry.refreshInFlight = (async (): Promise<void> => {
      do {
        entry.refreshQueued = false;
        await readAndRecord(entry);
      } while (entry.refreshQueued && current(entry));
    })().finally(() => {
      entry.refreshInFlight = null;
    });
    return entry.refreshInFlight;
  };

  const refreshDetached = (entry: Entry<Checkout>): void => {
    refresh(entry).catch((error: unknown) => {
      log.warn('Worktree branch refresh failed', {
        key: entry.key,
        error: describeError(error),
      });
    });
  };

  const scheduleRefresh = (entry: Entry<Checkout>): void => {
    if (entry.state === 'disposed') return;
    if (entry.refreshTimer) clearTimeout(entry.refreshTimer);
    entry.refreshTimer = setTimeout(() => {
      entry.refreshTimer = null;
      refreshDetached(entry);
    }, refreshDelayMs);
  };

  const stopPolling = (entry: Entry<Checkout>): void => {
    if (entry.pollTimer) clearInterval(entry.pollTimer);
    if (entry.retryTimer) clearTimeout(entry.retryTimer);
    entry.pollTimer = null;
    entry.retryTimer = null;
  };

  const attach = async (entry: Entry<Checkout>): Promise<void> => {
    const token = ++entry.watchToken;
    const opened: { attached: boolean; end?: CanopyErrorPayload | null } = {
      attached: false,
    };
    const watch = await ports.watchHead(entry.checkout, {
      onChange: () => {
        if (entry.watchToken !== token) return;
        entry.reopenDelayMs = reopenDelayMs;
        scheduleRefresh(entry);
      },
      onEnd: (error) => {
        if (entry.watchToken !== token) return;
        if (!opened.attached) {
          opened.end = error;
          return;
        }
        entry.watch = null;
        handleEnded(entry, error);
      },
    });
    if (entry.watchToken !== token || entry.state === 'disposed') {
      watch.close();
      return;
    }
    opened.attached = true;
    if (opened.end !== undefined) {
      handleEnded(entry, opened.end);
      return;
    }
    entry.watch = watch;
  };

  function startPolling(entry: Entry<Checkout>, error: unknown): void {
    if (!current(entry)) return;
    if (!entry.pollTimer) {
      log.warn('Worktree branch watch using bounded polling', {
        key: entry.key,
        error: describeError(error),
      });
      const timer = setInterval(() => {
        if (current(entry)) refreshDetached(entry);
      }, pollIntervalMs);
      timer.unref?.();
      entry.pollTimer = timer;
    }
    scheduleWatchRetry(entry);
  }

  function scheduleWatchRetry(entry: Entry<Checkout>): void {
    if (entry.retryTimer) return;
    const timer = setTimeout(() => {
      entry.retryTimer = null;
      if (!current(entry)) return;
      reopen(entry);
    }, watchRetryMs);
    timer.unref?.();
    entry.retryTimer = timer;
  }

  function reopen(entry: Entry<Checkout>): void {
    attach(entry).then(
      () => {
        if (!current(entry) || !entry.watch) return;
        if (entry.pollTimer) {
          stopPolling(entry);
          log.info('Worktree branch watch recovered', { key: entry.key });
        }
        refreshDetached(entry);
      },
      (error: unknown) => {
        if (!current(entry)) return;
        if (pollsAfterFailure(error)) {
          startPolling(entry, error);
          return;
        }
        log.warn('Worktree branch watcher stopped', {
          key: entry.key,
          error: describeError(error),
        });
        dispose(entry);
      },
    );
  }

  function handleEnded(
    entry: Entry<Checkout>,
    error: CanopyErrorPayload | null,
  ): void {
    if (entry.state === 'starting') {
      entry.endedWhileStarting = true;
      return;
    }
    if (!current(entry)) return;
    log.debug('Worktree branch watch ended; reopening', {
      key: entry.key,
      error: error?.kind ?? null,
    });
    const delayMs = entry.reopenDelayMs;
    entry.reopenDelayMs = Math.min(delayMs * 2, watchRetryMs);
    if (entry.reopenTimer) clearTimeout(entry.reopenTimer);
    entry.reopenTimer = setTimeout(() => {
      entry.reopenTimer = null;
      if (current(entry)) reopen(entry);
    }, delayMs);
    entry.reopenTimer.unref?.();
  }

  const start = async (
    checkout: Checkout,
    isStale: () => boolean,
  ): Promise<boolean> => {
    const key = checkoutKey(checkout);
    const entry: Entry<Checkout> = {
      key,
      checkout,
      state: 'starting',
      branchName: null,
      watch: null,
      watchToken: 0,
      endedWhileStarting: false,
      refreshTimer: null,
      refreshInFlight: null,
      refreshQueued: false,
      reopenTimer: null,
      reopenDelayMs,
      pollTimer: null,
      retryTimer: null,
    };
    let attachFailure: { error: unknown } | null = null;
    try {
      await attach(entry);
    } catch (error) {
      if (isStale() || entries.has(key) || !pollsAfterFailure(error)) {
        dispose(entry);
        if (isStale() || entries.has(key)) return false;
        throw error;
      }
      attachFailure = { error };
    }
    if (isStale() || entries.has(key)) {
      dispose(entry);
      return false;
    }
    const branchName = await ports.readStartBranch(checkout).catch(() => null);
    if (isStale() || entries.has(key)) {
      dispose(entry);
      return false;
    }
    entry.branchName = isBranchName(branchName)
      ? (checkout.persistedBranchName ?? branchName)
      : branchName;
    entry.state = 'active';
    entries.set(key, entry);
    if (attachFailure) startPolling(entry, attachFailure.error);
    else if (entry.endedWhileStarting) handleEnded(entry, null);
    if (entry.branchName !== branchName || entry.refreshQueued) {
      await refresh(entry).catch((error: unknown) => {
        log.warn('Worktree branch catch-up failed', {
          key,
          error: describeError(error),
        });
      });
    }
    return true;
  };

  type StartResult = 'started' | 'present' | 'stale';

  const startOnce = async (
    checkout: Checkout,
    isStale: () => boolean,
  ): Promise<StartResult> => {
    const key = checkoutKey(checkout);
    for (;;) {
      if (entries.has(key)) return 'present';
      const pending = pendingStarts.get(key);
      if (!pending) break;
      await pending.catch(() => false);
    }
    if (isStale()) return 'stale';
    const started = start(checkout, isStale);
    pendingStarts.set(key, started);
    try {
      return (await started) ? 'started' : 'stale';
    } finally {
      if (pendingStarts.get(key) === started) pendingStarts.delete(key);
    }
  };

  const sync = async (): Promise<void> => {
    const generation = ++syncGeneration;
    const isStale = (): boolean => generation !== syncGeneration;
    let listing: BranchCheckoutListing<Checkout>;
    try {
      listing = await ports.listCheckouts();
    } catch (error) {
      log.warn('Worktree branch watchers not synced', {
        error: describeError(error),
      });
      return;
    }
    const summary = {
      refs: listing.checkouts.length,
      started: 0,
      retired: 0,
      present: 0,
      failed: 0,
      superseded: false,
    };
    if (isStale()) {
      summary.superseded = true;
      log.info('Worktree branch watchers synced', summary);
      return;
    }
    const nextKeys = new Set(listing.checkouts.map(checkoutKey));
    const pendingWorktreeKeys = new Set(
      listing.pendingWorktrees.map(worktreeKey),
    );
    for (const [key, entry] of Array.from(entries)) {
      if (
        !nextKeys.has(key) &&
        !listing.preservedWorkspaceIds.has(entry.checkout.workspaceId) &&
        !pendingWorktreeKeys.has(worktreeKey(entry.checkout))
      ) {
        dispose(entry);
        summary.retired += 1;
      }
    }
    for (const checkout of listing.checkouts) {
      if (isStale()) {
        summary.superseded = true;
        break;
      }
      try {
        const result = await startOnce(checkout, isStale);
        if (result === 'started') summary.started += 1;
        if (result === 'present') summary.present += 1;
      } catch (error) {
        summary.failed += 1;
        log.info('Worktree branch watcher failed to start', {
          key: checkoutKey(checkout),
          error: describeError(error),
        });
      }
    }
    log.info('Worktree branch watchers synced', summary);
  };

  return {
    sync,
    requestSync(): void {
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        syncTimer = null;
        void sync();
      }, syncDebounceMs);
      syncTimer.unref?.();
    },
    async ensureWorktree(target): Promise<void> {
      const epoch = stopEpoch;
      const isStale = (): boolean => epoch !== stopEpoch;
      let checkouts: Checkout[];
      try {
        checkouts = await ports.listReadyWorktreeCheckouts(target);
      } catch (error) {
        log.warn('Worktree branch watcher repos unavailable', {
          key: worktreeKey(target),
          error: describeError(error),
        });
        return;
      }
      for (const checkout of checkouts) {
        if (isStale()) return;
        await startOnce(checkout, isStale).catch((error: unknown) => {
          log.info('Worktree branch watcher failed to start', {
            key: checkoutKey(checkout),
            error: describeError(error),
          });
        });
      }
    },
    noteRecorded(observation): void {
      const entry = entries.get(checkoutKey(observation));
      if (entry) entry.branchName = observation.branchName;
    },
    stop(): void {
      syncGeneration += 1;
      stopEpoch += 1;
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = null;
      for (const entry of Array.from(entries.values())) dispose(entry);
      entries.clear();
    },
    snapshot(): BranchObserverSnapshot {
      let polling = 0;
      for (const entry of Array.from(entries.values()))
        if (entry.pollTimer) polling += 1;
      return { watching: entries.size - polling, polling };
    },
  };
}

// CAN-9912: the PR poller's one guard. A refresh or sweep samples it for a
// worktree before its first await; every later boundary (a ledger attempt, a
// GitHub read, a PR state write, a hook admission, a row write, a published
// event) checks it again. It stands while the poller runs, the scheduler still
// tracks the very entry it sampled as the same worktree (`createdAt`: a re-sync
// can replace a worktree under the same ids), no removal is pending and, for a
// remote read, the GitHub identity the read was made under is still current.
// Work already submitted when it falls settles by its own outcome.

/** Synchronous and side-effect free: true while the observation still stands. */
export type PrPollerGuard = () => boolean;

export const PR_POLLER_STALE_READ_MESSAGE =
  'The PR read no longer stands: the poller stopped, or the GitHub identity or the tracked worktree changed.';

export class PrPollerStaleReadError extends Error {
  constructor() {
    super(PR_POLLER_STALE_READ_MESSAGE);
    this.name = 'PrPollerStaleReadError';
  }
}

/**
 * Latches `check`: once it answers false, the guard stays false. A guard
 * never revives, whatever later clears (a removal that finishes or rolls
 * back before the next membership sync, an identity answer that changes).
 */
export function latchedPrPollerGuard(check: () => boolean): PrPollerGuard {
  let fell = false;
  return () => {
    if (fell) return false;
    if (check()) return true;
    fell = true;
    return false;
  };
}

/** Throws {@link PrPollerStaleReadError} once the guard no longer stands. */
export function assertStands(guard: PrPollerGuard): void {
  if (!guard()) throw new PrPollerStaleReadError();
}

/** What the composition knows about the poller; it builds every guard. */
export interface PrPollerGuardSource {
  isStopped(): boolean;
  /** The scheduler's entry now, never created. */
  trackedEntry(
    projectId: string,
    worktreeId: string,
  ): { createdAt?: string } | undefined;
  isRemovalPending(projectId: string, worktreeId: string): boolean;
  /**
   * Monotonic: bumped whenever a removal of the worktree starts. A guard
   * captures it at sample time, so a removal that starts and settles (or
   * rolls back) between two checks still fails it.
   */
  removalGeneration(projectId: string, worktreeId: string): number;
}

/**
 * Samples the guard for the worktree tracked under these ids now; call it
 * before the first await of the work it guards.
 */
export function samplePrPollerGuard(
  source: PrPollerGuardSource,
  projectId: string,
  worktreeId: string,
): PrPollerGuard {
  const entry = source.isStopped()
    ? undefined
    : source.trackedEntry(projectId, worktreeId);
  return entry
    ? prPollerGuardFor(
        source,
        projectId,
        worktreeId,
        entry,
        entry.createdAt,
        source.removalGeneration(projectId, worktreeId),
      )
    : () => false;
}

/**
 * The guard for an entry and the `createdAt` and removal generation a caller
 * sampled earlier (a sweep samples them before its reads). Both are
 * required: `undefined` means the worktree had none, never "read it now".
 *
 * Checked once when it is built, so it latches what it finds there: a guard
 * built while the worktree's removal is already pending never stands, even
 * if that removal rolls back (the generation stays unchanged) before the
 * caller's first check.
 */
export function prPollerGuardFor(
  source: PrPollerGuardSource,
  projectId: string,
  worktreeId: string,
  entry: { createdAt?: string },
  createdAt: string | undefined,
  removalGeneration: number,
): PrPollerGuard {
  const guard = latchedPrPollerGuard(
    () =>
      !source.isStopped() &&
      source.trackedEntry(projectId, worktreeId) === entry &&
      entry.createdAt === createdAt &&
      source.removalGeneration(projectId, worktreeId) === removalGeneration &&
      !source.isRemovalPending(projectId, worktreeId),
  );
  guard();
  return guard;
}

/**
 * The guard for one read: the worktree guard, and for a remote read the
 * identity it was made under (one credential lease sample per refresh).
 */
export function withReadIdentity<I>(
  guard: PrPollerGuard,
  identityCurrent: (identity: I) => boolean,
  read: (I & { remote: unknown }) | null,
): PrPollerGuard {
  if (!read || !read.remote) return guard;
  return latchedPrPollerGuard(() => guard() && identityCurrent(read));
}

/**
 * Each read's guard and the guard of all of them, built once: the same
 * latched objects serve every request, the apply, the publication and the
 * recorder, so none of them can stand again once one has fallen.
 */
export function latchedReadGuards<I, R extends I & { remote: unknown }>(
  guard: PrPollerGuard,
  identityCurrent: (identity: I) => boolean,
  reads: readonly R[],
): { each: PrPollerGuard[]; all: PrPollerGuard; lapse: () => void } {
  let refused = false;
  const current = (): boolean => !refused && guard();
  const each = reads.map((read) =>
    withReadIdentity(current, identityCurrent, read),
  );
  return {
    each,
    all: latchedPrPollerGuard(() => current() && each.every((g) => g())),
    lapse: () => {
      refused = true;
    },
  };
}

/**
 * Turns guards into abort signals for reads already in flight: a GitHub
 * read makes several requests, and none starts once its guard has fallen.
 * The composition rechecks whenever something a guard reads may have
 * changed (a stop, a re-sync, a removal, an identity change).
 */
export interface PrPollerGuardSignals {
  /** A signal that aborts at the first recheck that finds `guard` false. */
  open(guard: PrPollerGuard): { signal: AbortSignal; close(): void };
  /** Aborts every open signal whose guard no longer stands. */
  recheck(): void;
}

export function createPrPollerGuardSignals(): PrPollerGuardSignals {
  const open = new Map<AbortController, PrPollerGuard>();
  return {
    open: (guard) => {
      const controller = new AbortController();
      if (guard()) open.set(controller, guard);
      else controller.abort(new PrPollerStaleReadError());
      return {
        signal: controller.signal,
        close: () => {
          open.delete(controller);
        },
      };
    },
    recheck: () => {
      for (const [controller, guard] of Array.from(open)) {
        if (guard()) continue;
        open.delete(controller);
        controller.abort(new PrPollerStaleReadError());
      }
    },
  };
}

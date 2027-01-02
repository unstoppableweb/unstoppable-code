export type PrPollerGuard = () => boolean;

export const PR_POLLER_STALE_READ_MESSAGE =
  'The PR read no longer stands: the poller stopped, or the GitHub identity or the tracked worktree changed.';

export class PrPollerStaleReadError extends Error {
  constructor() {
    super(PR_POLLER_STALE_READ_MESSAGE);
    this.name = 'PrPollerStaleReadError';
  }
}

export function latchedPrPollerGuard(check: () => boolean): PrPollerGuard {
  let fell = false;
  return () => {
    if (fell) return false;
    if (check()) return true;
    fell = true;
    return false;
  };
}

export function assertStands(guard: PrPollerGuard): void {
  if (!guard()) throw new PrPollerStaleReadError();
}

export interface PrPollerGuardSource {
  isStopped(): boolean;
  trackedEntry(
    projectId: string,
    worktreeId: string,
  ): { createdAt?: string } | undefined;
  isRemovalPending(projectId: string, worktreeId: string): boolean;
  removalGeneration(projectId: string, worktreeId: string): number;
}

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

export function withReadIdentity<I>(
  guard: PrPollerGuard,
  identityCurrent: (identity: I) => boolean,
  read: (I & { remote: unknown }) | null,
): PrPollerGuard {
  if (!read || !read.remote) return guard;
  return latchedPrPollerGuard(() => guard() && identityCurrent(read));
}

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

export interface PrPollerGuardSignals {
  open(guard: PrPollerGuard): { signal: AbortSignal; close(): void };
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

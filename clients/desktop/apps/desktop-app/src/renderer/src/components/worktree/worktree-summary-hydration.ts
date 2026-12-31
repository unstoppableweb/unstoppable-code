import type { WorktreeSummaryLoadRequest } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isRemoteWindow } from '@/client/relay-call';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';

/**
 * Bounded backoff delays after a retryable `unavailable` rejection from
 * `worktree-summary:load-batch` (CAN-9913 PR 7.11g). Capped at 15 s; a local
 * background-service recovery event cuts the wait short, and once the timed
 * retries run out every later recovery event starts a fresh attempt until a
 * load succeeds or the hydration is cancelled.
 */
export const WORKTREE_SUMMARY_UNAVAILABLE_RETRY_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 15_000,
];

const MAX_RETRY_DELAY_MS = 15_000;

/**
 * Whether a caught `worktree-summary:load-batch` rejection is the daemon
 * fail-closed outage refusal (`unavailable`, retry `same_request`).
 */
export function isRetryableWorktreeSummaryUnavailable(error: unknown): boolean {
  const failure = resolveIpcOperationFailure(error);
  return (
    failure?.status === 'unavailable' && failure.retry.kind === 'same_request'
  );
}

function retryDelayMsForAttempt(
  attempt: number,
  error: unknown,
  retryDelaysMs: readonly number[],
): number | undefined {
  const base = retryDelaysMs[attempt];
  if (base === undefined) return undefined;
  const failure = resolveIpcOperationFailure(error);
  const asked =
    failure?.retry.kind === 'same_request' ? (failure.retry.delayMs ?? 0) : 0;
  return Math.min(Math.max(base, asked), MAX_RETRY_DELAY_MS);
}

function defaultSubscribeToRecovery(onRecovered: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }
  const backgroundService = window.api?.backgroundService;
  if (!backgroundService || isRemoteWindow()) {
    return () => undefined;
  }
  return backgroundService.onStatusChanged((status) => {
    if (status.state === 'ok') {
      onRecovered();
    }
  });
}

export interface StartWorktreeSummaryHydrationOptions {
  readonly allWorktrees: readonly WorktreeSummaryLoadRequest[];
  readonly loadWorktreeSummaries: (
    worktrees: WorktreeSummaryLoadRequest[],
  ) => Promise<void>;
  readonly getLiveKeys: () => ReadonlySet<string>;
  readonly hydratedKeys: Set<string>;
  readonly hydratingKeys: Set<string>;
  readonly retryDelaysMs?: readonly number[];
  readonly subscribeToRecovery?: (onRecovered: () => void) => () => void;
}

/**
 * Hydrates newly seen worktree summaries for the activity panel.
 *
 * When `worktree-summary:load-batch` rejects with a retryable `unavailable`
 * failure (local daemon outage), suppresses `reportClientAppError` and retries
 * the same batch with bounded backoff. Local background-service recovery
 * events keep triggering attempts (one in flight at a time) until a load
 * succeeds or the hydration is cancelled. Other rejections keep reporting via
 * `reportClientAppError` with no retry. Returns a cleanup callback that
 * cancels any pending retry and releases in-flight hydration tracking for this
 * effect generation.
 */
export function startWorktreeSummaryHydration({
  allWorktrees,
  loadWorktreeSummaries,
  getLiveKeys,
  hydratedKeys,
  hydratingKeys,
  retryDelaysMs = WORKTREE_SUMMARY_UNAVAILABLE_RETRY_DELAYS_MS,
  subscribeToRecovery = defaultSubscribeToRecovery,
}: StartWorktreeSummaryHydrationOptions): () => void {
  const currentKeys = new Set(
    allWorktrees.map(
      (worktree) => `${worktree.projectId}/${worktree.worktreeId}`,
    ),
  );
  for (const key of Array.from(hydratedKeys)) {
    if (!currentKeys.has(key)) {
      hydratedKeys.delete(key);
    }
  }
  for (const key of Array.from(hydratingKeys)) {
    if (!currentKeys.has(key)) {
      hydratingKeys.delete(key);
    }
  }

  const newlySeenWorktrees = allWorktrees.filter((worktree) => {
    const key = `${worktree.projectId}/${worktree.worktreeId}`;
    if (hydratedKeys.has(key) || hydratingKeys.has(key)) {
      return false;
    }
    hydratingKeys.add(key);
    return true;
  });

  if (newlySeenWorktrees.length === 0) {
    return () => undefined;
  }

  let cancelled = false;
  let released = false;
  let inFlight = false;
  let waitingForRecovery = false;
  let recoveredDuringFlight = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeRecovery: (() => void) | undefined;

  const releaseHydrating = (): void => {
    if (released) return;
    released = true;
    for (const worktree of newlySeenWorktrees) {
      hydratingKeys.delete(`${worktree.projectId}/${worktree.worktreeId}`);
    }
  };

  const clearRetryTimer = (): void => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const stopRecoverySubscription = (): void => {
    unsubscribeRecovery?.();
    unsubscribeRecovery = undefined;
  };

  const ensureRecoverySubscription = (): void => {
    if (unsubscribeRecovery !== undefined || cancelled) return;
    unsubscribeRecovery = subscribeToRecovery(() => {
      if (cancelled) return;
      if (inFlight) {
        // One attempt at a time: remember the recovery so an unavailable
        // failure of the in-flight attempt retries straight away.
        recoveredDuringFlight = true;
        return;
      }
      if (retryTimer !== undefined || waitingForRecovery) {
        clearRetryTimer();
        waitingForRecovery = false;
        attempt = 0;
        runAttempt();
      }
    });
  };

  const runAttempt = (): void => {
    if (cancelled || inFlight) return;
    recoveredDuringFlight = false;
    const liveKeys = getLiveKeys();
    const pending = newlySeenWorktrees.filter((worktree) => {
      const key = `${worktree.projectId}/${worktree.worktreeId}`;
      return liveKeys.has(key) && !hydratedKeys.has(key);
    });
    if (pending.length === 0) {
      stopRecoverySubscription();
      releaseHydrating();
      return;
    }
    inFlight = true;
    void loadWorktreeSummaries(pending)
      .then(() => {
        inFlight = false;
        if (cancelled) return;
        const settledLiveKeys = getLiveKeys();
        for (const worktree of pending) {
          const key = `${worktree.projectId}/${worktree.worktreeId}`;
          if (settledLiveKeys.has(key)) {
            hydratedKeys.add(key);
          }
        }
        stopRecoverySubscription();
        releaseHydrating();
      })
      .catch((error: unknown) => {
        inFlight = false;
        if (cancelled) return;
        if (!isRetryableWorktreeSummaryUnavailable(error)) {
          // Leave failed keys unhydrated so a later workspace snapshot retries.
          stopRecoverySubscription();
          releaseHydrating();
          reportClientAppError(error);
          return;
        }
        ensureRecoverySubscription();
        if (recoveredDuringFlight) {
          recoveredDuringFlight = false;
          attempt = 0;
          runAttempt();
          return;
        }
        const delayMs = retryDelayMsForAttempt(attempt, error, retryDelaysMs);
        if (delayMs === undefined) {
          // Timed retries are spent; keep the recovery listener (and the
          // hydrating keys) until a recovery-triggered load succeeds or the
          // effect is cancelled.
          waitingForRecovery = true;
          return;
        }
        attempt += 1;
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          runAttempt();
        }, delayMs);
      });
  };

  runAttempt();

  return (): void => {
    cancelled = true;
    clearRetryTimer();
    stopRecoverySubscription();
    releaseHydrating();
  };
}

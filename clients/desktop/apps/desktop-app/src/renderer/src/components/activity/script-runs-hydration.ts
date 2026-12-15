import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isRemoteWindow } from '@/client/relay-call';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';

/**
 * Bounded backoff delays after a retryable `unavailable` rejection from
 * `script:load-worktree-runs` (CAN-9913). Capped at 15 s; a local
 * background-service recovery event cuts the wait short, and once the timed
 * retries run out every later recovery event starts a fresh attempt until a
 * load succeeds or the hydration is cancelled.
 */
export const SCRIPT_RUNS_UNAVAILABLE_RETRY_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 15_000,
];

const MAX_RETRY_DELAY_MS = 15_000;

/**
 * Whether a caught `script:load-worktree-runs` rejection is the daemon
 * fail-closed outage refusal (`unavailable`, retry `same_request`).
 */
export function isRetryableScriptHistoryUnavailable(error: unknown): boolean {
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

function isRemoteDesktopWindow(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.api?.remoteControl?.getContext === 'function' &&
    isRemoteWindow()
  );
}

function defaultSubscribeToRecovery(onRecovered: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }
  const backgroundService = window.api?.backgroundService;
  if (!backgroundService || isRemoteDesktopWindow()) {
    return () => undefined;
  }
  return backgroundService.onStatusChanged((status) => {
    if (status.state === 'ok') {
      onRecovered();
    }
  });
}

export interface StartScriptRunsHydrationOptions {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly loadWorktreeRuns: (
    projectId: string,
    worktreeId: string,
  ) => Promise<void>;
  readonly retryDelaysMs?: readonly number[];
  readonly subscribeToRecovery?: (onRecovered: () => void) => () => void;
}

/**
 * Hydrates script run history for the selected worktree.
 *
 * When `script:load-worktree-runs` rejects with a retryable `unavailable`
 * failure (local daemon outage), `loadWorktreeRuns` preserves cached rows and
 * exposes the unavailable banner while this controller retries with bounded
 * backoff and listens for local background-service recovery events. Other
 * rejections report via `reportClientAppError` with no retry loop, leaving the
 * banner's explicit retry button available.
 */
export function startScriptRunsHydration({
  projectId,
  worktreeId,
  loadWorktreeRuns,
  retryDelaysMs = SCRIPT_RUNS_UNAVAILABLE_RETRY_DELAYS_MS,
  subscribeToRecovery = defaultSubscribeToRecovery,
}: StartScriptRunsHydrationOptions): () => void {
  let cancelled = false;
  let inFlight = false;
  let waitingForRecovery = false;
  let recoveredDuringFlight = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeRecovery: (() => void) | undefined;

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
    inFlight = true;
    void loadWorktreeRuns(projectId, worktreeId)
      .then(() => {
        inFlight = false;
        if (cancelled) return;
        clearRetryTimer();
        stopRecoverySubscription();
      })
      .catch((error: unknown) => {
        inFlight = false;
        if (cancelled) return;
        if (
          !isRetryableScriptHistoryUnavailable(error) ||
          isRemoteDesktopWindow()
        ) {
          stopRecoverySubscription();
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
  };
}

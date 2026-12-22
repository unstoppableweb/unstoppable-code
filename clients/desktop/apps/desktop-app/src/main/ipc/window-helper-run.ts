/**
 * One bounded helper run per app window (CAN-9946, CAN-10030): the shared
 * core of the Bot avatar and Bot share fix routes.
 *
 * - A new run aborts the window's previous one, and so does closing the
 *   window. The caller's Cancel sets `cancelled` and aborts.
 * - The run aborts at `timeoutMs`; the reply waits at most a short grace
 *   past that for the aborted call to settle unless the caller opts out.
 * - Failures carry a reason code, never text; the log carries the error's
 *   name only.
 */
import type { IpcMainInvokeEvent } from 'electron';
import { logMainProcessWarn } from '../lib/main-process-logging';

/**
 * How long past the bound the reply waits for an aborted call to settle; a
 * provider that ignores the abort still gets a `timeout` reply.
 */
const OVERDUE_GRACE_MS = 5_000;

export interface WindowHelperRun {
  readonly controller: AbortController;
  cancelled: boolean;
}

export type WindowHelperFailure =
  | 'cancelled'
  | 'timeout'
  | 'policy_blocked'
  | 'no_access'
  | 'failed';

/**
 * `no_access` for a helper refused before starting because its provider is
 * signed out and nothing else can pay (`HelperNoBillingSourceError`,
 * CAN-7062). Matched by the name its constructor sets: Electron main may not
 * load agent implementations from `@canopy/desktop-shared/node/agent/`
 * (CAN-9909). Anything else is logged by name and is `failed`.
 */
export function helperFailureOf(
  error: unknown,
  logLabel: string,
): 'no_access' | 'failed' {
  if (error instanceof Error && error.name === 'HelperNoBillingSourceError')
    return 'no_access';
  logMainProcessWarn(logLabel, {
    error: error instanceof Error ? error.name : 'unknown',
  });
  return 'failed';
}

/**
 * Runs `work` as the window's one run. Registers `run` before the first
 * await, so a newer run always finds and aborts it.
 */
export async function runWindowHelper<R extends WindowHelperRun, T>(
  runs: Map<number, R>,
  event: IpcMainInvokeEvent,
  run: R,
  timeoutMs: number,
  logLabel: string,
  work: (controller: AbortController) => Promise<T>,
  { settleOnAbort = false }: { settleOnAbort?: boolean } = {},
): Promise<{ readonly value: T } | WindowHelperFailure> {
  const senderId = event.sender.id;
  const previous = runs.get(senderId);
  if (previous) {
    previous.cancelled = true;
    previous.controller.abort();
  }
  runs.set(senderId, run);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    run.controller.abort();
  }, timeoutMs);
  let overdueTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const overdue = new Promise<'overdue'>((resolve) => {
    if (settleOnAbort) {
      onAbort = (): void => resolve('overdue');
      run.controller.signal.addEventListener('abort', onAbort, { once: true });
      return;
    }
    overdueTimer = setTimeout(
      () => resolve('overdue'),
      timeoutMs + OVERDUE_GRACE_MS,
    );
  });
  const onDestroyed = (): void => {
    run.cancelled = true;
    run.controller.abort();
  };
  event.sender.once('destroyed', onDestroyed);
  try {
    const outcome = await Promise.race([
      work(run.controller).then((value) => ({ value })),
      overdue,
    ]);
    if (run.cancelled) return 'cancelled';
    if (timedOut || outcome === 'overdue') return 'timeout';
    return outcome;
  } catch (error) {
    if (run.cancelled) return 'cancelled';
    if (timedOut) return 'timeout';
    // The daemon can see a newer policy than the window's initial check.
    if (error instanceof Error && error.name === 'HelperPolicyBlockedError')
      return 'policy_blocked';
    if (
      settleOnAbort &&
      !(error instanceof Error && error.name === 'HelperNoBillingSourceError')
    ) {
      logMainProcessWarn(logLabel, { reason: 'failed' });
      return 'failed';
    }
    return helperFailureOf(error, logLabel);
  } finally {
    clearTimeout(timer);
    clearTimeout(overdueTimer);
    if (onAbort) run.controller.signal.removeEventListener('abort', onAbort);
    event.sender.removeListener('destroyed', onDestroyed);
    if (runs.get(senderId) === run) runs.delete(senderId);
  }
}

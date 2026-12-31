import type { IpcMainInvokeEvent } from 'electron';
import { logMainProcessWarn } from '../lib/main-process-logging';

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

export async function runWindowHelper<R extends WindowHelperRun, T>(
  runs: Map<number, R>,
  event: IpcMainInvokeEvent,
  run: R,
  timeoutMs: number,
  logLabel: string,
  work: (controller: AbortController) => Promise<T>,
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
  let onAbort: (() => void) | undefined;
  const overdue = new Promise<'overdue'>((resolve) => {
    onAbort = (): void => resolve('overdue');
    run.controller.signal.addEventListener('abort', onAbort, { once: true });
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
    if (error instanceof Error && error.name === 'HelperPolicyBlockedError')
      return 'policy_blocked';
    if (error instanceof Error && error.name === 'HelperNoBillingSourceError')
      return 'no_access';
    logMainProcessWarn(logLabel, { reason: 'failed' });
    return 'failed';
  } finally {
    clearTimeout(timer);
    if (onAbort) run.controller.signal.removeEventListener('abort', onAbort);
    event.sender.removeListener('destroyed', onDestroyed);
    if (runs.get(senderId) === run) runs.delete(senderId);
  }
}

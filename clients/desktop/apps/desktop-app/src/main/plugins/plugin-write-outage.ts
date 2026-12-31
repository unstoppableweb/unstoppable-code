import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { InProcessFallback } from '../lib/daemon-plugin-write-route';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';

/** Refusals `pluginWriteOutageError` made: nothing was sent or written. */
const outages = new WeakSet<object>();

/** Whether `error` is a window's pre-send outage refusal (CAN-9913). */
export const isWriteOutage = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && outages.has(error);

/**
 * A window's plugin write the daemon couldn't take before anything was sent
 * (CAN-9913): code free, `details.reason` names the outage. Main marks it, so
 * the IPC boundary presents an outage, never `app.unexpected`: a retryable
 * one as the service's Try again, as main's MCP write outages do. Another
 * data folder, or a latch held until the app restarts (a failed startup
 * handoff or a recovery), doesn't clear on its own, so a retry can't help and
 * only a restart reconnects, as for a Git write outage.
 */
export function pluginWriteOutageError(outage: string): CanopyOperationError {
  const otherRoot = outage === 'data_root_mismatch';
  const held =
    outage === 'latched' && getElectronDaemonHealth().getHold() !== 'none';
  const final = otherRoot || held;
  const error = classifyError(
    new CanopyOperationError({
      kind: 'unavailable',
      message: otherRoot
        ? "The background service uses another data folder, so this change can't be made now."
        : held
          ? "The background service needs the app to restart, so this change can't be made now."
          : 'The background service is unavailable. Try again.',
      details: { reason: outage },
      retry: final
        ? { kind: 'never' }
        : { kind: 'after_refresh', resource: 'core.catalog.source' },
    }),
    final
      ? 'external.background_service_unavailable'
      : 'external.service_unavailable',
  );
  outages.add(error);
  return error;
}

/**
 * The in-process fallback for a plugin write route call. For a window
 * (`failClosed`), a pre-send outage (`fallback.outage`: latched, host or
 * session unreachable, another data folder, lapsed lease) refuses and writes
 * nothing in main. Daemon hand-backs carry no outage tag and still run in
 * main, as does every call from a Remote Control bridge or with no caller.
 */
export function failClosedOnOutage<T>(
  failClosed: boolean,
  inProcess: () => Promise<T>,
): (fallback?: InProcessFallback) => Promise<T> {
  return (fallback) =>
    failClosed && fallback?.outage !== undefined
      ? Promise.reject(pluginWriteOutageError(fallback.outage))
      : inProcess();
}

/**
 * `failClosedOnOutage` for an IPC sender: fails closed for one of this
 * computer's own windows, never a Remote Control bridge. The same split
 * `plugins:install-plugin` uses for its write origin.
 */
export function failClosedForSender<T>(
  sender: { id: number },
  inProcess: () => Promise<T>,
): (fallback?: InProcessFallback) => Promise<T> {
  return failClosedOnOutage(
    resolveRemoteBridgeSender(sender) === null,
    inProcess,
  );
}

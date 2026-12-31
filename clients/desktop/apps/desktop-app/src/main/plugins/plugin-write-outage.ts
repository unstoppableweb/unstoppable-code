import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { InProcessFallback } from '../lib/daemon-plugin-write-route';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';

const outages = new WeakSet<object>();

export const isWriteOutage = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && outages.has(error);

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

export function failClosedOnOutage<T>(
  failClosed: boolean,
  inProcess: () => Promise<T>,
): (fallback?: InProcessFallback) => Promise<T> {
  return (fallback) =>
    failClosed && fallback?.outage !== undefined
      ? Promise.reject(pluginWriteOutageError(fallback.outage))
      : inProcess();
}

export function failClosedForSender<T>(
  sender: { id: number },
  inProcess: () => Promise<T>,
): (fallback?: InProcessFallback) => Promise<T> {
  return failClosedOnOutage(
    resolveRemoteBridgeSender(sender) === null,
    inProcess,
  );
}

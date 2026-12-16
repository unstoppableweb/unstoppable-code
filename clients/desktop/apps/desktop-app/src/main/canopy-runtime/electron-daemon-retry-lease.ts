import { CANOPY_CONNECTION_DEFAULTS } from '@canopy/core-client';
import { onElectronDaemonLeaseActive } from './electron-daemon-access';
import type { ElectronDaemonSession } from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';

/** Try again can reuse a session while its lease is still reconnecting. */
export async function waitForElectronDaemonRetryLease({
  lease,
  signal,
}: ElectronDaemonSession<ElectronDaemonClient>): Promise<void> {
  if (!signal.aborted && lease.state === 'active') return;

  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', check);
      unsubscribe();
      if (error) reject(error);
      else resolve();
    };
    // Activation is process-wide. Only this session can satisfy its retry.
    const check = (): void => {
      const state = lease.state;
      if (signal.aborted || state === 'failed' || state === 'released')
        finish(new Error('The background service lease ended during retry.'));
      else if (state === 'active') finish();
    };
    // Failed reconnects normally abort the session. Bound the wait even
    // when a refusal leaves it open or another reconnect starts.
    const timer = setTimeout(
      () =>
        finish(
          new Error('Timed out waiting for the background service lease.'),
        ),
      CANOPY_CONNECTION_DEFAULTS.deliveryTimeoutMs,
    );
    timer.unref();
    const unsubscribe = onElectronDaemonLeaseActive(check);
    signal.addEventListener('abort', check);
    check();
  });
}

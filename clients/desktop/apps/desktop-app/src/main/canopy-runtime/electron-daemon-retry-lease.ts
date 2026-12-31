import {
  CANOPY_CONNECTION_DEFAULTS,
  type CanopyAuthorityConnection,
  type CanopyLeaseClient,
} from '@canopy/core-client';
import { onElectronDaemonLeaseActive } from './electron-daemon-access';
import type { ElectronDaemonSession } from './electron-daemon-connection';

class ElectronDaemonRetryLeaseEndedError extends Error {}

export async function retryPastEndedElectronDaemonLease(
  attempt: () => Promise<void>,
): Promise<void> {
  try {
    await attempt();
  } catch (error) {
    if (!(error instanceof ElectronDaemonRetryLeaseEndedError)) throw error;
    await attempt();
  }
}

export async function waitForElectronDaemonRetryLease<
  C extends CanopyLeaseClient & CanopyAuthorityConnection,
>({ lease, signal }: ElectronDaemonSession<C>): Promise<void> {
  if (!signal.aborted && lease.state === 'active') return;

  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', check);
      unsubscribe();
      if (error) reject(error);
      else resolve();
    };
    const check = (): void => {
      const state = lease.state;
      if (signal.aborted || state === 'failed' || state === 'released')
        finish(
          new ElectronDaemonRetryLeaseEndedError(
            'The background service lease ended during retry.',
          ),
        );
      else if (state === 'active') finish();
    };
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

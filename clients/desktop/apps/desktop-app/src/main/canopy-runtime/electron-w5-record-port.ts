import { waitForElectronDaemonRetryLease } from './electron-daemon-retry-lease';
import { electronW5RecoveryObservations } from './w5-recovery-observations';
import type { W5RecordPortRunner } from '../lib/w5-daemon-record-store';
import { randomUUID } from 'node:crypto';
import {
  W5_RECORD_PORT_GRANTS,
  type W5RecordPortTransport,
} from '@canopy/core-runtime/node/w5/record-port/contract';
import {
  w5RecordPortTransportOver,
  type W5RecordPortClient,
} from '../lib/w5-daemon-record-store';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  markUnreachable,
  type ElectronDaemonSession,
} from './electron-daemon-connection';
import {
  getElectronDaemonHealth,
  type ElectronDaemonHealth,
} from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { guardW5RecordPortCalls } from './w5-record-port-guard';

/*
 * W6g's record-port client for the daemon-backed W5 store, leased through
 * main's daemon connection service (CAN-5528). The service records the
 * lease's client instance as this process's own origin, which the daemon
 * attributes the store's commits to, so W5e skips them and handles a peer's.
 * Only a flip build's startup handoff (CAN-5543) leases it in production.
 */

export interface ElectronW5RecordPortLease {
  /** The lease identity the daemon attributes this store's commits to. */
  readonly clientInstanceId: string;
  /** Opens no connection until its first call. */
  readonly transport: W5RecordPortTransport;
  /**
   * Runs a new setup past a failed one's latch, as Try again does: true once
   * its lease is active. A launch adopts a daemon still starting (CAN-9855).
   */
  reattach(): Promise<boolean>;
  /** Releases the session; later calls are refused `cancelled`. */
  close(): void;
}

// Open leases: the notice covers W5 records until the last one closes.
const retries = new Set<() => Promise<boolean>>();

/** Try again evicts each W5 caller's cached failed get, not just Files'. */
export async function retryElectronW5RecordPorts(): Promise<boolean> {
  const results = await Promise.allSettled(
    [...retries].map((retry) => retry()),
  );
  return results.every(
    (result) => result.status === 'fulfilled' && result.value,
  );
}

// One caller key per process for the recovery probe; each attempt closes
// its session, so the next one always runs a new setup.
const probeClientInstanceId = `electron-main:recovery-probe:${randomUUID()}`;

/**
 * CAN-10106: main's own retry after a setup timeout, while a W5 record port
 * is leased. A session another caller still holds proves nothing about the
 * setups that timed out, so each attempt runs a new setup on its own caller
 * key and closes it: true only when that setup's first lease is active.
 */
async function probeElectronDaemonSetup(): Promise<boolean> {
  if (retries.size === 0) return false;
  const owner = new AbortController();
  try {
    const { authorityId } = await getElectronDaemonFilesContext();
    const session = await getElectronDaemonConnections().get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: probeClientInstanceId,
        authorityId,
        interfaceKind: 'desktop',
        grants: [...W5_RECORD_PORT_GRANTS],
      },
      owner.signal,
      { reprobe: true },
    );
    return session.lease.state === 'active';
  } finally {
    // Closes the probe's session and releases its lease.
    owner.abort();
  }
}

/** The health record holding the automatic retry, and its unregister. */
let automaticRetry:
  | { readonly health: ElectronDaemonHealth; readonly unregister: () => void }
  | undefined;

export function leaseElectronW5RecordPort(): ElectronW5RecordPortLease {
  const owner = new AbortController();
  // Unique per process, so no other Electron's commits count as this one's.
  const clientInstanceId = `electron-main:w5-records:${randomUUID()}`;
  const session = async (
    reprobe = false,
  ): Promise<ElectronDaemonSession<ElectronDaemonClient>> => {
    let authorityId: string;
    try {
      ({ authorityId } = await getElectronDaemonFilesContext());
    } catch (error) {
      // Without a trusted host no daemon can start.
      throw markUnreachable(error, 'host_unavailable');
    }
    return getElectronDaemonConnections().get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId,
        authorityId,
        interfaceKind: 'desktop',
        grants: [...W5_RECORD_PORT_GRANTS],
      },
      owner.signal,
      { reprobe },
    );
  };
  const client = async (): Promise<W5RecordPortClient> =>
    (await session()).client;
  const retry = async (): Promise<boolean> => {
    if (owner.signal.aborted) return true;
    await waitForElectronDaemonRetryLease(await session(true));
    return true;
  };
  // While leased, the background service notice covers W5 records too; its
  // reachability comes from this lease's own `get` calls.
  const health = getElectronDaemonHealth();
  retries.add(retry);
  health.setConsumerEnabled('workspace_records', true);
  if (automaticRetry?.health !== health) {
    automaticRetry?.unregister();
    automaticRetry = {
      health,
      unregister: health.setAutomaticRetry(probeElectronDaemonSetup),
    };
  }
  const guarded = guardW5RecordPortCalls({
    connect: client,
    owner: owner.signal,
    // A start-class failure since the last reach: refuse without a
    // respawn or a setup timeout per call, until Try again or a reach.
    held: () => health.isLatched(),
    // Like a Files fallback read: shows the notice and latches even when
    // no connection event did; a dropped session (`connection_lost`)
    // stays hidden while the lease restarts the daemon.
    onUnreachable: (tag) => health.noteFallback('workspace_records', tag),
  });
  const observed: W5RecordPortRunner = async (call) => {
    try {
      const result = await guarded(call);
      electronW5RecoveryObservations.result(call, result);
      return result;
    } catch (error) {
      electronW5RecoveryObservations.failure(error);
      throw error;
    }
  };
  return {
    clientInstanceId,
    transport: w5RecordPortTransportOver(observed),
    reattach: retry,
    close: (): void => {
      if (owner.signal.aborted) return;
      owner.abort();
      retries.delete(retry);
      if (retries.size > 0) return;
      health.setConsumerEnabled('workspace_records', false);
      automaticRetry?.unregister();
      automaticRetry = undefined;
    },
  };
}

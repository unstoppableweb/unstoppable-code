import {
  retryPastEndedElectronDaemonLease,
  waitForElectronDaemonRetryLease,
} from './electron-daemon-retry-lease';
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
import { proveW5RecordPort } from './w5-record-port-claim';
import { guardW5RecordPortCalls } from './w5-record-port-guard';

export interface ElectronW5RecordPortLease {
  readonly clientInstanceId: string;
  readonly transport: W5RecordPortTransport;
  reattach(): Promise<boolean>;
  close(): void;
}

const retries = new Set<() => Promise<boolean>>();

export async function retryElectronW5RecordPorts(): Promise<boolean> {
  const results = await Promise.allSettled(
    [...retries].map((retry) => retry()),
  );
  return results.every(
    (result) => result.status === 'fulfilled' && result.value,
  );
}

const probeClientInstanceId = `electron-main:recovery-probe:${randomUUID()}`;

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
    owner.abort();
  }
}

let automaticRetry:
  | { readonly health: ElectronDaemonHealth; readonly unregister: () => void }
  | undefined;

export function leaseElectronW5RecordPort(): ElectronW5RecordPortLease {
  const owner = new AbortController();
  const clientInstanceId = `electron-main:w5-records:${randomUUID()}`;
  const session = async (
    reprobe = false,
  ): Promise<ElectronDaemonSession<ElectronDaemonClient>> => {
    let authorityId: string;
    try {
      ({ authorityId } = await getElectronDaemonFilesContext());
    } catch (error) {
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
    await retryPastEndedElectronDaemonLease(async () =>
      waitForElectronDaemonRetryLease(await session(true)),
    );
    return true;
  };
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
    held: () => health.isLatched(),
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
    transport: w5RecordPortTransportOver(
      proveW5RecordPort({
        run: observed,
        session,
        held: () => owner.signal.aborted || health.isLatched(),
      }),
    ),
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

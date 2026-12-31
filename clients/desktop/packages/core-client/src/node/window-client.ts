import type { CoreClientWindowTicket } from '@canopy/protocol/canopy-core';

import { CanopyClientError } from '../errors';
import {
  createCanopyClientLease,
  type CanopyClientLeasePresence,
  type CanopyLeaseClient,
} from '../lease';
import type { CanopyRuntimeIdentity } from '../types';
import type { CanopyClientEndpoint } from './endpoint';

export interface CanopyWindowAdmission {
  readonly endpoint: Exclude<CanopyClientEndpoint, { kind: 'inMemory' }>;
  readonly ticket: CoreClientWindowTicket;
  readonly runtime: Pick<CanopyRuntimeIdentity, 'runtimeId' | 'daemonEpoch'>;
}

export type CanopyWindowConnection = CanopyLeaseClient & {
  readonly identity: Pick<CanopyRuntimeIdentity, 'runtimeId' | 'daemonEpoch'>;
};

export interface CanopyWindowClientOptions<C extends CanopyWindowConnection> {
  readonly admit: () => Promise<CanopyWindowAdmission | null>;
  readonly connect: (admission: CanopyWindowAdmission) => Promise<C>;
  readonly lease: {
    readonly clientInstanceId: string;
    readonly label: string;
    readonly renewalIntervalMs: number;
    readonly presence: () => CanopyClientLeasePresence;
  };
  readonly onError?: (error: CanopyClientError) => void;
}

export interface CanopyWindowClient<C extends CanopyWindowConnection> {
  readonly client: C;
  readonly signal: AbortSignal;
  checkClock(): void;
  close(): Promise<void>;
}

const KEPT_OFF = (): CanopyClientError =>
  new CanopyClientError({
    kind: 'failed_precondition',
    message: 'The window was not admitted to the daemon.',
    retry: { kind: 'never' },
  });

const OTHER_RUNTIME = (): CanopyClientError =>
  new CanopyClientError({
    kind: 'failed_precondition',
    message: 'The window reached another runtime than its host verified.',
    retry: { kind: 'never' },
  });

export async function connectCanopyWindowClient<
  C extends CanopyWindowConnection,
>(
  options: CanopyWindowClientOptions<C>,
): Promise<CanopyWindowClient<C> | null> {
  const open = async (signal?: AbortSignal): Promise<C> => {
    const admission = await options.admit();
    signal?.throwIfAborted();
    if (!admission) throw KEPT_OFF();
    const client = await options.connect(admission);
    const { runtimeId, daemonEpoch } = client.identity;
    const elsewhere =
      runtimeId !== admission.runtime.runtimeId ||
      daemonEpoch !== admission.runtime.daemonEpoch;
    if (elsewhere || signal?.aborted) {
      await client.close().catch(() => undefined);
      if (elsewhere) throw OTHER_RUNTIME();
      signal?.throwIfAborted();
    }
    return client;
  };
  let first: C;
  try {
    first = await open();
  } catch (error) {
    if (error instanceof CanopyClientError) options.onError?.(error);
    return null;
  }
  const ended = new AbortController();
  const lease = createCanopyClientLease<C>({
    client: first,
    attach: (attempt) => open(attempt.signal),
    identity: {
      clientInstanceId: options.lease.clientInstanceId,
      interfaceKind: 'desktop',
      label: options.lease.label,
    },
    renewalIntervalMs: options.lease.renewalIntervalMs,
    presence: options.lease.presence,
    onError: (error) => {
      options.onError?.(error);
      if (lease.state === 'failed') end();
    },
  });
  const end = (): void => {
    if (ended.signal.aborted) return;
    ended.abort();
    void lease
      .release('normal_shutdown')
      .then(() => lease.client.close())
      .catch(() => undefined);
  };
  try {
    await lease.acquire();
  } catch {
    end();
    return null;
  }
  return {
    get client(): C {
      return lease.client;
    },
    signal: ended.signal,
    checkClock: () => lease.checkClock(),
    close: async () => {
      end();
      await lease.release('normal_shutdown');
    },
  };
}

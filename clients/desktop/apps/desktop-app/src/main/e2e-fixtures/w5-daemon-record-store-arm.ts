import type { W5CommitLogHostPort } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { W5RecordAuthorityOptions } from '@canopy/core-runtime/node/w5/record-port';
import { isE2eBuild } from '../lib/e2e-gate';
import { isW5DaemonFlipCompiled } from '../lib/w5-flip-gate';
import { markE2eStartup } from '../lib/e2e-startup-marks';
import {
  createW5DaemonRecordStore,
  installW5DaemonRecordStoreForTests,
  w5RecordPortTransport,
} from '../lib/w5-daemon-record-store';
import { countingW5HostPort } from '../lib/w5-work-counters';
import { startW5RecordPortLoopback } from './w5-record-port-loopback';

export const W5_STORE_ARMS = ['in-process', 'daemon-record-port'] as const;
export type W5StoreArm = (typeof W5_STORE_ARMS)[number];

export function isW5StoreArm(value: unknown): value is W5StoreArm {
  return W5_STORE_ARMS.some((arm) => arm === value);
}

export function w5StoreArmAuthorityOptions(
  host: W5CommitLogHostPort,
): W5RecordAuthorityOptions {
  return { host };
}

export interface W5StoreArmHandle {
  readonly arm: W5StoreArm;
  shutdown(): Promise<void>;
  restore(): void;
}

export type W5StoreArmStart =
  | { readonly handle: W5StoreArmHandle | null }
  | { readonly refusal: string };

export async function startW5StoreArm(arm: string): Promise<W5StoreArmStart> {
  try {
    return { handle: await installW5StoreArm(arm) };
  } catch (error) {
    return {
      refusal: `The W5 store arm did not start: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function installW5StoreArm(
  arm: string,
  getHost?: () => W5CommitLogHostPort,
): Promise<W5StoreArmHandle | null> {
  if (!isE2eBuild())
    throw new Error('The W5 store arm exists only in E2E builds.');
  if (!isW5StoreArm(arm))
    throw new Error(
      `Unknown W5 store arm "${arm}"; expected ${W5_STORE_ARMS.join(' or ')}.`,
    );
  if (isW5DaemonFlipCompiled())
    throw new Error(
      'The W5 store performance arm cannot run on a W5 flip build; the startup handoff owns the store.',
    );
  if (arm === 'in-process') return null;
  if (!getHost)
    throw new Error(
      'An explicit test host is required; ordinary in-process hosting is retired.',
    );
  const loopback = await startW5RecordPortLoopback(
    w5StoreArmAuthorityOptions(countingW5HostPort(getHost())),
  );
  try {
    const transport = w5RecordPortTransport(
      await loopback.connect('electron-main'),
    );
    await transport.recovery();
    const restore = installW5DaemonRecordStoreForTests(
      createW5DaemonRecordStore({ transport }),
    );
    markE2eStartup('w5StoreReady');
    return { arm, shutdown: () => loopback.close(), restore };
  } catch (error) {
    await loopback.close().catch(() => undefined);
    throw error;
  }
}

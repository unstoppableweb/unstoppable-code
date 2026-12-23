import { randomBytes } from 'node:crypto';
import { CORE_REMOTE_CONTROL_HOST_PAIRING_WINDOW_MS } from '@canopy/protocol/canopy-core';
import type { CanopyObligationRegistry } from '../daemon/leases';
import type { RemoteControlHostKey } from './host-key';
import type { RemoteControlHostStore } from './store';

/**
 * The daemon's one Remote Control host (CAN-10761): its list, its key, its
 * clock and the single pending pairing, shared by every module that serves
 * the host. The pending pairing lives in memory only, as on the desktop: a
 * restart, `disable`, a new pairing or a replaced key ends it, and so does
 * its ten-minute window. While it is pending it holds a daemon obligation,
 * so an idle daemon doesn't exit and drop a link it advertised. Every change
 * runs through `serialized`, so a vault write and the list write it goes
 * with never interleave with another.
 */

const PAIRING_SECRET_BYTES = 32;

export interface RemoteControlHostPendingPairing {
  /** The raw secret; zeroed when the pairing ends. */
  readonly secret: Buffer;
  readonly expiresAt: number;
  readonly workspaceIds: readonly string[];
}

/** Calls `run` after `ms`; returns the cancel. */
export type RemoteControlHostSchedule = (
  ms: number,
  run: () => void,
) => () => void;

export interface RemoteControlHostState {
  readonly store: RemoteControlHostStore;
  readonly key: RemoteControlHostKey;
  readonly now: () => number;
  readonly serialized: <T>(task: () => Promise<T>) => Promise<T>;
  /** The pending pairing, or null once none is pending or it expired. */
  readonly livePairing: () => RemoteControlHostPendingPairing | null;
  /** Opens a pairing, ending any earlier one. */
  readonly openPairing: (
    workspaceIds: readonly string[],
  ) => RemoteControlHostPendingPairing;
  readonly endPairing: () => void;
}

const unrefTimer: RemoteControlHostSchedule = (ms, run) => {
  const timer = setTimeout(run, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

export function createRemoteControlHostState(options: {
  readonly store: RemoteControlHostStore;
  readonly key: RemoteControlHostKey;
  readonly now?: () => number;
  /**
   * The daemon's obligations, bound once its control plane serves (as the
   * pipelines' are); a pairing opened before then holds none.
   */
  readonly obligations?: {
    readonly current?: Pick<CanopyObligationRegistry, 'hold'>;
  };
  readonly schedule?: RemoteControlHostSchedule;
}): RemoteControlHostState {
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? unrefTimer;
  let pending: RemoteControlHostPendingPairing | null = null;
  let releasePending: (() => void) | null = null;
  let tail: Promise<unknown> = Promise.resolve();
  const endPairing = (): void => {
    pending?.secret.fill(0);
    pending = null;
    const release = releasePending;
    releasePending = null;
    release?.();
  };
  return {
    store: options.store,
    key: options.key,
    now,
    serialized: (task) => {
      const run = tail.then(task, task);
      tail = run.catch(() => undefined);
      return run;
    },
    livePairing: () => {
      if (pending !== null && now() >= pending.expiresAt) endPairing();
      return pending;
    },
    openPairing: (workspaceIds) => {
      endPairing();
      const pairing: RemoteControlHostPendingPairing = {
        secret: randomBytes(PAIRING_SECRET_BYTES),
        expiresAt: now() + CORE_REMOTE_CONTROL_HOST_PAIRING_WINDOW_MS,
        workspaceIds: [...workspaceIds],
      };
      const release = options.obligations?.current?.hold(
        'remote control pairing',
      );
      const cancel = schedule(
        CORE_REMOTE_CONTROL_HOST_PAIRING_WINDOW_MS,
        () => {
          if (pending === pairing) endPairing();
        },
      );
      pending = pairing;
      releasePending = (): void => {
        cancel();
        release?.();
      };
      return pairing;
    },
    endPairing,
  };
}

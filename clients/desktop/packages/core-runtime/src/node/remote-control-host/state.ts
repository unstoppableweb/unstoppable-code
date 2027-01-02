import { randomBytes } from 'node:crypto';
import {
  CORE_REMOTE_CONTROL_HOST_PAIRING_WINDOW_MS,
  type CoreRemoteControlHostFile,
} from '@canopy/protocol/canopy-core';
import type { CanopyObligationRegistry } from '../daemon/leases';
import type { RemoteControlHostKey } from './host-key';
import type { RemoteControlHostStore } from './store';

const PAIRING_SECRET_BYTES = 32;

export interface RemoteControlHostPendingPairing {
  readonly secret: Buffer;
  readonly expiresAt: number;
  readonly workspaceIds: readonly string[];
}

export type RemoteControlHostSchedule = (
  ms: number,
  run: () => void,
) => () => void;

export interface RemoteControlHostState {
  readonly store: RemoteControlHostStore;
  readonly key: RemoteControlHostKey;
  readonly now: () => number;
  readonly serialized: <T>(task: () => Promise<T>) => Promise<T>;
  readonly livePairing: () => RemoteControlHostPendingPairing | null;
  readonly openPairing: (
    workspaceIds: readonly string[],
  ) => RemoteControlHostPendingPairing;
  readonly endPairing: () => void;
  readonly onDevicesChanged: (
    listener: (change: RemoteControlHostDevicesChange) => void,
  ) => () => void;
  readonly onHostChanged: (
    listener: (change: RemoteControlHostChange) => void,
  ) => () => void;
}

export interface RemoteControlHostChange {
  readonly enabled: boolean;
  readonly hostPublicKey: string | null;
  readonly devices: CoreRemoteControlHostFile['devices'];
}

export interface RemoteControlHostDevicesChange {
  readonly removed: readonly string[];
  readonly lostProjects: readonly string[];
  readonly disabled: boolean;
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
  const listeners = new Set<(change: RemoteControlHostDevicesChange) => void>();
  const hostListeners = new Set<(change: RemoteControlHostChange) => void>();
  const inner = options.store;
  let order: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const run = order.then(task, task);
    order = run.catch(() => undefined);
    return run;
  };
  const writeOnce = async (file: CoreRemoteControlHostFile): Promise<void> => {
    const before = await inner.read().catch(() => null);
    const kept = new Set(
      file.devices.map((device) => `${device.deviceId}:${device.publicKey}`),
    );
    const lostProject = ({
      deviceId,
      workspaceIds,
    }: CoreRemoteControlHostFile['devices'][number]): boolean => {
      const now = file.devices.find((device) => device.deviceId === deviceId);
      return (
        now !== undefined &&
        workspaceIds.some((id) => !now.workspaceIds.includes(id))
      );
    };
    const change: RemoteControlHostDevicesChange = {
      removed: (before?.devices ?? [])
        .filter((device) => !kept.has(`${device.deviceId}:${device.publicKey}`))
        .map((device) => device.deviceId),
      lostProjects: (before?.devices ?? [])
        .filter(lostProject)
        .map((device) => device.deviceId),
      disabled: before?.enabled !== false && !file.enabled,
    };
    try {
      await inner.write(file);
    } finally {
      if (
        change.removed.length > 0 ||
        change.lostProjects.length > 0 ||
        change.disabled
      )
        for (const listener of Array.from(listeners)) listener(change);
      const host: RemoteControlHostChange = {
        enabled: file.enabled,
        hostPublicKey: file.host?.publicKey ?? null,
        devices: file.devices,
      };
      for (const listener of Array.from(hostListeners)) listener(host);
    }
  };
  const store: RemoteControlHostStore = {
    read: () => exclusive(() => inner.read()),
    write: (file) => exclusive(() => writeOnce(file)),
  };
  const endPairing = (): void => {
    pending?.secret.fill(0);
    pending = null;
    const release = releasePending;
    releasePending = null;
    release?.();
  };
  return {
    store,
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
    onDevicesChanged: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    onHostChanged: (listener) => {
      hostListeners.add(listener);
      return () => void hostListeners.delete(listener);
    },
  };
}

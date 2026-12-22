import { CanopyClientError } from '@canopy/core-client';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_WORKSPACE_FOREIGN_ACTIVITY_GRANTS,
  type CanopyCallerDescriptor,
  type CoreWorkspaceForeignActivityProjection,
  type CoreWorkspaceForeignActivitySyncAction,
  type CoreWorkspaceForeignActivitySyncResult,
} from '@canopy/protocol/canopy-core';
import type { ForeignActivityProjection } from '@canopy/protocol/foreign-activity';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonLeaseActive,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/*
 * CAN-9912 L6: Electron main's daemon route for `core.workspace.foreignActivity.*`.
 * core-daemon is the sole reader and writer of `<dataRoot>/foreign-activity-ledger.json`
 * and answers `foreign-activity:get` on macOS, Linux and Windows with no in-process fallback.
 */

export const DAEMON_FOREIGN_ACTIVITY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export const DAEMON_FOREIGN_ACTIVITY_CALL_TIMEOUT_MS = 10_000;

const GET_OP = 'core.workspace.foreignActivity.get';
const SYNC_OP = 'core.workspace.foreignActivity.sync';
const EVENTS_OP = 'core.workspace.foreignActivity.events';

const owner = new AbortController();

function refuse(
  kind: CanopyClientError['payload']['kind'],
  message: string,
): CanopyClientError {
  return new CanopyClientError({
    kind,
    code: 'core.workspace.foreignActivity.unavailable',
    message,
    retry: { kind: 'never' },
  });
}

export function selectDaemonForeignActivity(
  platform: PlatformOperatingSystem | null = hostOperatingSystem(),
): boolean {
  return (
    platform !== null &&
    DAEMON_FOREIGN_ACTIVITY_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

type ConnectedClient = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>['client'];

async function connectClient(
  clientInstanceId:
    | 'electron-main:foreign-activity'
    | 'electron-main:foreign-activity-events',
  signal: AbortSignal,
): Promise<ConnectedClient> {
  const ctx = await getElectronDaemonFilesContext();
  if (signal.aborted) {
    throw refuse('cancelled', 'Foreign activity daemon call was cancelled.');
  }
  if (!(await isSameDataRoot(ctx.canonicalDataRoot, getDataDir()))) {
    throw refuse(
      'failed_precondition',
      'core-daemon serves a different data root for foreign activity.',
    );
  }
  if (signal.aborted) {
    throw refuse('cancelled', 'Foreign activity daemon call was cancelled.');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId: ctx.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_WORKSPACE_FOREIGN_ACTIVITY_GRANTS.host],
  };
  const { client } = await getElectronDaemonConnections().get(caller, signal);
  return client;
}

async function callDaemon<T>(
  operation: typeof GET_OP | typeof SYNC_OP,
  run: (
    client: ConnectedClient,
    signal: AbortSignal,
    deadlineAt: string,
  ) => Promise<T>,
): Promise<T> {
  if (!selectDaemonForeignActivity()) {
    throw refuse(
      'unavailable',
      'Foreign activity is not routed to core-daemon.',
    );
  }
  const deadlineAt = new Date(
    Date.now() + DAEMON_FOREIGN_ACTIVITY_CALL_TIMEOUT_MS,
  ).toISOString();
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(),
    DAEMON_FOREIGN_ACTIVITY_CALL_TIMEOUT_MS + 2_000,
  );
  timer.unref?.();
  const signal = AbortSignal.any([owner.signal, timeout.signal]);
  try {
    const client = await connectClient(
      'electron-main:foreign-activity',
      signal,
    );
    if (!client.manifest.has('operations', operation)) {
      throw refuse('capability_unavailable', `core-daemon lacks ${operation}.`);
    }
    return await run(client, signal, deadlineAt);
  } finally {
    clearTimeout(timer);
  }
}

function daemonInstanceKey(client: ConnectedClient): string | null {
  return client.identity
    ? `${client.identity.runtimeId}\0${client.identity.daemonEpoch}`
    : null;
}

let lastSyncedDaemonInstanceId: string | null = null;

export function getLastForeignActivityDaemonInstanceId(): string | null {
  return lastSyncedDaemonInstanceId;
}

export function getForeignActivityInDaemon(): Promise<ForeignActivityProjection> {
  return callDaemon(GET_OP, (client, signal, deadlineAt) =>
    client.query(GET_OP, {}, { signal, metadata: { deadlineAt } }),
  );
}

export function syncForeignActivityInDaemon(
  action: CoreWorkspaceForeignActivitySyncAction,
): Promise<CoreWorkspaceForeignActivitySyncResult> {
  return callDaemon(SYNC_OP, async (client, signal, deadlineAt) => {
    const result = await client.instruction(
      SYNC_OP,
      { action },
      { signal, metadata: { deadlineAt } },
    );
    lastSyncedDaemonInstanceId = daemonInstanceKey(client);
    return result;
  });
}

export interface ForeignActivityEventsSessionInfo {
  /** True on every stream open after the first successful stream open. */
  readonly isReconnect: boolean;
  /** Stable per-daemon-process identifier (`runtimeId\0daemonEpoch`), or null when unavailable. */
  readonly daemonInstanceId: string | null;
  /** Monotonic count of opened stream sessions for this subscription (starts at 1). */
  readonly sessionNumber: number;
}

export interface ForeignActivityEventsSubscriptionOptions {
  readonly onSessionOpen?: (session: ForeignActivityEventsSessionInfo) => void;
  readonly reconnectInitialBackoffMs?: number;
  readonly reconnectMaxBackoffMs?: number;
}

/**
 * Subscribe to `core.workspace.foreignActivity.events` on core-daemon.
 * Re-opens the stream when a daemon session ends until unsubscribed, and
 * notifies `onSessionOpen` on every opened daemon session so callers can
 * re-initialize daemon-resident state after a restart.
 */
export function subscribeForeignActivityEventsInDaemon(
  onProjection: (projection: CoreWorkspaceForeignActivityProjection) => void,
  options?: ForeignActivityEventsSubscriptionOptions,
): () => void {
  const controller = new AbortController();
  const initialBackoffMs = options?.reconnectInitialBackoffMs ?? 250;
  const maxBackoffMs = options?.reconnectMaxBackoffMs ?? 5_000;
  let stopped = false;
  let sessionNumber = 0;
  let wakeSleep: (() => void) | null = null;

  const stopLeaseActive = onElectronDaemonLeaseActive((): void => {
    wakeSleep?.();
  });

  const sleep = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      if (stopped || controller.signal.aborted || owner.signal.aborted) {
        resolve();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', done);
        owner.signal.removeEventListener('abort', done);
        if (wakeSleep === done) wakeSleep = null;
        resolve();
      };
      wakeSleep = done;
      const timer = setTimeout(done, ms);
      timer.unref?.();
      controller.signal.addEventListener('abort', done, { once: true });
      owner.signal.addEventListener('abort', done, { once: true });
    });

  const loop = async (): Promise<void> => {
    let backoffMs = initialBackoffMs;
    try {
      while (!stopped && !controller.signal.aborted && !owner.signal.aborted) {
        if (!selectDaemonForeignActivity()) {
          await sleep(1_000);
          continue;
        }
        const signal = AbortSignal.any([owner.signal, controller.signal]);
        try {
          const client = await connectClient(
            'electron-main:foreign-activity-events',
            signal,
          );
          if (stopped || signal.aborted) break;
          if (!client.manifest.has('operations', EVENTS_OP)) {
            break;
          }
          const stream = await client.openStream(EVENTS_OP, {}, { signal });
          backoffMs = initialBackoffMs;
          sessionNumber += 1;
          const daemonInstanceId = daemonInstanceKey(client);
          try {
            options?.onSessionOpen?.({
              isReconnect: sessionNumber > 1,
              daemonInstanceId,
              sessionNumber,
            });
          } catch {
            // A faulty session callback cannot break the stream loop.
          }
          const closeOnAbort = (): void => {
            stream.close();
          };
          signal.addEventListener('abort', closeOnAbort, { once: true });
          try {
            for await (const frame of stream.frames) {
              if (stopped || signal.aborted) break;
              if (frame.kind === 'item') {
                onProjection(frame.item);
              }
            }
          } finally {
            signal.removeEventListener('abort', closeOnAbort);
            stream.close();
          }
        } catch {
          // Transient disconnect or startup race: retry with bounded backoff.
        }
        if (stopped || controller.signal.aborted || owner.signal.aborted) break;
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
      }
    } finally {
      stopLeaseActive();
    }
  };

  void loop();
  return (): void => {
    stopped = true;
    stopLeaseActive();
    controller.abort();
  };
}

import type { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  type TelemetrySyncStatus,
} from '@canopy/desktop-shared/types';
import {
  getTelemetrySyncStatusInDaemon,
  recordTelemetryUserActivityInDaemon,
  subscribeTelemetrySyncSnapshotsInDaemon,
  syncTelemetryNowInDaemon,
} from '../lib/daemon-telemetry-sync-route';
import { sendToWindow } from '../lib/window-send';
import { onIpcMessage, registerIpcHandler } from './register';

const MAX_ACTIVITY_ID_LENGTH = 256;
const SAFE_ACTIVITY_ID_PATTERN = /^[A-Za-z0-9._:@/-]+$/;
const HEARTBEAT_COALESCE_MS = 10_000;
const MAX_COALESCED_HEARTBEAT_KEYS = 256;
const MAX_GLOBAL_HEARTBEATS_PER_WINDOW = 32;
const MAX_IN_FLIGHT_HEARTBEATS = 8;

function isValidActivityId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ACTIVITY_ID_LENGTH &&
    !value.includes('..') &&
    SAFE_ACTIVITY_ID_PATTERN.test(value)
  );
}

/**
 * Bridges core-daemon's single-writer telemetry sync status surface (including
 * the daemon pause monitor's `pausedReason`) to Settings › Privacy and the
 * sidebar account menu (CAN-9905). All three channels route to
 * `core.config.telemetrySync.*` with no in-process fallback writer.
 */
export function registerTelemetrySyncHandlers(
  getWindow: () => BrowserWindow | null,
): void {
  const lastForwardedHeartbeatAt = new Map<string, number>();
  const globalHeartbeatTimestamps: number[] = [];
  let inFlightHeartbeats = 0;

  subscribeTelemetrySyncSnapshotsInDaemon((snapshot) => {
    sendToWindow(
      getWindow(),
      IPC_CHANNELS.telemetrySyncStatusEvent,
      snapshot.status,
    );
  });

  registerIpcHandler(
    IPC_CHANNELS.telemetrySyncGetStatus,
    async (): Promise<TelemetrySyncStatus> => {
      const snapshot = await getTelemetrySyncStatusInDaemon();
      return snapshot.status;
    },
  );

  // "Try again" after a failed sync: upload what is waiting now instead of at
  // the next scheduled retry. Marked user-initiated so repeated presses during
  // an outage never count toward abandoning the batch.
  registerIpcHandler(
    IPC_CHANNELS.telemetrySyncSyncNow,
    async (): Promise<TelemetrySyncStatus> => {
      const snapshot = await syncTelemetryNowInDaemon({ userInitiated: true });
      return snapshot.status;
    },
  );

  // Presence heartbeat (CAN-3195). One-way `on`, not `handle`: there is nothing
  // to return, and the renderer must never await a presence report. Coalesced
  // per (projectId, worktreeId) and globally rate-/concurrency-capped so rapid
  // bursts across distinct keys cannot flood daemon RPCs.
  onIpcMessage(
    IPC_CHANNELS.telemetrySyncRecordActivity,
    (_event, projectId: unknown, worktreeId: unknown) => {
      if (!isValidActivityId(projectId) || !isValidActivityId(worktreeId)) {
        return;
      }
      if (inFlightHeartbeats >= MAX_IN_FLIGHT_HEARTBEATS) {
        return;
      }
      const key = `${projectId}\0${worktreeId}`;
      const now = Date.now();
      const previous = lastForwardedHeartbeatAt.get(key);
      if (previous !== undefined && now - previous < HEARTBEAT_COALESCE_MS) {
        return;
      }
      while (
        globalHeartbeatTimestamps.length > 0 &&
        now - (globalHeartbeatTimestamps[0] ?? 0) >= HEARTBEAT_COALESCE_MS
      ) {
        globalHeartbeatTimestamps.shift();
      }
      if (
        globalHeartbeatTimestamps.length >= MAX_GLOBAL_HEARTBEATS_PER_WINDOW
      ) {
        return;
      }
      globalHeartbeatTimestamps.push(now);
      lastForwardedHeartbeatAt.delete(key);
      lastForwardedHeartbeatAt.set(key, now);
      while (lastForwardedHeartbeatAt.size > MAX_COALESCED_HEARTBEAT_KEYS) {
        const oldest = lastForwardedHeartbeatAt.keys().next();
        if (oldest.done === true) break;
        lastForwardedHeartbeatAt.delete(oldest.value);
      }
      inFlightHeartbeats += 1;
      const done = (): void => {
        inFlightHeartbeats = Math.max(0, inFlightHeartbeats - 1);
      };
      void recordTelemetryUserActivityInDaemon(projectId, worktreeId).then(
        done,
        done,
      );
    },
  );
}

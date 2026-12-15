import { AsyncLocalStorage } from 'node:async_hooks';
import {
  IPC_CHANNELS,
  type DetectedPlansUpdatedEvent,
  type TrackedPlanData,
  type TrackedPlansUpdatedEvent,
} from '@canopy/desktop-shared/types';
import type { DetectedPlan, PlanScope } from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { sendToAllWindows } from '../lib/window-send';

/*
 * `tracked-plans:updated`, or `detected-plans:updated` for a detected-plan
 * write, for a `core.plan.*` write the dispatcher committed. A write through
 * the `tracked-plans:*` IPC projection announces nothing here: those handlers
 * answer the renderer that asked and send their own pushes, as they always
 * did. A `detected-plans:*` write sends its channel's push from here, in the
 * adapter's per-worktree order. A write from any other binding reaches every
 * window.
 */

export type DispatchedPlanChange =
  | { kind: 'upserted'; scope: PlanScope; plan: TrackedPlanData }
  | { kind: 'removed'; scope: PlanScope; planId: string }
  | { kind: 'detected'; scope: PlanScope; entries: DetectedPlan[] };

/**
 * A `detected-plans:*` channel's own push to the window that asked. It runs
 * where the adapter announces the write, inside that worktree's ordered
 * announcements, so a reconciled list never lands before it (CAN-9910).
 */
export type DetectedPlansChannelPush = (
  event: DetectedPlansUpdatedEvent,
) => void;

interface IpcProjection {
  pushDetected?: DetectedPlansChannelPush;
}

const ipcProjection = new AsyncLocalStorage<IpcProjection>();

/**
 * Runs an IPC projection's call, whose writes announce nothing to every
 * window. A detected-plan write announces only through `pushDetected`.
 */
export function withTrackedPlansIpcProjection<Result>(
  call: () => Promise<Result>,
  pushDetected?: DetectedPlansChannelPush,
): Promise<Result> {
  // Async, so a synchronous throw still rejects.
  return ipcProjection.run({ pushDetected }, async () => call());
}

/**
 * Runs `announce` outside any IPC projection: a reconciliation after an
 * uncertain write has no channel push of its own to stand in for it.
 */
export function outsideTrackedPlansIpcProjection(announce: () => void): void {
  ipcProjection.exit(announce);
}

/** Never throws: the write it announces is already durable. */
export function publishDispatchedPlanChange(
  change: DispatchedPlanChange,
): void {
  const projection = ipcProjection.getStore();
  if (change.kind === 'detected') {
    const event: DetectedPlansUpdatedEvent = {
      projectId: change.scope.projectId,
      worktreeId: change.scope.worktreeId,
      entries: change.entries,
    };
    try {
      if (projection) projection.pushDetected?.(event);
      else sendToAllWindows(IPC_CHANNELS.detectedPlansUpdated, event);
    } catch (error) {
      logMainProcessWarn('[detected-plans] update was not published', error);
    }
    return;
  }
  if (projection) return;
  const event: TrackedPlansUpdatedEvent =
    change.kind === 'upserted'
      ? {
          projectId: change.scope.projectId,
          worktreeId: change.scope.worktreeId,
          plan: change.plan,
          change: 'upsert',
        }
      : {
          projectId: change.scope.projectId,
          worktreeId: change.scope.worktreeId,
          planId: change.planId,
          change: 'remove',
        };
  try {
    sendToAllWindows(IPC_CHANNELS.trackedPlansUpdated, event);
  } catch (error) {
    logMainProcessWarn('[tracked-plans] update was not published', error);
  }
}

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

export type DispatchedPlanChange =
  | { kind: 'upserted'; scope: PlanScope; plan: TrackedPlanData }
  | { kind: 'removed'; scope: PlanScope; planId: string }
  | { kind: 'detected'; scope: PlanScope; entries: DetectedPlan[] };

export type DetectedPlansChannelPush = (
  event: DetectedPlansUpdatedEvent,
) => void;

interface IpcProjection {
  pushDetected?: DetectedPlansChannelPush;
}

const ipcProjection = new AsyncLocalStorage<IpcProjection>();

export function withTrackedPlansIpcProjection<Result>(
  call: () => Promise<Result>,
  pushDetected?: DetectedPlansChannelPush,
): Promise<Result> {
  return ipcProjection.run({ pushDetected }, async () => call());
}

export function outsideTrackedPlansIpcProjection(announce: () => void): void {
  ipcProjection.exit(announce);
}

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

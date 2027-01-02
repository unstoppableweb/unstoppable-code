import type { WebContents } from 'electron';
import {
  IPC_CHANNELS,
  type TrackedPlanFileVisibilityRequest,
} from '@canopy/desktop-shared/types';
import { registerIpcHandler } from './register';
import { validateId } from '../lib/validation';
import { hasTrackedPlanStorage } from '../lib/tracked-plan-scope';
import {
  getPlanFileSyncService,
  planFileKey,
  type PlanFileRef,
} from '../lib/plan-file-sync';

const visibilityLeases = new WeakMap<WebContents, Map<string, () => void>>();

function leaseMapFor(sender: WebContents): Map<string, () => void> {
  const existing = visibilityLeases.get(sender);
  if (existing) {
    return existing;
  }
  const leases = new Map<string, () => void>();
  visibilityLeases.set(sender, leases);
  const release = (): void => {
    for (const close of Array.from(leases.values())) close();
    leases.clear();
  };
  sender.once('destroyed', release);
  sender.on('render-process-gone', release);
  sender.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      release();
    }
  });
  return leases;
}

export function registerPlanFileVisibilityHandlers(): void {
  registerIpcHandler<[TrackedPlanFileVisibilityRequest], void>(
    IPC_CHANNELS.trackedPlansFileVisibility,
    (event, request) => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      validateId(request.planId, 'planId');
      validateId(request.consumerId, 'consumerId');
      if (typeof request.visible !== 'boolean') {
        throw new Error('visible must be a boolean');
      }
      if (!hasTrackedPlanStorage(request.projectId)) {
        return;
      }
      const ref: PlanFileRef = {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        planId: request.planId,
      };
      const service = getPlanFileSyncService();
      const ownerId = `${event.sender.id}:${request.consumerId}`;
      const key = `${planFileKey(ref)}:${request.consumerId}`;
      const leases = leaseMapFor(event.sender);
      if (request.visible) {
        leases.set(key, () => service.releaseVisibility(ref, ownerId));
        service.acquireVisibility(ref, ownerId);
      } else {
        leases.delete(key);
        service.releaseVisibility(ref, ownerId);
      }
    },
  );
}

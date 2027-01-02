import type {
  RemoteControlEntityEnvelope,
  RemoteControlPlanSummary,
  TrackedPlanData,
} from '@canopy/desktop-shared/types';
import { worktreeScopedParentLocalId } from '@canopy/protocol/remote-control/shell';

export function toPlanSummary(plan: TrackedPlanData): RemoteControlPlanSummary {
  return {
    workspaceLocalId: plan.projectId,
    worktreeLocalId: plan.worktreeId,
    planId: plan.id,
    title: plan.title,
    status: plan.reviewStatus,
    source: plan.source,
    ...(plan.source === 'imported' && plan.sourceFilePath
      ? { sourceFilePath: plan.sourceFilePath }
      : {}),
    updatedAt: plan.updatedAt,
  };
}

export function planToRemoteControlEntity(
  plan: RemoteControlPlanSummary,
): RemoteControlEntityEnvelope {
  return {
    entityType: 'plan',
    localId: plan.planId,
    parentLocalId: worktreeScopedParentLocalId(
      plan.workspaceLocalId,
      plan.worktreeLocalId,
    ),
    payload: plan,
  };
}

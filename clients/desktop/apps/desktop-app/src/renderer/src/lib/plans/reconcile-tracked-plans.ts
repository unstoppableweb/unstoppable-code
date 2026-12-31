import { useActivityStore } from '@/stores/activityStore';
import {
  chatFailurePlace,
  raiseActionFailure,
  worktreeFailurePlace,
} from '@/stores/actionFailureStore';

export interface PlanReviewScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId?: string;
}

export async function reconcileTrackedPlans(
  scope: PlanReviewScope,
): Promise<boolean> {
  try {
    await useActivityStore
      .getState()
      .loadTrackedPlans(scope.projectId, scope.worktreeId);
    return true;
  } catch (error) {
    const { projectId, worktreeId, chatId } = scope;
    raiseActionFailure(
      chatId === undefined
        ? worktreeFailurePlace(scope)
        : chatFailurePlace({ projectId, worktreeId, chatId }),
      {
        source: 'plan-status-refresh',
        message: "Couldn't refresh the plan's status.",
        caught: error,
        retry: () => reconcileTrackedPlans(scope),
      },
    );
    return false;
  }
}

export async function reconcileExecutedPlan(
  scope: PlanReviewScope,
  planId: string,
): Promise<void> {
  useActivityStore
    .getState()
    .noteTrackedPlanWrite(scope.projectId, scope.worktreeId, planId);
  await reconcileTrackedPlans(scope);
}

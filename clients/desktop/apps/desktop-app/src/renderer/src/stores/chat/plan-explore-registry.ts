import { useActivityStore } from '../activityStore';

export { isRetiredPlanChatScope } from '@canopy/desktop-shared/lib/retired-chat-scopes';

export function findPlanExploreTarget(
  planId: string,
): { projectId: string; worktreeId: string } | null {
  const trackedPlans = useActivityStore.getState().trackedPlans;
  for (const plans of Object.values(trackedPlans)) {
    const plan = plans.find((entry) => entry.id === planId);
    if (plan) {
      return { projectId: plan.projectId, worktreeId: plan.worktreeId };
    }
  }
  return null;
}

export function isVisiblePlanExploreChat(
  _projectId: string,
  _worktreeId: string,
): boolean {
  void _projectId;
  void _worktreeId;
  return false;
}

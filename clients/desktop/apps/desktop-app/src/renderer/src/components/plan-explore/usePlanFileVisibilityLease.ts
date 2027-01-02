import { useEffect, useState } from 'react';

export interface PlanFileVisibilityRef {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly planId: string;
}

function sendPlanFileVisibility(
  ref: PlanFileVisibilityRef,
  consumerId: string,
  visible: boolean,
): void {
  window.api.activity.plans
    .setFileVisibility({ ...ref, consumerId, visible })
    .catch(() => undefined);
}

export function usePlanFileVisibilityLease(
  ref: PlanFileVisibilityRef | null,
  visible: boolean,
): void {
  const [consumerId] = useState(() => crypto.randomUUID());
  const projectId = ref?.projectId;
  const worktreeId = ref?.worktreeId;
  const planId = ref?.planId;

  useEffect(() => {
    if (
      !visible ||
      projectId === undefined ||
      worktreeId === undefined ||
      planId === undefined
    ) {
      return undefined;
    }
    const leased: PlanFileVisibilityRef = { projectId, worktreeId, planId };
    sendPlanFileVisibility(leased, consumerId, true);
    return (): void => {
      sendPlanFileVisibility(leased, consumerId, false);
    };
  }, [visible, projectId, worktreeId, planId, consumerId]);
}

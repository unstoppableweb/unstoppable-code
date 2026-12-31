import { useCallback, useEffect } from 'react';
import type { PlanFileVisibilityRef } from '@/components/plan-explore/usePlanFileVisibilityLease';
import { useActivePlanStore } from '@/stores/activePlanStore';

export function useActivePlanRegistration(
  ref: PlanFileVisibilityRef | null,
  active: boolean,
): () => void {
  const projectId = ref?.projectId;
  const worktreeId = ref?.worktreeId;
  const planId = ref?.planId;

  useEffect(() => {
    if (
      projectId === undefined ||
      worktreeId === undefined ||
      planId === undefined
    ) {
      return undefined;
    }
    const scope = { projectId, worktreeId };
    useActivePlanStore.getState().mountView(scope, planId);
    return (): void => {
      useActivePlanStore.getState().unmountView(scope, planId);
    };
  }, [projectId, worktreeId, planId]);

  const markActive = useCallback((): void => {
    if (
      projectId === undefined ||
      worktreeId === undefined ||
      planId === undefined
    ) {
      return;
    }
    useActivePlanStore.getState().markActive({ projectId, worktreeId }, planId);
  }, [projectId, worktreeId, planId]);

  useEffect(() => {
    if (active) {
      markActive();
    }
  }, [active, markActive]);

  return markActive;
}

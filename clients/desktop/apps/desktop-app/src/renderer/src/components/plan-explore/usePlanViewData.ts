import { useCallback, useEffect, useState } from 'react';
import type { TrackedPlanData } from '@canopy/desktop-shared/types';
import { hasVisiblePlanShare } from '@/components/shared/planShareLabel';
import { useActivityStore } from '@/stores/activityStore';
import { planViewKey } from '@/stores/planViewStore';

export type PlanViewData =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly plan: TrackedPlanData }
  | { readonly status: 'missing' }
  | { readonly status: 'error'; readonly retry: () => void };

const LOADING: PlanViewData = { status: 'loading' };
const MISSING: PlanViewData = { status: 'missing' };

interface PlanFetchFailure {
  readonly target: string;
  readonly status: 'missing' | 'error';
}

export function usePlanViewData(
  scope: { readonly projectId: string; readonly worktreeId: string },
  planId: string,
): PlanViewData {
  const { projectId, worktreeId } = scope;
  const listKey = `${projectId}/${worktreeId}`;
  const targetKey = planViewKey(projectId, worktreeId, planId);
  const plan = useActivityStore(
    (state) =>
      state.trackedPlans[listKey]?.find((entry) => entry.id === planId) ?? null,
  );
  const inventoryLoaded = useActivityStore(
    (state) => state.trackedPlanInventoryLoaded[listKey] === true,
  );
  const ensureTrackedPlanLoaded = useActivityStore(
    (state) => state.ensureTrackedPlanLoaded,
  );
  const [failure, setFailure] = useState<PlanFetchFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  const hasPlan = plan !== null;

  useEffect(() => {
    if (hasPlan || inventoryLoaded) {
      return;
    }
    let cancelled = false;
    const report = (status: PlanFetchFailure['status']): void => {
      if (!cancelled) {
        setFailure({ target: targetKey, status });
      }
    };
    void ensureTrackedPlanLoaded(projectId, worktreeId, planId).then(
      (loaded) => {
        if (!loaded) {
          report('missing');
        }
      },
      () => {
        report('error');
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [
    hasPlan,
    inventoryLoaded,
    ensureTrackedPlanLoaded,
    projectId,
    worktreeId,
    planId,
    targetKey,
    attempt,
  ]);

  const retry = useCallback((): void => {
    setFailure(null);
    setAttempt((current) => current + 1);
  }, []);

  if (plan) {
    return { status: 'ready', plan };
  }
  if (inventoryLoaded) {
    return MISSING;
  }
  if (failure?.target === targetKey) {
    return failure.status === 'missing' ? MISSING : { status: 'error', retry };
  }
  return LOADING;
}

const sharedPullHolders = new Map<string, number>();

export function useSharedPlanCommentPull(plan: TrackedPlanData | null): void {
  const isShared = plan !== null && hasVisiblePlanShare(plan);
  const projectId = plan?.projectId;
  const worktreeId = plan?.worktreeId;
  const planId = plan?.id;

  useEffect(() => {
    if (!isShared || !projectId || !worktreeId || !planId) {
      return;
    }
    const key = planViewKey(projectId, worktreeId, planId);
    const holders = sharedPullHolders.get(key) ?? 0;
    sharedPullHolders.set(key, holders + 1);
    if (holders === 0) {
      void window.api.activity.plans
        .refreshComments({ projectId, worktreeId, planId })
        .catch(() => {});
    }
    return (): void => {
      const remaining = (sharedPullHolders.get(key) ?? 1) - 1;
      if (remaining > 0) {
        sharedPullHolders.set(key, remaining);
      } else {
        sharedPullHolders.delete(key);
      }
    };
  }, [isShared, projectId, worktreeId, planId]);
}

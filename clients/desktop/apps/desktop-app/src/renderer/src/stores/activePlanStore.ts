import { create } from 'zustand';
import type { ChatActivePlanContext } from '@canopy/desktop-shared/types';
import { isSyntheticChatTarget } from './chat/surface';
import { planViewKey } from './planViewStore';

export interface ActivePlanScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface ActivePlanState {
  activeByWorktree: Record<string, string>;
  viewCounts: Record<string, number>;
  viewedRevisions: Record<string, number>;
  mountView: (scope: ActivePlanScope, planId: string) => void;
  unmountView: (scope: ActivePlanScope, planId: string) => void;
  markActive: (scope: ActivePlanScope, planId: string) => void;
  setViewedRevision: (
    scope: ActivePlanScope,
    planId: string,
    revisionNumber: number | null,
  ) => void;
}

function worktreeKey(scope: ActivePlanScope): string {
  return `${scope.projectId}/${scope.worktreeId}`;
}

function withoutKey<T>(
  record: Record<string, T>,
  key: string,
): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

export const useActivePlanStore = create<ActivePlanState>((set) => ({
  activeByWorktree: {},
  viewCounts: {},
  viewedRevisions: {},

  mountView: (scope, planId): void => {
    const key = planViewKey(scope.projectId, scope.worktreeId, planId);
    set((state) => ({
      viewCounts: {
        ...state.viewCounts,
        [key]: (state.viewCounts[key] ?? 0) + 1,
      },
    }));
  },

  unmountView: (scope, planId): void => {
    const key = planViewKey(scope.projectId, scope.worktreeId, planId);
    const wKey = worktreeKey(scope);
    set((state) => {
      const current = state.viewCounts[key] ?? 0;
      if (current <= 0) {
        return state;
      }
      if (current > 1) {
        return {
          viewCounts: { ...state.viewCounts, [key]: current - 1 },
        };
      }
      return {
        viewCounts: withoutKey(state.viewCounts, key),
        viewedRevisions: withoutKey(state.viewedRevisions, key),
        activeByWorktree:
          state.activeByWorktree[wKey] === planId
            ? withoutKey(state.activeByWorktree, wKey)
            : state.activeByWorktree,
      };
    });
  },

  markActive: (scope, planId): void => {
    const key = planViewKey(scope.projectId, scope.worktreeId, planId);
    const wKey = worktreeKey(scope);
    set((state) => {
      if (state.activeByWorktree[wKey] === planId) {
        return state;
      }
      if (!state.viewCounts[key]) {
        return state;
      }
      return {
        activeByWorktree: { ...state.activeByWorktree, [wKey]: planId },
      };
    });
  },

  setViewedRevision: (scope, planId, revisionNumber): void => {
    const key = planViewKey(scope.projectId, scope.worktreeId, planId);
    set((state) => {
      const current = state.viewedRevisions[key];
      if (revisionNumber === null) {
        return current === undefined
          ? state
          : { viewedRevisions: withoutKey(state.viewedRevisions, key) };
      }
      return current === revisionNumber
        ? state
        : {
            viewedRevisions: {
              ...state.viewedRevisions,
              [key]: revisionNumber,
            },
          };
    });
  },
}));

export function captureActivePlanContext(
  scope: ActivePlanScope | null | undefined,
): ChatActivePlanContext | undefined {
  if (!scope || isSyntheticChatTarget(scope.projectId, scope.worktreeId)) {
    return undefined;
  }
  const state = useActivePlanStore.getState();
  const planId = state.activeByWorktree[worktreeKey(scope)];
  if (!planId) {
    return undefined;
  }
  const key = planViewKey(scope.projectId, scope.worktreeId, planId);
  const viewedRevisionNumber = state.viewedRevisions[key];
  return viewedRevisionNumber === undefined
    ? { planId }
    : { planId, viewedRevisionNumber };
}

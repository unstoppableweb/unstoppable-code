import { create } from 'zustand';
import type { ActivitySectionId } from '@canopy/desktop-shared/types';

export interface ActivitySectionRevealState {
  expandRequests: Record<string, Partial<Record<ActivitySectionId, number>>>;
  requestSectionExpand: (
    worktreeKey: string,
    sectionId: ActivitySectionId,
  ) => void;
}

let lastExpandRequestId = 0;

export const useActivitySectionRevealStore = create<ActivitySectionRevealState>(
  (set) => ({
    expandRequests: {},
    requestSectionExpand: (worktreeKey, sectionId): void => {
      lastExpandRequestId += 1;
      const requestId = lastExpandRequestId;
      set((state) => ({
        expandRequests: {
          ...state.expandRequests,
          [worktreeKey]: {
            ...state.expandRequests[worktreeKey],
            [sectionId]: requestId,
          },
        },
      }));
    },
  }),
);

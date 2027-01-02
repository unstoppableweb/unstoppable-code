import { create } from 'zustand';
import type { ActivitySectionId } from '@canopy/desktop-shared/types';

type RevealableSection = ActivitySectionId | 'bot-work';

export interface ActivitySectionRevealState {
  expandRequests: Record<string, Partial<Record<RevealableSection, number>>>;
  requestSectionExpand: (
    worktreeKey: string,
    sectionId: RevealableSection,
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

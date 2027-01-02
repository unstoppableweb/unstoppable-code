import { create } from 'zustand';
import { useProjectsStore } from './projectsStore';
import type { AppAdvisorRepoRulesModalSource } from '@canopy/desktop-shared/types';
import type { RepoRulesProjectDecision } from '@canopy/ui-app/repo-rules';
import {
  evaluateEditorSetupGate,
  mergeRepoRulesOffer,
  withRepoRulesDecision,
  type RepoRulesOffer,
} from '@/components/repo-rules/editorSetupCompletionGate';

export interface RepoRulesModalTarget {
  source: AppAdvisorRepoRulesModalSource;
  workspaceId?: string;
  workspaceIds?: readonly string[];
}

interface RepoRulesModalStore {
  target: RepoRulesModalTarget | null;
  openCount: number;
  offer: RepoRulesOffer | null;
  offerMemberships: Readonly<Record<string, readonly string[]>>;
  open: (target: RepoRulesModalTarget) => void;
  close: () => void;
  recordOfferDecision: (
    workspaceId: string,
    decision: RepoRulesProjectDecision,
  ) => void;
}

export const useRepoRulesModalStore = create<RepoRulesModalStore>((set) => ({
  target: null,
  openCount: 0,
  offer: null,
  offerMemberships: {},
  open: (target): void =>
    set((state) => {
      if (target.workspaceId !== undefined || !target.workspaceIds)
        return { target, openCount: state.openCount + 1 };
      const codeIds = new Set(
        useProjectsStore
          .getState()
          .projects.filter((project) => project.type !== 'cowork')
          .map((project) => project.id),
      );
      const key = JSON.stringify(
        Array.from(new Set(target.workspaceIds)).sort(),
      );
      const members =
        state.offerMemberships[key] ??
        target.workspaceIds.filter((id) => codeIds.has(id));
      const pending =
        state.offer !== null &&
        evaluateEditorSetupGate(
          state.offer,
          repoRulesOfferEligibleIds(codeIds),
        ) === 'pending';
      const offer = mergeRepoRulesOffer(
        pending
          ? state.offer
          : { memberIds: [], decisions: state.offer?.decisions ?? {} },
        members,
      );
      return {
        target,
        openCount: state.openCount + 1,
        offer,
        offerMemberships: { ...state.offerMemberships, [key]: members },
      };
    }),
  close: (): void => set({ target: null }),
  recordOfferDecision: (workspaceId, decision): void =>
    set((state) =>
      state.offer
        ? { offer: withRepoRulesDecision(state.offer, workspaceId, decision) }
        : {},
    ),
}));

export function repoRulesOfferEligibleIds(
  codeIds: ReadonlySet<string>,
): ReadonlySet<string> {
  const { failedWorkspaceIds, isLoading } = useProjectsStore.getState();
  const ids = new Set(codeIds);
  for (const id of useRepoRulesModalStore.getState().offer?.memberIds ?? [])
    if (isLoading || failedWorkspaceIds.has(id)) ids.add(id);
  return ids;
}

export function openRepoRulesModal(target: RepoRulesModalTarget): void {
  useRepoRulesModalStore.getState().open(target);
}

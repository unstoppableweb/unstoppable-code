import { create } from 'zustand';

export type GitHubConnectOfferKind =
  | 'push'
  | 'pr'
  | 'org-project-setup'
  | 'home-link-add-project';

export interface GitHubActionContinuation {
  operationId: string;
  kind: 'push' | 'pr';
  source?: 'manual' | 'chat';
  telemetryRepoCount?: number;
  projectId: string;
  worktreeId: string;
  repoIds?: string[];
  expectedHeadBranch: string | null;
  expectedHeadBranches?: Record<string, string>;
  establishUpstream?: boolean;
  pullFirst?: boolean;
  skipCommit?: boolean;
  repoCommitPrepared?: Record<string, boolean>;
  pushCompletedRepoIds?: string[];
}

export interface OrgProjectSetupContinuation {
  operationId: string;
  kind: 'org-project-setup';
  projectId: string;
  destinationRoot?: string;
  accountEpoch: number;
}

export interface HomeLinkAddProjectContinuation {
  operationId: string;
  kind: 'home-link-add-project';
  resume: 'resolve' | 'send';
  linkKey?: string;
  draftText?: string;
  failureMessage?: string;
}

export type GitHubConnectContinuation =
  | GitHubActionContinuation
  | OrgProjectSetupContinuation
  | HomeLinkAddProjectContinuation;

export function isGitHubActionContinuation(
  continuation: GitHubConnectContinuation,
): continuation is GitHubActionContinuation {
  return continuation.kind === 'push' || continuation.kind === 'pr';
}

export type GitHubConnectOfferPhase = 'offered' | 'settling' | 'retrying';

export interface GitHubConnectOffer {
  continuation: GitHubConnectContinuation;
  phase: GitHubConnectOfferPhase;
}

export type GitHubConnectOfferRequestResult = 'offered' | 'coalesced' | 'busy';

interface GitHubConnectOfferState {
  offer: GitHubConnectOffer | null;
  requestOffer: (
    continuation: GitHubConnectContinuation,
  ) => GitHubConnectOfferRequestResult;
  beginSettle: (operationId: string) => boolean;
  claimRetry: (operationId: string) => GitHubConnectContinuation | null;
  clearOffer: (operationId?: string) => void;
}

export const useGitHubConnectOfferStore = create<GitHubConnectOfferState>(
  (set, get) => ({
    offer: null,

    requestOffer: (continuation): GitHubConnectOfferRequestResult => {
      const current = get().offer;
      if (current) {
        return current.continuation.operationId === continuation.operationId
          ? 'coalesced'
          : 'busy';
      }
      set({ offer: { continuation, phase: 'offered' } });
      return 'offered';
    },

    beginSettle: (operationId): boolean => {
      const current = get().offer;
      if (
        current?.phase !== 'offered' ||
        current.continuation.operationId !== operationId
      ) {
        return false;
      }
      set({ offer: { ...current, phase: 'settling' } });
      return true;
    },

    claimRetry: (operationId): GitHubConnectContinuation | null => {
      const current = get().offer;
      if (
        current?.phase !== 'settling' ||
        current.continuation.operationId !== operationId
      ) {
        return null;
      }
      set({ offer: { ...current, phase: 'retrying' } });
      return current.continuation;
    },

    clearOffer: (operationId): void => {
      const current = get().offer;
      if (!current) return;
      if (
        operationId !== undefined &&
        current.continuation.operationId !== operationId
      ) {
        return;
      }
      set({ offer: null });
    },
  }),
);

export function hasPendingGitHubConnectOffer(
  projectId: string,
  worktreeId: string,
): boolean {
  const continuation =
    useGitHubConnectOfferStore.getState().offer?.continuation;
  return (
    continuation !== undefined &&
    isGitHubActionContinuation(continuation) &&
    continuation.projectId === projectId &&
    continuation.worktreeId === worktreeId
  );
}

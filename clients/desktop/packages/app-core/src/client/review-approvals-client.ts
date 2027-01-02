import type {
  ReviewApprovalReadinessInput,
  ReviewApprovalReadinessResult,
} from '@canopy/protocol/settings';

export type ReviewApprovalLinkStart = 'linked' | 'leaving' | 'handoff';

export type ReviewApprovalLinkResume = 'none' | 'linked' | 'failed';

export interface ReviewApprovalsClient {
  readiness(
    input: ReviewApprovalReadinessInput,
    signal?: AbortSignal,
  ): Promise<ReviewApprovalReadinessResult>;
  startLink(input: { returnTo: string }): Promise<ReviewApprovalLinkStart>;
  resumeLink(): Promise<ReviewApprovalLinkResume>;
  subscribeAccountChange?(listener: () => void): () => void;
}

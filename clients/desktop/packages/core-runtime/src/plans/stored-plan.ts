/** The v1 tracked-plans file's records, as the plan engine stores them. */
export type StoredPlanReviewStatus = 'pending' | 'approved' | 'dismissed';
export type StoredPlanEditSource = 'agent' | 'pipeline';

export interface StoredPlanRevision {
  readonly [field: string]: unknown;
  revisionNumber: number;
  content: string;
  source: string;
  reviewStatus: StoredPlanReviewStatus;
  createdAt: string;
  approvedAt?: string;
  dismissedAt?: string;
  proposalRequestId?: string;
}

export interface StoredPlan {
  readonly [field: string]: unknown;
  id: string;
  projectId: string;
  worktreeId: string;
  source: string;
  title: string;
  content: string;
  reviewStatus: StoredPlanReviewStatus;
  createdAt: string;
  updatedAt: string;
  latestRevisionNumber: number;
  revisions: StoredPlanRevision[];
  linkedExecutionIds: string[];
  approvedAt?: string;
  dismissedAt?: string;
  hidden?: boolean;
  proposalChatId?: string;
  lastEditSource?: StoredPlanEditSource;
  sourceFilePath?: string;
  sourceRepoId?: string;
}

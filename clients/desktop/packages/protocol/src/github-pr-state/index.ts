import type { RemoteControlPrMergeQueuePhase as PrMergeQueuePhase } from '../remote-control/shell';

export type CheckStatus =
  | 'passing'
  | 'failing'
  | 'pending'
  | 'neutral'
  | 'none';

export interface PrMergeQueueMembership {
  inQueue: boolean;
  entryId: string | null;
  phase?: PrMergeQueuePhase;
  enqueuedAt: string | null;
  position: number | null;
}

export interface PrMergeQueueTimelineEvent {
  type: 'added' | 'removed';
  id: string;
  createdAt: string;
  reason?: string | null;
}

export type PrMergeQueueHistory =
  | {
      status: 'complete';
      filteredCount: number;
      firstIndex: number;
      events: PrMergeQueueTimelineEvent[];
    }
  | { status: 'unavailable' };

export interface PrMergeQueueCursor {
  count: number;
  lastEventId: string | null;
}

export interface PrMergeQueuePendingExit {
  heldFor: 'merged_reason' | 'confirm';
  entryId: string | null;
  observedAt: string;
  samples: number;
  removedAt: string | null;
  reason: string | null;
  removals?: number;
}

export interface PrMergeQueueEnteredRecord {
  entryId: string | null;
  enqueuedAt: string | null;
  phase: PrMergeQueuePhase;
  position: number | null;
  reentry: boolean;
  observedAt: string;
}

export interface PrMergeQueueRemovedRecord {
  entryId: string | null;
  removedAt: string | null;
  reason: string | null;
  evidence: 'timeline' | 'entry_changed' | 'membership';
  requeued: boolean;
  removals?: number;
  observedAt: string;
}

export interface PrMergeQueueSnapshot {
  required: boolean;
  membership: PrMergeQueueMembership;
  history?: PrMergeQueueHistory;
  cursor?: PrMergeQueueCursor;
  pendingExit?: PrMergeQueuePendingExit;
  lastEntered?: PrMergeQueueEnteredRecord;
  lastRemoved?: PrMergeQueueRemovedRecord;
}

export interface GitHubActorSnapshot {
  login: string;
  id: number | null;
  nodeId: string | null;
  htmlUrl: string | null;
  apiUrl: string | null;
}

export interface GitHubLabelSnapshot {
  id: number;
  nodeId: string | null;
  name: string;
  color: string;
  description: string | null;
}

export interface GitHubIssueCommentSnapshot {
  id: number;
  nodeId: string | null;
  htmlUrl: string | null;
  apiUrl: string | null;
  author: GitHubActorSnapshot | null;
  authorAssociation: string | null;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface GitHubReviewSnapshot {
  id: number;
  nodeId: string | null;
  htmlUrl: string | null;
  apiUrl: string | null;
  author: GitHubActorSnapshot | null;
  state: string;
  body: string;
  commitId: string | null;
  submittedAt: string | null;
}

export interface GitHubReviewCommentSnapshot {
  id: number;
  nodeId: string | null;
  htmlUrl: string | null;
  apiUrl: string | null;
  pullRequestReviewId: number | null;
  inReplyToId: number | null;
  author: GitHubActorSnapshot | null;
  authorAssociation: string | null;
  body: string;
  path: string;
  commitId: string | null;
  originalCommitId: string | null;
  diffHunk: string | null;
  line: number | null;
  originalLine: number | null;
  startLine: number | null;
  originalStartLine: number | null;
  side: string | null;
  startSide: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GitHubCheckSnapshot {
  id: number;
  name: string;
  appSlug: string | null;
  appName: string | null;
  status: CheckStatus;
  rawStatus: string;
  conclusion: string | null;
  detailsUrl: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface GitHubMergeConflictSnapshot {
  hasConflicts: boolean;
  mergeable: boolean | null;
  mergeableState: string | null;
}

export interface PersistedPrSnapshotFileV1 {
  version: 1;
  provider: 'github';
  capturedAt: string;
  credentialScope?: string;
  includesComments: boolean;
  includesReviews: boolean;
  includesReviewComments: boolean;
  repository: {
    owner: string;
    name: string;
    fullName: string;
  };
  branch: {
    currentName: string;
    headRefName: string;
    baseRefName: string;
    headSha: string;
    baseSha: string | null;
  };
  pr: {
    id: number;
    number: number;
    nodeId: string | null;
    htmlUrl: string;
    apiUrl: string | null;
    state: 'open' | 'closed' | 'merged' | 'draft';
    isDraft: boolean;
    title: string;
    body: string;
    author: GitHubActorSnapshot | null;
    createdAt: string;
    updatedAt: string;
    mergedAt: string | null;
    closedAt: string | null;
    mergeCommitSha: string | null;
    mergedBy: GitHubActorSnapshot | null;
    isCrossRepository: boolean;
    labels: GitHubLabelSnapshot[];
    assignees: GitHubActorSnapshot[];
    requestedReviewers: GitHubActorSnapshot[];
  };
  issueComments: GitHubIssueCommentSnapshot[];
  reviews: GitHubReviewSnapshot[];
  reviewComments: GitHubReviewCommentSnapshot[];
  checks?: {
    headSha: string;
    items: GitHubCheckSnapshot[];
  };
  mergeConflicts?: GitHubMergeConflictSnapshot;
  mergeQueue?: PrMergeQueueSnapshot;
}

export interface PrTrackingStateFile {
  version: 1;
  branchName: string;
  syncedAt: string;
  currentPrId: number | null;
  snapshotCompleteness: {
    includesComments: boolean;
    includesReviews: boolean;
    includesReviewComments: boolean;
  };
}

export type PrMergeQueueHookTriggerName =
  | 'pr:queue:removed'
  | 'pr:queue:entered';

export interface PrMergeQueueHookSampleInput {
  previous?: PrMergeQueueSnapshot;
  next?: PrMergeQueueSnapshot;
  prState: 'open' | 'merged' | 'closed';
  observedAt: string;
  previousObservedAt: string;
}

export interface PrMergeQueueHookSample {
  triggers: PrMergeQueueHookTriggerName[];
  mergeQueue: PrMergeQueueSnapshot | undefined;
}

export const SINGLE_REPO_USAGE_REPO_ID = '__single_repo__';

// Structural mirrors of the desktop-shared GitHub snapshot types that the
// core-runtime PR state module reads and writes (CAN-4176 PR 5). The originals
// stay in desktop-shared. The Electron host adapter checks both ways that each
// mirror and its original are mutually assignable, so any drift fails type
// checking. A follow-up collapses the mirror into one definition.
import type { RemoteControlPrMergeQueuePhase as PrMergeQueuePhase } from '../remote-control/shell';

export type CheckStatus =
  | 'passing'
  | 'failing'
  | 'pending'
  | 'neutral'
  | 'none';

export interface PrMergeQueueMembership {
  inQueue: boolean;
  /** GitHub `MergeQueueEntry.id`; a new entry is created on every enqueue. */
  entryId: string | null;
  /** Absent when the PR is not queued. */
  phase?: PrMergeQueuePhase;
  enqueuedAt: string | null;
  position: number | null;
}

export interface PrMergeQueueTimelineEvent {
  type: 'added' | 'removed';
  id: string;
  createdAt: string;
  /** GitHub's removal reason (for example `merged`, `failed_checks`). */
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
  /** Filtered timeline count already interpreted. */
  count: number;
  /** Id of the newest interpreted timeline event, used to verify continuity. */
  lastEventId: string | null;
}

export interface PrMergeQueuePendingExit {
  heldFor: 'merged_reason' | 'confirm';
  /** Entry that was left. */
  entryId: string | null;
  /** Sample that first saw the exit. */
  observedAt: string;
  /** Open samples seen since; a held `merged` removal is released after 2. */
  samples: number;
  /** Removal details to report if the hold is released. */
  removedAt: string | null;
  reason: string | null;
  /** Timeline removals folded into a held `merged` removal; absent means 1. */
  removals?: number;
}

export interface PrMergeQueueEnteredRecord {
  entryId: string | null;
  enqueuedAt: string | null;
  phase: PrMergeQueuePhase;
  position: number | null;
  reentry: boolean;
  /** Snapshot `capturedAt` of the sample that reported it. */
  observedAt: string;
}

export interface PrMergeQueueRemovedRecord {
  /** Entry that was left. */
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
  /** The fetched timeline; never persisted. */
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
  /** Opaque account and credential that fetched this snapshot; absent on legacy files. */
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
  /** Read for open and draft PRs, so a draft conversion can report a dequeue; older snapshots omit it. */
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
  /** Stored state; absent for a first sample, a new PR, or older snapshots. */
  previous?: PrMergeQueueSnapshot;
  /** This sample's read; absent when queue state is unknown. */
  next?: PrMergeQueueSnapshot;
  /** Draft PRs are `open`. */
  prState: 'open' | 'merged' | 'closed';
  observedAt: string;
  previousObservedAt: string;
}

export interface PrMergeQueueHookSample {
  triggers: PrMergeQueueHookTriggerName[];
  /** State to store; never carries `history`. */
  mergeQueue: PrMergeQueueSnapshot | undefined;
}

/** Mirror of desktop-shared's `SINGLE_REPO_USAGE_REPO_ID`; the adapter checks both literals match. */
export const SINGLE_REPO_USAGE_REPO_ID = '__single_repo__';

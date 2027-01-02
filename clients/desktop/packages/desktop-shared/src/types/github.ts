import type { PullRequestActivity } from '@canopy/protocol/pull-requests';
import type { RemoteControlPullRequestCheckExecutionState } from '@canopy/protocol/remote-control/shell';
import type {
  PrMergeQueueCursor,
  PrMergeQueueHistory,
  PrMergeQueueMembership,
  PrMergeQueuePendingExit,
  PrMergeQueuePhase,
} from '@canopy/protocol/app-advisor-watchers/merge-queue';
export {
  isPrMergeQueuePhase,
  toPrMergeQueuePhase,
  type PrMergeQueueCursor,
  type PrMergeQueueHistory,
  type PrMergeQueueKnownPhase,
  type PrMergeQueueMembership,
  type PrMergeQueuePendingExit,
  type PrMergeQueuePhase,
  type PrMergeQueueTimelineEvent,
} from '@canopy/protocol/app-advisor-watchers/merge-queue';
import type { AppError } from '@canopy/protocol/app-errors';
import type { SplitPlanIssue } from './pr-split-plan';
import type { MergeQueueAgentHandling } from '@canopy/protocol/preferences';
import type { SplitPrBlocker } from '@canopy/agent-transcript/chat-state/github';
export type { SplitPrBlocker } from '@canopy/agent-transcript/chat-state/github';

export type { MergeQueueAgentHandling } from '@canopy/protocol/preferences';

export type PrState = 'open' | 'merged' | 'closed' | 'draft';
export type CheckStatus =
  | 'passing'
  | 'failing'
  | 'pending'
  | 'neutral'
  | 'none';
export type CheckExecutionState = RemoteControlPullRequestCheckExecutionState;
export type ReviewStatus =
  | 'approved'
  | 'changes_requested'
  | 'pending'
  | 'none';

export interface CheckDetail {
  name: string;
  status: CheckStatus;
  executionState?: CheckExecutionState;
  detailsUrl: string | null;
}

export interface ReviewerInfo {
  login: string;
  state: 'approved' | 'changes_requested' | 'pending';
}

export interface PrLabel {
  name: string;
  color: string;
  description: string | null;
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

export interface PrMergeQueueStatus {
  required?: boolean;
  inQueue?: boolean;
  position?: number | null;
  phase?: PrMergeQueuePhase;
  estimatedSecondsToMerge?: number;
  observedAt?: string;
}

export interface GitHubMergeQueueRequest {
  repository: string;
  baseBranch: string;
}

export interface GitHubMergeQueueEntry {
  position: number;
  phase: PrMergeQueuePhase;
  estimatedSecondsToMerge: number | null;
  enqueuedAt: string | null;
  pullRequest: {
    number: number;
    title: string;
    url: string;
    author: string | null;
  };
}

export interface GitHubMergeQueueView {
  url: string | null;
  baseBranch: string;
  totalCount: number;
  maximumEntriesToBuild: number | null;
  entries: GitHubMergeQueueEntry[];
  fetchedAt: string;
}

export interface GitHubMergeQueueResponse {
  queue: GitHubMergeQueueView | null;
}

export interface PrStatusData extends PullRequestActivity {
  prNumber: number;
  prUrl: string;
  headSha?: string;
  state: PrState;
  title: string;
  body?: string;
  checkStatus: CheckStatus;
  checkDetails: CheckDetail[];
  reviewStatus: ReviewStatus;
  reviewers: ReviewerInfo[];
  labels?: PrLabel[];
  hasConflicts: boolean;
  mergeable?: boolean | null;
  mergeableState?: string | null;
  commentCount: number;
  unresolvedReviewThreadCount?: number;
  mergeQueue?: PrMergeQueueStatus;
  updatedAt: string;
  openedAt?: string;
  mergedAt?: string;
  baseRefName?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
}

export interface RepoPrStatus {
  repoId: string;
  repoName: string;
  status: PrStatusData | null;
  prLookupAvailable?: boolean;
}

export interface WorktreePrStatus {
  repos: RepoPrStatus[];
  lastCheckedAt: string;
}

export interface GitActionOperationRequest {
  operationId?: string;
}

export interface GitActionOperationResponse {
  cancelled?: boolean;
}

export interface CancelGitActionRequest {
  projectId: string;
  worktreeId: string;
  operationId: string;
}

export interface CancelGitActionResponse {
  accepted: boolean;
  reason: 'cancel_requested' | 'refreshing' | 'not_active';
}

export interface CreatePrRequest extends GitActionOperationRequest {
  telemetryRepoCount?: number;
  source?: 'manual' | 'chat';
  skipCommit?: boolean;
  skipPush?: boolean;
  projectId: string;
  worktreeId: string;
  repoIds?: string[];
  expectedBaseBranch?: string;
  expectedHeadBranch?: string;
}

export type GitHubAuthFailureCode = 'github_not_authenticated';

export interface RepoFailureResult {
  repoId?: string;
  repoName: string;
  error: string;
  status: 'failed';
  appError?: AppError;
  failureCode?: GitHubAuthFailureCode;
  commitPrepared?: boolean;
  pushCompleted?: boolean;
}

export interface CreatePrRepoResult {
  repoId: string;
  repoName: string;
  prNumber: number;
  prUrl: string;
}

export interface SkippedRepo {
  repoId: string;
  repoName: string;
  reason: 'no_changes' | 'no_remote_origin';
}

export interface CreatePrLocalCommitResult {
  repoId: string;
  repoName: string;
  commitHash: string;
}

export interface CreatePrResponse extends GitActionOperationResponse {
  repos: CreatePrRepoResult[];
  failedRepos?: RepoFailureResult[];
  skippedRepos: SkippedRepo[];
  localOnlyCommittedRepos: CreatePrLocalCommitResult[];
}

export interface PrStatusEvent {
  projectId: string;
  worktreeId: string;
  status: WorktreePrStatus | null;
}

export interface GitHubRateLimitEvent {
  kind: 'primary' | 'secondary';
  message: string;
  retryAt: string;
  retryAfterSeconds: number;
  resource?: string;
}

export interface DependentBaseBranchUpdate {
  projectId: string;
  worktreeId: string;
  repoId?: string;
  previousBaseBranch: string;
  nextBaseBranch: string;
  branchGroupingParentWorktreeId?: string;
}

export interface DependentBaseBranchesUpdatedEvent {
  updates: DependentBaseBranchUpdate[];
}

export type PrCreationPhase =
  | 'gathering_changes'
  | 'summarizing'
  | 'pushing'
  | 'creating_pr'
  | 'skipped'
  | 'done'
  | 'error';

export interface PrCreationProgressEvent {
  projectId: string;
  worktreeId: string;
  phase: PrCreationPhase;
  repoName?: string;
  error?: string;
  refreshing?: boolean;
}

export interface GenerateCommitMessagesRequest extends GitActionOperationRequest {
  projectId: string;
  worktreeId: string;
  repoIds?: string[];
  commitOnly?: boolean;
}

export interface GenerateCommitMessagesRepoResult {
  repoId?: string;
  repoName: string;
  message: string;
}

export interface GenerateCommitMessagesSkippedRepo {
  repoId?: string;
  repoName: string;
  reason: 'no_uncommitted_changes' | 'no_remote_tracking';
}

export interface GenerateCommitMessagesFailedRepo {
  repoId?: string;
  repoName: string;
  error: string;
  appError?: AppError;
}

export interface GenerateCommitMessagesResponse extends GitActionOperationResponse {
  repos: GenerateCommitMessagesRepoResult[];
  skippedRepos: GenerateCommitMessagesSkippedRepo[];
  failedRepos: GenerateCommitMessagesFailedRepo[];
}

export interface CommitAndPushRequest extends GitActionOperationRequest {
  activateChat?: false;
  telemetryFlow?: 'pull_request';
  telemetryRepoCount?: number;
  source?: 'manual' | 'chat';
  projectId: string;
  worktreeId: string;
  messages?: Array<{ repoId?: string; repoName: string; message: string }>;
  requireReviewedMessages?: boolean;
  pullFirst?: boolean;
  repoIds?: string[];
  commitOnly?: boolean;
  expectedHeadBranch?: string;
  skipCleanPush?: boolean;
}

export interface CommitAndPushCommitRepoResult {
  repoId?: string;
  repoName: string;
  commitHash: string;
  status: 'success';
  operation: 'commit' | 'commit_and_push';
}

export interface CommitAndPushPushRepoResult {
  repoId?: string;
  repoName: string;
  status: 'success';
  operation: 'push';
}

export type CommitAndPushRepoResult =
  | CommitAndPushCommitRepoResult
  | CommitAndPushPushRepoResult;

export interface CommitAndPushSkippedRepo {
  repoId?: string;
  repoName: string;
  reason:
    | 'no_uncommitted_changes'
    | 'no_remote_tracking'
    | 'commits_not_pushed';
}

export type CommitAndPushFailedRepo = RepoFailureResult;

export interface CommitAndPushAgentResolutionRepo {
  repoId?: string;
  repoName: string;
  chatId: string;
  kind: 'rebase_conflict' | 'stash_pop_conflict';
}

export interface CommitAndPushResponse extends GitActionOperationResponse {
  repos: CommitAndPushRepoResult[];
  skippedRepos: CommitAndPushSkippedRepo[];
  failedRepos: CommitAndPushFailedRepo[];
  agentResolutionRepos: CommitAndPushAgentResolutionRepo[];
}

export interface PushOnlyRequest extends GitActionOperationRequest {
  projectId: string;
  worktreeId: string;
  repoIds?: string[];
  expectedHeadBranch?: string;
  pullFirst?: boolean;
  establishUpstream?: boolean;
}

export interface PushOnlyRepoResult {
  repoId?: string;
  repoName: string;
  status: 'success';
}

export interface PushOnlySkippedRepo {
  repoId?: string;
  repoName: string;
  reason: 'no_remote_tracking' | 'no_commits_ahead' | 'no_remote_origin';
}

export type PushOnlyFailedRepo = RepoFailureResult;

export interface PushOnlyResponse extends GitActionOperationResponse {
  repos: PushOnlyRepoResult[];
  skippedRepos: PushOnlySkippedRepo[];
  failedRepos: PushOnlyFailedRepo[];
}

export interface WorktreePullRequest extends GitActionOperationRequest {
  projectId: string;
  worktreeId: string;
  activateChat?: false;
}

export interface PullRepoResult {
  repoId?: string;
  repoName: string;
  status: 'success';
}

export interface PullSkippedRepo {
  repoId?: string;
  repoName: string;
  reason: 'no_remote_tracking' | 'not_behind' | 'no_remote_origin';
}

export interface PullFailedRepo {
  repoId?: string;
  repoName: string;
  error: string;
  status: 'failed';
  appError?: AppError;
}

export interface PullAgentResolutionRepo {
  repoId?: string;
  repoName: string;
  chatId: string;
  kind: 'rebase_conflict' | 'stash_pop_conflict';
}

export interface PullResponse extends GitActionOperationResponse {
  repos: PullRepoResult[];
  skippedRepos: PullSkippedRepo[];
  failedRepos: PullFailedRepo[];
  agentResolutionRepos: PullAgentResolutionRepo[];
}

export type CommitPushPhase =
  | 'pulling'
  | 'generating_message'
  | 'staging'
  | 'committing'
  | 'pushing'
  | 'done'
  | 'error';

export interface CommitPushProgressEvent {
  projectId: string;
  worktreeId: string;
  phase: CommitPushPhase;
  repoName?: string;
  error?: string;
}

export type FileChangeKind = 'added' | 'modified' | 'deleted' | 'renamed';

export interface DiffHunk {
  file: string;
  hunkIndex: number;
  header: string;
  contentHash: string;
  coreLines: string[];
  occurrenceIndex: number;
  additions: number;
  deletions: number;
  preview: string;
}

export interface DiffFileEntry {
  path: string;
  oldPath?: string;
  kind: FileChangeKind;
  isBinary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface PrDiffSnapshot {
  baseRef: string;
  headRef: string;
  files: DiffFileEntry[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface ChildChange {
  file: string;
  hunks: 'all' | number[];
}

export interface SplitPlanChild {
  index: number;
  title: string;
  type: 'refactor' | 'feature';
  dependsOn: number[];
  changes: ChildChange[];
  renames: { from: string; to: string }[];
  testProof: string;
  risk: 'low' | 'med' | 'high';
  rationale: string;
}

export interface SplitPlan {
  finalGoal: string;
  concerns: { concern: string; kind: 'refactor' | 'behavior' }[];
  children: SplitPlanChild[];
  parallelizable: string;
  landOrder: string;
  buildTestCommand: string;
  unassignedHunks: { file: string; hunkIndex: number }[];
}

export interface SplitPrChild {
  index: number;
  title: string;
  type: 'refactor' | 'feature';
  branchName: string;
  baseBranch: string;
  dependsOn: number[];
  changes: ChildChange[];
  renames?: { from: string; to: string }[];
  worktreeId?: string;
  prNumber?: number;
  prUrl?: string;
  carveCommitSha?: string;
  verifyStatus?: 'pending' | 'green' | 'red' | 'skipped';
  prBodyBase?: string;
  prTitleGenerated?: string;
}

export interface SplitPrMap {
  version: 1;
  originalPrNumber: number;
  originalPrUrl: string;
  originalBaseBranch: string;
  originalHeadBranch: string;
  originalHeadSha: string;
  originalPrTitle?: string;
  integrationBranch: string;
  integrationPrNumber?: number;
  integrationPrUrl?: string;
  originalWorktreeId: string;
  children: SplitPrChild[];
  buildTestCommand?: string;
  planFingerprint?: string;
  status: 'planning' | 'executing' | 'completed' | 'failed' | 'cancelled';
  createdAt: string;
  updatedAt: string;
  retargetedDependentPrs?: {
    prNumber: number;
    prUrl: string;
    headBranch: string;
  }[];
}

export interface SplitPrMapFile {
  version: 1;
  map: SplitPrMap;
}

export interface SplitPrPlanRequest {
  projectId: string;
  worktreeId: string;
}

export interface SplitPrPlanResponse {
  plan: SplitPlan;
  snapshot: PrDiffSnapshot;
  originalPr: {
    prNumber: number;
    prUrl: string;
    baseBranch: string;
    headBranch: string;
    headSha: string;
  };
}

export type SplitPrPlanRefusalCode =
  | 'service_login'
  | 'multi_repo_unsupported'
  | 'no_open_pr'
  | 'fork_pr_unsupported'
  | 'head_out_of_sync'
  | 'base_not_ancestor'
  | 'invalid_plan';

export type SplitPrPlanResult =
  | { status: 'ok'; response: SplitPrPlanResponse }
  | {
      status: 'refused';
      code: SplitPrPlanRefusalCode;
      message: string;
      issues?: SplitPlanIssue[];
    };

export type SplitPrExecutionErrorCode =
  | 'plan_mismatch'
  | 'checkpoint_write_failed'
  | 'cancelled';

export type SplitPrExecuteResponse =
  | { status: 'ok'; map: SplitPrMap }
  | {
      status: 'failed';
      code?: SplitPrExecutionErrorCode;
      message: string;
      childIndex?: number;
      verifyTail?: string;
    };

export type SplitWorkflowStartMode = 'plan' | 'resume' | 'review';

export interface SplitWorkflowStartRequest {
  projectId: string;
  worktreeId: string;
  mode?: SplitWorkflowStartMode;
  plan?: SplitPlan;
  snapshot?: PrDiffSnapshot;
}

export type SplitWorkflowStartResult =
  | { mode: 'plan'; result: SplitPrPlanResult }
  | { mode: 'review'; result: { status: 'locked' } }
  | { mode: 'resume'; result: SplitPrExecuteResponse };

export interface SplitWorkflowApproveRequest {
  projectId: string;
  worktreeId: string;
  plan: SplitPlan;
  snapshot: PrDiffSnapshot;
}

export interface SplitWorkflowExitRequest {
  projectId: string;
  worktreeId: string;
}

export interface SplitLockChangeEventPayload {
  workspaceId: string;
  worktreeId: string;
  locked: boolean;
}

export interface SplitLockStateResponse {
  locked: Array<{
    workspaceId: string;
    worktreeId: string;
    executing: boolean;
  }>;
}

export interface SplitPrCancelRequest {
  projectId: string;
  worktreeId: string;
}

export interface SplitPrDiscardRequest {
  projectId: string;
  worktreeId: string;
}

export interface SplitPrDiscardResponse {
  branches: string[];
  prNumbers: number[];
}

export type SplitPrPhase =
  | 'gathering_diff'
  | 'planning'
  | 'creating_integration_branch'
  | 'running_setup'
  | 'carving_child'
  | 'verifying_child'
  | 'opening_child_pr'
  | 'reconstructing_tip'
  | 'opening_integration_pr'
  | 'updating_pr_bodies'
  | 'retargeting_original'
  | 'retargeting_dependents'
  | 'closing_original'
  | 'done'
  | 'error'
  | 'cancelled';

export interface SplitPrProgressEvent {
  projectId: string;
  worktreeId: string;
  phase: SplitPrPhase;
  childIndex?: number;
  childTotal?: number;
  message?: string;
  error?: string;
}

export const SPLIT_PR_BLOCKER_COPY: Record<SplitPrBlocker, string> = {
  uncommitted_changes: 'Commit or discard local changes first',
  unpushed_commits: 'Push local commits first',
  merge_conflicts: 'Resolve the merge conflicts reported by GitHub first',
  active_pipelines: 'Wait for active workflows to finish',
  active_chats: 'Wait for active agent chats to finish',
};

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

export interface RepoPrTrackingData {
  status: PrStatusData | null;
  snapshot: PersistedPrSnapshotFileV1 | null;
  branchName: string;
  remote: { owner: string; repo: string } | null;
}

export interface MergeLocalBranchesRequest extends GitActionOperationRequest {
  projectId: string;
  worktreeId: string;
  repoIds?: string[];
}

export interface MergeLocalBranchRepoResult {
  repoId?: string;
  repoName: string;
  branchName: string;
  baseBranch: string;
  mergeCommitHash: string;
  status: 'success';
}

export interface MergeLocalBranchSkippedRepo {
  repoId?: string;
  repoName: string;
  reason:
    | 'has_remote_origin'
    | 'missing_base_branch'
    | 'same_branch'
    | 'uncommitted_changes'
    | 'no_commits_ahead';
}

export interface MergeLocalBranchFailedRepo {
  repoId?: string;
  repoName: string;
  branchName?: string;
  baseBranch?: string;
  error: string;
  status: 'failed';
  appError?: AppError;
}

export interface MergeLocalBranchesResponse extends GitActionOperationResponse {
  repos: MergeLocalBranchRepoResult[];
  skippedRepos: MergeLocalBranchSkippedRepo[];
  failedRepos: MergeLocalBranchFailedRepo[];
}

export interface UpdatePrBaseBranchRequest {
  projectId: string;
  worktreeId: string;
  repoId?: string;
  prNumber: number;
  newBaseBranch: string;
}

export interface UpdatePrBaseBranchResponse {
  success: boolean;
  prUrl: string;
}

export type PrMergeMethod = 'merge' | 'squash' | 'rebase';

export interface MergePrRequest extends GitActionOperationRequest {
  activateChat?: false;
  source?: 'manual' | 'chat';
  projectId: string;
  worktreeId: string;
  repoIds?: string[];
  expectedBaseBranch?: string;
  expectedHeadBranch?: string;
  expectedPrNumber?: number;
  confirmUnresolvedComments?: boolean;
  dryRun?: boolean;
}

export interface MergePrVerifiedRepo {
  usesMergeQueue?: boolean;
  startsAgentChat?: boolean;
  repoId?: string;
  repoName: string;
  prNumber: number;
  prUrl: string;
  mergeable: boolean;
  unresolvedReviewThreadCount: number | undefined;
  blockedReason?: MergePrBlockedReason;
}

export type MergePrBlockedReason =
  | 'not_mergeable'
  | 'has_conflicts'
  | 'base_changed'
  | 'in_merge_queue';

export type MergePrRepoOutcome = 'merged' | 'enqueued';

export interface MergePrRepoResult {
  repoId?: string;
  repoName: string;
  prNumber: number;
  prUrl: string;
  mergeMethod: PrMergeMethod;
  mergeCommitSha: string | null;
  status: MergePrRepoOutcome;
  queuePosition?: number | null;
}

export interface MergePrUnresolvedRepo {
  repoId?: string;
  repoName: string;
  prNumber: number;
  prUrl: string;
  unresolvedReviewThreadCount: number | undefined;
}

export interface MergePrFailedRepo {
  repoId?: string;
  repoName: string;
  prNumber?: number;
  error: string;
  status: 'failed';
  appError?: AppError;
}

export interface MergePrQueueChatResult {
  repoId?: string;
  repoName: string;
  prNumber: number;
  prUrl: string;
  chatId: string;
}

export interface MergePrResponse extends GitActionOperationResponse {
  dryRun: boolean;
  verifiedRepos: MergePrVerifiedRepo[];
  mergedRepos: MergePrRepoResult[];
  mergeQueueChats?: MergePrQueueChatResult[];
  requiresUnresolvedConfirmation: MergePrUnresolvedRepo[];
  failedRepos: MergePrFailedRepo[];
}

export type MergePrPhase =
  | 'queued'
  | 'checking_mergeability'
  | 'waiting_mergeability'
  | 'merging'
  | 'refreshing_pr_status'
  | 'done'
  | 'error';

export interface MergePrProgressEvent {
  projectId: string;
  worktreeId: string;
  repoId?: string;
  repoName?: string;
  phase: MergePrPhase;
  queuePosition?: number;
  queueLength?: number;
  retryDelayMs?: number;
  error?: string;
}

export interface ClosePrRequest {
  projectId: string;
  pullRequestId: string;
  expectedRevision: number;
}

export interface ClosePrResponse {
  pullRequestId: string;
}

export interface ReopenPrRequest {
  projectId: string;
  pullRequestId: string;
  expectedRevision: number;
}

export interface ReopenPrResponse {
  pullRequestId: string;
}

export interface ReplacePrLabelsRequest {
  projectId: string;
  pullRequestId: string;
  labels: readonly string[];
}

export interface ReplacePrLabelsResponse {
  pullRequestId: string;
}

export interface RequestPrReviewersRequest {
  projectId: string;
  pullRequestId: string;
  reviewers: readonly string[];
}

export interface RequestPrReviewersResponse {
  pullRequestId: string;
}

export interface StartMergeConflictResolutionRequest {
  projectId: string;
  worktreeId: string;
  repoId?: string;
  repoName?: string;
  branchName?: string;
}

export interface StartMergeConflictResolutionResponse {
  chatId: string;
}

export interface StartPrCommentTriageRequest {
  projectId: string;
  worktreeId: string;
  repoId?: string;
  repoName?: string;
  branchName?: string;
}

export interface StartPrCommentTriageResponse {
  chatId: string;
}

export interface StartCiCheckFixRequest {
  projectId: string;
  worktreeId: string;
  repoId?: string;
  repoName?: string;
  branchName?: string;
}

export interface StartCiCheckFixResponse {
  chatId: string;
}

export {
  aggregateCheckStatus,
  isPrInMergeQueue,
  isPrReadyToMerge,
} from '@canopy/protocol/pull-requests';

export {
  DEFAULT_MERGE_QUEUE_AGENT_HANDLING,
  MERGE_QUEUE_AGENT_HANDLING_VALUES,
  isMergeQueueAgentHandling,
} from '@canopy/protocol/preferences';

export function prMergeStartsAgentChat(args: {
  status: Pick<PrStatusData, 'mergeQueue'>;
  handling: MergeQueueAgentHandling;
  queueRemovedHookActive: boolean;
}): boolean {
  if (args.status.mergeQueue?.required !== true) return false;
  switch (args.handling) {
    case 'always':
      return true;
    case 'never':
      return false;
    case 'when_hook_absent':
      return !args.queueRemovedHookActive;
  }
}

export function hasUnresolvedReviewThreads(
  status: Pick<PrStatusData, 'state' | 'unresolvedReviewThreadCount'>,
): boolean {
  return (
    status.state === 'open' && (status.unresolvedReviewThreadCount ?? 0) > 0
  );
}

export interface GitHubApi {
  createPr(req: CreatePrRequest): Promise<CreatePrResponse>;
  requestPrStatusRefresh(req: {
    projectId: string;
    worktreeId: string;
  }): Promise<void>;
  requestFastRefresh(req: {
    projectId: string;
    worktreeId: string;
    skipIfFresh?: boolean;
  }): Promise<void>;
  requestKnownPrFastRefresh(req: {
    projectId: string;
    worktreeId: string;
  }): Promise<boolean>;
  setForegroundWorktree(req: {
    projectId: string | null;
    worktreeId: string | null;
  }): Promise<void>;
  onPrStatusUpdate(cb: (event: PrStatusEvent) => void): () => void;
  onDependentBaseBranchesUpdated(
    cb: (event: DependentBaseBranchesUpdatedEvent) => void,
  ): () => void;
  onGitHubRateLimitError(cb: (event: GitHubRateLimitEvent) => void): () => void;
  onPrCreationProgress(
    cb: (event: PrCreationProgressEvent) => void,
  ): () => void;
  generateCommitMessages(
    req: GenerateCommitMessagesRequest,
  ): Promise<GenerateCommitMessagesResponse>;
  cancelGitAction(
    req: CancelGitActionRequest,
  ): Promise<CancelGitActionResponse>;
  commitAndPush(req: CommitAndPushRequest): Promise<CommitAndPushResponse>;
  pushOnly(req: PushOnlyRequest): Promise<PushOnlyResponse>;
  pull(req: WorktreePullRequest): Promise<PullResponse>;
  onCommitPushProgress(
    cb: (event: CommitPushProgressEvent) => void,
  ): () => void;
  onMergePrProgress(cb: (event: MergePrProgressEvent) => void): () => void;
  updatePrBaseBranch(
    req: UpdatePrBaseBranchRequest,
  ): Promise<UpdatePrBaseBranchResponse>;
  mergeLocalBranches(
    req: MergeLocalBranchesRequest,
  ): Promise<MergeLocalBranchesResponse>;
  mergePr(req: MergePrRequest): Promise<MergePrResponse>;
  startMergeConflictResolution(
    req: StartMergeConflictResolutionRequest,
  ): Promise<StartMergeConflictResolutionResponse>;
  startPrCommentTriage(
    req: StartPrCommentTriageRequest,
  ): Promise<StartPrCommentTriageResponse>;
  startCiCheckFix(
    req: StartCiCheckFixRequest,
  ): Promise<StartCiCheckFixResponse>;
  planSplitPr(request: SplitPrPlanRequest): Promise<SplitPrPlanResult>;
  startSplitWorkflow(
    request: SplitWorkflowStartRequest,
  ): Promise<SplitWorkflowStartResult>;
  approveSplitWorkflow(
    request: SplitWorkflowApproveRequest,
  ): Promise<SplitPrExecuteResponse>;
  exitSplitWorkflow(request: SplitWorkflowExitRequest): Promise<void>;
  onSplitLockChange(
    callback: (event: SplitLockChangeEventPayload) => void,
  ): () => void;
  getSplitLockState(): Promise<SplitLockStateResponse>;
  cancelSplitPr(request: SplitPrCancelRequest): Promise<void>;
  discardSplitPr(
    request: SplitPrDiscardRequest,
  ): Promise<SplitPrDiscardResponse>;
  onSplitPrProgress(
    callback: (event: SplitPrProgressEvent) => void,
  ): () => void;
  getSplitPrMap(request: {
    projectId: string;
    worktreeId: string;
  }): Promise<SplitPrMap | null>;
  getMergeQueue(
    request: GitHubMergeQueueRequest,
  ): Promise<GitHubMergeQueueResponse>;
  closePr(req: ClosePrRequest): Promise<ClosePrResponse>;
  reopenPr(req: ReopenPrRequest): Promise<ReopenPrResponse>;
  replacePrLabels(
    req: ReplacePrLabelsRequest,
  ): Promise<ReplacePrLabelsResponse>;
  requestPrReviewers(
    req: RequestPrReviewersRequest,
  ): Promise<RequestPrReviewersResponse>;
}

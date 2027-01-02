export const FEED_ITEM_TYPES = [
  'pr_opened',
  'pr_merged',
  'plan_approved',
  'plan_shared',
  'plan_updated',
  'run_shared',
  'worktree_started',
  'worktree_updated',
  'agent_session',
  'pipeline_run',
  'run_failed',
] as const;
export type FeedItemType = (typeof FEED_ITEM_TYPES)[number];

export interface FeedActor {
  userId: string;
  displayName: string | null;
}

export interface FeedItemBase {
  id: string;
  type: FeedItemType;
  occurredAt: string;
  actor: FeedActor;
  worktreeId: string | null;
}

export interface PrOpenedFeedItem extends FeedItemBase {
  type: 'pr_opened';
  repoName: string;
  prNumber: number;
  prUrl: string;
  title: string;
  branchName: string | null;
  checkStatus: string;
  reviewStatus: string;
  hasConflicts: boolean;
  commentCount: number;
  summary: string | null;
}

export interface PrMergedFeedItem extends FeedItemBase {
  type: 'pr_merged';
  repoName: string;
  prNumber: number;
  prUrl: string;
  title: string;
  branchName: string | null;
  summary: string | null;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  totalCostUsd: number | null;
  totalTokens: number | null;
  models: string[];
  planId: string | null;
  sharedPlanId: string | null;
  planTitle: string | null;
  runUrl: string | null;
}

export interface PlanApprovedFeedItem extends FeedItemBase {
  type: 'plan_approved';
  planId: string;
  title: string;
  reviewStatus: string | null;
  planVersion: number | null;
}

export interface PlanSharedFeedItem extends FeedItemBase {
  type: 'plan_shared';
  sharedPlanId: string;
  title: string;
  shareScope: string;
}

export interface PlanUpdatedFeedItem extends FeedItemBase {
  type: 'plan_updated';
  sharedPlanId: string;
  title: string;
  shareScope: string;
  remoteRevisionNumber: number | null;
}

export interface RunSharedFeedItem extends FeedItemBase {
  type: 'run_shared';
  sharedRunId: string;
  title: string;
  shareScope: string;
  status: string;
  turnCount: number;
  toolUseCount: number;
  model: string | null;
  totalCostUsd: number | null;
}

export interface WorktreeStartedFeedItem extends FeedItemBase {
  type: 'worktree_started';
  branchName: string;
  workspaceName: string | null;
}

export interface WorktreeUpdatedFeedItem extends FeedItemBase {
  type: 'worktree_updated';
  branchName: string;
  summary: string | null;
}

export interface AgentSessionFeedItem extends FeedItemBase {
  type: 'agent_session';
  clientChatId: string;
  turnCount: number;
  latestStatus: string;
  latestModel: string | null;
  totalCostUsd: number | null;
  toolUseCount: number | null;
  transcriptSessionId?: string;
}

export interface PipelineRunFeedItem extends FeedItemBase {
  type: 'pipeline_run';
  pipelineId: string;
  pipelineName: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
  runDurationMs: number | null;
  jobCount: number | null;
  stepCount: number | null;
  agentStepCount: number | null;
  retryCount: number | null;
}

export interface RunFailedFeedItem extends FeedItemBase {
  type: 'run_failed';
  clientChatId: string | null;
  label: string;
  status: string;
  model: string | null;
  notificationWorthy: true;
}

export type FeedItem =
  | PrOpenedFeedItem
  | PrMergedFeedItem
  | PlanApprovedFeedItem
  | PlanSharedFeedItem
  | PlanUpdatedFeedItem
  | RunSharedFeedItem
  | WorktreeStartedFeedItem
  | WorktreeUpdatedFeedItem
  | AgentSessionFeedItem
  | PipelineRunFeedItem
  | RunFailedFeedItem;

export interface FeedPageResponse {
  items: FeedItem[];
  nextCursor: string | null;
}

export interface FeedItemPermalinkResponse {
  anchor: FeedItem;
  newer: FeedItem[];
  older: FeedItem[];
  forwardCursor: string | null;
  backwardCursor: string | null;
}

export interface WorktreeSummaryHistoryEntry {
  id: string;
  summary: string;
  generatedAt: string;
}

export interface WorktreeSummaryHistoryResponse {
  entries: WorktreeSummaryHistoryEntry[];
  nextCursor: string | null;
}

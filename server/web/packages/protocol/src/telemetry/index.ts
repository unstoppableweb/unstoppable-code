import type { NotificationSpaceProvenance } from '../space-notifications';
import type { ModelRoutingAttributionV1 } from '../model-routing';
import type { AgentTurnSource } from '../observability';

export const TELEMETRY_TRACKED_SOURCE_ACCESS_DENIED_CODE =
  'tracked-source-access-denied';

export const TELEMETRY_TRACKED_SOURCE_ORGANIZATION_TARGET_CODE =
  'tracked-source-organization-target';

export const TELEMETRY_OWNER_SCOPE_CONFLICT_CODE =
  'telemetry_owner_scope_conflict';

import type { TelemetryEnforcedScopeMap } from '../canopy-server';

export const TELEMETRY_API_VERSION = 1;

export * from './subscription-plan-catalog';
export * from './tool-category-labels';

export const TELEMETRY_PROVIDERS = ['claude', 'codex', 'ollama'] as const;
export type TelemetryProvider = (typeof TELEMETRY_PROVIDERS)[number];

export const TELEMETRY_EVENT_TYPES = [
  'worktree_chat',
  'standalone_chat',
  'app_advisor',
  'pipeline_editor',
  'pipeline_agent_turn',
  'pipeline_advisor',
  'pr_generation',
  'commit_message_generation',
  'branch_naming',
  'cron_generation',
  'automation_if_command_generation',
  'worktree_summary',
  'chat_summary',
  'archive_summary',
  'worktree_plan_chat',
  'worktree_plan_diagram',
] as const;
export type TelemetryEventType = (typeof TELEMETRY_EVENT_TYPES)[number];

export const TELEMETRY_TURN_STATUSES = [
  'running',
  'success',
  'failure',
  'cancelled',
  'interrupted',
] as const;
export type TelemetryTurnStatus = (typeof TELEMETRY_TURN_STATUSES)[number];

export const TELEMETRY_ATTENTION_STATES = [
  'needs_input',
  'blocked',
  'clear',
] as const;
export type TelemetryAttentionState =
  (typeof TELEMETRY_ATTENTION_STATES)[number];

export const TELEMETRY_ATTENTION_REASONS = [
  'tool_approval',
  'ask_user',
  'plan_review',
  'pipeline_input',
  'usage_limit',
  'auth_required',
  'error',
] as const;
export type TelemetryAttentionReason =
  (typeof TELEMETRY_ATTENTION_REASONS)[number];

export const TELEMETRY_ATTENTION_REASONS_BY_STATE: Readonly<
  Record<TelemetryAttentionState, readonly TelemetryAttentionReason[]>
> = {
  needs_input: ['tool_approval', 'ask_user', 'plan_review', 'pipeline_input'],
  blocked: ['usage_limit', 'auth_required', 'error'],
  clear: TELEMETRY_ATTENTION_REASONS,
};

export const TELEMETRY_DECISION_ALERT_STATES = ['waiting', 'clear'] as const;
export type TelemetryDecisionAlertState =
  (typeof TELEMETRY_DECISION_ALERT_STATES)[number];

export const TELEMETRY_CHAT_MODES = ['canopy', 'terminal'] as const;
export type TelemetryChatMode = (typeof TELEMETRY_CHAT_MODES)[number];

export const TELEMETRY_TOOL_CATEGORIES = [
  'thinking',
  'bash',
  'read',
  'readLines',
  'writeEdit',
  'plan',
  'fileEdit',
  'fileAdd',
  'fileDelete',
  'search',
  'grep',
  'web',
  'agent',
  'workflow',
  'tasks',
  'taskStop',
  'skills',
  'monitor',
  'claude',
  'scheduleWakeup',
  'askUser',
  'scriptOutput',
  'watcher',
  'canopy',
  'graph',
  'appAdvisor',
  'pipelineEditor',
  'mcp',
  'other',
] as const;
export type TelemetryToolCategory = (typeof TELEMETRY_TOOL_CATEGORIES)[number];

export const TELEMETRY_WORKSPACE_TYPES = [
  'single-repo',
  'multi-repo',
  'cowork',
] as const;
export type TelemetryWorkspaceType = (typeof TELEMETRY_WORKSPACE_TYPES)[number];

export const TELEMETRY_WORKTREE_STATUSES = ['active', 'done'] as const;
export type TelemetryWorktreeStatus =
  (typeof TELEMETRY_WORKTREE_STATUSES)[number];

export const TELEMETRY_SHARE_SCOPES = [
  'private',
  'team',
  'organization',
] as const;
export type TelemetryShareScope = (typeof TELEMETRY_SHARE_SCOPES)[number];

export const PR_STATES = ['open', 'merged', 'closed', 'draft'] as const;
export type PrStateValue = (typeof PR_STATES)[number];

export const PR_CHECK_STATUSES = [
  'passing',
  'failing',
  'pending',
  'neutral',
  'none',
] as const;
export type PrCheckStatusValue = (typeof PR_CHECK_STATUSES)[number];

export const PR_REVIEW_STATUSES = [
  'approved',
  'changes_requested',
  'pending',
  'none',
] as const;
export type PrReviewStatusValue = (typeof PR_REVIEW_STATUSES)[number];

export const PIPELINE_RUN_STATUSES = [
  'running',
  'success',
  'failure',
  'cancelled',
] as const;
export type PipelineRunStatusValue = (typeof PIPELINE_RUN_STATUSES)[number];

export const MAX_TELEMETRY_BODY_BYTES = 1024 * 1024;

export const MAX_TELEMETRY_SHARE_BODY_BYTES = 3 * 1024 * 1024;

export const MAX_TELEMETRY_SUMMARY_BYTES = 32 * 1024;

export const MAX_TELEMETRY_INGEST_BATCH_BYTES = 8 * 1024 * 1024;

export const MAX_TELEMETRY_INGEST_REQUEST_BYTES = 9_000_000;

export const MAX_TELEMETRY_WORKTREES_PER_REQUEST = 20;
export const MAX_TELEMETRY_ATTENTION_PER_REQUEST = 100;
export const MAX_TELEMETRY_DECISION_ALERTS_PER_REQUEST = 100;
export const ATTENTION_DETAIL_MAX_CHARS = 160;
export const DECISION_ALERT_BOT_NAME_MAX_CHARS = 80;

export const MAX_TELEMETRY_TURNS_PER_WORKTREE = 100;

export const MAX_TELEMETRY_PLANS_PER_WORKTREE = 25;

export const ADVISORY_WORKSPACE_PROJECT_IDS = [
  'app-advisor',
  'plan-explore-chat',
  'code-review-chat',
  'pipeline-editor',
] as const;
export type AdvisoryWorkspaceProjectId =
  (typeof ADVISORY_WORKSPACE_PROJECT_IDS)[number];

export const MAX_TELEMETRY_PULL_REQUESTS_PER_WORKTREE = 25;

export const MAX_TELEMETRY_TURN_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

export const MAX_TELEMETRY_PIPELINE_RUNS_PER_WORKTREE = 50;

export const MAX_TELEMETRY_SUMMARIES_PER_WORKTREE = 50;

export const MAX_TELEMETRY_CLIENT_ID_LENGTH = 128;

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function clampTelemetryClientId(
  value: string,
  maxLen: number = MAX_TELEMETRY_CLIENT_ID_LENGTH,
): string {
  if (value.length <= maxLen) {
    return value;
  }
  if (maxLen < 9) {
    return value.slice(0, maxLen);
  }
  return `${value.slice(0, maxLen - 9)}~${fnv1aHex(value)}`;
}

export function telemetryOrganizationTargetKey(organizationId: string): string {
  return `org:${organizationId}`;
}

export function telemetryNamespacedClientLocalId(
  baseId: string,
  targetKeySha256Hex: string,
): string {
  return clampTelemetryClientId(`${baseId}-${targetKeySha256Hex.slice(0, 16)}`);
}

export const TELEMETRY_PRIVATE_OWNER_CONFLICT_ID_SUFFIX = '80877b3cb26d605c';

export function telemetryPrivateOwnerConflictClientLocalId(
  baseId: string,
): string {
  return clampTelemetryClientId(
    `${baseId}-${TELEMETRY_PRIVATE_OWNER_CONFLICT_ID_SUFFIX}`,
  );
}

export const MAX_TELEMETRY_LABEL_LENGTH = 512;

export const RUN_SHARE_ID_SUFFIX = '0d67ee24e4105624';

export const PR_RECONCILIATION_CLIENT_LOCAL_ID = 'pr-reconciliation';

export const MAX_TELEMETRY_NAME_LENGTH = 256;

export const MAX_TELEMETRY_REVIEW_STATUS_LENGTH = 32;

export const MAX_TELEMETRY_CONTENT_HASH_LENGTH = 64;

export const MAX_TELEMETRY_PR_URL_LENGTH = 1024;

export interface TelemetryTokenTotals {
  input: number;
  output: number;
  cacheReadInput: number;
  cacheCreationInput: number;
}

export interface TelemetryObservedCost {
  status: 'priced' | 'partially_priced' | 'unpriced';
  reason: string;
  tokenUsd?: number;
  nonTokenUsd?: number;
  pricingBasis?: string;
  contextTier?: string;
  canonicalServiceTier?: string;
}

export type TelemetryToolCountMap = Partial<
  Record<TelemetryToolCategory, number>
>;

export interface TelemetryTurnPayload {
  clientTurnId: string;
  eventType: TelemetryEventType;
  status: TelemetryTurnStatus;
  provider: TelemetryProvider;
  chatMode?: TelemetryChatMode;
  label: string;
  model?: string;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  tokens?: TelemetryTokenTotals;
  totalCostUsd?: number;
  observedCost?: TelemetryObservedCost;
  modelRouting?: ModelRoutingAttributionV1;
  messageCount?: number;
  assistantMessageCount?: number;
  toolUseCount?: number;
  subAgentCount?: number;
  toolCounts?: TelemetryToolCountMap;
  clientChatId?: string;
  clientUserMessageId?: string;
  clientRepoId?: string;
  clientPipelineId?: string;
  clientPipelineExecutionId?: string;
  turnSource?: AgentTurnSource;
  awaitingWake?: true;
  summary?: string;
  body?: string;
  contentHash?: string;
  aiCreditsRouted?: boolean;
  providerAccountKey?: string;
  providerAccountEmail?: string;
  providerPlanType?: string;
}

export interface TelemetryPlanPayload {
  clientPlanId: string;
  title: string;
  reviewStatus: string;
  planVersion?: number;
  planTextBytes?: number;
  planLineCount?: number;
  clientChatId?: string;
  summary?: string;
  body?: string;
  contentHash?: string;
  implementationStartedAt?: string;
}

export interface TelemetryPullRequestPayload {
  repoId: string;
  repoName: string;
  prNumber: number;
  prUrl: string;
  title: string;
  state: PrStateValue;
  checkStatus: PrCheckStatusValue;
  reviewStatus: PrReviewStatusValue;
  hasConflicts: boolean;
  commentCount: number;
  prUpdatedAt?: string;
  lastCheckedAt?: string;
  openedAt?: string;
  mergedAt?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
}

export interface TelemetryPipelineRunPayload {
  clientPipelineRunId: string;
  pipelineId: string;
  pipelineName: string;
  status: PipelineRunStatusValue;
  startedAt: string;
  completedAt?: string;
  runDurationMs?: number;
  jobCount?: number;
  stepCount?: number;
  agentStepCount?: number;
  retryCount?: number;
}

export interface TelemetryWorktreeSummarySnapshot {
  clientSnapshotId: string;
  generatedAt: string;
  summary: string;
}

export interface TelemetryWorktreePayload {
  notificationSpace?: NotificationSpaceProvenance;
  clientLocalId: string;
  sourceClientLocalId?: string;
  sourceRelayDeviceId?: string;
  branchName: string;
  status?: TelemetryWorktreeStatus;
  summary?: string;
  clientCreatedAt?: string;
  userActiveAt?: string;
  turns?: TelemetryTurnPayload[];
  plans?: TelemetryPlanPayload[];
  pullRequests?: TelemetryPullRequestPayload[];
  pipelineRuns?: TelemetryPipelineRunPayload[];
  summaries?: TelemetryWorktreeSummarySnapshot[];
}

export interface TelemetryAttention {
  clientChatId: string;
  clientWorktreeId: string;
  state: TelemetryAttentionState;
  reason: TelemetryAttentionReason;
  since: string;
  detail?: string;
}

export interface TelemetryDecisionAlert {
  decisionId: string;
  clientChatId: string;
  clientWorktreeId: string;
  state: TelemetryDecisionAlertState;
  since: string;
  botName: string;
  title?: string;
}

export interface TelemetryWorkspacePayload {
  memoryExcluded?: boolean;
  clientLocalId: string;
  name: string;
  workspaceType: TelemetryWorkspaceType;
  worktrees?: TelemetryWorktreePayload[];
  sourceProjectId?: string;
  sourceOrganizationId?: string;
}

export interface TelemetryIngestRequest {
  shareScope?: TelemetryShareScope;
  teamId?: string;
  organizationId?: string;
  fullSession?: boolean;
  attention?: TelemetryAttention[];
  decisionAlerts?: TelemetryDecisionAlert[];
  workspace: TelemetryWorkspacePayload;
}

export interface TelemetryPullRequestRef {
  repoId: string;
  prNumber: number;
  externalId: string;
}

export interface TelemetryTurnRef {
  clientTurnId: string;
  externalId: string;
}

export interface TelemetryPlanRef {
  clientPlanId: string;
  externalId: string;
}

export interface TelemetryPipelineRunRef {
  clientPipelineRunId: string;
  externalId: string;
}

export interface TelemetryWorktreeSummaryRef {
  clientSnapshotId: string;
  externalId: string;
}

export interface TelemetryWorktreeRef {
  clientLocalId: string;
  externalId: string;
  turns: TelemetryTurnRef[];
  plans: TelemetryPlanRef[];
  pullRequests: TelemetryPullRequestRef[];
  pipelineRuns: TelemetryPipelineRunRef[];
  summaries?: TelemetryWorktreeSummaryRef[];
}

export interface TelemetryWorkspaceRef {
  clientLocalId: string;
  externalId: string;
  worktrees: TelemetryWorktreeRef[];
}

export interface TelemetryIngestResponse {
  workspace: TelemetryWorkspaceRef;
}

export const TELEMETRY_SCOPE_PROHIBITED_CODE = 'telemetry_scope_prohibited';

export const TELEMETRY_PERMANENT_WRITE_ERROR_CODE =
  'telemetry_permanent_write_error';

export interface TelemetryPermanentWriteErrorBody {
  code: typeof TELEMETRY_PERMANENT_WRITE_ERROR_CODE;
}

export interface TelemetryOwnerScopeConflictErrorBody {
  error: string;
  code: typeof TELEMETRY_OWNER_SCOPE_CONFLICT_CODE;
}

export type TelemetryProhibitedScopeKey = keyof TelemetryEnforcedScopeMap;

export interface TelemetryScopeProhibitedErrorBody {
  error: string;
  code: typeof TELEMETRY_SCOPE_PROHIBITED_CODE;
  scope: TelemetryProhibitedScopeKey;
}

export const TELEMETRY_USAGE_SCOPES = ['organization', 'team'] as const;
export type TelemetryUsageScope = (typeof TELEMETRY_USAGE_SCOPES)[number];

export const TELEMETRY_TIME_GRANULARITIES = ['hour', 'day', 'week'] as const;
export type TelemetryTimeGranularity =
  (typeof TELEMETRY_TIME_GRANULARITIES)[number];

export const TELEMETRY_USAGE_GROUP_BY = [
  'user',
  'model',
  'provider',
  'pipeline',
  'worktree',
] as const;
export type TelemetryUsageGroupBy = (typeof TELEMETRY_USAGE_GROUP_BY)[number];

export const TELEMETRY_CARD_UNITS = ['currency', 'count', 'tokens'] as const;
export type TelemetryCardUnit = (typeof TELEMETRY_CARD_UNITS)[number];

export interface TeamUsageRequestParams {
  scope: TelemetryUsageScope;
  teamId?: string;
  granularity: TelemetryTimeGranularity;
  startIso: string;
  endIso: string;
  userId?: string;
  groupBy?: TelemetryUsageGroupBy;
}

export interface TelemetryTokenBucket {
  bucketStartIso: string;
  key: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

export interface TelemetryCostBucket {
  bucketStartIso: string;
  key: string;
  totalCostUsd: number;
}

export interface SubscriptionPlanPricingRow {
  planKey: string;
  provider: TelemetryProvider;
  label: string;
  rawPlanTypes: string[];
  accountCount: number;
  defaultMonthlyUsd: number | null;
  overrideMonthlyUsd: number | null;
  effectiveMonthlyUsd: number | null;
}

export interface SubscriptionPricingResponse {
  plans: SubscriptionPlanPricingRow[];
  canEdit: boolean;
}

export interface SubscriptionPlanUsageRow {
  provider: TelemetryProvider;
  planKey: string;
  label: string;
  accountCount: number;
  effectiveMonthlyUsd: number | null;
  monthsActive: number;
  billedUsd: number;
}

export interface TelemetryImpactBucket {
  bucketStartIso: string;
  key: string;
  impactScore: number;
}

export interface TelemetryHeadlineCard {
  key: string;
  label: string;
  value: number;
  previousValue: number | null;
  unit: TelemetryCardUnit;
}

export interface TelemetryToolCategoryTotal {
  toolCategory: string;
  total: number;
}

export interface TelemetryEventStatusCount {
  eventType: string;
  status: string;
  count: number;
}

export interface TelemetryUserLeaderboardRow {
  userId: string | null;
  userName: string | null;

  impactScore: number;
  prImpactRaw: number;
  deliveryImpactRaw: number;
  executionBonus: number;
  agentWorkBonus: number;
  agentTurns: number;
  agentWorkUnits: number;

  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  turnCount: number;
  toolUseCount: number;

  worktreesCreated: number;
  plansCreated: number;
  plansImplemented: number;
  prsCreated: number;
  prsMerged: number;
  prsOpen: number;
  linesChanged: number;
  changedFiles: number;
  avgCycleTimeMs: number;

  checksPassing: number;
  checksDecided: number;
  avgPrSize: number;

  prsWithTicket: number;

  pipelineAgentSteps: number;
  pipelineRuns: number;
  pipelineRunsSucceeded: number;
  pipelineRunsFailed: number;
  pipelineRunsCancelled: number;
  pipelineDistinctPipelines: number;
  pipelineRetries: number;
  pipelineAvgRunMs: number;

  deliveryEntries: number;
  deliveryArtifacts: number;
  deliveryExternalActions: number;
  deliveryEntriesWithTicket: number;
  deliveryEntriesDone: number;
  deliverySharedRuns: number;
}

export interface TelemetryPipelineUsage {
  clientPipelineId: string;
  pipelineName: string | null;
  runCount: number;
  turnCount: number;
  agentTimeMs: number;
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
}

export type PipelineUsageType = 'bundled' | 'shared' | 'project' | 'private';

export function classifyPipelineType(id: string): PipelineUsageType {
  if (id.startsWith('shared:')) return 'shared';
  if (id.startsWith('bundled-')) return 'bundled';
  if (/\.ya?ml$/i.test(id) || id.includes('/') || id.includes('\\')) {
    return 'project';
  }
  return 'private';
}

export interface TelemetryExpensiveRun {
  sessionId: string;
  transcriptSessionId?: string | null;
  turnCount: number;
  label: string;
  provider: string;
  model: string | null;
  totalCostUsd: number;
  startedAtIso: string;
  worktreeId: string;
  branchName: string;
  prUrl: string | null;
  authorName: string | null;
  status: string;
  eventType: string;
  durationMs: number | null;
  inputTokens: number;
  outputTokens: number;
}

export interface TeamUsageResponse {
  scope: TelemetryUsageScope;
  teamId: string | null;
  range: {
    startIso: string;
    endIso: string;
    granularity: TelemetryTimeGranularity;
  };
  filterUserId: string | null;
  headline: TelemetryHeadlineCard[];
  tokensByProvider: TelemetryTokenBucket[];
  tokensByModel: TelemetryTokenBucket[];
  costByProvider: TelemetryCostBucket[];
  costByModel: TelemetryCostBucket[];
  toolCategoryTotals: TelemetryToolCategoryTotal[];
  eventTypeStatusCounts: TelemetryEventStatusCount[];
  byUser: TelemetryUserLeaderboardRow[];
  impactByUser: TelemetryImpactBucket[];
  pipelines: TelemetryPipelineUsage[];
  mostExpensiveRuns: TelemetryExpensiveRun[];
  autoRoutingSavings?: {
    autoTurnCount: number;
    comparableTurnCount: number;
    benchmarkEstimatedExecutionCostUsd: number | null;
    selectedExecutionCostUsd: number | null;
    routingCostUsd: number | null;
    actualWithAutoCostUsd: number | null;
    netEstimatedSavingsUsd: number | null;
    previousNetEstimatedSavingsUsd: number | null;
  };
  billedCost?: {
    byBucket: TelemetryCostBucket[];
    totalUsd: number;
    previousTotalUsd: number | null;
    savingsUsd: number;
    plans: SubscriptionPlanUsageRow[];
    unpricedAccountCount: number;
  };
}

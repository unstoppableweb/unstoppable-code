import type {
  AntigravityAccountSnapshot,
  OpenCodeAccountSnapshot,
} from '../remote-control/shell';
import type { HarnessCopilotRepair } from '../remote-control/harness-setup';
import type { AgentExecutionHarness } from '../models';
import type { ModelRoutingAttributionV1 } from '../model-routing';

export type AgentAuditProvider =
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'cursor'
  | 'opencode'
  | 'copilot'
  | 'antigravity';

export type AgentAuditModelSource =
  | 'claude-managed'
  | 'codex-managed'
  | 'cursor-managed'
  | 'copilot-managed'
  | 'antigravity-managed'
  | 'opencode-managed'
  | 'ai-gateway'
  | 'ollama';

export interface AgentAuditFileReference {
  displayPath: string;
  absolutePath: string;
  repoName?: string;
  kind?: string;
  textStart?: number;
}

export interface AgentAuditDeferredResource {
  ref: string;
  kind: 'skill' | 'plugin' | 'mcp';
  name: string;
  sourceLabel?: string;
}

type AgentProviderType = AgentAuditProvider;
type ModelHarness = AgentExecutionHarness;
type ModelHarnessSource = AgentAuditModelSource;
type FileReference = AgentAuditFileReference;
type DeferredResourceSummary = AgentAuditDeferredResource;

export type AgentAuditEventType =
  | 'worktree_chat'
  | 'standalone_chat'
  | 'app_advisor'
  | 'pipeline_editor'
  | 'pipeline_agent_turn'
  | 'pipeline_advisor'
  | 'pr_generation'
  | 'pr_split_planning'
  | 'commit_message_generation'
  | 'branch_naming'
  | 'cron_generation'
  | 'automation_if_command_generation'
  | 'worktree_summary'
  | 'chat_summary'
  | 'chat_handoff_summary'
  | 'archive_summary'
  | 'worktree_plan_chat'
  | 'worktree_plan_diagram'
  | 'code_review_annotations'
  | 'code_review_diagram'
  | 'local_memory_consolidation'
  | 'local_memory_chat_profile'
  | 'skill_suggestion_scan'
  | 'managed_delegation';

const AUDIT_EVENT_TYPE_VALUES: Record<
  AgentAuditEventType,
  AgentAuditEventType
> = {
  worktree_chat: 'worktree_chat',
  standalone_chat: 'standalone_chat',
  app_advisor: 'app_advisor',
  pipeline_editor: 'pipeline_editor',
  pipeline_agent_turn: 'pipeline_agent_turn',
  pipeline_advisor: 'pipeline_advisor',
  pr_generation: 'pr_generation',
  pr_split_planning: 'pr_split_planning',
  commit_message_generation: 'commit_message_generation',
  branch_naming: 'branch_naming',
  cron_generation: 'cron_generation',
  automation_if_command_generation: 'automation_if_command_generation',
  worktree_summary: 'worktree_summary',
  chat_summary: 'chat_summary',
  chat_handoff_summary: 'chat_handoff_summary',
  archive_summary: 'archive_summary',
  worktree_plan_chat: 'worktree_plan_chat',
  worktree_plan_diagram: 'worktree_plan_diagram',
  code_review_annotations: 'code_review_annotations',
  code_review_diagram: 'code_review_diagram',
  local_memory_consolidation: 'local_memory_consolidation',
  local_memory_chat_profile: 'local_memory_chat_profile',
  skill_suggestion_scan: 'skill_suggestion_scan',
  managed_delegation: 'managed_delegation',
};

export const AGENT_AUDIT_EVENT_TYPES: readonly AgentAuditEventType[] =
  Object.values(AUDIT_EVENT_TYPE_VALUES);

const AUDIT_EVENT_TYPE_LOOKUP: ReadonlyMap<string, AgentAuditEventType> =
  new Map(AGENT_AUDIT_EVENT_TYPES.map((eventType) => [eventType, eventType]));

export function parseAgentAuditEventType(
  value: string,
): AgentAuditEventType | null {
  return AUDIT_EVENT_TYPE_LOOKUP.get(value) ?? null;
}

export type AgentAuditStatus =
  | 'running'
  | 'success'
  | 'failure'
  | 'cancelled'
  | 'interrupted';

export type AgentAuditChatMode = 'canopy' | 'terminal';

export type AgentAuditPage = 'main' | 'chat' | 'pipelines' | 'audit' | 'usage';

export type AgentAuditLinkKind =
  | 'worktree-chat'
  | 'app-advisor'
  | 'pipeline-editor'
  | 'standalone-chat'
  | 'pipeline-execution';

export interface AgentAuditLinkTarget {
  page: AgentAuditPage;
  kind: AgentAuditLinkKind;
  projectId?: string;
  worktreeId?: string;
  planId?: string;
  chatId?: string;
  pipelineExecutionId?: string;
}

export interface AgentAuditTokenTotals {
  input: number;
  output: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningOutputTokens?: number;
}

export interface AgentAuditToolCounts {
  thinking: number;
  bash: number;
  read: number;
  readLines: number;
  writeEdit: number;
  plan: number;
  fileEdit: number;
  fileAdd: number;
  fileDelete: number;
  search: number;
  grep: number;
  web: number;
  agent: number;
  workflow: number;
  tasks: number;
  taskStop: number;
  skills: number;
  monitor: number;
  claude: number;
  scheduleWakeup: number;
  askUser: number;
  scriptOutput: number;
  watcher: number;
  canopy: number;
  graph: number;
  appAdvisor: number;
  pipelineEditor: number;
  mcp: number;
  other: number;
}

export type AgentObservedCostStatus =
  | 'priced'
  | 'partially_priced'
  | 'unpriced';

export type AgentObservedCostReason =
  | 'priced'
  | 'model_not_priced'
  | 'billable_tool_pricing_unavailable'
  | 'pricing_unavailable'
  | 'model_missing'
  | 'unsupported_fast_pricing'
  | 'unsupported_service_tier'
  | 'unsupported_usage_shape'
  | 'invalid_pricing_payload';

export interface AgentObservedCostComponent {
  kind: 'tokens' | 'web_search_call' | 'unpriced_tokens' | 'unpriced_tool';
  label: string;
  quantity?: number;
  unit?: 'tokens' | 'calls';
  usd?: number;
  reason?: AgentObservedCostReason;
}

export interface AgentObservedCost {
  status: AgentObservedCostStatus;
  reason: AgentObservedCostReason;
  currency: 'usd';
  totalUsd?: number;
  tokenUsd?: number;
  nonTokenUsd?: number;
  pricingSource?: {
    type: 'canopy_openai_pricing';
    fetchedAt?: string;
    pricingUrl?: string;
    codexPricingUrl?: string;
    codexSpeedUrl?: string;
  };
  pricingBasis?:
    | 'openai_api_standard'
    | 'codex_credit_adjusted_standard_equivalent';
  model?: string;
  serviceTier?: string;
  canonicalServiceTier?: 'standard' | 'fast';
  contextTier?: 'standard' | 'long' | 'unknown';
  contextTierSource?:
    | 'pricing_payload_threshold'
    | 'not_applicable'
    | 'unknown';
  longContextApplied?: boolean;
  fastModeMultiplierApplied?: number;
  components: AgentObservedCostComponent[];
}

export type AgentAuditBillingBasis =
  | 'subscription'
  | 'api_key'
  | 'ai_credits'
  | 'account_proxy'
  | 'org_gateway'
  | 'local'
  | 'unknown';

const AUDIT_BILLING_BASIS_VALUES: Record<
  AgentAuditBillingBasis,
  AgentAuditBillingBasis
> = {
  subscription: 'subscription',
  api_key: 'api_key',
  ai_credits: 'ai_credits',
  account_proxy: 'account_proxy',
  org_gateway: 'org_gateway',
  local: 'local',
  unknown: 'unknown',
};

const AUDIT_BILLING_BASIS_LOOKUP: ReadonlyMap<string, AgentAuditBillingBasis> =
  new Map(
    Object.values(AUDIT_BILLING_BASIS_VALUES).map((basis) => [basis, basis]),
  );

export function parseAgentAuditBillingBasis(
  value: string,
): AgentAuditBillingBasis | null {
  return AUDIT_BILLING_BASIS_LOOKUP.get(value) ?? null;
}

export type AgentAuditContextCategoryKind =
  | 'used'
  | 'free'
  | 'buffer'
  | 'deferred';

export interface AgentAuditContextCategory {
  name: string;
  tokens: number;
  kind: AgentAuditContextCategoryKind;
}

export interface AgentAuditContextUsage {
  endTokens: number;
  windowTokens: number;
  peakTokens?: number;
  categories?: AgentAuditContextCategory[];
}

export type AgentAuditCompactionTrigger = 'auto' | 'manual' | 'unknown';

export interface AgentAuditCompaction {
  at: string;
  trigger: AgentAuditCompactionTrigger;
  preTokens?: number;
}

export type AgentAuditSubagentKind = 'claude_task' | 'codex_agent';

export type AgentAuditSubagentInclusion = 'included' | 'additional';

export interface AgentAuditInterfaceToolCall {
  callId: string;
  toolName: string;
  leaseId: string;
  surface: string;
  interfaceKind: string;
  audience?: string;
  outcome: string;
  deliveredAt: string;
  settledAt: string;
}

export interface AgentAuditSubagentUsage {
  id: string;
  kind: AgentAuditSubagentKind;
  label?: string;
  model?: string;
  tokens: AgentAuditTokenTotals;
  totalTokens?: number;
  costUsd?: number;
  inclusion: AgentAuditSubagentInclusion;
}

export type AgentAuditCostDerivation = 'exact' | 'estimated_unknown_baseline';

export interface AgentAuditModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  webSearchRequests?: number;
  costUsd: number;
  costBasis?: 'list' | 'managed' | 'unknown';
}

export interface AgentAuditCostRepair {
  version: number;
  previousTotalCostUsd?: number;
}

export interface AgentAuditAccountProxyAccount {
  authIndex: string;
  label?: string;
  provider?: string;
  requests: number;
}

export interface AgentAuditAccountProxyUsage {
  connectionId: string;
  accounts: AgentAuditAccountProxyAccount[];
}

export interface AgentAuditPlanEvents {
  created: number;
  approved: number;
  eventIds?: string[];
}

export interface AgentAuditDelegationLineage {
  delegationId: string;
  runGeneration: number;
  parentChatId?: string;
  parentUserMessageId?: string;
  parentDelegationId?: string;
  parentPipelineExecutionId?: string;
  harness?: string;
  label?: string;
}

export interface AgentAuditEntry {
  id: string;
  eventType: AgentAuditEventType;
  status: AgentAuditStatus;
  provider: AgentProviderType;
  modelSource?: ModelHarnessSource;
  executionHarness?: ModelHarness;
  label: string;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  model?: string;
  agentId?: string;
  requestedModel?: string;
  totalCostUsd?: number;
  observedCost?: AgentObservedCost;
  modelRouting?: ModelRoutingAttributionV1;
  serviceTier?: string;
  billableToolCounts?: {
    openAiWebSearchCalls?: number;
  };
  tokens: AgentAuditTokenTotals;
  messageCount: number;
  assistantMessageCount: number;
  toolUseCount: number;
  subAgentCount: number;
  toolCounts: AgentAuditToolCounts;
  error?: string;
  projectId?: string;
  worktreeId?: string;
  contextWorkspaceId?: string;
  repoId?: string;
  repoLabel?: string;
  chatId?: string;
  userMessageId?: string;
  sdkSessionId?: string;
  pipelineId?: string;
  pipelineName?: string;
  pipelineExecutionId?: string;
  jobId?: string;
  stepId?: string;
  attempt?: number;
  recovery?: number;
  chatMode?: AgentAuditChatMode;
  hasTranscript: boolean;
  linkTarget?: AgentAuditLinkTarget;
  aiCreditsRouted?: boolean;
  modelGatewayRouted?: boolean;
  providerAccountKey?: string;
  providerAccountEmail?: string;
  providerPlanType?: string;
  autonomous?: true;
  turnSource?: AgentTurnSource;
  billingBasis?: AgentAuditBillingBasis;
  accountProxy?: AgentAuditAccountProxyUsage;
  context?: AgentAuditContextUsage;
  compactions?: AgentAuditCompaction[];
  subagents?: AgentAuditSubagentUsage[];
  interfaceToolCalls?: AgentAuditInterfaceToolCall[];
  delegation?: AgentAuditDelegationLineage;
  planEvents?: AgentAuditPlanEvents;
  rootPipelineExecutionId?: string;
  sdkCumulativeCostUsd?: number;
  costDerivation?: AgentAuditCostDerivation;
  modelUsage?: AgentAuditModelUsage[];
  costRepair?: AgentAuditCostRepair;
}

export interface AgentAuditTranscriptRequest {
  id: string;
  eventType: AgentAuditEventType;
  startedAt: string;
}

export type AgentTranscriptApplicationCondition =
  | 'claude_system_prompt_append_each_turn'
  | 'codex_first_turn_without_session_id'
  | 'helper_task_system_prompt'
  | 'pipeline_step_system_prompt'
  | 'plan_mode_enabled'
  | 'deferred_tools_reload_continuation'
  | 'org_memory_enabled_for_turn'
  | 'local_memory_enabled_for_turn'
  | 'local_memory_withheld_for_turn';

export interface AgentTranscriptInjectedPrompt {
  kind:
    | 'system_prompt_append'
    | 'plan_mode_developer_instructions'
    | 'org_memory'
    | 'local_memory';
  provider: AgentProviderType;
  applicationCondition: AgentTranscriptApplicationCondition;
  text: string;
  deferredToolsReload?: {
    enabledResources: DeferredResourceSummary[];
  };
}

export interface AgentAuditTranscriptInjectedPromptRecord {
  type: 'canopy_injected_prompt';
  kind: AgentTranscriptInjectedPrompt['kind'];
  provider: AgentProviderType;
  application_condition: AgentTranscriptApplicationCondition;
  text: string;
  deferred_tools_reload?: {
    enabled_resources: DeferredResourceSummary[];
  };
}

export interface AgentTranscriptTruncationMetadata {
  truncated: boolean;
  maxBytes: number;
  storedBytes: number;
}

export interface AgentAuditTranscriptSyntheticPromptRecord {
  type: 'canopy_user_prompt';
  provider: AgentProviderType;
  original_text: string;
  submitted_text: string;
  file_references?: FileReference[];
  plan_mode: boolean;
  user_message_id?: string;
  steering?: { startsTurn: boolean; rootUserMessageId?: string };
  canopy_hidden?: true;
}

export interface AgentAuditTranscriptSuccessResponse {
  type: 'success';
  lines: string[];
  providerHint?: AgentProviderType;
  truncation: AgentTranscriptTruncationMetadata;
  injectedPrompts: AgentTranscriptInjectedPrompt[];
}

export interface AgentAuditTranscriptNotAvailableResponse {
  type: 'not_available';
}

export type AgentAuditTranscriptResponse =
  | AgentAuditTranscriptSuccessResponse
  | AgentAuditTranscriptNotAvailableResponse;

export type ProviderAuthState =
  | 'authenticated'
  | 'unauthenticated'
  | 'unknown'
  | 'error';

export interface ProviderRateLimitWindow {
  unlimited?: boolean;
  limit?: number;
  remaining?: number;
  usedPercent?: number;
  resetsAt?: string | number;
  windowDurationMins?: number;
}

export interface ProviderCreditsSnapshot {
  usedUsd?: number;
  totalUsd?: number;
  remainingUsd?: number;
  expiresAt?: string;
}

export interface ProviderSpendSnapshot {
  currency?: string;
  used?: number;
  limit?: number | null;
  isEnabled?: boolean;
}

export interface ProviderRateLimitSnapshot {
  limitId?: string;
  limitName?: string;
  planType?: string;
  primary?: ProviderRateLimitWindow;
  secondary?: ProviderRateLimitWindow;
  credits?: ProviderCreditsSnapshot;
  spend?: ProviderSpendSnapshot;
  scope?: {
    model?: { id: string | null; displayName: string | null };
    surface?: string | null;
  };
}

export type UsageFetchErrorKind =
  | 'auth'
  | 'network'
  | 'service'
  | 'rate_limited'
  | 'unsupported'
  | 'unknown';

export interface ProviderUsageErrorInfo {
  kind: UsageFetchErrorKind;
  message?: string;
  detail?: string;
  retryAt?: string;
  copilotRepair?: HarnessCopilotRepair;
}

export interface ProviderUsageSummary {
  provider: AgentProviderType;
  authState: ProviderAuthState;
  hasRemainingLimits: boolean;
  lastUpdatedAt?: string;
  accountEmail?: string;
  accountLabel?: string;
  subscriptionLabel?: string;
  authMethod?: string;
  error?: string;
  errorInfo?: ProviderUsageErrorInfo;
  rateLimits?: ProviderRateLimitSnapshot[];
}

export interface RetainedAccountUsageSnapshot {
  provider: AgentProviderType;
  accountKey: string;
  accountEmail?: string;
  accountLabel?: string;
  subscriptionLabel?: string;
  rateLimits?: ProviderRateLimitSnapshot[];
  capturedAt: string;
}

export interface AgentUsageOverview {
  openCodeAccounts?: OpenCodeAccountSnapshot;
  antigravityAccount?: AntigravityAccountSnapshot;
  updatedAt: string;
  providers: ProviderUsageSummary[];
  accountSnapshots?: RetainedAccountUsageSnapshot[];
}

export interface AgentObservabilitySnapshot {
  version: 1;
  historicalMode: 'forward-only';
  retentionDays: number;
  recentEntries: AgentAuditEntry[];
  usage: AgentUsageOverview;
}

export interface AgentAuditHistoryRequest {
  cursor?: string;
  limit?: number;
  search?: string;
  eventType?: AgentAuditEventType | 'all';
  provider?: AgentProviderType | 'all';
  status?: AgentAuditStatus | 'all';
  projectId?: string;
  worktreeId?: string;
  pipelineExecutionId?: string;
  activeOnly?: boolean;
  startDate?: string;
  endDate?: string;
}

export interface AgentAuditHistoryResponse {
  entries: AgentAuditEntry[];
  nextCursor?: string;
}

export type UsageTabId =
  | 'tokens'
  | 'cost'
  | 'worktrees'
  | 'chats'
  | 'plans'
  | 'tools'
  | 'pipelines';

export type WorktreeMetricId =
  | 'created'
  | 'merged'
  | 'deleted_with_changes'
  | 'deleted_without_changes'
  | 'age_at_deletion_ms';

export type TokenMetricId =
  | 'token_total'
  | 'token_input'
  | 'token_output'
  | 'token_cache_read'
  | 'token_cache_creation'
  | 'token_provider_claude'
  | 'token_provider_codex'
  | 'token_provider_ollama';

export type CostModelMetricId = `cost_model:${string}`;

export type CostMetricId =
  | 'cost_total_usd'
  | 'cost_provider_claude_usd'
  | 'cost_provider_codex_usd'
  | CostModelMetricId;

export type ChatMetricId =
  | 'chat_turns'
  | 'tool_calls'
  | 'turn_duration_ms'
  | 'tool_calls_per_turn';

export type PlanMetricId = 'plan_created' | 'plan_updated' | 'plan_approved';

export type ToolMetricId =
  | 'tool_calls'
  | `tool_${Extract<keyof AgentAuditToolCounts, string>}`;

export type PipelineMetricId =
  | 'pipeline_runs_started'
  | 'pipeline_runs_completed'
  | 'pipeline_runs_succeeded'
  | 'pipeline_runs_failed'
  | 'pipeline_runs_cancelled'
  | 'pipeline_duration_ms'
  | 'pipeline_steps_per_run'
  | 'pipeline_agent_steps_per_run'
  | 'pipeline_retries_per_run';

export type UsageMetricId =
  | TokenMetricId
  | CostMetricId
  | WorktreeMetricId
  | ChatMetricId
  | PlanMetricId
  | ToolMetricId
  | PipelineMetricId;

export type UsageTimeseriesDataset =
  | { kind: 'tokens' }
  | { kind: 'tab-counts'; tab: UsageTabId; series: UsageMetricId[] }
  | { kind: 'tab-distribution'; tab: UsageTabId; metric: UsageMetricId };

export interface UsageCountsTimeseriesBucket {
  bucketStart: string;
  series: Partial<Record<UsageMetricId, number>>;
}

export interface UsageDistributionTimeseriesBucket {
  bucketStart: string;
  p50: number;
  p95: number;
  p99: number;
  sampleCount: number;
}

export interface UsageTimeseriesRequest {
  startDate: string;
  endDate: string;
  bucket: 'hour' | 'day' | 'week';
  dataset?: UsageTimeseriesDataset;
}

export interface UsageTimeseriesBucket {
  bucketStart: string;
  providers: Record<AgentProviderType, { in: number; out: number }>;
}

export type UsageTimeseriesResponse =
  | { kind: 'tokens'; buckets: UsageTimeseriesBucket[] }
  | { kind: 'tab-counts'; buckets: UsageCountsTimeseriesBucket[] }
  | { kind: 'tab-distribution'; buckets: UsageDistributionTimeseriesBucket[] };

export type AgentObservabilityUpdateEvent =
  | { type: 'snapshot'; snapshot: AgentObservabilitySnapshot }
  | { type: 'entries'; entries: AgentAuditEntry[] }
  | { type: 'usage'; usage: AgentUsageOverview }
  | { type: 'retention'; retentionDays: number };

export const AGENT_TURN_SOURCES = ['person', 'agent', 'continuation'] as const;
export type AgentTurnSource = (typeof AGENT_TURN_SOURCES)[number];

export type UsageInitiationSource =
  | 'user'
  | 'hook'
  | 'automation'
  | 'app_advisor'
  | 'portal'
  | 'unknown';

const USAGE_INITIATION_SOURCES: ReadonlySet<string> =
  new Set<UsageInitiationSource>([
    'user',
    'hook',
    'automation',
    'app_advisor',
    'portal',
    'unknown',
  ]);

export function isUsageInitiationSource(
  value: unknown,
): value is UsageInitiationSource {
  return typeof value === 'string' && USAGE_INITIATION_SOURCES.has(value);
}

export type UsageMetricProvider = AgentProviderType | 'pipeline';

export type UsageWorktreeEventType =
  | 'worktree_created'
  | 'worktree_pr_merged'
  | 'worktree_deleted'
  | 'chat_turn_started'
  | 'chat_turn_completed'
  | 'plan_created'
  | 'plan_updated'
  | 'plan_approved'
  | 'pipeline_run_started'
  | 'pipeline_run_completed';

export interface UsageRepoScope {
  workspaceId: string;
  workspaceLabel?: string;
  worktreeId?: string;
  repoId: string;
  repoLabel: string;
  repoPath?: string;
}

export interface UsageMetricEventBase {
  version: 1;
  id: string;
  type: UsageWorktreeEventType;
  timestamp: string;
  workspaceId: string;
  workspaceLabel?: string;
  worktreeId?: string;
  repoId?: string;
  repoLabel?: string;
  provider?: UsageMetricProvider;
  initiationSource?: UsageInitiationSource;
}

export interface WorktreeCreatedUsageEvent extends UsageMetricEventBase {
  type: 'worktree_created';
  worktreeCreatedAt: string;
  repos: UsageRepoScope[];
}

export interface WorktreePrMergedUsageEvent extends UsageMetricEventBase {
  type: 'worktree_pr_merged';
  prNumber?: number;
  prUrl?: string;
  mergedAt?: string;
  repos: UsageRepoScope[];
}

export interface WorktreeDeletedUsageEvent extends UsageMetricEventBase {
  type: 'worktree_deleted';
  deletedWithChanges: boolean;
  worktreeAgeMs?: number;
  repos: Array<
    UsageRepoScope & {
      hadChanges: boolean;
      insertions: number;
      deletions: number;
      hasUncommittedChanges: boolean;
      hasCommitsAhead: boolean;
    }
  >;
}

export interface ChatTurnUsageEvent extends UsageMetricEventBase {
  type: 'chat_turn_started' | 'chat_turn_completed';
  chatId: string;
  auditEntryId?: string;
  model?: string;
  agentId?: string;
  turnStartedAt: string;
  turnCompletedAt?: string;
  turnDurationMs?: number;
  turnIndexInChat?: number;
  turnIndexInWorktree?: number;
  tokens?: AgentAuditTokenTotals;
  totalCostUsd?: number;
  observedCost?: AgentObservedCost;
  toolUseCount?: number;
  toolCounts?: AgentAuditToolCounts;
  status?: AgentAuditStatus;
  error?: string;
}

export interface PlanUsageEvent extends UsageMetricEventBase {
  type: 'plan_created' | 'plan_updated' | 'plan_approved';
  chatId?: string;
  auditEntryId?: string;
  planId: string;
  planVersion?: number;
  planTextBytes?: number;
  planLineCount?: number;
}

export type PipelineUsageIdentitySource =
  | 'curated'
  | 'bundled'
  | 'user'
  | 'project'
  | 'shared'
  | 'inline'
  | 'unknown';

export interface PipelineUsageIdentity {
  key: string;
  id: string;
  name: string;
  source: PipelineUsageIdentitySource;
}

export interface PipelineRunUsageEvent extends UsageMetricEventBase {
  type: 'pipeline_run_started' | 'pipeline_run_completed';

  pipelineExecutionId: string;

  pipeline: PipelineUsageIdentity;

  pipelineId: string;
  pipelineName: string;
  pipelineIdentityKey: string;

  eventName?: string;
  triggerSource?: string;

  runStartedAt: string;
  runCompletedAt?: string;
  runDurationMs?: number;

  status?: 'running' | 'success' | 'failure' | 'cancelled';

  jobCount?: number;
  stepCount?: number;
  agentStepCount?: number;
  retryCount?: number;

  parentExecutionId?: string;
  rerunSourceId?: string;
  hidden?: boolean;
}

export type UsageMetricEvent =
  | WorktreeCreatedUsageEvent
  | WorktreePrMergedUsageEvent
  | WorktreeDeletedUsageEvent
  | ChatTurnUsageEvent
  | PlanUsageEvent
  | PipelineRunUsageEvent;

export interface UsageStats {
  total: number;
  min: number;
  max: number;
  avg: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface UsageMetricsRequest {
  startDate: string;
  endDate: string;
  workspaceId?: string;
  repoId?: string;
  provider?: UsageMetricProvider | 'all';
  initiationSource?: UsageInitiationSource | 'all';
}

export interface UsageBreakdownRow {
  key: string;
  label: string;
  workspaceId?: string;
  workspaceLabel?: string;
  worktreeId?: string;
  repoId?: string;
  provider?: UsageMetricProvider;
  initiationSource?: UsageInitiationSource;
  count: number;
  stats?: UsageStats;
}

export interface UsageBreakdownRows {
  total: number;
  stats?: UsageStats;
  rows: UsageBreakdownRow[];
}

export interface UsageMetricsResponse {
  updatedAt: string;
  retentionDays: number;
  worktrees: {
    created: UsageBreakdownRows;
    merged: UsageBreakdownRows;
    deletedWithChanges: UsageBreakdownRows;
    deletedWithoutChanges: UsageBreakdownRows;
    deletionAgeMs: UsageBreakdownRows;
  };
  chats: {
    turnCountsPerChat: UsageBreakdownRows;
    turnCountsPerWorktree: UsageBreakdownRows;
    turnCountsByInitiationSource?: UsageBreakdownRows;
    turnCountsByProvider?: UsageBreakdownRows;
    turnDurationMs: UsageBreakdownRows;
    toolCallsPerTurn: UsageBreakdownRows;
    toolCallsPerChat: UsageBreakdownRows;
    toolCallsPerWorktree: UsageBreakdownRows;
    statusCounts: Array<{ status: AgentAuditStatus; count: number }>;
  };
  plans: {
    created: UsageBreakdownRows;
    updated: UsageBreakdownRows;
    approved: UsageBreakdownRows;
    createdPerWorktree: UsageBreakdownRows;
    updatedPerWorktree: UsageBreakdownRows;
    approvedPerWorktree: UsageBreakdownRows;
  };
  tools: {
    byCategory: Array<{ category: keyof AgentAuditToolCounts; count: number }>;
    byProvider: UsageBreakdownRows;
    byInitiationSource: UsageBreakdownRows;
  };
}

export type WorktreeGroupById =
  | 'workspace'
  | 'workspace_then_repo'
  | 'repo'
  | 'day_of_week';

export type ChatGroupById =
  | 'workspace'
  | 'workspace_then_repo'
  | 'worktree'
  | 'chat'
  | 'provider'
  | 'initiation_source'
  | 'model';

export type TokenGroupById = ChatGroupById;

export type CostGroupById = ChatGroupById;

export type PlanGroupById = 'workspace' | 'worktree' | 'initiation_source';

export type ToolGroupById =
  | 'category'
  | 'provider'
  | 'initiation_source'
  | 'workspace'
  | 'worktree';

export type PipelineGroupById =
  | 'workspace'
  | 'worktree'
  | 'pipeline'
  | 'status'
  | 'event_name'
  | 'initiation_source'
  | 'trigger_source';

export type UsageGroupById =
  | TokenGroupById
  | WorktreeGroupById
  | PlanGroupById
  | ToolGroupById
  | PipelineGroupById;

export type UsageWindow =
  | { kind: 'last7d' }
  | { kind: 'prior7d' }
  | { kind: 'allTime' }
  | { kind: 'custom'; start: string; end: string };

export interface UsageMetricsViewRequest {
  tab: UsageTabId;
  metric: UsageMetricId;
  groupBy: UsageGroupById;
  window: UsageWindow;
}

export interface UsageMetricsViewResponse {
  rows: UsageBreakdownRow[];
  stats?: UsageStats;
  resolvedWindow: { start: string; end: string };
  earliestEventAt: string;
}

export interface UsageTabSummaryRequest {
  tab: UsageTabId;
}

export interface UsageTabSummaryCard {
  key: string;
  last7d?: number | UsageStats;
  prior7d?: number | UsageStats;
  allTime?: number | UsageStats;
}

export interface UsageTabSummaryResponse {
  tab: UsageTabId;
  cards: UsageTabSummaryCard[];
  earliestEventAt: string;
  resolvedWindows: {
    last7d: { start: string; end: string };
    prior7d: { start: string; end: string };
    allTime: { start: string; end: string };
  };
}

export const COST_SOURCES = [
  'chat',
  'pipeline',
  'subagents',
  'delegations',
  'background',
] as const;

export type CostSource = (typeof COST_SOURCES)[number];

export const COST_BILLING_BASES = [
  'subscription',
  'ai_credits',
  'account_proxy',
  'api_key',
  'org_gateway',
  'local',
  'unknown',
] as const;

export type CostBillingBasis = (typeof COST_BILLING_BASES)[number];

export const COST_STATUSES = [
  'reported',
  'estimated',
  'partial',
  'not_priced',
] as const;

export type CostStatus = (typeof COST_STATUSES)[number];

export const COST_HELPER_KINDS = [
  'chat_title',
  'branch_name',
  'handoff_summary',
  'commit_message',
  'entry_summary',
  'pull_request_text',
  'pipeline_advisor',
  'other',
] as const;

export type CostHelperKind = (typeof COST_HELPER_KINDS)[number];

export interface CostTokenTotals {
  readonly input: number;
  readonly output: number;
  readonly cacheReadInputTokens: number;
  readonly cacheCreationInputTokens: number;
  readonly reasoningOutputTokens: number;
}

export interface CostTotals {
  readonly usd: number;
  readonly bySource: Readonly<Record<CostSource, number>>;
  readonly byBilling: Readonly<Record<CostBillingBasis, number>>;
  readonly tokens: CostTokenTotals;
  readonly notPricedCount: number;
  readonly notPricedByBilling?: Readonly<
    Partial<Record<CostBillingBasis, number>>
  >;
  readonly hasEstimate: boolean;
}

export type CostScopeRef =
  | {
      readonly kind: 'entry';
      readonly projectId: string;
      readonly worktreeId: string;
    }
  | {
      readonly kind: 'retained';
      readonly projectId: string;
      readonly containerId: string;
    };

export type CostPipelineRunStatus =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface CostProxyAccountRef {
  readonly accountKey: string;
  readonly label: string;
  readonly provider?: string;
}

export interface CostProxyAccountRow extends CostProxyAccountRef {
  readonly turnShare: number;
  readonly requestCount: number;
  readonly usd: number;
  readonly notPricedCount: number;
}

export interface CostChatRow {
  readonly chatId: string;
  readonly label: string;
  readonly state: 'open' | 'archived';
  readonly totals: CostTotals;
  readonly turnCount: number;
  readonly lastActivityAt: string;
  readonly running: boolean;
  readonly models: readonly string[];
  readonly coverageStart?: string;
  readonly proxyAccounts?: readonly CostProxyAccountRow[];
}

export interface CostPipelineRunRow {
  readonly executionId: string;
  readonly pipelineName: string;
  readonly startedAt: string;
  readonly status: CostPipelineRunStatus;
  readonly totals: CostTotals;
  readonly agentStepCount: number;
}

export interface CostScopeView {
  readonly scope: CostScopeRef;
  readonly updatedAt: string | null;
  readonly building: boolean;
  readonly sealedAt?: string;
  readonly coverageStart?: string;
  readonly retentionDays: number;
  readonly totals: CostTotals;
  readonly chats: readonly CostChatRow[];
  readonly pipelineRuns: readonly CostPipelineRunRow[];
  readonly unattached?: CostTotals;
  readonly hasCodexEstimate: boolean;
}

export interface CostAttributedItem {
  readonly id: string;
  readonly kind: 'claude_task' | 'codex_agent' | 'delegation';
  readonly label: string;
  readonly model?: string;
  readonly harness?: string;
  readonly billingBasis: CostBillingBasis;
  readonly tokens: CostTokenTotals;
  readonly totalTokens?: number;
  readonly usd?: number;
  readonly costStatus: CostStatus;
  readonly inclusion: 'included' | 'additional';
  readonly runCount?: number;
  readonly status?: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly proxyAccounts?: readonly CostProxyAccountRef[];
}

export interface CostBackgroundRow {
  readonly kind: CostHelperKind;
  readonly runCount: number;
  readonly usd: number;
  readonly notPricedCount: number;
  readonly tokens: CostTokenTotals;
}

export interface CostModelRow {
  readonly model: string;
  readonly turnCount: number;
  readonly usd: number;
  readonly notPricedCount: number;
  readonly tokens: CostTokenTotals;
}

export interface CostSourceBreakdown {
  readonly chat: { readonly usd: number; readonly turnCount: number };
  readonly subagents: {
    readonly usd: number;
    readonly items: readonly CostAttributedItem[];
  };
  readonly delegations: {
    readonly usd: number;
    readonly items: readonly CostAttributedItem[];
  };
  readonly background: {
    readonly usd: number;
    readonly rows: readonly CostBackgroundRow[];
  };
}

export type CostContextCategoryKind = 'used' | 'free' | 'buffer' | 'deferred';

export interface CostContextCategory {
  readonly name: string;
  readonly tokens: number;
  readonly kind: CostContextCategoryKind;
}

export interface CostContextPoint {
  readonly at: string;
  readonly endTokens: number;
  readonly compaction?: 'auto' | 'manual' | 'unknown';
}

export interface CostContextView {
  readonly latest?: {
    readonly usedTokens: number;
    readonly windowTokens: number;
    readonly at: string;
  };
  readonly categories: readonly CostContextCategory[];
  readonly peak?: {
    readonly usedTokens: number;
    readonly windowTokens: number;
  };
  readonly timeline: readonly CostContextPoint[];
}

export interface CostToolCount {
  readonly tool: string;
  readonly count: number;
}

export interface CostActivityStats {
  readonly turnCount: number;
  readonly totalDurationMs: number;
  readonly averageTurnMs: number | null;
  readonly p95TurnMs: number | null;
  readonly toolCallCount: number;
  readonly subagentCount: number;
  readonly plansCreated: number;
  readonly plansApproved: number;
  readonly topTools: readonly CostToolCount[];
}

export interface SessionBreakdownView {
  readonly chat: CostChatRow;
  readonly updatedAt: string | null;
  readonly sealedAt?: string;
  readonly bySource: CostSourceBreakdown;
  readonly chatTurnsByModel: readonly CostModelRow[];
  readonly byModel: readonly CostModelRow[];
  readonly context: CostContextView;
  readonly compactions: {
    readonly total: number;
    readonly auto: number;
    readonly manual: number;
  };
  readonly activity: CostActivityStats;
}

export interface PipelineRunStepCost {
  readonly jobId: string;
  readonly stepId: string;
  readonly label: string;
  readonly attemptCount: number;
  readonly model?: string;
  readonly harness?: string;
  readonly totals: CostTotals;
  readonly executionId: string;
  readonly proxyAccounts?: readonly CostProxyAccountRow[];
}

export interface PipelineRunChildCost {
  readonly executionId: string;
  readonly pipelineName: string;
  readonly usd: number;
  readonly agentStepCount: number;
  readonly notPricedCount?: number;
}

export interface PipelineRunCostView {
  readonly run: CostPipelineRunRow;
  readonly updatedAt: string | null;
  readonly sealedAt?: string;
  readonly steps: readonly PipelineRunStepCost[];
  readonly nonAgentStepCount?: number;
  readonly advisor?: {
    readonly reportCount: number;
    readonly usd: number;
    readonly notPricedCount: number;
  };
  readonly subagents: readonly CostAttributedItem[];
  readonly delegations: readonly CostAttributedItem[];
  readonly childRuns: readonly PipelineRunChildCost[];
  readonly byModel: readonly CostModelRow[];
  readonly byProxyAccount?: readonly CostProxyAccountRow[];
}

export interface CostScopeRequest {
  readonly scope: CostScopeRef;
}

export interface CostChatRequest {
  readonly scope: CostScopeRef;
  readonly chatId: string;
  readonly detail?: 'summary' | 'full';
  readonly subagentId?: string;
}

export interface CostPipelineRunRequest {
  readonly scope: CostScopeRef;
  readonly executionId: string;
}

export type CostRefreshTrigger = 'manual' | 'open' | 'turn';

export interface CostRefreshRequest {
  readonly scope: CostScopeRef;
  readonly trigger: CostRefreshTrigger;
}

export type CostChatView =
  | { readonly kind: 'summary'; readonly chat: CostChatRow }
  | { readonly kind: 'full'; readonly breakdown: SessionBreakdownView }
  | {
      readonly kind: 'subagent';
      readonly chat: CostChatRow;
      readonly item: CostAttributedItem;
    };

export interface CostRefreshReceipt {
  readonly ran: boolean;
  readonly updatedAt: string | null;
  readonly revision: number;
}

export const COST_VIEW_UNAVAILABLE_REASONS = [
  'no_scope',
  'runtime_unavailable',
  'not_served',
] as const;

export type CostViewUnavailableReason =
  (typeof COST_VIEW_UNAVAILABLE_REASONS)[number];

export const COST_ERROR_REASONS = [
  'INVALID_INPUT',
  'NOT_FOUND',
  'SCOPE_SEALED',
  'UNKNOWN',
] as const;

export type CostErrorReason = (typeof COST_ERROR_REASONS)[number];

export type CostViewResult<Value> =
  | { readonly status: 'ok'; readonly value: Value }
  | {
      readonly status: 'unavailable';
      readonly reason: CostViewUnavailableReason;
    }
  | {
      readonly status: 'error';
      readonly reason: CostErrorReason;
      readonly message: string;
    };

export interface CostUpdatedEvent {
  readonly scopes: readonly CostScopeRef[];
  readonly revision: number;
}

export const EMPTY_COST_TOKEN_TOTALS: CostTokenTotals = {
  input: 0,
  output: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  reasoningOutputTokens: 0,
};

export function costTokenCount(tokens: CostTokenTotals): number {
  return (
    tokens.input +
    tokens.output +
    tokens.cacheReadInputTokens +
    tokens.cacheCreationInputTokens
  );
}

export function createEmptyCostTotals(): CostTotals {
  return {
    usd: 0,
    bySource: {
      chat: 0,
      pipeline: 0,
      subagents: 0,
      delegations: 0,
      background: 0,
    },
    byBilling: {
      subscription: 0,
      ai_credits: 0,
      account_proxy: 0,
      api_key: 0,
      org_gateway: 0,
      local: 0,
      unknown: 0,
    },
    tokens: EMPTY_COST_TOKEN_TOTALS,
    notPricedCount: 0,
    hasEstimate: false,
  };
}

export function costScopeKey(scope: CostScopeRef): string {
  return scope.kind === 'entry'
    ? `entry:${scope.projectId}:${scope.worktreeId}`
    : `retained:${scope.projectId}:${scope.containerId}`;
}

import {
  isTrackedPipelineProvider,
  projectAuditTranscript,
} from '@canopy/core-runtime/node/audit-transcript';
import type { QueuedMessageStallReason } from '@canopy/protocol/remote-control/shell';
import { isErrnoException } from '../lib/type-guards';
import {
  isCodexAccountCutoverPending,
  isCodexAccountTransitionDraining,
} from '../auth/codex-account-transition';
import {
  assertRetainedLibraryAuditAccess,
  assertWorkflowChatScopeAccess,
  isWorkflowChatScope,
  selectedWorkflowSelectionRevisionNow,
  WorkflowChatScopeAccessError,
} from '../pipeline-editor/workflow-scope-access';
import { yieldToEventLoop } from '../lib/chat-transcript-field-spool';
import {
  chatSummaryProjectFromId,
  forgetWorkflowTranscript,
  removeWorkflowTranscript,
  WORKFLOW_TRANSCRIPT_MAX_BYTES,
  isWorkflowAuditTranscript,
  isWorkflowProjectChatRequest,
  auditTranscriptPath,
  workflowTranscriptPath,
  workflowTranscriptIdentity,
  readWorkflowTranscript,
  workflowTranscriptHasDisplayableRecord,
  appendWorkflowTranscript,
  retainWorkflowTranscripts,
  type WorkflowTranscriptIdentity,
} from './workflow-transcripts';
import {
  WorkflowSessionDiagnostics,
  projectWorkflowAuditEntry,
  projectWorkflowUsageEvent,
} from './workflow-audit-projection';
import {
  allowlistedErrorCode,
  allowlistedErrorName,
  parseProviderAuthFailureKind,
  type ProviderAuthFailureKind,
} from './telemetry-error-details';
import { mergeAgentModelConfig } from '@canopy/execution-engine/lib/codex-speed';
import { USAGE_RESUME_FRESHNESS_MS } from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';
import type { OpenCodeUpdateDiagnostics } from '@canopy/desktop-shared/node/opencode/update-diagnostics';
import type { DelegationMetric } from '@canopy/desktop-shared/node/agent/delegation/metrics';
import {
  isClaudeChildFrame,
  isRootAgentContinuationEvent,
  isTerminalChatEventData,
} from '@canopy/desktop-shared/node/lib/chat-turn-audit';
import {
  isAgentDelegationTranscript,
  type AgentDelegationTranscript,
  type AgentDelegationTranscriptItem,
} from '@canopy/protocol/delegation';
import { randomUUID } from 'node:crypto';
import {
  worktreeIdForSavedReference,
  worktreeSavedReferences,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { parseCursorReportedUsage } from '@canopy/agent-transcript/lib/cursor-usage';
import type { PersistedChatTurnState } from '@canopy/agent-transcript/turn';
import { isAssistantPatch } from '@canopy/agent-transcript/lib/assistant-snapshot';
import { Buffer } from 'node:buffer';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { CodeGraphBuildTimings } from '@canopy/desktop-shared/types/code-graph';
import type { BrowserDownloadSource } from '@canopy/execution-engine/types/browser';
import type { CodeGraphReadFailure } from '@canopy/desktop-shared/types/code-graph-tools';
import type {
  CodeGraphGenerationColdFallbackReason,
  CodeGraphGenerationFailureClass,
} from '@canopy/core-runtime/node/code-graph';
import { sanitizeAppDiagnosticRecord } from './app-diagnostic-privacy';
import type {
  AgentAuditBillingBasis,
  RendererDiagnosticsSummary,
  RemotePushSummary,
  RemoteRequestSummary,
} from '@canopy/execution-engine/types/observability';
import {
  TURN_DISPATCH_PHASES,
  type TurnDispatchPhase,
} from '../lib/turn-dispatch-timing';
import type { RemoteRelayStoppedDiagnostic } from '../remote-control/diagnostics';
import type { RelayClientDiagnostic } from '../remote-control/transport/relay-client';
import type { SessionClosedEvent } from '../remote-control/transport/session-manager';
import { CANOPY_AUTH_FAILURE_EVENT_TYPE } from '@canopy/protocol/auth-recovery';
import {
  ChatTurnFailureEvidence,
  type ChatTurnFailure,
  type ChatTurnFailureCode,
} from './chat-turn-failure';
import {
  CANOPY_ACCOUNT_PROXY_SWITCH_EVENT_TYPE,
  CANOPY_CLAUDE_MODS_SKIPPED_EVENT_TYPE,
  CANOPY_SESSION_RESTART_EVENT_TYPE,
} from '@canopy/agent-transcript/types';
import {
  labelForPlanKey,
  MAX_TELEMETRY_TURN_DURATION_MS,
  normalizePlanKey,
  subscriptionLabelForPlanType,
} from '@canopy/protocol/telemetry';
import type {
  AgentAuditInterfaceToolCall,
  AgentTurnSource,
} from '@canopy/protocol/observability';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  getExecutionHarnessForModel,
  getGatewayModelEntries,
  getModelSource,
  type AgentAuditChatMode,
  type ChatCommand,
  type AgentAuditEntry,
  type AgentAuditEventType,
  type AgentAuditHistoryRequest,
  type AgentAuditHistoryResponse,
  type AgentModelConfig,
  type AgentAuditTranscriptRequest,
  type AgentAuditTranscriptResponse,
  type AgentAuditTranscriptInjectedPromptRecord,
  type AgentAuditStatus,
  type AgentAuditAccountProxyUsage,
  type AgentAuditTranscriptSyntheticPromptRecord,
  type AgentObservabilitySnapshot,
  type AgentObservabilityUpdateEvent,
  type AgentProviderType,
  type AssistantMode,
  type AgentTranscriptInjectedPrompt,
  type ChatInternalRow,
  type ChatModel,
  type AgentUsageOverview,
  type ApprovalCheck,
  type ApprovalRuleScope,
  type FileReference,
  type ProviderRateLimitSnapshot,
  type ResourcePressureLevel,
  type ProviderUsageErrorInfo,
  type ProviderUsageSummary,
  type RetainedAccountUsageSnapshot,
  type ChatTurnUsageEvent,
  type PlanUsageEvent,
  type UsageInitiationSource,
  type UsageMetricEvent,
  type UsageMetricsRequest,
  type UsageMetricsResponse,
  type UsageMetricsViewRequest,
  type UsageMetricsViewResponse,
  type UsageTabSummaryRequest,
  type UsageTabSummaryResponse,
  type UsageTimeseriesRequest,
  type UsageTimeseriesResponse,
  type OrgProjectLinksUnknownReason,
  type OrgProjectConversionErrorCode,
} from '@canopy/desktop-shared/types';
import { isInternalChatRequest } from '@canopy/desktop-shared/lib/internal-chat-row';
import { getCodeReviewTargetSync } from '../lib/code-review-registry';
import { getPlanExploreTargetSync } from '../lib/plan-explore-registry';
import type {
  OrgProjectAutoConversionEvent,
  OrgProjectAutoConversionSkipReason,
  OrgProjectMigrationPassEvent,
} from '../services/org-project-auto-conversion';
import { createDesktopInstrumentationOperationKey } from '@canopy/desktop-instrumentation';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  botMemoryOriginForAuditEntry,
  type BotMemoryOrigin,
} from '../memory/local/bot-memory-remote';
import { getToolCategory } from '@canopy/desktop-shared/lib/turn-utils';
import {
  computeAccountKey,
  normalizeRetainedAccountSnapshot,
  pruneRetainedAccountSnapshots,
} from '@canopy/desktop-shared/lib/account-usage-snapshots';
import { codexServiceTierForModelConfig } from '@canopy/execution-engine/lib/codex-model-config';
import {
  classifyUsageFetchErrorMessage,
  classifyUsageFetchHttpStatus,
} from '@canopy/desktop-shared/lib/usage-fetch-error';
import { observeClaudeRateLimitWindows } from './claude-rate-limit-event';
import { ClaudeUsageFetchGate } from './claude-usage-fetch-gate';
import {
  parseClaudeUsageDetails,
  type ClaudeUsageDetails,
} from '@canopy/desktop-shared/lib/provider-usage-parsers';
import {
  classifySubscriptionUsage,
  subscriptionUsageLimits,
} from '@canopy/desktop-shared/lib/subscription-usage';
import { recordNativeSubscriptionRestored } from '../agents/native-account-change';
import {
  maskCodexInput,
  ToolInputEventRedactor,
} from '@canopy/desktop-shared/node/lib/tool-input-event-redaction';
import {
  startQuotaObservation,
  type QuotaObservation,
} from '../agents/ai-credits-quota-state';
import type { AccountProxyUsageSnapshot } from '@canopy/desktop-shared/types/account-proxy';
import { AccountProxyQuotaUsage } from './account-proxy-quota-usage';
import type * as AccountProxyUsagePorts from '../account-proxy/service';
import type {
  AccountProxyUsageInventoryEntry,
  AccountProxyUsageReadResult,
} from '../account-proxy/usage';
import {
  parseGetAccountRateLimitsPayload,
  parseGetAccountResponsePayload,
} from '@canopy/core-runtime/node/agent/providers/codex';
import {
  codexLongContextThreshold,
  computeCodexObservedCost,
  type CodexObservedCostInput,
} from '../openai-pricing/cost-calculator';
import {
  CodexSubagentUsageTracker,
  isCodexSubagentThreadStarted,
  MAX_CODEX_SUBAGENTS_PER_ENTRY,
} from './codex-subagent-usage';
import { finalizeModelRoutingSavings } from '@canopy/desktop-shared/lib/model-routing-savings';
import {
  benchmarkModelRoutingUsage,
  priceModelRoutingUsage,
} from '@canopy/protocol/model-routing';
import type { GetAccountRateLimitsResponse } from '@canopy/execution-engine/node/codex-runtime/generated/v2/GetAccountRateLimitsResponse';
import type { GetAccountResponse } from '@canopy/execution-engine/node/codex-runtime/generated/v2/GetAccountResponse';
import type {
  ExecutionState,
  StepResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  ACCOUNT_PROXY_SESSION_OUTPUT_KEY,
  AI_CREDITS_ROUTED_OUTPUT_KEY,
} from '@canopy/execution-engine/node/pipelines/executor/step-runner';
import {
  stepBillingRoute,
  type StepBillingRoute,
} from '@canopy/execution-engine/pipelines/step-billing-route';
import {
  getAgentObservabilityAuditDayFilePath,
  getAgentObservabilityAuditDir,
  getAgentObservabilitySnapshotPath,
  getAgentObservabilityTranscriptDayDir,
  getAgentObservabilityTranscriptFilePath,
  getAgentObservabilityTranscriptIndexDayFilePath,
  getAgentObservabilityTranscriptIndexDir,
  getAgentObservabilityTranscriptsDir,
  getAgentObservabilityUsageEventsDayFilePath,
  getAgentObservabilityUsageEventsDir,
} from '../lib/paths';
import { buildStandaloneChatLinkTarget } from '../lib/standalone-link-target';
import type {
  ClaudeOauthCredentialsReadFailureReason,
  ClaudeOauthCredentialsReadFailureSource,
} from '../auth/claude-oauth-credentials';
import { PLAN_MODE_DEVELOPER_INSTRUCTIONS } from '@canopy/execution-engine/codex-plan-mode';
import type { TranscriptIndexRecord } from './types';
import {
  mayPruneAuditDayFile,
  notifyAuditEntryEnqueued,
  sameAuditDayFileIdentity,
  type AuditEntryEnqueueCause,
} from './audit-stream-hooks';
import { appendJsonlLines } from './jsonl-append';
import {
  DaemonDiagnosticsOutbox,
  appendDiagnosticsOnDaemon,
} from '../canopy-runtime/daemon-observability-diagnostics-route';
import {
  bucketEntries,
  buildAuditDayWindow,
  buildUsageMetricsResponse,
  compareEntries,
  computeCountsTimeseries,
  computeDistributionTimeseries,
  computeMetricsView,
  computeTabSummary,
  countPlanUsageEvent,
  defaultTokens,
  defaultToolCounts,
  getRetentionCutoffTime,
  isAuditFileInsideWindow,
  isRecord,
  isStartedAtInsideRange,
  isUsageEventInsideRange,
  isUsageEventWithinRetention,
  isValidIsoTimestamp,
  labelForEventType,
  matchesHistoryRequest,
  matchesUsageMetricsRequest,
  normalizeAuditEntry,
  normalizeUsageMetricEvent,
  observedModelIdentity,
  readArray,
  readBoolean,
  readNumber,
  readRecord,
  readString,
  retainedDayStartTime,
  safeJsonParse,
  toDelegationStatisticsEvent,
  toIsoDay,
  upsertUsageEventById,
  USAGE_EVENT_RETENTION_DAYS,
  type CanonicalChatTurnDuration,
  type ChatTurnAuditOwner,
  type ObservabilityInstrumentationPort,
  type ObservabilityOperationName,
  type ObservabilityPricingState,
  type StatisticsEvent,
} from '@canopy/core-runtime/observability';
import { ManagedDelegationCapture } from './managed-delegation-capture';
import {
  DAEMON_TURN_STATUSES,
  daemonChatEvent,
  daemonTurnEntryId,
  daemonTurnFailure,
  daemonRunRouting,
  DaemonRunAccountProxyUsage,
  type DaemonChatTurnImport,
  type EndedDaemonRun,
} from './daemon-chat-turn';
import {
  getClaudeSessionCostLedger,
  readClaudeRunningTotals,
  readClaudeMainLoopUsage,
} from './claude-session-cost-ledger';
import { runCostHistoryRepair } from './cost-history-repair';
import type { AccountProxyResponse } from '../account-proxy/attribution';
import {
  addAccountProxyResponse,
  mergeAccountProxyUsages,
} from './account-proxy-usage';
import {
  billingBasisAtEntryStart,
  claudeContextEndTokens,
  mergeAuditContextUsage,
  normalizeAuditContextUsage,
  recordAuditCompaction,
  ClaudeTaskUsageTracker,
} from './capture-fields';
import {
  getNestedRootPipelineExecutionId,
  type PipelineExecutionLineage,
} from '../pipelines/root-pipeline-execution';
import {
  purgePersistedWorktreeObservabilityData,
  purgePersistedWorktreeSessionDiagnostics,
} from './worktree-cleanup';
import type { DesktopObservabilityHost } from './host';
import type {
  ProviderAccountIdentity,
  ProviderBillingAccountKind,
} from '../auth/provider-auth-state';
import { CLAUDE_SYNTHETIC_MODEL_SENTINEL } from '../lib/claude-synthetic';
import { skillSuggestionTurnRecorder } from '../skill-suggestions/turn-recorder';
import { chatLearningTurnRecorder } from '../memory/local/transcript-learning-recorder';
import { allowsAutomaticCall } from '../local-only/policy';
import { settleLocalSessionDiagnostics } from './chat-wait-diagnostics';
import type {
  CloudOAuthDiagnosticOutcome,
  CloudOAuthDiagnosticStage,
  CloudOAuthFailureClass,
  CloudOAuthMethod,
  CloudOAuthProviderError,
} from './types';
import type { DesktopSignInErrorCode } from '@canopy/protocol/canopy-server/desktop-sign-in';
import type { ObservabilityAuditEventsItem } from '@canopy/protocol/canopy-core';

const RECENT_ENTRY_LIMIT = 200;
const INTERFACE_TOOL_CALLS_PER_ENTRY = 64;
const INTERFACE_TOOL_CALL_BINDINGS = 1_024;
const CANONICAL_DURATION_EVENT_TYPES: ReadonlySet<AgentAuditEventType> =
  new Set([
    'worktree_chat',
    'standalone_chat',
    'worktree_plan_chat',
    'app_advisor',
    'pipeline_editor',
  ]);

interface PlanUsageTarget {
  entry: AgentAuditEntry;
  open: boolean;
}
const MAX_RETAINED_PIPELINE_ENTRIES = 256;
const MAX_CODEX_SUBAGENT_CHAT_STATES = 128;
const MAX_CODEX_PIPELINE_SUBAGENT_TRACKERS = 128;

function isOrganizationGatewayModel(model: string | undefined): boolean {
  if (!model) return false;
  return getGatewayModelEntries().some(
    (entry) =>
      entry.origin === 'org-gateway' &&
      (entry.modelId === model || entry.gatewayId === model),
  );
}

function usedOrganizationGateway(entry: {
  model?: string;
  aiCreditsRouted?: boolean;
}): boolean {
  return (
    entry.aiCreditsRouted === true && isOrganizationGatewayModel(entry.model)
  );
}

const FLUSH_DEBOUNCE_MS = 400;
const FLUSH_MAX_PENDING_AGE_MS = 2_000;
const FLUSH_BYTE_TRIGGER = 256 * 1024;
const APPEND_BATCH_MAX_BYTES = 256 * 1024;
const TRANSCRIPT_MAX_BYTES = WORKFLOW_TRANSCRIPT_MAX_BYTES;
const TRANSCRIPT_MARKER_RESERVATION_BYTES = 512;
const TRANSCRIPT_DELEGATION_MAX_BYTES = 4 * 1024 * 1024;
const TRANSCRIPT_DELEGATION_STATUS_RESERVATION_BYTES = 256 * 1024;
const CHAT_TURN_OPERATION_NAME = 'canopy.chat_turn';
const AGENT_TASK_OPERATION_NAME = 'canopy.agent_task';
const CLAUDE_BACKGROUND_USAGE_FRESHNESS_MS = 180_000;
const CLAUDE_USAGE_REFRESH_DEBOUNCE_MS = 30_000;
const CLAUDE_USAGE_REFRESH_MAX_WAIT_MS = 5 * 60_000;

function normalizeClaudeAccountKey(email: string | undefined): string | null {
  const normalized = email?.trim().toLowerCase();
  return normalized ? normalized : null;
}

function claudeE2EFreshnessOverrideMs(): number | null {
  if (!__CANOPY_E2E__) return null;
  const configured = process.env.CANOPY_E2E_CLAUDE_USAGE_FRESHNESS_MS;
  if (configured === undefined) return null;
  const parsed = Number(configured);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function claudeUsageFreshnessMs(background: boolean): number {
  return (
    claudeE2EFreshnessOverrideMs() ??
    (background
      ? CLAUDE_BACKGROUND_USAGE_FRESHNESS_MS
      : USAGE_RESUME_FRESHNESS_MS)
  );
}

function claudeUsageRefreshDelayMs(maxWait: boolean): number {
  return (
    claudeE2EFreshnessOverrideMs() ??
    (maxWait
      ? CLAUDE_USAGE_REFRESH_MAX_WAIT_MS
      : CLAUDE_USAGE_REFRESH_DEBOUNCE_MS)
  );
}

function claudePatchedWindowKey(
  accountKey: string | null,
  snapshot: ProviderRateLimitSnapshot,
): string {
  return JSON.stringify([accountKey, claudeSubscriptionWindowKey(snapshot)]);
}

function claudeSubscriptionWindowKey(
  snapshot: ProviderRateLimitSnapshot,
): string | undefined {
  const { limitId, scope } = snapshot;
  if (limitId === 'session') return 'five_hour';
  if (limitId === 'weekly_all') return 'seven_day';
  if (
    limitId?.startsWith('weekly_scoped:') ||
    limitId?.startsWith('seven_day_')
  ) {
    const model = (scope?.model?.id ?? scope?.model?.displayName)
      ?.trim()
      .toLowerCase();
    const family = model?.match(/sonnet|opus|haiku|fable/)?.[0] ?? model;
    const surface = scope?.surface?.trim().toLowerCase().replace(/[ _-]/g, '');
    if (family || surface)
      return JSON.stringify(['seven_day', family ?? null, surface ?? null]);
  }
  return limitId;
}

function claudeSubscriptionWindowPending(
  snapshot: ProviderRateLimitSnapshot,
  nowMs: number,
): boolean {
  const windows = [snapshot.primary, snapshot.secondary].filter(
    (window) => window !== undefined,
  );
  return (
    windows.length === 0 ||
    windows.some((window) => {
      const value = window.resetsAt;
      if (value === undefined) return true;
      const reset =
        typeof value === 'number'
          ? value < 1_000_000_000_000
            ? value * 1000
            : value
          : Date.parse(value);
      return !Number.isFinite(reset) || reset > nowMs;
    })
  );
}

interface AuditContextWorkspaceResolvers {
  codeReview: (scopeKey: string) => { projectId: string } | null;
  planExplore: (planId: string) => { projectId: string } | null;
}

const DEFAULT_AUDIT_CONTEXT_WORKSPACE_RESOLVERS: AuditContextWorkspaceResolvers =
  {
    codeReview: getCodeReviewTargetSync,
    planExplore: getPlanExploreTargetSync,
  };

export function resolveAuditContextWorkspaceId(
  entry: Pick<AgentAuditEntry, 'projectId' | 'worktreeId'>,
  resolvers: AuditContextWorkspaceResolvers = DEFAULT_AUDIT_CONTEXT_WORKSPACE_RESOLVERS,
): string | undefined {
  if (!entry.worktreeId) return undefined;
  if (entry.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    return resolvers.codeReview(entry.worktreeId)?.projectId;
  }
  if (entry.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
    return resolvers.planExplore(entry.worktreeId)?.projectId;
  }
  return undefined;
}

const REMOTE_APP_DIAGNOSTIC_KINDS = new Set<AppDiagnosticRecord['kind']>([
  'renderer_process_gone',
  'renderer_did_fail_load',
  'renderer_unresponsive',
  'resource_guard_blocked_chat',
  'resource_guard_blocked_pipeline',
  'child_process_gone',
  'desktop_instrumentation_init_failed',
  'provider_auth_probe_failed',
  'cloud_oauth_login_failed',
  'main_uncaught_exception',
  'main_unhandled_rejection',
  'renderer_origin_storage_migration_failed',
  'ledger_sync_failed',
  'ledger_lifecycle_failed',
]);

const LEDGER_SYNC_CODES = new Set([
  'repair',
  'paused',
  'drain_timeout',
  'drain_incomplete',
  'rebind_failed',
  'global_waiting',
  'unexpected',
]);

const LEDGER_LIFECYCLE_OPERATIONS = new Set([
  'archive',
  'delete',
  'purge',
  'restore',
  'move',
  'workspace_deletion',
  'intent_journal',
  'reconcile',
  'session_end_sweep',
]);

const CLOSED_REASON_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function closedForwardedReason(event: AppDiagnosticRecord): string | undefined {
  if (event.kind === 'ledger_sync_failed') {
    const code = event.reason?.split(':')[0] ?? '';
    return LEDGER_SYNC_CODES.has(code) ? code : 'other';
  }
  if (event.kind === 'ledger_lifecycle_failed') {
    const [operation = '', reason = ''] = (event.reason ?? '').split(': ');
    if (!LEDGER_LIFECYCLE_OPERATIONS.has(operation)) return 'other';
    return `${operation}: ${CLOSED_REASON_CODE.test(reason) ? reason : 'other'}`;
  }
  return event.reason;
}

const MAIN_PROCESS_ERROR_KINDS = new Set<AppDiagnosticRecord['kind']>([
  'main_uncaught_exception',
  'main_unhandled_rejection',
]);

interface MainDiagnosticErrorDetails {
  name: string;
  code?: string;
  frames: string[];
}

function mainDiagnosticErrorDetails(
  event: AppDiagnosticRecord,
): MainDiagnosticErrorDetails | undefined {
  if (!MAIN_PROCESS_ERROR_KINDS.has(event.kind) || !event.error)
    return undefined;
  const [head = '', ...lines] = event.error.split('\n');
  const suffix = /[\r\u2028\u2029]/.test(head)
    ? null
    : /^[^\[\]]* \[([^\[\]]*)\]$/.exec(head);
  return {
    name: allowlistedErrorName(
      suffix ? head.slice(0, head.lastIndexOf(' [')) : head,
    ),
    code: suffix ? allowlistedErrorCode(suffix[1]) : undefined,
    frames: lines.filter((line) => /^\s+at /.test(line)),
  };
}

function buildAppDiagnosticError(
  details: MainDiagnosticErrorDetails | undefined,
  message: string,
): Error {
  const error = new Error(message);
  if (!details) return error;
  error.name = details.name;
  error.stack = [`${error.name}: ${message}`, ...details.frames].join('\n');
  return error;
}

const NON_ERROR_CLOUD_OAUTH_OUTCOMES = new Set<CloudOAuthDiagnosticOutcome>([
  'cancelled',
  'replaced',
  'timeout',
  'refused',
]);

interface PendingAutonomousTurn {
  id: string;
  startedAtMs: number;
  userMessageId?: string;
  ended: boolean;
}

interface OpenAuditEntry {
  entry: AgentAuditEntry;
  providerAccountIdentity: ProviderAccountIdentity | null;
  billingAccountKind: ProviderBillingAccountKind;
  accountProxyRouted?: boolean;
  accountProxyRoutes?: Map<string, AgentAuditAccountProxyUsage>;
  seenCodexItems: Set<string>;
  seenBillableToolItemIds: Set<string>;
  cursorMessages?: Map<string, CursorAuditMessage>;
  usageObserved: boolean;
  pendingClaudePrCreateToolUses: Map<string, string>;
  seenManualPrCreateKeys: Set<string>;
  currentPauseStartedAtMs?: number;
  pausedDurationMs: number;
  canonicalDurations?: Map<string, { durationMs: number; pausedMs: number }>;
  seenCompactionIds: Set<string>;
  contextEndTokens?: number;
  codexTurnTokenUsage?: Map<string, CodexTurnTokenUsage>;
  codexCumulativeTokenUsage?: Map<string, CodexTurnTokenUsage>;
  codexCumulativeUsageTurnIds?: Set<string>;
  codexLongContextTokens?: CodexTurnTokenUsage;
  codexFirstRequestLongContext?: boolean;
  codexActiveProviderTurn?: { threadId: string; turnId: string };
  codexSubagentUsageTracker?: CodexSubagentUsageTracker;
  agentLoopIteration?: number;
  turnTrigger?: UsageInitiationSource;
  failureEvidence?: ChatTurnFailureEvidence;
}

interface ProviderStartSnapshot {
  readonly providerAccountIdentity: ProviderAccountIdentity | null;
  readonly billingAccountKind: ProviderBillingAccountKind;
}

interface CursorAuditMessage {
  revision: number;
  counted: boolean;
  blocks: Map<number, { type: 'text' | 'thinking'; counted: boolean }>;
  toolUseIds: Set<string>;
}

interface CodexTurnTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  reasoningOutputTokens?: number;
}

function codexLongContextCostInput(
  openEntry: OpenAuditEntry,
): Pick<CodexObservedCostInput, 'longContextTokens'> {
  const split = openEntry.codexLongContextTokens;
  return split
    ? {
        longContextTokens: {
          input: split.inputTokens ?? 0,
          output: split.outputTokens ?? 0,
          cacheReadInputTokens: split.cacheReadInputTokens ?? 0,
          cacheCreationInputTokens: 0,
        },
      }
    : {};
}

function benchmarkLongContextCostInput(
  openEntry: OpenAuditEntry,
  cacheMissContextTokens: number | undefined,
): Pick<CodexObservedCostInput, 'longContextTokens'> {
  const longContext = codexLongContextCostInput(openEntry);
  const split = longContext.longContextTokens;
  if (!split || !openEntry.codexFirstRequestLongContext) return longContext;
  const usage = benchmarkModelRoutingUsage(
    {
      input: split.input,
      output: split.output,
      cacheReadInput: split.cacheReadInputTokens,
      cacheCreationInput: split.cacheCreationInputTokens,
    },
    cacheMissContextTokens,
  );
  return {
    longContextTokens: {
      ...split,
      cacheReadInputTokens: usage.cacheReadInput,
      cacheCreationInputTokens: usage.cacheCreationInput,
    },
  };
}

function hasCodexTokenUsage(usage: CodexTurnTokenUsage): boolean {
  return Object.values(usage).some((value) => value !== undefined);
}

function addCodexTokenUsage(
  total: CodexTurnTokenUsage,
  increment: CodexTurnTokenUsage,
): CodexTurnTokenUsage {
  return {
    inputTokens: (total.inputTokens ?? 0) + (increment.inputTokens ?? 0),
    outputTokens: (total.outputTokens ?? 0) + (increment.outputTokens ?? 0),
    cacheReadInputTokens:
      (total.cacheReadInputTokens ?? 0) + (increment.cacheReadInputTokens ?? 0),
    reasoningOutputTokens:
      (total.reasoningOutputTokens ?? 0) +
      (increment.reasoningOutputTokens ?? 0),
  };
}

function codexCumulativeTokenUsageDelta(
  current: CodexTurnTokenUsage,
  previous: CodexTurnTokenUsage,
): CodexTurnTokenUsage | null {
  const fields: Array<keyof CodexTurnTokenUsage> = [
    'inputTokens',
    'outputTokens',
    'cacheReadInputTokens',
    'reasoningOutputTokens',
  ];
  if (
    fields.some(
      (field) =>
        current[field] !== undefined &&
        previous[field] !== undefined &&
        current[field] < previous[field],
    )
  ) {
    return null;
  }
  return {
    inputTokens: Math.max(
      0,
      (current.inputTokens ?? previous.inputTokens ?? 0) -
        (previous.inputTokens ?? 0),
    ),
    outputTokens: Math.max(
      0,
      (current.outputTokens ?? previous.outputTokens ?? 0) -
        (previous.outputTokens ?? 0),
    ),
    cacheReadInputTokens: Math.max(
      0,
      (current.cacheReadInputTokens ?? previous.cacheReadInputTokens ?? 0) -
        (previous.cacheReadInputTokens ?? 0),
    ),
    reasoningOutputTokens: Math.max(
      0,
      (current.reasoningOutputTokens ?? previous.reasoningOutputTokens ?? 0) -
        (previous.reasoningOutputTokens ?? 0),
    ),
  };
}

const COST_HISTORY_REPAIR_DELAY_MS = 60_000;
const COST_HISTORY_REPAIR_MAX_ATTEMPTS = 10;

type RefreshableUsageProvider = Extract<
  AgentProviderType,
  'claude' | 'codex' | 'cursor' | 'copilot'
>;

type MergedUsageRefreshProvider = Extract<
  RefreshableUsageProvider,
  'claude' | 'codex'
>;

interface MergedUsageRefresh {
  version: number;
  done: Promise<void>;
}

class CodexRateLimitsReadError extends Error {
  constructor(
    message: string,
    readonly account: GetAccountResponse,
  ) {
    super(message);
    this.name = 'CodexRateLimitsReadError';
  }
}

interface CodexUsageMonitor {
  readAccount(refreshToken: boolean): Promise<GetAccountResponse>;
  readRateLimits(): Promise<GetAccountRateLimitsResponse>;
  dispose(): void;
}

export interface TranscriptSeedOptions {
  provider: AgentProviderType;
  originalText: string;
  submittedText: string;
  fileReferences?: FileReference[];
  planMode: boolean;
  injectedPrompts?: AgentTranscriptInjectedPrompt[];
  userMessageId?: string;
  steering?: { startsTurn: boolean; rootUserMessageId?: string };
  internalRow?: ChatInternalRow;
  managedDelegationDeliveryId?: string;
}

export interface ChatTranscriptStartOptions {
  projectId: string;
  worktreeId: string;
  chatId: string;
  provider: AgentProviderType;
  sdkSessionId?: string;
  originalUserText: string;
  submittedText: string;
  fileReferences?: FileReference[];
  planMode: boolean;
  systemPromptAppend?: string;
  injectedPrompts?: AgentTranscriptInjectedPrompt[];
  orgMemoryBlock?: string;
  isStandalone: boolean;
  userMessageId?: string;
  internalRow?: ChatInternalRow;
  managedDelegationDeliveryId?: string;
  standaloneProjectId?: string;
  assistantMode?: AssistantMode;
  initiationSource?: UsageInitiationSource;
  turnSource?: AgentTurnSource;
  selectedRepoId?: string;
  workspaceLabel?: string;
  repoId?: string;
  repoLabel?: string;
  chatMode?: AgentAuditChatMode;
  skillSuggestionEligible?: boolean;
}

interface TranscriptSidecarState {
  redactor?: ToolInputEventRedactor;
  workflowIdentity?: WorkflowTranscriptIdentity;
  key: string;
  request: AgentAuditTranscriptRequest;
  path: string;
  providerHint: AgentProviderType;
  queuedLines: string[];
  queuedBytes: number;
  budget: TranscriptSidecarBudget;
  firstAppendSucceeded: boolean;
  closed: boolean;
  injectedPrompts: AgentTranscriptInjectedPrompt[];
  finalizedEntry?: AgentAuditEntry;
  delegationRunGeneration?: number;
  delegationItems?: AgentDelegationTranscript['transcript'];
  delegationContentSuppressed?: boolean;
  delegationStatus?: AgentDelegationTranscript['snapshot']['status'];
}

function maskedCodexItems(
  event: Record<string, unknown>,
  method?: string,
): Record<string, unknown> {
  const maskItem = (item: unknown): unknown =>
    isRecord(item) ? maskCodexInput(item.type, item) : item;
  if (isRecord(event.item)) {
    const item = maskItem(event.item);
    return item === event.item ? event : { ...event, item };
  }
  const turn = event.turn;
  if (!isRecord(turn) || !Array.isArray(turn.items))
    return maskCodexInput(method, event);
  const before: readonly unknown[] = turn.items;
  const items = before.map(maskItem);
  return items.every((item, index) => item === before[index])
    ? event
    : { ...event, turn: { ...turn, items } };
}

function maskedTranscriptRecords(
  state: TranscriptSidecarState,
  payload: unknown,
): unknown[] {
  if (state.budget.truncated) return [payload];
  const redactor = (state.redactor ??= new ToolInputEventRedactor());
  if (
    isRecord(payload) &&
    payload.type === 'agent_loop_event' &&
    isRecord(payload.event)
  ) {
    const inner = payload.event;
    return redactor
      .apply(inner)
      .map((event) => (event === inner ? payload : { ...payload, event }));
  }
  if (!isRecord(payload)) return redactor.apply(payload);
  if (typeof payload.method === 'string' && isRecord(payload.params)) {
    const params = maskedCodexItems(payload.params, payload.method);
    return redactor.apply(
      params === payload.params ? payload : { ...payload, params },
    );
  }
  return redactor.apply(maskedCodexItems(payload));
}

interface TranscriptSidecarBudget {
  persistedBytes: number;
  queuedBytes: number;
  delegationBytes: number;
  truncated: boolean;
  projectId?: string;
  worktreeId?: string;
}

function sameDelegationTranscriptItem(
  left: AgentDelegationTranscriptItem | undefined,
  right: AgentDelegationTranscriptItem,
): boolean {
  if (
    !left ||
    left.type !== right.type ||
    left.id !== right.id ||
    left.sequence !== right.sequence ||
    left.occurredAt !== right.occurredAt
  )
    return false;
  if (right.type === 'tool')
    return (
      left.type === 'tool' &&
      left.toolName === right.toolName &&
      left.input === right.input &&
      left.output === right.output &&
      left.isError === right.isError
    );
  return left.type !== 'tool' && left.text === right.text;
}

interface ClaudeAuthStatus {
  loggedIn: boolean;
  authMethod?: string;
  email?: string;
  subscriptionType?: string;
  planType?: string;
}

type ClaudeUsageDetailsReadResult =
  | {
      status: 'success';
      details: ClaudeUsageDetails;
    }
  | {
      status: 'failure';
      error: string;
      errorInfo: ProviderUsageErrorInfo;
      retryAfter?: string | null;
    };

interface ClaudeUsageFieldPatch<T> {
  value: T;
  at: number;
  order: number;
}

interface ClaudeUsageWindowPatch {
  accountKey: string | null;
  usedPercent?: ClaudeUsageFieldPatch<number>;
  resetsAt?: ClaudeUsageFieldPatch<string>;
}

export interface AppDiagnosticCrashDumpSweepCounts {
  listed: number;
  discardedForeign: number;
  deletedByRetention: number;
  kept: number;
  errors: number;
}

export interface AppDiagnosticRecord {
  version: 1;
  timestamp: string;
  kind:
    | 'renderer_process_gone'
    | 'renderer_reload_scheduled'
    | 'renderer_reload_started'
    | 'renderer_reload_finished'
    | 'renderer_did_fail_load'
    | 'renderer_origin_storage_migrated'
    | 'renderer_origin_storage_migration_failed'
    | 'renderer_code_cache_scheme_fallback'
    | 'renderer_console_error'
    | 'renderer_console_warning'
    | 'renderer_unresponsive'
    | 'renderer_responsive'
    | 'resource_pressure_warning'
    | 'resource_pressure_critical'
    | 'main_event_loop_stall'
    | 'renderer_frame_summary'
    | 'remote_push_summary'
    | 'remote_request_summary'
    | 'remote_relay_connection'
    | 'remote_session_closed'
    | 'remote_relay_stopped'
    | 'resource_guard_blocked_chat'
    | 'resource_guard_blocked_pipeline'
    | 'resource_codex_idle_suspended'
    | 'resource_codex_app_server_stopped'
    | 'resource_codex_app_server_suspend_skipped'
    | 'codex_app_server_stdout_hold'
    | 'codex_app_server_thread_close_wait'
    | 'codex_app_server_request_timeout'
    | 'codex_app_server_shared_restart'
    | 'codex_app_server_writer_handoff'
    | 'codex_app_server_termination_failed'
    | 'chat_transcript_full_rewrite'
    | 'chat_transcript_rewrite_rate_exceeded'
    | 'codex_marketplace_staging_swept'
    | 'resource_monitor_config_warning'
    | 'wake_lock_acquired'
    | 'wake_lock_released'
    | 'wake_lock_started'
    | 'wake_lock_stopped'
    | 'wake_lock_error'
    | 'desktop_instrumentation_init_failed'
    | 'main_unhandled_rejection'
    | 'main_uncaught_exception'
    | 'startup_background_task_failed'
    | 'portal_oversized_event_dropped'
    | 'portal_outbox_overflow_trimmed'
    | 'portal_channel_stalled'
    | 'portal_structural_sync_failed'
    | 'child_process_gone'
    | 'crash_dump_filter_verdict'
    | 'crash_dump_sweep'
    | 'telemetry_upload_failed'
    | 'telemetry_upload_abandoned'
    | 'implicit_plan_approval_failed'
    | 'provider_auth_probe_failed'
    | 'cursor_model_listing_unavailable'
    | 'cloud_oauth_login_stage'
    | 'cloud_oauth_login_failed'
    | 'cloud_oauth_callback_rejected'
    | 'shared_run_comments_registry_unreadable'
    | 'telemetry_enforcement_read_failed'
    | 'model_policy_read_failed'
    | 'model_gateway_read_failed'
    | 'model_enforcement_owner_unknown'
    | 'blueprint_template_prep_failed'
    | 'workspace_index_write_refused'
    | 'w5_handoff_degraded'
    | 'chat_project_list_failed'
    | 'ledger_lifecycle_failed'
    | 'ledger_sync_failed'
    | 'ledger_summary_publication_gap'
    | 'workspace_config_write_refused'
    | 'org_default_chats_provision_failed'
    | 'org_project_activity_move_failed'
    | 'feature_flags_unavailable'
    | 'feature_flags_recovered'
    | 'telemetry_sync_paused'
    | 'telemetry_sync_resumed'
    | 'org_project_migration_pass'
    | 'chat_storage_activity_summary'
    | 'claude_process_untracked'
    | 'before_quit'
    | 'runtime_cleanup_stage'
    | 'ipc_request_failed';
  claudeProcessId?: number;
  cleanupStage?: string;
  cleanupStatus?: 'started' | 'completed' | 'failed' | 'stalled' | 'timed_out';
  cleanupElapsedMs?: number;
  reason?: string;
  errorName?: string;
  errorCode?: string;
  referenceId?: string;
  ipcSource?: string;
  appErrorCode?: string;
  operationStatus?: string;
  operationCode?: string;
  handoffStage?: string;
  suppressedCount?: number;
  failureKind?: ProviderAuthFailureKind;
  exitCode?: number | null;
  processType?: string;
  serviceName?: string;
  processName?: string;
  crashDumpVerdict?: 'process' | 'discard';
  crashDumpVerdictReason?: string;
  crashDumpLocationVerdict?: 'process' | 'discard';
  crashDumpExecutableName?: string;
  crashDumpSweep?: AppDiagnosticCrashDumpSweepCounts;
  rendererSurface?: 'main_window' | 'app_advisor_window';
  error?: string;
  sourceId?: string;
  lineNumber?: number;
  memoryRssBytes?: number;
  mainHeapUsedBytes?: number;
  mainHeapTotalBytes?: number;
  mainHeapLimitBytes?: number;
  mainRssBytes?: number;
  mainExternalBytes?: number;
  mainArrayBufferBytes?: number;
  cpuPercent?: number;
  rendererSummary?: RendererDiagnosticsSummary;
  remotePushSummary?: RemotePushSummary;
  remoteRequestSummary?: RemoteRequestSummary;
  remoteRelayConnection?: RelayClientDiagnostic;
  remoteSessionClosed?: SessionClosedEvent;
  remoteRelayStopped?: RemoteRelayStoppedDiagnostic;
  eventLoopWindowMs?: number;
  eventLoopDelayMaxMs?: number;
  eventLoopDelayP99Ms?: number;
  eventLoopDelayP50Ms?: number;
  runningCodeGraphBuildCount?: number;
  queuedCodeGraphBuildCount?: number;
  eventLoopUtilization?: number;
  eventLoopUtilizationSource?: 'libuv' | 'main-thread-cpu';
  threadPoolProbeCount?: number;
  threadPoolProbeP50Ms?: number;
  threadPoolProbeP99Ms?: number;
  threadPoolProbeMaxMs?: number;
  threadPoolProbePendingMs?: number;
  activeTurnCount?: number;
  chatStorageCommitCount?: number;
  chatStorageWindowMs?: number;
  chatStorageScopeCount?: number;
  chatStorageMutationCount?: number;
  chatStorageBytesWritten?: number;
  chatStorageFileSyncCount?: number;
  chatStorageDirectorySyncCount?: number;
  chatStorageCommitMsTotal?: number;
  chatStorageCommitMsMax?: number;
  chatStorageQueueWaitMsMax?: number;
  pressureLevel?: ResourcePressureLevel;
  processCount?: number;
  suspendedCodexPoolCount?: number;
  idleClaudeSessionReleaseCount?: number;
  sweptRemoved?: number;
  sweptStagingRemoved?: number;
  sweptBackupRemoved?: number;
  sweptUnmatched?: number;
  stoppedCodexAppServerCount?: number;
  skippedReason?: 'minimum-process-lifetime' | 'pressure-backoff';
  processUptimeMs?: number;
  retryAfterMs?: number;
  holdKind?: 'owner-admission' | 'stdout-byte-cap';
  holdOutcome?: 'released' | 'detached' | 'failed' | 'discarded';
  holdDurationMs?: number;
  queuedFrameCount?: number;
  queuedFrameBytes?: number;
  responseQueued?: boolean;
  closeWaitOutcome?: 'resumed' | 'exhausted' | 'aborted' | 'failed';
  closeWaitDurationMs?: number;
  closeWaitRetryCount?: number;
  closedNotificationObserved?: boolean;
  requestMethod?: string;
  requestTimeoutMs?: number;
  busyPeerCount?: number;
  pendingRequestCount?: number;
  stdoutPaused?: boolean;
  restartTrigger?:
    | 'turn-cancelled'
    | 'session-destroyed'
    | 'turn-start-timeout'
    | 'other';
  recoveredPeerCount?: number;
  failedPeerCount?: number;
  writerHandoffOutcome?: 'released' | 'holder-busy' | 'no-local-holder';
  writerHandoffDurationMs?: number;
  chatTranscriptRewriteChatKey?: string;
  chatTranscriptRewriteRateWindowMs?: number;
  chatTranscriptRewriteRateThresholdBytes?: number;
  chatTranscriptRewriteRateCommittedBytes?: number;
  chatTranscriptRewriteRateRewrites?: number;
  chatTranscriptRewriteRateReasons?: string[];
  chatTranscriptRewriteCommittedRows?: number;
  chatTranscriptRewriteCommittedBytes?: number;
  chatTranscriptRewriteBytesWritten?: number;
  chatTranscriptRewriteDurationMs?: number;
  chatTranscriptWriteScopeDigest?: string;
  chatTranscriptWriteRateBytesPerSecond?: number;
  chatTranscriptWriteRateThresholdBytesPerSecond?: number;
  chatTranscriptWriteRateObservedMs?: number;
  chatTranscriptWriteRateSampleCount?: number;
  chatTranscriptRewritePatchedRows?: number;
  chatTranscriptRewriteRemovedRows?: number;
  chatTranscriptRewritePatchedBlockTypes?: string[];
  chatTranscriptRewriteActiveTail?: boolean;
  chatTranscriptRewriteSuppressedCount?: number;
  trigger?:
    | 'idle-timeout'
    | 'critical-pressure'
    | 'external-auth-change'
    | 'thread-budget'
    | 'final-owner-release'
    | 'runtime-shutdown'
    | 'unresponsive-thread-request'
    | 'writer-handoff';
  appProcessId?: number;
  codexAppServerProcessId?: number;
  activeChatTurnCount?: number;
  activePipelineExecutionCount?: number;
  holderCount?: number;
  holderKey?: string;
  blockerId?: number;
  enabled?: boolean;
  portalEventType?: string;
  bytes?: number;
  thresholdBytes?: number;
  droppedCount?: number;
  droppedChatEventCount?: number;
  droppedRangeCount?: number;
  coalescedSnapshotCount?: number;
  trimReason?: 'count' | 'bytes';
  droppedEventTypes?: Record<string, number>;
  droppedChunkCount?: number;
  droppedCommandGroupCount?: number;
  failedCommandCount?: number;
  maxEvents?: number;
  maxBytes?: number;
  telemetryUploadStatus?: number | null;
  telemetryShareScope?: string;
  telemetryConsecutiveServerRejections?: number;
  telemetryFirstRejectionAt?: string;
  cloudOAuthStage?: CloudOAuthDiagnosticStage;
  cloudOAuthOutcome?: CloudOAuthDiagnosticOutcome;
  cloudOAuthFailureClass?: CloudOAuthFailureClass;
  cloudOAuthHttpStatus?: number | null;
  cloudOAuthProviderError?: CloudOAuthProviderError;
  cloudOAuthDurationMs?: number;
  cloudOAuthCorrelationId?: string;
  cloudOAuthPlatform?: NodeJS.Platform;
  cloudOAuthAppVersion?: string | null;
  cloudOAuthLoopbackPort?: number;
  cloudOAuthClientDeviceId?: string;
  cloudOAuthMethod?: CloudOAuthMethod;
  cloudOAuthRefusal?: DesktopSignInErrorCode;
  featureFlagFailedAttempts?: number;
  featureFlagValuesSource?: 'unavailable_fallback' | 'last_live';
  featureFlagOutageMs?: number;
  featureFlagRecoveryTrigger?:
    | 'backoff'
    | 'window_focus'
    | 'power_resume'
    | 'context_refresh';
  telemetrySyncPendingCount?: number;
  telemetrySyncOldestPendingAgeMs?: number | null;
  telemetrySyncLastSyncedAt?: string | null;
  telemetrySyncPausedMs?: number;
  orgProjectMigrationPassOutcome?: OrgProjectMigrationPassEvent['outcome'];
  orgProjectMigrationPassOrganizationId?: string;
  orgProjectMigrationPassWorkspaceCount?: number;
  orgProjectMigrationPassCompletion?: Extract<
    OrgProjectMigrationPassEvent,
    { outcome: 'completed' }
  >['completion'];
}

export type CodeGraphBuildDiagnosticFailureReason =
  | 'timeout'
  | 'canceled'
  | 'unavailable'
  | 'worker-exit'
  | 'spawn-failed'
  | 'post-failed'
  | 'malformed-response'
  | 'worker-response'
  | 'unknown'
  | CodeGraphReadFailure;

export interface CodeGraphBuildDiagnosticDetail {
  scope: 'worktree' | 'base';
  trigger: string;
  outcome: 'success' | 'failure' | 'deferred';
  failureStage?: string;
  attemptId?: string;
  failureReason?: CodeGraphBuildDiagnosticFailureReason;
  queueWaitMs?: number;
  queuePriority?: 'agent' | 'first-build' | 'worktree';
  repoId?: string;
  totalMs: number;
  filesScanned?: number;
  filesParsed?: number;
  factsChanged?: boolean;
  timings?: CodeGraphBuildTimings;
  endFingerprintMs?: number;
  fingerprintPersistMs?: number;
  fingerprintPersistOutcome?: 'persisted' | 'unstable' | 'busy' | 'error';
  fingerprintPersistFailure?: CodeGraphReadFailure;
  installMs?: number;
  failureClass?: CodeGraphGenerationFailureClass;
  errno?: string;
  coldFallbackReason?: CodeGraphGenerationColdFallbackReason;
  coldFallbackFailureClass?: CodeGraphGenerationFailureClass;
}

export interface CodeGraphReadDiagnosticRepository {
  repoId: string;
  state: 'ready' | 'pending' | 'missing' | 'error';
  readFailure?: CodeGraphReadFailure;
  fileCount?: number;
  symbolCount?: number;
  edgeCount?: number;
}

export type CodeGraphReadDiagnosticDetail = {
  kind: string;
  outcome: 'success' | 'error' | 'timeout' | 'canceled';
  requestCount: number;
  queueDurationMsTotal: number;
  queueDurationMsMax: number;
  executionDurationMsTotal: number;
  executionDurationMsMax: number;
  failureCounts: Partial<Record<CodeGraphReadFailure, number>>;
  repositories?: CodeGraphReadDiagnosticRepository[];
  omittedRepositoryCount?: number;
  omittedKeyCount?: number;
};

export interface SessionDiagnosticRecord {
  opencodeUpdates?: OpenCodeUpdateDiagnostics;
  opencodeRuntimeVersion?: string;
  claudeAiCredits402Outcome?: 'inferred_no_billing_source' | 'unmatched';
  turnUserMessageId?: string;
  version: 1;
  timestamp: string;
  kind:
    | 'opencode_ignored_updates'
    | 'managed_delegation'
    | 'session_registered'
    | 'session_unregistered'
    | 'session_replaced'
    | 'session_recreate_deferred'
    | 'message_queued'
    | 'turn_active'
    | 'turn_idle'
    | 'phase_slow'
    | 'chat_event_undelivered'
    | 'chat_event_dropped'
    | 'chat_input_delivery_outcome'
    | 'claude_event_receipt_backlog'
    | 'provider_contract_unknown_event'
    | 'provider_contract_gate_missing'
    | 'provider_harness_version'
    | 'turn_state_invariant_violation'
    | 'turn_state_commit_stalled'
    | 'chat_queue_gate_stale'
    | 'chat_queue_drain_declined'
    | 'chat_queue_stalled'
    | 'chat_wait_phase'
    | 'ask_user_request_undelivered'
    | 'codex_process_started'
    | 'codex_process_exit'
    | 'codex_process_error'
    | 'codex_process_recovery'
    | 'ingestion_lag'
    | 'terminal_transcript_sync_start'
    | 'terminal_transcript_sync_end'
    | 'terminal_transcript_sync_failure'
    | 'terminal_turn_active'
    | 'terminal_turn_idle'
    | 'terminal_turn_diff_capture_open_failure'
    | 'terminal_compaction_appended'
    | 'claude_process_started'
    | 'claude_process_exited'
    | 'claude_process_untracked'
    | 'claude_terminal_first_output'
    | 'claude_terminal_process_exit'
    | 'claude_terminal_process_error'
    | 'claude_terminal_workspace_trust_error'
    | 'shared_run_reshare_failed'
    | 'approval_decision'
    | 'approval_stale_deny_observed'
    | 'browser_download_started'
    | 'browser_download_finished'
    | 'browser_upload_requested'
    | 'browser_upload_decided'
    | 'browser_upload_attached'
    | 'shared_run_comment_poll_failed'
    | 'worktree_stats_timing'
    | 'model_policy_refused'
    | 'resource_context_denied'
    | 'org_project_links_unknown'
    | 'org_project_auto_conversion'
    | 'background_execution_context_rebound'
    | 'claude_fork_resume_point_rejected'
    | 'claude_ai_credits_402'
    | 'codex_gateway_proxy_retry'
    | 'codex_gateway_proxy_failed'
    | 'codex_gateway_no_billing_source'
    | 'codex_gateway_client_disconnected'
    | 'chat_storage_diagnostic'
    | 'chat_command_failed'
    | 'empty_turn_completion'
    | 'auth_resume_outcome'
    | 'telemetry_target_dropped_cross_org'
    | 'telemetry_target_dropped_ownership_unknown'
    | 'archive_io_operation'
    | 'implausible_turn_duration'
    | 'turn_dispatch_slow'
    | 'code_graph_build'
    | 'code_graph_read'
    | 'main_error_detail';
  mainErrorKind?: 'main_unhandled_rejection' | 'main_uncaught_exception';
  reason?:
    | 'context-mismatch'
    | 'access-removed'
    | 'unknown-provenance'
    | 'missing-dependency'
    | 'unsupported-target'
    | 'plugin-catalog-newer'
    | 'plugin-catalog-damaged'
    | OrgProjectLinksUnknownReason
    | 'request-failed';
  resourceKind?: 'plugin' | 'skill' | 'mcp';
  resourceName?: string;
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  providerType: AgentProviderType | 'cursor' | 'unknown';
  totalMs?: number;
  recreateReasons?: string[];
  endpoint?: 'enqueued' | 'first_event';
  phases?: Array<{ phase: TurnDispatchPhase; elapsedMs: number }>;
  sessionInstanceId?: string;
  delegationId?: string;
  claudeProcessUntrackedReason?: 'owner_unregistered' | 'previous_run';
  model?: ChatModel;
  delegationMetric?: DelegationMetric;
  turnActive?: boolean;
  queueGateSource?:
    | 'adopted-provider-activity'
    | 'queued-dispatch'
    | 'immediate-dispatch'
    | 'stop-preparation'
    | 'revived-root';
  queueGateOwnerId?: string;
  queueGateAgeMs?: number;
  waitOperationId?: string;
  waitOperation?: string;
  waitScope?: {
    projectId?: string;
    worktreeId?: string;
    taskId?: string;
    chatId?: string;
    botId?: string;
  };
  waitPhase?: string;
  waitAwaitingPhase?: string;
  waitRecoveryElapsedMs?: number;
  waitStartedAtMs?: number;
  waitElapsedMs?: number;
  waitQueueDepth?: number;
  waitQueueOwnerOperationId?: string;
  waitQueueOwnerOperation?: string;
  waitOutcome?: 'stalled' | 'completed' | 'failed' | 'released';
  waitOwnerTokenId?: string;
  waitOperationEpoch?: number;
  waitGateOwnerInputId?: string;
  waitProjectInventoryCalls?: number;
  waitPhaseDurationsMs?: Record<string, number>;
  queueDrainGuard?:
    | 'provider-foreground'
    | 'host-gate'
    | 'reservation'
    | 'dispatch-in-flight'
    | 'recovery-in-flight'
    | 'edit-locked-head'
    | 'auth-pause'
    | 'backlog-wait-failed'
    | 'background-work'
    | 'turn-ownership';
  queueDrainRetryAtMs?: number;
  queueStallReason?: QueuedMessageStallReason;
  queueStalledMs?: number;
  queueDrainWakeEvent?:
    | 'provider-terminal-or-session-activity'
    | 'gate-reconcile'
    | 'reservation-released'
    | 'dispatch-finalizer'
    | 'recovery-finalizer'
    | 'head-edit-unlocked'
    | 'authentication-resumed'
    | 'native-background-work-ended'
    | 'turn-ownership-admits';
  turnCount?: number;
  pendingMessageCount?: number;
  changedOptions?: string[];
  orgProjectAutoConversionOutcome?: OrgProjectAutoConversionEvent['outcome'];
  orgProjectAutoConversionReason?:
    | OrgProjectAutoConversionSkipReason
    | OrgProjectConversionErrorCode;
  orgProjectAutoConversionRetry?: 'later' | 'never-this-session';
  orgProjectAutoConversionOrganizationId?: string;
  orgProjectAutoConversionProjectId?: string;
  orgProjectAutoConversionOrganizationCount?: number;
  backgroundExecutionRebindItemType?: 'automation' | 'watcher' | 'hook';
  backgroundExecutionRebindItemId?: string;
  backgroundExecutionRebindPreviousContext?: string;
  backgroundExecutionRebindNextContext?: string;
  backgroundExecutionRebindReason?:
    | 'ownership-change'
    | 'startup-repair'
    | 'runtime-mismatch';
  activeBackgroundTaskCount?: number;
  lastEventType?: string;
  lastActivityAt?: number;
  terminal?: boolean;
  sendFailureReason?:
    | 'no_window'
    | 'window_destroyed'
    | 'webcontents_destroyed'
    | 'webcontents_crashed'
    | 'frame_destroyed'
    | 'frame_detached'
    | 'render_frame_disposed';
  pid?: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  stderrTail?: string;
  stderrTruncated?: boolean;
  uptimeMs?: number | null;
  codexClientCount?: number;
  codexActiveTurnCount?: number;
  recoveryScheduled?: boolean;
  recoveryStatus?: 'succeeded' | 'failed';
  recoveryStrategy?:
    | 'restarted'
    | 'reconciled'
    | 'reattached'
    | 'replayed'
    | 'continued';
  outcome?: 'entered' | 'drained' | 'aborted';
  lagMs?: number;
  peakLagMs?: number;
  episodeMs?: number;
  thresholdMs?: number;
  source?: 'provider' | 'receipt' | BrowserDownloadSource;
  admissionLatencyP50Ms?: number;
  admissionLatencyP95Ms?: number;
  admissionSampleCount?: number;
  admissionReceiptSampleCount?: number;
  admissionWindowMs?: number;
  backlogDepth?: number;
  backlogPeakDepth?: number;
  backlogOldestAgeMs?: number;
  error?: string;
  eventType?: string;
  chatEventDropGate?:
    | 'router_stamp_mismatch'
    | 'router_no_route'
    | 'router_stale_codex_root_error'
    | 'router_deferred_tools_suppressed'
    | 'turn_root_refused'
    | 'turn_revival_refused'
    | 'worktree_turn_ineligible'
    | 'claude_prelude_without_turn'
    | 'codex_root_completion_stale'
    | 'codex_root_output_stale'
    | 'canonical_admission_rejected'
    | 'agent_secret_redaction_unavailable';
  chatEventDropReason?: string;
  inputAttemptId?: string;
  inputGeneration?: string;
  inputOrigin?: 'typed' | 'watcher' | 'answer' | 'internal';
  inputDeliveryOutcome?:
    | 'picked-up'
    | 'rejected-requeued'
    | 'rejected-final'
    | 'withdrawn'
    | 'unknown-timeout'
    | 'unknown-transport'
    | 'unknown-restart'
    | 'history-delivered'
    | 'history-not-delivered';
  inputPhaseTimingsMs?: {
    admitted?: number;
    pickedUp?: number;
    withdrawn?: number;
    completed?: number;
    uncertain?: number;
  };
  inputErrorClass?: 'refusal' | 'timeout' | 'transport' | 'restart';
  inputErrorCode?: string;
  inputErrorSummary?: string;
  claudeReceiptQueueDepth?: number;
  providerContractEvent?: string;
  providerHarnessVersion?: string;
  turnStateInvariant?: 'settled_runtime_open_timer' | 'two_open_timers';
  openTimerCount?: number;
  claudeReceiptOldestWaitMs?: number;
  eventTurnUserMessageId?: string;
  providerThreadId?: string;
  providerTurnId?: string;
  phase?: string;
  elapsedMs?: number;
  archiveIoRequestId?: string;
  archiveIoOperationId?: string;
  archiveIoOperationType?: string;
  archiveIoStage?: 'queued' | 'started' | 'progress' | 'failed' | 'finished';
  archiveIoWorkerGeneration?: number;
  archiveIoWorkerPid?: number;
  archiveIoQueueWaitMs?: number;
  archiveIoDurationMs?: number;
  archiveIoProgressStage?: string;
  archiveIoFileCount?: number;
  archiveIoByteCount?: number;
  archiveIoChildCleanup?: 'not-required' | 'cooperative' | 'forced';
  archiveIoOutcome?: 'succeeded' | 'failed' | 'interrupted';
  archiveIoErrorCode?: string;
  codexGatewayAttemptCount?: number;
  codexGatewayUpstreamStatus?: number;
  codexGatewayFailureCode?: string;
  codexGatewayRetryReason?: string;
  codexGatewayErrorCode?: string;
  codexGatewayRouteRef?: string;
  codexGatewayCorrelationId?: string;
  codexGatewayNoBillingSourceClassified?: boolean;
  codexGatewayDisconnectPhase?: 'before_headers' | 'streaming';
  codexGatewayStreamMs?: number;
  codexGatewayIdleMs?: number;
  codexGatewayBytesRelayed?: number;
  codexGatewayDownstreamProxied?: boolean;
  chatCommandType?: ChatCommand['type'];
  chatCommandId?: string;
  chatCommandOutcome?: 'rejected' | 'threw';
  emptyCompletionTurnUserMessageId?: string;
  emptyCompletionDurationMs?: number;
  emptyCompletionSuppressed?: 'background_input';
  chatStorageKind?:
    | 'journal_loaded'
    | 'journal_growth'
    | 'transcript_bearing_mutation'
    | 'checkpoint_aborted'
    | 'checkpoint_starvation'
    | 'checkpoint_forced'
    | 'checkpoint_completed'
    | 'artifact_maintenance_failed'
    | 'transcript_preview_close_failed'
    | 'legacy_chat_revision_gap_recovered'
    | 'delta_journal_newer_format'
    | 'delta_journal_torn_tail_dropped'
    | 'delta_journal_conflicting_echo_quarantined'
    | 'delta_journal_promoted'
    | 'delta_journal_promotion_failed'
    | 'delta_journal_demoted'
    | 'delta_journal_demotion_failed'
    | 'format4_promoted'
    | 'format4_promotion_failed'
    | 'format4_promotion_exhausted'
    | 'activity_summary';
  chatStorageAuthority?: 'v1' | 'v2';
  chatStorageWindowMs?: number;
  chatStorageCommitCount?: number;
  chatStorageMutationCount?: number;
  chatStorageBytesWritten?: number;
  chatStorageFileSyncCount?: number;
  chatStorageDirectorySyncCount?: number;
  chatStorageCommitMsTotal?: number;
  chatStorageCommitMsMax?: number;
  chatStorageQueueWaitMsMax?: number;
  codeGraphBuild?: CodeGraphBuildDiagnosticDetail;
  codeGraphRead?: CodeGraphReadDiagnosticDetail;
  chatStorageJournalBytes?: number;
  chatStorageRecordBytes?: number;
  chatStorageRecordCount?: number;
  chatStorageMaxRecordBytes?: number;
  chatStorageMeanRecordBytes?: number;
  chatStorageCheckpointDurationMs?: number;
  chatStorageCheckpointAbortCount?: number;
  chatStorageJournalTailReason?: 'incomplete' | 'checksum_mismatch';
  chatStorageMaintenanceReason?:
    | 'io'
    | 'capacity'
    | 'pending_replay'
    | 'invalid_sidecar'
    | 'unknown';
  chatStorageJournalQuarantineFile?: string;
  chatStorageGapExpectedRevision?: number;
  chatStorageGapFoundRevision?: number;
  chatStorageGapNewestRevision?: number;
  chatStorageGapTabsRevision?: number;
  chatStorageGapArchiveRevision?: number;
  chatStorageGapStaleComponent?: 'tabs' | 'archives' | 'journal';
  chatStorageGapSkippedMutationCount?: number;
  implausibleDurationMs?: number;
  implausibleDurationStartedAt?: string;
  implausibleDurationCompletedAt?: string;
  implausibleDurationPausedMs?: number;
  implausibleDurationProviderSupplied?: boolean;
  authResumeStatus?:
    | 'resumed'
    | 'requires-explicit-retry'
    | 'chat-busy'
    | 'dispatch-failed';
  authResumeTrigger?: 'auto' | 'user';
  authResumeDependencyIds?: string[];
  importedEventCount?: number;
  transcriptPath?: string;
  compactionAppended?: boolean;
  decision?: 'allow' | 'deny';
  scope?: ApprovalRuleScope | 'once';
  targetKind?: ApprovalCheck['kind'];
  approvalDecisionSource?: 'prompt' | 'mode-widened' | 'safety-rule';
  approvalStaleDenyRequestId?: string;
  diffStatsElapsedMs?: number;
  worktreeStatsSkipFetch?: boolean;
  worktreeStatsMode?: 'full' | 'diff_only';
  worktreeStatsOutcome?: 'success' | 'failure';
}

function getOperationNameForAuditKey(key: string): ObservabilityOperationName {
  return key.startsWith('chat:')
    ? CHAT_TURN_OPERATION_NAME
    : AGENT_TASK_OPERATION_NAME;
}

function mapAuditStatusToFailureReason(
  status: AgentAuditStatus,
): 'error' | 'abandoned' | 'other' {
  if (status === 'failure') {
    return 'error';
  }
  if (status === 'cancelled' || status === 'interrupted') {
    return 'abandoned';
  }
  return 'other';
}

interface ChatTurnOperationContext {
  trigger: UsageInitiationSource;
  failure?: ChatTurnFailure;
  failureCode?: ChatTurnFailureCode;
  subAgentFailure?: ChatTurnFailure;
}

function resolveChatTurnFailures(
  openEntry: OpenAuditEntry,
  status: AgentAuditStatus,
  error: string | undefined,
  options: { setupFailure?: boolean } | undefined,
): Omit<ChatTurnOperationContext, 'trigger'> {
  const evidence = openEntry.failureEvidence ?? new ChatTurnFailureEvidence();
  const { failure, subAgentFailure } = evidence.classify({
    provider: openEntry.entry.provider,
    ...(error === undefined ? {} : { error }),
  });
  const rootFailure: ChatTurnFailure | undefined =
    status === 'success'
      ? undefined
      : (failure ??
        (status === 'failure'
          ? { category: options?.setupFailure ? 'setup' : 'other' }
          : undefined));
  return {
    ...(rootFailure ? { failure: rootFailure } : {}),
    ...(status === 'failure'
      ? {
          failureCode: evidence.failureCode({
            provider: openEntry.entry.provider,
            ...(options?.setupFailure === true ? { setupFailure: true } : {}),
          }),
        }
      : {}),
    ...(subAgentFailure ? { subAgentFailure } : {}),
  };
}

function buildAuditOperationContext(
  entry: AgentAuditEntry,
  status?: AgentAuditStatus,
  chatTurn?: ChatTurnOperationContext,
): Record<string, string | number | boolean | null | undefined> {
  return {
    ...(chatTurn ? { trigger_type: chatTurn.trigger } : {}),
    ...(chatTurn?.failure
      ? { failure_category: chatTurn.failure.category }
      : {}),
    ...(chatTurn?.failure?.detail
      ? { failure_detail: chatTurn.failure.detail }
      : {}),
    ...(chatTurn?.subAgentFailure
      ? { sub_agent_failure_category: chatTurn.subAgentFailure.category }
      : {}),
    ...(chatTurn?.failureCode ? { failure_code: chatTurn.failureCode } : {}),
    event_type: entry.eventType,
    provider: entry.provider,
    status,
    model: entry.model,
    requested_model: entry.requestedModel,
    has_transcript: entry.hasTranscript,
    is_ai_credits_routed: entry.aiCreditsRouted === true,
    tool_use_count: entry.toolUseCount,
    sub_agent_count: entry.subAgentCount,
    message_count: entry.messageCount,
    duration_ms: entry.durationMs,
    total_cost_usd: entry.totalCostUsd,
  };
}

function startAuditOperation(
  host: DesktopObservabilityHost,
  key: string,
  entry: AgentAuditEntry,
): void {
  host.instrumentation.startOperation(getOperationNameForAuditKey(key), {
    operationKey: createDesktopInstrumentationOperationKey(key),
    context: buildAuditOperationContext(entry),
  });
}

function finishAuditOperation(
  host: DesktopObservabilityHost,
  key: string,
  entry: AgentAuditEntry,
  status: AgentAuditStatus,
  chatTurn?: ChatTurnOperationContext,
): void {
  const operationOptions = {
    operationKey: createDesktopInstrumentationOperationKey(key),
    context: buildAuditOperationContext(entry, status, chatTurn),
  };
  const operationName = getOperationNameForAuditKey(key);

  if (status === 'success') {
    host.instrumentation.succeedOperation(operationName, operationOptions);
    return;
  }

  host.instrumentation.failOperation(
    operationName,
    mapAuditStatusToFailureReason(status),
    operationOptions,
  );
}

function reportAppDiagnosticToDesktopInstrumentation(
  instrumentation: ObservabilityInstrumentationPort,
  event: AppDiagnosticRecord,
): void {
  const isNonErrorCloudOAuthOutcome =
    event.kind === 'cloud_oauth_login_failed' &&
    ((event.cloudOAuthOutcome !== undefined &&
      NON_ERROR_CLOUD_OAUTH_OUTCOMES.has(event.cloudOAuthOutcome)) ||
      (event.cloudOAuthOutcome === 'provider_error' &&
        event.cloudOAuthProviderError === 'access_denied'));
  if (isNonErrorCloudOAuthOutcome) {
    return;
  }

  if (!REMOTE_APP_DIAGNOSTIC_KINDS.has(event.kind)) {
    return;
  }

  const rendererProcessGone = event.kind === 'renderer_process_gone';
  const rendererCrashReason =
    rendererProcessGone && typeof event.reason === 'string'
      ? event.reason.replace(/^app_advisor_window:/, '')
      : undefined;
  const rendererCrashed =
    rendererProcessGone && rendererCrashReason !== 'clean-exit';
  const errorMessage = rendererProcessGone
    ? `${BRAND.displayName} renderer process gone: ${rendererCrashReason ?? 'unknown'}`
    : `${BRAND.displayName} desktop diagnostic: ${event.kind}`;

  const mainDetails = mainDiagnosticErrorDetails(event);
  const authProbeFailed = event.kind === 'provider_auth_probe_failed';
  instrumentation.captureError(
    buildAppDiagnosticError(mainDetails, errorMessage),
    {
      context: {
        ...(!MAIN_PROCESS_ERROR_KINDS.has(event.kind) && {
          $exception_fingerprint: `app-diagnostic:${event.kind}`,
        }),
        kind: event.kind,
        reason: closedForwardedReason(event),
        ...(mainDetails?.code !== undefined && {
          error_code: mainDetails.code,
        }),
        ...(authProbeFailed && {
          error_name: allowlistedErrorName(event.errorName),
          error_code: allowlistedErrorCode(event.errorCode),
          failure_kind:
            parseProviderAuthFailureKind(event.failureKind) ?? 'other',
        }),
        exit_code: authProbeFailed
          ? typeof event.exitCode === 'number' &&
            Number.isFinite(event.exitCode) &&
            Number.isInteger(event.exitCode)
            ? event.exitCode
            : undefined
          : event.exitCode,
        process_type: event.processType,
        service_name: event.serviceName,
        process_name: event.processName,
        renderer_surface: event.rendererSurface,
        renderer_crash_reason: rendererCrashReason,
        renderer_crashed: rendererCrashed,
        pressure_level: event.pressureLevel,
        memory_rss_bytes: event.memoryRssBytes,
        main_heap_used_bytes: event.mainHeapUsedBytes,
        main_heap_total_bytes: event.mainHeapTotalBytes,
        main_heap_limit_bytes: event.mainHeapLimitBytes,
        main_rss_bytes: event.mainRssBytes,
        main_external_bytes: event.mainExternalBytes,
        main_array_buffer_bytes: event.mainArrayBufferBytes,
        cpu_percent: event.cpuPercent,
        active_chat_turn_count: event.activeChatTurnCount,
        active_pipeline_execution_count: event.activePipelineExecutionCount,
        cloud_oauth_stage: event.cloudOAuthStage,
        cloud_oauth_outcome: event.cloudOAuthOutcome,
        cloud_oauth_failure_class: event.cloudOAuthFailureClass,
        cloud_oauth_http_status: event.cloudOAuthHttpStatus,
        cloud_oauth_provider_error: event.cloudOAuthProviderError,
        cloud_oauth_duration_ms: event.cloudOAuthDurationMs,
        cloud_oauth_correlation_id: event.cloudOAuthCorrelationId,
        cloud_oauth_platform: event.cloudOAuthPlatform,
        cloud_oauth_app_version: event.cloudOAuthAppVersion,
        cloud_oauth_method: event.cloudOAuthMethod,
        cloud_oauth_refusal: event.cloudOAuthRefusal,
      },
    },
  );
}

function isPersistedTranscriptContentLine(line: string): boolean {
  const parsed = safeJsonParse(line);
  if (!parsed) {
    return false;
  }

  return (
    parsed.type !== 'canopy_transcript_truncated' &&
    parsed.type !== 'canopy_injected_prompt'
  );
}

function writeObservabilityError(message: string, error: unknown): void {
  const details =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`${message}\n${details}\n`);
}

function chatEntryMetadata(
  entry: AgentAuditEntry,
): Omit<
  AgentAuditEntry,
  | 'id'
  | 'status'
  | 'startedAt'
  | 'tokens'
  | 'messageCount'
  | 'assistantMessageCount'
  | 'toolUseCount'
  | 'subAgentCount'
  | 'toolCounts'
  | 'hasTranscript'
> {
  return {
    eventType: entry.eventType,
    provider: entry.provider,
    label: entry.label,
    ...(entry.modelSource ? { modelSource: entry.modelSource } : {}),
    ...(entry.executionHarness
      ? { executionHarness: entry.executionHarness }
      : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.agentId ? { agentId: entry.agentId } : {}),
    ...(entry.requestedModel ? { requestedModel: entry.requestedModel } : {}),
    ...(entry.modelRouting ? { modelRouting: entry.modelRouting } : {}),
    ...(entry.serviceTier ? { serviceTier: entry.serviceTier } : {}),
    ...(entry.aiCreditsRouted ? { aiCreditsRouted: true } : {}),
    ...(entry.modelGatewayRouted ? { modelGatewayRouted: true } : {}),
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
    ...(entry.worktreeId ? { worktreeId: entry.worktreeId } : {}),
    ...(entry.contextWorkspaceId
      ? { contextWorkspaceId: entry.contextWorkspaceId }
      : {}),
    ...(entry.repoId ? { repoId: entry.repoId } : {}),
    ...(entry.repoLabel ? { repoLabel: entry.repoLabel } : {}),
    ...(entry.chatId ? { chatId: entry.chatId } : {}),
    ...(entry.sdkSessionId ? { sdkSessionId: entry.sdkSessionId } : {}),
    ...(entry.chatMode ? { chatMode: entry.chatMode } : {}),
    ...(entry.linkTarget ? { linkTarget: entry.linkTarget } : {}),
  };
}

function chatSessionKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
  daemonRunId?: string,
): string {
  const key = `chat:${projectId}/${worktreeId}/${chatId}`;
  return daemonRunId === undefined ? key : `${key}#${daemonRunId}`;
}

function chatTurnStartedEvent(
  entry: AgentAuditEntry,
  options: Pick<
    ChatTranscriptStartOptions,
    | 'projectId'
    | 'worktreeId'
    | 'chatId'
    | 'provider'
    | 'workspaceLabel'
    | 'repoId'
    | 'repoLabel'
    | 'initiationSource'
  >,
): ChatTurnUsageEvent {
  return {
    version: 1,
    id: `chat-turn-started:${entry.id}`,
    type: 'chat_turn_started',
    timestamp: entry.startedAt,
    workspaceId: options.projectId,
    workspaceLabel: options.workspaceLabel,
    worktreeId: options.worktreeId,
    repoId: options.repoId,
    repoLabel: options.repoLabel,
    provider: options.provider,
    initiationSource: options.initiationSource ?? 'unknown',
    chatId: options.chatId,
    auditEntryId: entry.id,
    model: entry.model,
    ...(entry.agentId ? { agentId: entry.agentId } : {}),
    turnStartedAt: entry.startedAt,
  };
}

async function readDayFile(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return '';
    throw error;
  }
}

function savedChatKeys(
  projectId: string,
  worktreeId: string,
  chatId: string,
): readonly string[] {
  return worktreeSavedReferences(projectId, worktreeId).map(
    (savedWorktreeId) => `chat:${projectId}/${savedWorktreeId}/${chatId}`,
  );
}

function savedChatKeysOfKey(key: string): readonly string[] {
  const match = /^chat:([^/]+)\/([^/]+)\/(.+)$/.exec(key);
  const [, projectId, worktreeId, chatId] = match ?? [];
  return projectId && worktreeId && chatId
    ? savedChatKeys(projectId, worktreeId, chatId)
    : [key];
}

function startsWithSavedChatKey(
  entry: AgentAuditEntry,
  keys: readonly string[],
): boolean {
  return keys.some((key) => entry.id.startsWith(`${key}:`));
}

function savedWorktreeOwnerMatcher(
  projectId: string,
  worktreeId: string | undefined,
): (owner: string | undefined) => boolean {
  if (worktreeId === undefined) return (owner) => owner === undefined;
  const savedReferences = worktreeSavedReferences(projectId, worktreeId);
  return (owner) => owner !== undefined && savedReferences.includes(owner);
}

function withCurrentWorktreeOwner(entry: AgentAuditEntry): AgentAuditEntry {
  const { projectId, worktreeId, linkTarget } = entry;
  const currentWorktreeId =
    projectId && worktreeId
      ? worktreeIdForSavedReference(projectId, worktreeId)
      : worktreeId;
  const linkProjectId = linkTarget?.projectId ?? projectId;
  const currentLinkWorktreeId =
    linkTarget?.worktreeId &&
    linkProjectId &&
    (linkTarget.kind === 'worktree-chat' ||
      linkTarget.kind === 'pipeline-editor')
      ? worktreeIdForSavedReference(linkProjectId, linkTarget.worktreeId)
      : linkTarget?.worktreeId;
  if (
    currentWorktreeId === worktreeId &&
    currentLinkWorktreeId === linkTarget?.worktreeId
  )
    return entry;
  return {
    ...entry,
    ...(currentWorktreeId ? { worktreeId: currentWorktreeId } : {}),
    ...(linkTarget && currentLinkWorktreeId
      ? { linkTarget: { ...linkTarget, worktreeId: currentLinkWorktreeId } }
      : {}),
  };
}

function savedWorktreeRecordMatcher(
  projectId: string,
  worktreeId: string,
): (record: {
  readonly projectId?: string;
  readonly worktreeId?: string;
}) => boolean {
  const matchesSavedOwner = savedWorktreeOwnerMatcher(projectId, worktreeId);
  return (record) =>
    record.projectId === projectId && matchesSavedOwner(record.worktreeId);
}

function buildTranscriptRequest(
  entry: Pick<AgentAuditEntry, 'id' | 'eventType' | 'startedAt'>,
): AgentAuditTranscriptRequest {
  return {
    id: entry.id,
    eventType: entry.eventType,
    startedAt: entry.startedAt,
  };
}

function buildSyntheticPromptRecord(
  options: TranscriptSeedOptions,
): AgentAuditTranscriptSyntheticPromptRecord {
  const record: AgentAuditTranscriptSyntheticPromptRecord = {
    type: 'canopy_user_prompt',
    provider: options.provider,
    original_text: options.originalText,
    submitted_text: options.submittedText,
    plan_mode: options.planMode,
    ...(options.userMessageId
      ? { user_message_id: options.userMessageId }
      : {}),
    ...(options.steering ? { steering: options.steering } : {}),
  };
  if ((options.fileReferences?.length ?? 0) > 0) {
    record.file_references = options.fileReferences;
  }
  if (isInternalChatRequest(options)) {
    record.canopy_hidden = true;
  }
  return record;
}

function buildInjectedPrompts(
  options: ChatTranscriptStartOptions,
): AgentTranscriptInjectedPrompt[] {
  const prompts: AgentTranscriptInjectedPrompt[] = [];

  if (options.systemPromptAppend) {
    const appliesForClaude = options.provider === 'claude';
    const appliesForCodex =
      options.provider === 'codex' && !options.sdkSessionId;

    if (appliesForClaude || appliesForCodex) {
      prompts.push({
        kind: 'system_prompt_append',
        provider: options.provider,
        applicationCondition:
          options.provider === 'claude'
            ? 'claude_system_prompt_append_each_turn'
            : 'codex_first_turn_without_session_id',
        text: options.systemPromptAppend,
      });
    }
  }

  if (options.injectedPrompts) {
    prompts.push(...options.injectedPrompts);
  }

  if (options.planMode && options.provider === 'codex') {
    prompts.push({
      kind: 'plan_mode_developer_instructions',
      provider: 'codex',
      applicationCondition: 'plan_mode_enabled',
      text: PLAN_MODE_DEVELOPER_INSTRUCTIONS,
    });
  }

  if (options.orgMemoryBlock) {
    prompts.push({
      kind: 'org_memory',
      provider: options.provider,
      applicationCondition: 'org_memory_enabled_for_turn',
      text: options.orgMemoryBlock,
    });
  }

  return prompts;
}

function buildInjectedPromptRecord(
  prompt: AgentTranscriptInjectedPrompt,
): AgentAuditTranscriptInjectedPromptRecord {
  const record: AgentAuditTranscriptInjectedPromptRecord = {
    type: 'canopy_injected_prompt',
    kind: prompt.kind,
    provider: prompt.provider,
    application_condition: prompt.applicationCondition,
    text: prompt.text,
  };
  if (prompt.deferredToolsReload) {
    record.deferred_tools_reload = {
      enabled_resources: prompt.deferredToolsReload.enabledResources,
    };
  }
  return record;
}

function injectedPromptResourcesKey(
  prompt: AgentTranscriptInjectedPrompt,
): string {
  return JSON.stringify(
    (prompt.deferredToolsReload?.enabledResources ?? [])
      .map((resource) => ({
        ref: resource.ref,
        kind: resource.kind,
      }))
      .sort(
        (left, right) =>
          left.kind.localeCompare(right.kind) ||
          left.ref.localeCompare(right.ref),
      ),
  );
}

function buildTranscriptTruncationMarker(): Record<string, unknown> {
  return {
    type: 'canopy_transcript_truncated',
    max_bytes: TRANSCRIPT_MAX_BYTES,
  };
}

function createEmptyProviderUsage(
  provider: AgentProviderType,
): ProviderUsageSummary {
  return {
    provider,
    authState: 'unknown',
    hasRemainingLimits: false,
  };
}

function readCodexEventTurnId(
  event: Record<string, unknown>,
): string | undefined {
  const turn = isRecord(event.turn) ? event.turn : null;
  return (
    readString(event, 'turn_id') ??
    readString(event, 'turnId') ??
    (turn ? readString(turn, 'id') : undefined)
  );
}

export function commandLooksLikePrCreate(command: string): boolean {
  return splitCommandSegments(command).some((segment) => {
    const tokens = tokenizeCommandSegment(segment);
    let tokenIndex = 0;

    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[tokenIndex] ?? '')) {
      tokenIndex += 1;
    }

    const executable = tokens[tokenIndex];
    if (!executable || (executable !== 'gh' && !executable.endsWith('/gh'))) {
      return false;
    }
    tokenIndex += 1;

    while (tokens[tokenIndex]?.startsWith('-')) {
      const option = tokens[tokenIndex];
      tokenIndex += 1;
      if (
        option &&
        !option.includes('=') &&
        tokens[tokenIndex] &&
        tokens[tokenIndex] !== 'pr' &&
        !tokens[tokenIndex].startsWith('-')
      ) {
        tokenIndex += 1;
      }
    }

    return (
      tokens[tokenIndex] === 'pr' &&
      (tokens[tokenIndex + 1] === 'create' || tokens[tokenIndex + 1] === 'new')
    );
  });
}

function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let segmentStart = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];

    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ';' || char === '&' || char === '|' || char === '\n') {
      segments.push(command.slice(segmentStart, index));
      segmentStart = index + 1;
    }
  }

  segments.push(command.slice(segmentStart));
  return segments;
}

function tokenizeCommandSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (const char of segment.trim()) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }

  if (current) {
    tokens.push(current);
  }

  return tokens;
}

function extractGitHubPrUrl(text: string): {
  prNumber: number;
  prUrl: string;
} | null {
  const match = text.match(
    /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)/,
  );
  if (!match?.[0] || !match[1]) {
    return null;
  }
  const prNumber = Number.parseInt(match[1], 10);
  return Number.isFinite(prNumber) ? { prNumber, prUrl: match[0] } : null;
}

function repoLabelFromPrUrl(prUrl: string): string | undefined {
  return prUrl.match(
    /https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/\d+/,
  )?.[1];
}

function sanitizeEntryIdPart(value: string): string {
  return value.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '');
}

function collectText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => collectText(item)).join('\n');
  }
  if (!isRecord(value)) {
    return '';
  }

  return [value.text, value.content, value.output, value.aggregated_output]
    .map((item) => collectText(item))
    .filter((item) => item.length > 0)
    .join('\n');
}

function buildCodexAccountUsageSummary(
  account: GetAccountResponse,
): Pick<
  ProviderUsageSummary,
  'authState' | 'accountEmail' | 'accountLabel' | 'subscriptionLabel'
> {
  return {
    authState: account.account
      ? 'authenticated'
      : account.requiresOpenaiAuth
        ? 'unauthenticated'
        : 'unknown',
    accountEmail:
      account.account?.type === 'chatgpt'
        ? toOptionalString(account.account.email)
        : undefined,
    accountLabel:
      account.account?.type === 'chatgpt'
        ? toOptionalString(account.account.email)
        : account.account?.type === 'apiKey'
          ? 'API key'
          : undefined,
    subscriptionLabel:
      account.account?.type === 'chatgpt'
        ? codexSubscriptionLabel(account.account.planType)
        : undefined,
  };
}

function isCodexInvalidatedOAuthError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  return (
    message.includes('token_revoked') ||
    message.toLowerCase().includes('invalidated oauth token')
  );
}

function toIsoStringFromEpoch(value: number | null): string | undefined {
  if (value === null || !Number.isFinite(value)) {
    return undefined;
  }

  const normalizedValue = value < 1_000_000_000_000 ? value * 1000 : value;
  const parsed = new Date(normalizedValue);
  const timestamp = parsed.getTime();
  return Number.isFinite(timestamp) ? parsed.toISOString() : undefined;
}

function toOptionalString(
  value: string | null | undefined,
): string | undefined {
  return value ?? undefined;
}

function isClaudeEventShape(data: Record<string, unknown>): boolean {
  const type = readString(data, 'type');
  return (
    type === 'system' ||
    type === 'assistant' ||
    type === 'user' ||
    type === 'result' ||
    type === 'conversation_reset' ||
    type === 'error'
  );
}

function isCodexEventShape(data: Record<string, unknown>): boolean {
  const type = readString(data, 'type');
  return (
    type === 'thread.started' ||
    type === 'thread.token_usage.updated' ||
    type === 'thread.subagent_token_usage.updated' ||
    type === 'turn.started' ||
    type === 'turn.completed' ||
    type === 'turn.failed' ||
    type === 'item.started' ||
    type === 'item.updated' ||
    type === 'item.completed' ||
    type === 'item.plan.delta' ||
    type === 'error'
  );
}

function isCodexSubagentEvent(data: Record<string, unknown>): boolean {
  return (
    data.type === 'thread.subagent_token_usage.updated' ||
    (data.type === 'thread.started' && isCodexSubagentThreadStarted(data)) ||
    (data.type === 'item.started' &&
      isRecord(data.item) &&
      readString(data.item, 'type') === 'collab_agent_tool_call' &&
      readString(data.item, 'tool') === 'spawnAgent')
  );
}

function isSyntheticCodexErrorResult(data: Record<string, unknown>): boolean {
  return (
    data.type === 'result' &&
    data.is_error === true &&
    data.subtype === 'codex_error' &&
    typeof data.result === 'string'
  );
}

async function readClaudeAuthStatus(
  host: DesktopObservabilityHost,
): Promise<ClaudeAuthStatus | null> {
  try {
    const status = await host.claude.checkAuthStatus('usage-refresh');
    if (status.probeFailed === true) return null;
    const detailParts = status.detail?.match(/^(.*?)\s+\((.*)\)$/);
    return {
      loggedIn: status.authenticated,
      authMethod: detailParts?.[1] ?? status.detail ?? undefined,
      email: status.accountLabel ?? undefined,
      subscriptionType: detailParts?.[2],
      planType: status.planType ?? undefined,
    };
  } catch {
    return null;
  }
}

function claudeSubscriptionLabel(
  authStatus: ClaudeAuthStatus | null,
  usageDetails: ClaudeUsageDetails | null,
): string | undefined {
  const rawPlan =
    authStatus?.planType ??
    authStatus?.subscriptionType ??
    usageDetails?.rateLimitTier;
  return rawPlan
    ? labelForPlanKey(normalizePlanKey('claude', rawPlan))
    : undefined;
}

function codexSubscriptionLabel(
  rawPlanType: string | null | undefined,
): string | undefined {
  return subscriptionLabelForPlanType('codex', rawPlanType) ?? undefined;
}

function resolveClaudeUsageUrl(): string {
  if (__CANOPY_E2E__) {
    const mockBaseUrl = process.env.CANOPY_MOCK_LLM_BASE_URL;
    if (mockBaseUrl) {
      return `${mockBaseUrl.replace(/\/+$/, '')}/api/oauth/usage`;
    }
  }
  return 'https://api.anthropic.com/api/oauth/usage';
}

function claudeCredentialFailureMessage(
  reason: ClaudeOauthCredentialsReadFailureReason,
  source: ClaudeOauthCredentialsReadFailureSource | undefined,
): string {
  switch (reason) {
    case 'credential_not_found':
      if (source === 'credentials_file') {
        return 'Claude credentials were not found in the Claude Code config directory. Log in to Claude Code, then refresh.';
      }
      return hostPlatformOperatingSystem() === 'win32'
        ? 'Claude credentials were not found in the Windows Claude config or legacy Credential Manager. Log in to Claude Code from Windows (a WSL-only login is stored separately), then refresh.'
        : 'Claude credentials were not found in the system credential store. Log in to Claude Code, then refresh.';
    case 'credential_read_failed':
      if (source === 'credentials_file') {
        return 'Could not read the Claude Code credentials file. Check its permissions or log in to Claude Code again, then refresh.';
      }
      return hostPlatformOperatingSystem() === 'win32'
        ? 'Could not read Claude credentials from Windows Credential Manager. Log in to Claude Code from Windows again, then refresh.'
        : 'Could not read Claude credentials from the system credential store. Log in to Claude Code again, then refresh.';
    case 'credential_parse_failed':
      if (source === 'credentials_file') {
        return 'The Claude Code credentials file is invalid or unreadable. Log in to Claude Code again, then refresh.';
      }
      return 'The stored Claude credential is invalid or unreadable. Log in to Claude Code again, then refresh.';
    case 'credential_expired':
      return 'The stored Claude credential has expired. Run Claude Code to renew it, then refresh.';
    case 'username_unavailable':
      return 'Could not determine the operating-system account used to store Claude credentials.';
    case 'unsupported_platform':
      return 'Live Claude usage is unavailable on this platform.';
  }
}

function claudeCredentialFailureKind(
  reason: ClaudeOauthCredentialsReadFailureReason,
): ProviderUsageErrorInfo['kind'] {
  switch (reason) {
    case 'credential_not_found':
    case 'credential_read_failed':
    case 'credential_parse_failed':
    case 'credential_expired':
      return 'auth';
    case 'username_unavailable':
      return 'unknown';
    case 'unsupported_platform':
      return 'unsupported';
  }
}

function claudeUsageFailure(
  kind: ProviderUsageErrorInfo['kind'],
  message: string,
  detail?: string,
  retryAfter?: string | null,
): ClaudeUsageDetailsReadResult {
  return {
    status: 'failure',
    error: message,
    errorInfo: {
      kind,
      ...(kind === 'rate_limited' ? {} : { message }),
      ...(detail ? { detail } : {}),
    },
    ...(retryAfter === undefined ? {} : { retryAfter }),
  };
}

async function readClaudeUsageDetails(
  host: DesktopObservabilityHost,
): Promise<ClaudeUsageDetailsReadResult> {
  const credentialResult = await host.claude.readOauthCredentials();
  if (credentialResult.status === 'failure') {
    return claudeUsageFailure(
      claudeCredentialFailureKind(credentialResult.reason),
      claudeCredentialFailureMessage(
        credentialResult.reason,
        credentialResult.source,
      ),
    );
  }

  try {
    const response = await fetch(resolveClaudeUsageUrl(), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${credentialResult.credentials.accessToken}`,
        'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20',
        'anthropic-version': '2023-06-01',
      },
    });
    if (!response.ok) {
      const signInAgain = response.status === 401 || response.status === 403;
      const rateLimited = response.status === 429;
      return claudeUsageFailure(
        classifyUsageFetchHttpStatus(response.status),
        signInAgain
          ? `Claude rejected the stored credential (HTTP ${response.status}). Log in to Claude Code again, then refresh.`
          : `Claude usage request failed (HTTP ${response.status}).`,
        `GET /api/oauth/usage responded ${response.status} ${response.statusText}`,
        rateLimited ? response.headers.get('retry-after') : undefined,
      );
    }

    const raw = await response.text();
    const parsed = safeJsonParse(raw);
    if (!parsed) {
      return claudeUsageFailure(
        'service',
        'Claude usage returned an unreadable response.',
      );
    }

    return {
      status: 'success',
      details: parseClaudeUsageDetails(
        parsed,
        credentialResult.credentials.rateLimitTier,
      ),
    };
  } catch (error) {
    return claudeUsageFailure(
      'network',
      'Could not reach the Claude usage service.',
      error instanceof Error ? error.message : undefined,
    );
  }
}

export interface PipelineExecutionStateSyncInput {
  id: ExecutionState['id'];
  parent_execution_id?: ExecutionState['parent_execution_id'];
  pipeline_id: ExecutionState['pipeline_id'];
  pipeline_snapshot: Pick<ExecutionState['pipeline_snapshot'], 'name'>;
  project_id?: ExecutionState['project_id'];
  worktree_id?: ExecutionState['worktree_id'];
  model_config?: ExecutionState['model_config'];
  jobs: ExecutionState['jobs'];
}

function finalIterationForAttempt(
  iterationHistory: readonly { iteration: number }[] | undefined,
): number {
  if (!iterationHistory || iterationHistory.length === 0) {
    return 1;
  }
  const highest = iterationHistory.reduce(
    (max, snapshot) => Math.max(max, snapshot.iteration),
    0,
  );
  return Math.max(1, highest) + 1;
}

const MAX_HELD_ACCOUNT_PROXY_RESPONSES = 256;
const MAX_HELD_ACCOUNT_PROXY_CHATS = 200;

function pipelineStepRecovery(recovery: number | undefined): number {
  return recovery !== undefined &&
    Number.isSafeInteger(recovery) &&
    recovery > 0
    ? recovery
    : 0;
}

function buildPipelineStepObservabilityKey(options: {
  executionId: string;
  jobId: string;
  stepId: string;
  attempt: number;
  iteration?: number;
  recovery?: number;
}): string {
  const iteration = Math.max(1, options.iteration ?? 1);
  const recovery = pipelineStepRecovery(options.recovery);
  return `pipeline:${options.executionId}/${options.jobId}/${options.stepId}/${String(options.attempt)}${iteration >= 2 ? `/i${String(iteration)}` : ''}${recovery >= 1 ? `/r${String(recovery)}` : ''}`;
}

const MAX_HELD_RECOVERY_OUTPUT_KEYS = 16;
const MAX_HELD_RECOVERY_OUTPUT_BYTES = 64 * 1024;

function stepRouteBillingBasis(
  route: StepBillingRoute,
): AgentAuditBillingBasis {
  switch (route) {
    case 'model_gateway':
      return 'org_gateway';
    case 'account_proxy':
      return 'account_proxy';
    case 'ai_credits':
      return 'ai_credits';
  }
}

function pipelineStepAuditStatus(
  status: StepResult['status'],
): AgentAuditStatus {
  return status === 'success'
    ? 'success'
    : status === 'failure'
      ? 'failure'
      : status === 'cancelled'
        ? 'cancelled'
        : 'interrupted';
}

interface SerializedObservabilitySnapshot {
  text: string;
  usageTimestampSpan: { start: number; end: number } | null;
}

function serializedSnapshotForComparison(
  snapshot: AgentObservabilitySnapshot,
): SerializedObservabilitySnapshot {
  const text = JSON.stringify(snapshot, null, 2);
  const marker = '\n  "usage": {\n    "updatedAt": ';
  const markerAt = text.indexOf(marker);
  if (markerAt < 0 || text.indexOf(marker, markerAt + marker.length) >= 0) {
    return { text, usageTimestampSpan: null };
  }
  const start = markerAt + marker.length;
  const encodedTimestamp = JSON.stringify(snapshot.usage.updatedAt);
  const end = start + encodedTimestamp.length;
  if (
    text.slice(start, end) !== encodedTimestamp ||
    (text[end] !== ',' && text[end] !== '\n')
  ) {
    return { text, usageTimestampSpan: null };
  }
  return { text, usageTimestampSpan: { start, end } };
}

function sameSnapshotContent(
  previous: SerializedObservabilitySnapshot | null,
  current: SerializedObservabilitySnapshot,
): boolean {
  const previousSpan = previous?.usageTimestampSpan;
  const currentSpan = current.usageTimestampSpan;
  if (!previous || !previousSpan || !currentSpan) return false;
  return (
    previous.text.slice(0, previousSpan.start) ===
      current.text.slice(0, currentSpan.start) &&
    previous.text.slice(previousSpan.end) ===
      current.text.slice(currentSpan.end)
  );
}

function snapshotFileIdentity(info: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function snapshotOwnedFileIdentity(info: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
}

function withoutCommittedEntries<T>(
  pending: T[],
  committed: readonly T[],
): T[] {
  const remainingCounts = new Map<T, number>();
  for (const entry of committed) {
    remainingCounts.set(entry, (remainingCounts.get(entry) ?? 0) + 1);
  }
  return pending.filter((entry) => {
    const count = remainingCounts.get(entry) ?? 0;
    if (count === 0) return true;
    remainingCounts.set(entry, count - 1);
    return false;
  });
}

function estimatePendingRecordBytes(value: unknown): number {
  const seen = new Set<object>();
  let visited = 0;
  const estimate = (current: unknown, depth: number): number => {
    visited += 1;
    if (visited > 64 || depth > 4) return FLUSH_BYTE_TRIGGER;
    if (typeof current === 'string') {
      return Math.min(FLUSH_BYTE_TRIGGER, current.length * 3);
    }
    if (
      typeof current === 'bigint' ||
      typeof current === 'function' ||
      typeof current === 'symbol'
    ) {
      return FLUSH_BYTE_TRIGGER;
    }
    if (current === null || typeof current !== 'object') return 16;
    if (seen.has(current)) return FLUSH_BYTE_TRIGGER;
    seen.add(current);
    try {
      if (
        !Array.isArray(current) &&
        Object.getPrototypeOf(current) !== Object.prototype
      ) {
        return FLUSH_BYTE_TRIGGER;
      }
      let bytes = 64;
      for (const key in current) {
        if (!Object.prototype.hasOwnProperty.call(current, key)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (!descriptor || !('value' in descriptor)) return FLUSH_BYTE_TRIGGER;
        bytes += key.length * 3 + estimate(descriptor.value, depth + 1);
        if (bytes >= FLUSH_BYTE_TRIGGER) return FLUSH_BYTE_TRIGGER;
      }
      return bytes;
    } catch {
      return FLUSH_BYTE_TRIGGER;
    }
  };
  return Math.min(FLUSH_BYTE_TRIGGER, estimate(value, 0));
}

export function sanitizeTurnDispatchSlowDiagnostic(
  event: SessionDiagnosticRecord,
): SessionDiagnosticRecord {
  if (event.kind !== 'turn_dispatch_slow') return event;
  const phases: NonNullable<SessionDiagnosticRecord['phases']> = [];
  for (const phase of event.phases ?? []) {
    if (
      !TURN_DISPATCH_PHASES.includes(phase.phase) ||
      !Number.isFinite(phase.elapsedMs)
    ) {
      continue;
    }
    phases.push({
      phase: phase.phase,
      elapsedMs: Math.min(
        Number.MAX_SAFE_INTEGER,
        Math.max(0, Math.round(phase.elapsedMs)),
      ),
    });
  }
  return {
    version: event.version,
    timestamp: event.timestamp,
    kind: event.kind,
    sessionKey: event.sessionKey,
    projectId: event.projectId,
    worktreeId: event.worktreeId,
    chatId: event.chatId,
    providerType: event.providerType,
    totalMs:
      typeof event.totalMs === 'number' && Number.isFinite(event.totalMs)
        ? Math.min(
            Number.MAX_SAFE_INTEGER,
            Math.max(0, Math.round(event.totalMs)),
          )
        : 0,
    endpoint: event.endpoint === 'first_event' ? 'first_event' : 'enqueued',
    phases: phases.slice(0, TURN_DISPATCH_PHASES.length),
  };
}

const HISTORY_PURGE_RETRIES = 3;

async function assertWorkflowAuditTranscriptAccess(
  projectId: string,
  worktreeId: string | undefined,
  admittedRevision: number | null,
): Promise<void> {
  try {
    await assertWorkflowChatScopeAccess(projectId, worktreeId);
  } catch (error) {
    if (!(error instanceof WorkflowChatScopeAccessError)) throw error;
    await assertRetainedLibraryAuditAccess(projectId, worktreeId);
  }
  if (
    isWorkflowChatScope(projectId, worktreeId) &&
    selectedWorkflowSelectionRevisionNow() !== admittedRevision
  )
    throw new WorkflowChatScopeAccessError();
}

export interface ObservabilityReadRouteState {
  readonly pendingWrites: boolean;
  readonly generation: number;
}

const MAX_DAEMON_RUN_STARTS = 256;

const UNKNOWN_PROVIDER_START: ProviderStartSnapshot = {
  providerAccountIdentity: null,
  billingAccountKind: 'unknown',
};

export class ObservabilityService {
  private readonly codexAccountListeners = new Set<() => void>();
  private codexAccountFenceGeneration = 0;
  private codexAccountUsageClearedGeneration = 0;
  private codexAccountConfirmedCutoverGeneration = 0;
  private codexAccountUnconfirmedCutoverGeneration = 0;
  private readonly listeners = new Set<
    (event: AgentObservabilityUpdateEvent) => void
  >();
  private readonly openEntries = new Map<string, OpenAuditEntry>();
  private readonly interfaceToolCallEntryIds = new Map<string, string>();
  private turnStateAudit = false;
  private readonly pendingAutonomousTurns = new Map<
    string,
    PendingAutonomousTurn[]
  >();
  private readonly openedAutonomousTurnIds = new Map<string, string>();
  private readonly codexSubagentUsageByChat = new Map<
    string,
    CodexSubagentUsageTracker
  >();
  private readonly codexPipelineSubagentTrackerKeys = new Set<string>();
  private readonly claudeQueryIds = new Set<string>();
  private readonly claudeTaskTrackers = new Map<
    string,
    ClaudeTaskUsageTracker
  >();
  private readonly transcriptStates = new Map<string, TranscriptSidecarState>();
  private readonly transcriptBudgets = new Map<
    string,
    TranscriptSidecarBudget
  >();
  private readonly retiringTranscriptStates = new Set<TranscriptSidecarState>();
  private pendingTranscriptIndexRecords: TranscriptIndexRecord[] = [];
  private readonly finalizedPipelineStepKeys = new Set<string>();
  private readonly heldRecoveryOutputs = new Map<
    string,
    { chunks: string[]; bytes: number }
  >();
  private readonly pipelineOutputBuffers = new Map<string, string>();
  private droppedPipelineOutputChunks = 0;
  private droppedPipelineOutputBytes = 0;
  private recentEntries: AgentAuditEntry[] = [];
  private pendingPersistedEntries: AgentAuditEntry[] = [];
  private pendingUsageMetricEvents: UsageMetricEvent[] = [];
  private readonly hydratedChatTurnTokensByAuditEntryId = new Map<
    string,
    AgentAuditEntry['tokens']
  >();
  private readonly hydratedChatTurnCostByAuditEntryId = new Map<
    string,
    number | null
  >();
  private chatTurnUsageStartsByAuditEntryId = new Map<
    string,
    ChatTurnUsageEvent
  >();
  private readonly diagnosticsOutbox = new DaemonDiagnosticsOutbox();
  private readonly finalizedChatEntryIdsInProcess = new Set<string>();
  private usageProviders = {
    claude: createEmptyProviderUsage('claude'),
    codex: createEmptyProviderUsage('codex'),
  };
  private readonly usageReadBySummary = new WeakMap<
    ProviderUsageSummary,
    QuotaObservation
  >();
  private readonly claudeUsageFetchGate: ClaudeUsageFetchGate<ClaudeUsageDetailsReadResult>;
  private readonly claudeUsageReadOrderByResult = new WeakMap<
    ClaudeUsageDetailsReadResult,
    number
  >();
  private readonly claudeUsageWindowPatches = new Map<
    string,
    ClaudeUsageWindowPatch
  >();
  private readonly claudeLatestSuccessfulReadOrderByAccount = new Map<
    string | null,
    number
  >();
  private readonly claudePublishedSuccessfulReadOrderByAccount = new Map<
    string | null,
    number
  >();
  private claudeUsageEventOrder = 0;
  private claudeUsageAuthDisagreement = false;
  private claudeUsageAuthInconclusive = false;
  private claudeUsageRefreshDebounce: {
    trailing: ReturnType<typeof setTimeout> | null;
    maxWait: ReturnType<typeof setTimeout> | null;
  } | null = null;
  private unsubscribeOpenCodeAccounts: (() => void) | null = null;
  private unsubscribeAntigravityAccount: (() => void) | null = null;
  private copilotUsage: ProviderUsageSummary | null = null;
  private unsubscribeCopilotUsage: (() => void) | null = null;
  private unsubscribeAccountProxyResponses: (() => void) | null = null;
  private readonly importedDaemonRuns = new Set<string>();
  private readonly daemonRunProxyUsage = new DaemonRunAccountProxyUsage();
  private readonly daemonRunStarts = new Map<
    string,
    Readonly<Record<'claude' | 'codex', ProviderStartSnapshot>>
  >();
  private readonly unpublishedEntryIds = new Set<string>();
  private readonly worktreePurgedAt = new Map<string, number>();
  private readonly closedTurnAccountProxyResponses = new Map<
    string,
    AccountProxyResponse[]
  >();
  private copilotUsageRefresh: {
    controller: AbortController;
    done: Promise<void>;
  } | null = null;
  private cursorUsage: ProviderUsageSummary | null = null;
  private cursorUsageRefresh: {
    controller: AbortController;
    done: Promise<void>;
  } | null = null;
  private retainedAccountSnapshots = new Map<
    string,
    RetainedAccountUsageSnapshot
  >();
  private retentionDays = 7;
  private retentionDaysLoadPromise: Promise<void> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushPromise: Promise<void> | null = null;
  private lastFlushFailed = false;
  private routeReadGeneration = 0;
  private flushWindowStartedAt: number | null = null;
  private scheduledWriteBytes = 0;
  private persistedSnapshot: SerializedObservabilitySnapshot | null = null;
  private persistedSnapshotIdentity: string | null = null;
  private persistenceQueue: Promise<void> = Promise.resolve();
  private readonly pendingFinalizedTranscriptAppends = new Set<Promise<void>>();
  private readonly managedDelegationCapture: ManagedDelegationCapture;
  private readonly pipelineExecutionLineage = new Map<
    string,
    PipelineExecutionLineage
  >();
  private readonly observedTaskEntryIdsByKey = new Map<string, string>();
  private readonly retainedPipelineEntriesByKey = new Map<
    string,
    AgentAuditEntry
  >();
  private readonly managedDelegationAuditEntriesById = new Map<
    string,
    AgentAuditEntry
  >();
  private readonly countedPlanUsageEventIds = new Set<string>();
  private storedStateLoad: Promise<void> | null = null;
  private plansAwaitingCountedIds: Array<{
    event: PlanUsageEvent;
    target: PlanUsageTarget | null;
  }> | null = null;
  private readonly loadedManagedDelegationAuditDays = new Set<string>();
  private readonly managedDelegationEntryIdsUpdatedInProcess =
    new Set<string>();
  private started = false;
  private disposing = false;
  private costHistoryRepairTimer: ReturnType<typeof setTimeout> | null = null;
  private codexMonitor: CodexUsageMonitor | null = null;
  private readonly providerUsageRefreshes = new Map<
    RefreshableUsageProvider,
    Promise<void>
  >();
  private readonly pendingProviderUsageRefreshes =
    new Set<RefreshableUsageProvider>();
  private readonly mergedProviderUsageRefreshes = new Map<
    MergedUsageRefreshProvider,
    MergedUsageRefresh
  >();
  private readonly providerUsageRefreshVersions: Record<
    RefreshableUsageProvider,
    number
  > = {
    claude: 0,
    codex: 0,
    cursor: 0,
    copilot: 0,
  };

  private readonly accountProxyQuotaUsage: AccountProxyQuotaUsage;
  private accountProxyUsagePorts: typeof AccountProxyUsagePorts | null = null;
  private accountProxyUsageInitialization: Promise<void> | null = null;
  private unsubscribeAccountProxyInventory: (() => void) | null = null;

  constructor(private readonly host: DesktopObservabilityHost) {
    this.accountProxyQuotaUsage = new AccountProxyQuotaUsage({
      inventory: (): readonly AccountProxyUsageInventoryEntry[] =>
        this.accountProxyUsagePorts?.getAccountProxyUsageInventory() ?? [],
      read: async (target, signal): Promise<AccountProxyUsageReadResult> => {
        signal.throwIfAborted();
        const ports = this.accountProxyUsagePorts;
        if (!ports) throw new Error('Account proxy inventory unavailable');
        return ports.fetchAccountProxyUsage(target, signal);
      },
      changed: (): void => {
        this.emit({ type: 'usage', usage: this.buildUsageOverview() });
        void this.accountProxyUsagePorts
          ?.publishAccountProxyStatus()
          .catch(() => undefined);
      },
    });
    this.claudeUsageFetchGate = new ClaudeUsageFetchGate({
      now: (): number => Date.now(),
      onRateLimited: ({ cooldownMs }): void => {
        logMainProcessWarn(
          '[observability] Claude usage request rate limited',
          { cooldownMs, reason: 'http_429' },
        );
      },
    });
    this.managedDelegationCapture = new ManagedDelegationCapture({
      onUpsert: (entry): void => {
        this.enqueueAuditEntry(entry);
        this.upsertRecentEntry(entry);
      },
      recordedEntry: (id): AgentAuditEntry | undefined =>
        this.recentEntries.find((entry) => entry.id === id),
      codexPricing: (): ObservabilityPricingState =>
        this.host.pricing.current(),
      nativeAccountKind: (provider): ProviderBillingAccountKind | undefined =>
        provider === 'codex' || provider === 'claude'
          ? this.host.accounts.peekBillingAccountKind(provider)
          : undefined,
    });
    this.unsubscribeAccountProxyResponses = this.host.accountProxy.onResponse(
      (response): void => {
        this.observeAccountProxyResponse(response);
      },
    );
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    this.plansAwaitingCountedIds = [];
    this.storedStateLoad = this.loadStoredStateAndCountPlans();
    await this.storedStateLoad;
    if (allowsAutomaticCall('usage.anthropic-poll')) {
      await this.refreshUsageAdapters();
    }
    if (this.disposing) return;
    this.emitSnapshot();
    this.scheduleCostHistoryRepair();
    this.workflowAvailabilityHydration =
      this.hydrateStartupWorkflowAvailability().catch((): void => undefined);
  }

  private workflowAvailabilityHydration: Promise<void> | undefined;

  private async hydrateStartupWorkflowAvailability(): Promise<void> {
    const entries = this.recentEntries.filter(isWorkflowAuditTranscript);
    for (const entry of entries) {
      await yieldToEventLoop();
      if (this.disposing) return;
      await this.hydrateWorkflowTranscriptAvailability(entry);
      if (this.disposing) return;
    }
    if (!this.disposing && entries.length > 0) this.emitSnapshot();
  }

  private async startHostServices(): Promise<void> {
    void this.initializeAccountProxyUsage().catch(() => undefined);
    await getClaudeSessionCostLedger()
      .load()
      .catch(() => undefined);
    this.unsubscribeCopilotUsage = this.host.copilot.onUsageChanged(
      (ready): void => {
        this.invalidateCopilotUsage();
        if (
          ready &&
          !this.disposing &&
          allowsAutomaticCall('usage.anthropic-poll')
        )
          void this.refreshCopilotUsage();
      },
    );
    this.unsubscribeOpenCodeAccounts = this.host.openCode.onAccountsChanged(
      (): void => {
        if (!this.disposing)
          this.emit({ type: 'usage', usage: this.buildUsageOverview() });
      },
    );
    this.unsubscribeAntigravityAccount =
      this.host.antigravity?.onAccountChanged((): void => {
        if (!this.disposing)
          this.emit({ type: 'usage', usage: this.buildUsageOverview() });
      }) ?? null;
    this.host.pricing.prewarm();
  }

  private async loadStoredStateAndCountPlans(): Promise<void> {
    try {
      await this.startHostServices();
      await this.loadRetentionDaysFromPreferences();
      const hydration = await this.loadSnapshotFromDisk();
      await this.recoverInterruptedEntries(
        hydration.recoveryCandidates,
        hydration.snapshotMtimeMs,
      );
      for (const entry of this.recentEntries) {
        this.rememberCountedPlanUsageEventIds(entry);
      }
      await this.pruneOldDayFiles();
      await this.loadCountedPlanUsageEventIds();
    } finally {
      const awaiting = this.plansAwaitingCountedIds ?? [];
      this.plansAwaitingCountedIds = null;
      const pinnedById = new Map<string, PlanUsageTarget>();
      for (const { event, target } of awaiting) {
        if (!target) continue;
        const pinned = pinnedById.get(target.entry.id) ?? target;
        pinnedById.set(pinned.entry.id, pinned);
        this.applyPlanUsageEventToAuditEntry(event, pinned);
      }
      if (awaiting.length > 0) this.scheduleFlush();
    }
  }

  private scheduleCostHistoryRepair(attempt = 0): void {
    this.costHistoryRepairTimer = setTimeout((): void => {
      this.costHistoryRepairTimer = null;
      if (this.disposing) return;
      if (!this.host.pricing.current().payload) {
        if (attempt < COST_HISTORY_REPAIR_MAX_ATTEMPTS)
          this.scheduleCostHistoryRepair(attempt + 1);
        return;
      }
      const auditDir = getAgentObservabilityAuditDir();
      void runCostHistoryRepair({
        auditDir,
        transcriptIndexDir: getAgentObservabilityTranscriptIndexDir(),
        markerPath: join(dirname(auditDir), 'cost-history-repair.json'),
        codexPricing: (): ObservabilityPricingState =>
          this.host.pricing.current(),
        append: (entry): void => this.appendCostRepair(entry),
        transcriptPathFor: (entry): string | undefined =>
          entry.hasTranscript === true
            ? getAgentObservabilityTranscriptFilePath(
                buildTranscriptRequest(entry),
              )
            : undefined,
        commit: (): Promise<void> => this.commitCostRepairs(),
        isCancelled: (): boolean => this.disposing,
      }).catch((): void => {});
    }, COST_HISTORY_REPAIR_DELAY_MS);
    this.costHistoryRepairTimer.unref?.();
  }

  private appendCostRepair(repaired: AgentAuditEntry): void {
    const live = this.recentEntries.find((entry) => entry.id === repaired.id);
    if (
      live !== undefined &&
      (live.status !== repaired.status ||
        live.completedAt !== repaired.completedAt ||
        (live.totalCostUsd ?? 0) !==
          (repaired.costRepair?.previousTotalCostUsd ?? 0))
    ) {
      return;
    }
    if (live === undefined) {
      this.enqueueAuditEntry(repaired);
      return;
    }
    const merged: AgentAuditEntry = {
      ...live,
      ...(repaired.totalCostUsd === undefined
        ? {}
        : { totalCostUsd: repaired.totalCostUsd }),
      ...(repaired.sdkCumulativeCostUsd === undefined
        ? {}
        : { sdkCumulativeCostUsd: repaired.sdkCumulativeCostUsd }),
      ...(repaired.costDerivation === undefined
        ? {}
        : { costDerivation: repaired.costDerivation }),
      ...(repaired.modelUsage === undefined
        ? {}
        : { modelUsage: repaired.modelUsage }),
      ...(repaired.observedCost === undefined
        ? {}
        : { observedCost: repaired.observedCost }),
      ...(repaired.serviceTier === undefined
        ? {}
        : { serviceTier: repaired.serviceTier }),
      ...(repaired.costRepair === undefined
        ? {}
        : { costRepair: repaired.costRepair }),
    };
    this.enqueueAuditEntry(merged);
    this.upsertRecentEntry(merged);
  }

  private async commitCostRepairs(): Promise<void> {
    const pendingRepair = (): boolean =>
      this.pendingPersistedEntries.some(
        (entry) => entry.costRepair !== undefined,
      );
    await this.flush();
    if (pendingRepair()) await this.flush();
    if (pendingRepair()) {
      throw new Error('Cost history repair entries were not written');
    }
  }

  subscribe(
    listener: (event: AgentObservabilityUpdateEvent) => void,
  ): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  onCodexAccountUpdated(listener: () => void): () => void {
    this.codexAccountListeners.add(listener);
    return (): void => {
      this.codexAccountListeners.delete(listener);
    };
  }

  private isCodexCutoverUnconfirmed(): boolean {
    return (
      this.codexAccountUnconfirmedCutoverGeneration >
      this.codexAccountConfirmedCutoverGeneration
    );
  }

  isCodexAccountUsagePending(): boolean {
    return (
      this.codexAccountUsageClearedGeneration <
        this.codexAccountFenceGeneration ||
      this.isCodexCutoverUnconfirmed() ||
      isCodexAccountTransitionDraining() ||
      isCodexAccountCutoverPending()
    );
  }

  noteCodexAccountTransition(options?: {
    readonly cutoverConfirmed?: boolean;
    readonly cutoverGeneration?: number;
  }): void {
    const generation =
      options?.cutoverGeneration ??
      Math.max(
        this.codexAccountConfirmedCutoverGeneration,
        this.codexAccountUnconfirmedCutoverGeneration,
      ) + 1;
    if (options?.cutoverConfirmed === false) {
      if (generation > this.codexAccountUnconfirmedCutoverGeneration) {
        this.codexAccountUnconfirmedCutoverGeneration = generation;
      }
    } else if (options?.cutoverConfirmed === true) {
      if (generation > this.codexAccountConfirmedCutoverGeneration) {
        this.codexAccountConfirmedCutoverGeneration = generation;
      }
    }
    this.resetCodexMonitor();
    this.fenceCodexAccountUsage();
    if (
      !this.isCodexCutoverUnconfirmed() &&
      !isCodexAccountTransitionDraining() &&
      !isCodexAccountCutoverPending()
    ) {
      void this.refreshCodexUsage();
    }
  }

  private fenceCodexAccountUsage(): void {
    this.codexAccountFenceGeneration += 1;
    this.beginProviderUsageRefresh('codex');
    for (const listener of Array.from(this.codexAccountListeners)) {
      try {
        listener();
      } catch (error) {
        logMainProcessWarn(
          'observability: codex account fence listener failed',
          {
            error: error instanceof Error ? error.name : 'unknown',
          },
        );
      }
    }
    if (!this.disposing) {
      const overview = this.buildUsageOverview();
      for (const listener of Array.from(this.listeners)) {
        try {
          listener({ type: 'usage', usage: overview });
        } catch (error) {
          logMainProcessWarn(
            'observability: codex account fence usage subscriber failed',
            {
              error: error instanceof Error ? error.name : 'unknown',
            },
          );
        }
      }
    }
  }

  getUsageOverview(): AgentUsageOverview {
    return this.buildUsageOverview();
  }

  nativeUsageForResume(
    provider: MergedUsageRefreshProvider,
  ): ProviderUsageSummary {
    if (provider === 'codex' && this.isCodexAccountUsagePending()) {
      return createEmptyProviderUsage('codex');
    }
    return this.usageProviders[provider];
  }

  nativeUsageReadObservation(
    provider: MergedUsageRefreshProvider,
  ): QuotaObservation | undefined {
    if (provider === 'codex' && this.isCodexAccountUsagePending()) {
      return undefined;
    }
    return this.usageReadBySummary.get(this.usageProviders[provider]);
  }

  private carryUsageReadObservation(
    from: ProviderUsageSummary,
    to: ProviderUsageSummary,
  ): void {
    const read = this.usageReadBySummary.get(from);
    if (read !== undefined) this.usageReadBySummary.set(to, read);
  }

  nativeUsageResumeAuthDisagrees(
    provider: MergedUsageRefreshProvider,
  ): boolean {
    return (
      provider === 'claude' &&
      (this.claudeUsageAuthDisagreement || this.claudeUsageAuthInconclusive)
    );
  }

  loadSnapshot(): AgentObservabilitySnapshot {
    return { ...this.loadAuditOverview(), usage: this.buildUsageOverview() };
  }

  loadAuditOverview(): Omit<AgentObservabilitySnapshot, 'usage'> {
    const overview = this.savedAuditOverview();
    return {
      ...overview,
      recentEntries: overview.recentEntries.map(withCurrentWorktreeOwner),
    };
  }

  projectFeedItem(
    item: ObservabilityAuditEventsItem,
  ): ObservabilityAuditEventsItem {
    switch (item.kind) {
      case 'overview':
        return {
          ...item,
          overview: {
            ...item.overview,
            recentEntries: item.overview.recentEntries.map((entry) =>
              this.projectFeedEntry(entry),
            ),
          },
        };
      case 'entries':
        return {
          ...item,
          entries: item.entries.map((entry) => this.projectFeedEntry(entry)),
        };
      case 'retention':
        return item;
    }
  }

  private projectFeedEntry(entry: AgentAuditEntry): AgentAuditEntry {
    return withCurrentWorktreeOwner(this.projectTranscriptAvailability(entry));
  }

  private savedAuditOverview(): Omit<AgentObservabilitySnapshot, 'usage'> {
    return {
      version: 1,
      historicalMode: 'forward-only',
      retentionDays: this.retentionDays,
      recentEntries: this.recentEntries
        .map((entry) => this.projectTranscriptAvailability(entry))
        .sort(compareEntries),
    };
  }

  async loadHistory(
    request: AgentAuditHistoryRequest,
    options: { probeTranscriptAvailability?: boolean } = {},
  ): Promise<AgentAuditHistoryResponse> {
    for (let attempt = 1; ; attempt += 1) {
      const generation = this.persistedHistoryGeneration;
      const response = await this.loadHistoryPage(
        request,
        options.probeTranscriptAvailability !== false &&
          attempt < HISTORY_PURGE_RETRIES,
      );
      if (
        generation === this.persistedHistoryGeneration ||
        attempt >= HISTORY_PURGE_RETRIES
      )
        return response;
    }
  }

  private persistedHistoryGeneration = 0;

  private readonly scopePurgeGenerations = new Map<string, number>();

  readRouteState(): ObservabilityReadRouteState {
    return {
      pendingWrites:
        this.disposing ||
        this.plansAwaitingCountedIds !== null ||
        this.transcriptStates.size > 0 ||
        this.openEntries.size > 0 ||
        this.pendingPersistedEntries.length > 0 ||
        this.pendingUsageMetricEvents.length > 0 ||
        this.flushPromise !== null ||
        this.flushTimer !== null ||
        this.lastFlushFailed,
      generation: this.routeReadGeneration,
    };
  }

  hasPendingSessionWrites(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): boolean {
    if (this.lastFlushFailed) return true;
    const savedRefs = new Set(worktreeSavedReferences(projectId, worktreeId));
    const matchesEntry = (entry: AgentAuditEntry | undefined): boolean =>
      entry !== undefined &&
      entry.projectId === projectId &&
      entry.chatId === chatId &&
      entry.worktreeId !== undefined &&
      savedRefs.has(entry.worktreeId);
    if (this.pendingPersistedEntries.some((entry) => matchesEntry(entry))) {
      return true;
    }
    for (const state of [
      ...Array.from(this.retiringTranscriptStates),
      ...Array.from(this.transcriptStates.values()),
    ]) {
      if (state.queuedLines.length === 0) continue;
      if (matchesEntry(state.finalizedEntry)) return true;
      const openEntry = this.openEntries.get(state.key)?.entry;
      if (matchesEntry(openEntry)) return true;
    }
    return false;
  }

  private finishWorktreePurge(projectId: string, worktreeId: string): void {
    this.routeReadGeneration += 1;
    this.persistedHistoryGeneration += 1;
    if (projectId !== PIPELINE_EDITOR_PROJECT_ID) return;
    for (const path of Array.from(this.workflowTranscriptAvailability.keys()))
      if (basename(dirname(path)) === worktreeId)
        this.workflowTranscriptAvailability.delete(path);
    this.scopePurgeGenerations.set(worktreeId, this.persistedHistoryGeneration);
  }

  private scopePurgedSince(scopeId: string, generation: number): boolean {
    return (this.scopePurgeGenerations.get(scopeId) ?? 0) > generation;
  }

  async enrichHistoryPage(
    page: AgentAuditHistoryResponse,
  ): Promise<AgentAuditHistoryResponse> {
    for (const entry of page.entries)
      await this.hydrateWorkflowTranscriptAvailability(entry);
    return {
      ...page,
      entries: page.entries.map((entry) => this.publishHistoryEntry(entry)),
    };
  }

  private publishHistoryEntry(entry: AgentAuditEntry): AgentAuditEntry {
    const projected = this.projectTranscriptAvailability(entry);
    const contextWorkspaceId = resolveAuditContextWorkspaceId(projected);
    return withCurrentWorktreeOwner(
      contextWorkspaceId === undefined
        ? projected
        : { ...projected, contextWorkspaceId },
    );
  }

  private async loadHistoryPage(
    request: AgentAuditHistoryRequest,
    probeTranscriptAvailability: boolean,
  ): Promise<AgentAuditHistoryResponse> {
    await this.loadRetentionDaysFromPreferences();

    const matchesSavedOwner =
      request.projectId && request.worktreeId
        ? savedWorktreeOwnerMatcher(request.projectId, request.worktreeId)
        : undefined;
    const anyWorktreeRequest = { ...request, worktreeId: undefined };
    const matchesRequest = (entry: AgentAuditEntry): boolean =>
      matchesSavedOwner
        ? matchesSavedOwner(entry.worktreeId) &&
          matchesHistoryRequest(entry, anyWorktreeRequest)
        : matchesHistoryRequest(entry, request);
    const limit = Math.min(200, Math.max(1, request.limit ?? 50));

    const auditDir = getAgentObservabilityAuditDir();
    let filenames: string[] = [];
    try {
      filenames = await readdir(auditDir);
    } catch {}

    const auditDayWindow = buildAuditDayWindow(
      request.startDate,
      request.endDate,
    );
    const sortedFiles = filenames
      .filter((name) => isAuditFileInsideWindow(name, auditDayWindow))
      .sort((left, right) => right.localeCompare(left));

    const cursor = request.cursor;
    const persistedEntries = new Map<string, AgentAuditEntry>();

    for (const filename of sortedFiles) {
      try {
        const contents = await readFile(
          getAgentObservabilityAuditDayFilePath(
            filename.replace(/\.jsonl$/, ''),
          ),
          'utf8',
        );
        for (const line of contents.split('\n')) {
          const trimmed = line.trim();
          if (trimmed.length === 0) {
            continue;
          }
          const parsed = safeJsonParse(trimmed);
          if (!parsed) {
            continue;
          }
          const entry = normalizeAuditEntry(parsed);
          if (entry && this.isEntryWithinRetention(entry)) {
            persistedEntries.set(entry.id, entry);
          }
        }
      } catch {}

      const deduped = new Map<string, AgentAuditEntry>(persistedEntries);
      for (const entry of this.recentEntries) {
        deduped.set(entry.id, entry);
      }
      const matchCount = Array.from(deduped.values()).filter((entry) =>
        matchesRequest(entry),
      ).length;
      const neededCount =
        cursor === undefined ? limit : limit + persistedEntries.size;
      const cursorLoaded = cursor === undefined || persistedEntries.has(cursor);
      if (matchCount >= neededCount && cursorLoaded) {
        break;
      }
    }

    const selectPage = (): {
      filtered: AgentAuditEntry[];
      startIndex: number;
      page: AgentAuditEntry[];
    } => {
      const deduped = new Map<string, AgentAuditEntry>(persistedEntries);
      for (const entry of this.recentEntries) {
        deduped.set(entry.id, entry);
      }
      const filtered = Array.from(deduped.values())
        .filter(matchesRequest)
        .sort(compareEntries);
      const startIndex =
        cursor === undefined
          ? 0
          : Math.max(0, filtered.findIndex((entry) => entry.id === cursor) + 1);
      return {
        filtered,
        startIndex,
        page: filtered.slice(startIndex, startIndex + limit),
      };
    };

    if (probeTranscriptAvailability)
      for (const entry of selectPage().page)
        await this.hydrateWorkflowTranscriptAvailability(entry);
    const { filtered, startIndex, page } = selectPage();
    const entries = page.map((entry) => this.publishHistoryEntry(entry));
    const nextCursor =
      startIndex + limit < filtered.length
        ? filtered[startIndex + limit - 1]?.id
        : undefined;

    return { entries, nextCursor };
  }

  async loadUsageTimeseries(
    request: UsageTimeseriesRequest,
  ): Promise<UsageTimeseriesResponse> {
    const dataset = request.dataset ?? { kind: 'tokens' };
    if (dataset.kind === 'tokens') {
      await this.loadRetentionDaysFromPreferences();
      const auditDir = getAgentObservabilityAuditDir();
      let filenames: string[] = [];
      try {
        filenames = await readdir(auditDir);
      } catch {}
      const auditDayWindow = buildAuditDayWindow(
        request.startDate,
        request.endDate,
      );
      const sortedFiles = filenames
        .filter((name) => isAuditFileInsideWindow(name, auditDayWindow))
        .sort((left, right) => left.localeCompare(right));
      const entriesById = new Map<string, AgentAuditEntry>();
      for (const filename of sortedFiles) {
        try {
          const contents = await readFile(
            getAgentObservabilityAuditDayFilePath(
              filename.replace(/\.jsonl$/, ''),
            ),
            'utf8',
          );
          for (const line of contents.split('\n')) {
            const trimmed = line.trim();
            if (trimmed.length === 0) continue;
            const parsed = safeJsonParse(trimmed);
            if (!parsed) continue;
            const entry = normalizeAuditEntry(parsed);
            if (
              entry &&
              this.isEntryWithinRetention(entry) &&
              isStartedAtInsideRange(
                entry.startedAt,
                request.startDate,
                request.endDate,
              )
            ) {
              entriesById.set(entry.id, entry);
            }
          }
        } catch {}
      }
      for (const entry of this.recentEntries) {
        if (this.isEntryWithinRetention(entry)) {
          entriesById.set(entry.id, entry);
        }
      }
      return {
        kind: 'tokens',
        buckets: bucketEntries(
          Array.from(entriesById.values()),
          request.bucket,
          {
            startDate: request.startDate,
            endDate: request.endDate,
          },
        ),
      };
    }

    const usageEvents = await this.loadUsageEventsInWindow(
      request.startDate,
      request.endDate,
      {
        hydrateChatTurnTokens:
          dataset.kind === 'tab-counts' && dataset.tab === 'tokens',
        hydrateChatTurnCost:
          dataset.kind === 'tab-counts' && dataset.tab === 'cost',
      },
    );
    const events =
      dataset.tab === 'cost' || dataset.tab === 'tokens'
        ? [
            ...usageEvents,
            ...(await this.loadManagedDelegationStatisticsEvents()),
          ]
        : usageEvents;

    if (dataset.kind === 'tab-counts') {
      return {
        kind: 'tab-counts',
        buckets: computeCountsTimeseries(
          {
            tab: dataset.tab,
            series: dataset.series,
            bucket: request.bucket,
            startDate: request.startDate,
            endDate: request.endDate,
          },
          events,
        ),
      };
    }

    return {
      kind: 'tab-distribution',
      buckets: computeDistributionTimeseries(
        {
          tab: dataset.tab,
          metric: dataset.metric,
          bucket: request.bucket,
          startDate: request.startDate,
          endDate: request.endDate,
        },
        events,
      ),
    };
  }

  private async loadUsageEventsInWindow(
    startDate?: string,
    endDate?: string,
    options: {
      hydrateChatTurnTokens?: boolean;
      hydrateChatTurnCost?: boolean;
    } = {},
  ): Promise<UsageMetricEvent[]> {
    await this.loadRetentionDaysFromPreferences();

    const usageDir = getAgentObservabilityUsageEventsDir();
    let filenames: string[] = [];
    try {
      filenames = await readdir(usageDir);
    } catch {
      const pendingById = new Map<string, UsageMetricEvent>();
      for (const event of this.pendingUsageMetricEvents) {
        upsertUsageEventById(pendingById, event);
      }
      return Array.from(pendingById.values());
    }

    const dayWindow = buildAuditDayWindow(startDate, endDate);
    const eventsById = new Map<string, UsageMetricEvent>();

    const sortedFiles = filenames
      .filter((name) => isAuditFileInsideWindow(name, dayWindow))
      .sort((left, right) => left.localeCompare(right));

    for (const filename of sortedFiles) {
      const day = filename.replace(/\.jsonl$/, '');
      try {
        const contents = await readFile(
          getAgentObservabilityUsageEventsDayFilePath(day),
          'utf8',
        );
        for (const line of contents.split('\n')) {
          const trimmed = line.trim();
          if (trimmed.length === 0) continue;
          const parsed = safeJsonParse(trimmed);
          const event = parsed ? normalizeUsageMetricEvent(parsed) : null;
          if (!event || !isUsageEventWithinRetention(event)) continue;
          upsertUsageEventById(eventsById, event);
        }
      } catch {}
    }

    for (const event of this.pendingUsageMetricEvents) {
      if (isUsageEventWithinRetention(event)) {
        upsertUsageEventById(eventsById, event);
      }
    }

    if (options.hydrateChatTurnTokens || options.hydrateChatTurnCost) {
      await this.hydrateChatTurnAuditFields(eventsById, startDate, endDate, {
        tokens: options.hydrateChatTurnTokens === true,
        cost: options.hydrateChatTurnCost === true,
      });
    }

    return Array.from(eventsById.values());
  }

  private async hydrateChatTurnAuditFields(
    eventsById: Map<string, UsageMetricEvent>,
    startDate?: string,
    endDate?: string,
    fields: { tokens: boolean; cost: boolean } = { tokens: true, cost: true },
  ): Promise<void> {
    const missingAuditEntryIds = new Set<string>();
    for (const [eventId, event] of Array.from(eventsById.entries())) {
      if (
        event.type === 'chat_turn_completed' &&
        event.auditEntryId &&
        !event.tokens &&
        fields.tokens
      ) {
        const cachedTokens = this.hydratedChatTurnTokensByAuditEntryId.get(
          event.auditEntryId,
        );
        if (cachedTokens) {
          const currentEvent = eventsById.get(eventId);
          const baseEvent =
            currentEvent?.type === 'chat_turn_completed' ? currentEvent : event;
          eventsById.set(eventId, {
            ...baseEvent,
            tokens: cachedTokens,
          });
        } else {
          missingAuditEntryIds.add(event.auditEntryId);
        }
      }
      if (
        event.type === 'chat_turn_completed' &&
        event.auditEntryId &&
        event.totalCostUsd === undefined &&
        event.observedCost?.totalUsd === undefined &&
        fields.cost
      ) {
        const cachedCost = this.hydratedChatTurnCostByAuditEntryId.get(
          event.auditEntryId,
        );
        if (cachedCost !== undefined) {
          if (cachedCost !== null) {
            const currentEvent = eventsById.get(eventId);
            const baseEvent =
              currentEvent?.type === 'chat_turn_completed'
                ? currentEvent
                : event;
            eventsById.set(eventId, {
              ...baseEvent,
              totalCostUsd: cachedCost,
            });
          }
        } else {
          missingAuditEntryIds.add(event.auditEntryId);
        }
      }
    }

    if (missingAuditEntryIds.size === 0) {
      return;
    }

    const entriesById = await this.loadAuditEntriesForChatTurnHydration(
      missingAuditEntryIds,
      startDate,
      endDate,
    );
    for (const auditEntryId of Array.from(missingAuditEntryIds)) {
      const entry = entriesById.get(auditEntryId);
      if (entry) {
        this.hydratedChatTurnTokensByAuditEntryId.set(
          auditEntryId,
          entry.tokens,
        );
        this.hydratedChatTurnCostByAuditEntryId.set(
          auditEntryId,
          entry.totalCostUsd ?? entry.observedCost?.totalUsd ?? null,
        );
      }
    }

    for (const [eventId, event] of Array.from(eventsById.entries())) {
      if (
        event.type !== 'chat_turn_completed' ||
        !event.auditEntryId ||
        event.tokens ||
        !fields.tokens
      ) {
        continue;
      }
      const entry = entriesById.get(event.auditEntryId);
      if (entry) {
        eventsById.set(eventId, {
          ...event,
          tokens: entry.tokens,
        });
      }
    }

    for (const [eventId, event] of Array.from(eventsById.entries())) {
      if (
        event.type !== 'chat_turn_completed' ||
        !event.auditEntryId ||
        event.totalCostUsd !== undefined ||
        event.observedCost?.totalUsd !== undefined ||
        !fields.cost
      ) {
        continue;
      }
      const entry = entriesById.get(event.auditEntryId);
      const totalCostUsd = entry?.totalCostUsd ?? entry?.observedCost?.totalUsd;
      if (totalCostUsd !== undefined) {
        eventsById.set(eventId, {
          ...event,
          totalCostUsd,
        });
      }
    }
  }

  private async loadAuditEntriesForChatTurnHydration(
    auditEntryIds: ReadonlySet<string>,
    startDate?: string,
    endDate?: string,
  ): Promise<Map<string, AgentAuditEntry>> {
    const entriesById = new Map<string, AgentAuditEntry>();
    for (const entry of this.recentEntries) {
      if (
        auditEntryIds.has(entry.id) &&
        this.isEntryWithinRetention(entry) &&
        isStartedAtInsideRange(entry.startedAt, startDate, endDate)
      ) {
        entriesById.set(entry.id, entry);
      }
    }

    if (entriesById.size === auditEntryIds.size) {
      return entriesById;
    }

    const auditDir = getAgentObservabilityAuditDir();
    let filenames: string[] = [];
    try {
      filenames = await readdir(auditDir);
    } catch {
      return entriesById;
    }

    const auditDayWindow = buildAuditDayWindow(startDate, endDate);
    const sortedFiles = filenames
      .filter((name) => isAuditFileInsideWindow(name, auditDayWindow))
      .sort((left, right) => left.localeCompare(right));

    for (const filename of sortedFiles) {
      if (entriesById.size === auditEntryIds.size) {
        break;
      }
      const day = filename.replace(/\.jsonl$/, '');
      try {
        const contents = await readFile(
          getAgentObservabilityAuditDayFilePath(day),
          'utf8',
        );
        this.cacheManagedDelegationAuditDay(day, contents);
        for (const line of contents.split('\n')) {
          const trimmed = line.trim();
          if (trimmed.length === 0) continue;
          const parsed = safeJsonParse(trimmed);
          if (!parsed) continue;
          const entry = normalizeAuditEntry(parsed);
          if (
            entry &&
            auditEntryIds.has(entry.id) &&
            this.isEntryWithinRetention(entry) &&
            isStartedAtInsideRange(entry.startedAt, startDate, endDate)
          ) {
            entriesById.set(entry.id, entry);
          }
        }
      } catch {}
    }

    return entriesById;
  }

  async loadUsageMetrics(
    request: UsageMetricsRequest,
  ): Promise<UsageMetricsResponse> {
    await this.loadRetentionDaysFromPreferences();

    const usageDir = getAgentObservabilityUsageEventsDir();
    let filenames: string[] = [];
    try {
      filenames = await readdir(usageDir);
    } catch {}

    const window = buildAuditDayWindow(request.startDate, request.endDate);
    const eventsById = new Map<string, UsageMetricEvent>();
    const addEvent = (event: UsageMetricEvent): void => {
      if (
        !isUsageEventWithinRetention(event) ||
        !isUsageEventInsideRange(event, request.startDate, request.endDate)
      ) {
        return;
      }
      if (!matchesUsageMetricsRequest(event, request)) {
        return;
      }
      upsertUsageEventById(eventsById, event);
    };

    const sortedFiles = filenames
      .filter((name) => isAuditFileInsideWindow(name, window))
      .sort((left, right) => left.localeCompare(right));

    for (const filename of sortedFiles) {
      const day = filename.replace(/\.jsonl$/, '');
      try {
        const contents = await readFile(
          getAgentObservabilityUsageEventsDayFilePath(day),
          'utf8',
        );
        for (const line of contents.split('\n')) {
          const trimmed = line.trim();
          if (trimmed.length === 0) {
            continue;
          }
          const parsed = safeJsonParse(trimmed);
          const event = parsed ? normalizeUsageMetricEvent(parsed) : null;
          if (event) {
            addEvent(event);
          }
        }
      } catch {}
    }

    for (const event of this.pendingUsageMetricEvents) {
      addEvent(event);
    }

    return buildUsageMetricsResponse(
      Array.from(eventsById.values()),
      request,
      this.retentionDays,
    );
  }

  async loadUsageTabSummary(
    request: UsageTabSummaryRequest,
  ): Promise<UsageTabSummaryResponse> {
    const usageEvents = await this.loadUsageEventsInWindow(
      undefined,
      undefined,
      {
        hydrateChatTurnTokens: request.tab === 'tokens',
        hydrateChatTurnCost: request.tab === 'cost',
      },
    );
    const events =
      request.tab === 'cost' || request.tab === 'tokens'
        ? [
            ...usageEvents,
            ...(await this.loadManagedDelegationStatisticsEvents()),
          ]
        : usageEvents;
    return computeTabSummary(request.tab, events);
  }

  async loadUsageMetricsView(
    request: UsageMetricsViewRequest,
  ): Promise<UsageMetricsViewResponse> {
    const usageEvents = await this.loadUsageEventsInWindow(
      undefined,
      undefined,
      {
        hydrateChatTurnTokens: request.tab === 'tokens',
        hydrateChatTurnCost: request.tab === 'cost',
      },
    );
    const events =
      request.tab === 'cost' || request.tab === 'tokens'
        ? [
            ...usageEvents,
            ...(await this.loadManagedDelegationStatisticsEvents()),
          ]
        : usageEvents;
    return computeMetricsView(request, events);
  }

  private async loadManagedDelegationStatisticsEvents(): Promise<
    StatisticsEvent[]
  > {
    const entriesById = new Map(this.managedDelegationAuditEntriesById);
    const auditDir = getAgentObservabilityAuditDir();
    let filenames: string[] = [];
    try {
      filenames = await readdir(auditDir);
    } catch {}

    const sortedFiles = filenames
      .filter((name) => isAuditFileInsideWindow(name, {}))
      .sort((left, right) => left.localeCompare(right));
    for (const filename of sortedFiles) {
      const day = filename.replace(/\.jsonl$/, '');
      if (this.loadedManagedDelegationAuditDays.has(day)) continue;
      try {
        const contents = await readFile(
          getAgentObservabilityAuditDayFilePath(day),
          'utf8',
        );
        this.cacheManagedDelegationAuditDay(day, contents);
        this.managedDelegationAuditEntriesById.forEach((entry) => {
          if (this.isEntryWithinRetention(entry)) {
            entriesById.set(entry.id, entry);
          }
        });
      } catch {}
    }

    for (const entry of this.pendingPersistedEntries) {
      if (
        entry.eventType === 'managed_delegation' &&
        this.isEntryWithinRetention(entry)
      ) {
        entriesById.set(entry.id, entry);
      }
    }
    for (const entry of this.recentEntries) {
      if (
        entry.eventType === 'managed_delegation' &&
        this.isEntryWithinRetention(entry)
      ) {
        entriesById.set(entry.id, entry);
      }
    }

    return Array.from(entriesById.values())
      .filter((entry) => this.isEntryWithinRetention(entry))
      .map((entry) => toDelegationStatisticsEvent(entry))
      .filter((event): event is NonNullable<typeof event> => event !== null);
  }

  private cacheManagedDelegationAuditDay(day: string, contents: string): void {
    const dayEntriesById = new Map<string, AgentAuditEntry>();
    for (const line of contents.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = safeJsonParse(trimmed);
      const entry = parsed ? normalizeAuditEntry(parsed) : null;
      if (entry?.eventType === 'managed_delegation') {
        dayEntriesById.set(entry.id, entry);
      }
    }
    dayEntriesById.forEach((entry, id) => {
      if (!this.managedDelegationEntryIdsUpdatedInProcess.has(id)) {
        this.managedDelegationAuditEntriesById.set(id, entry);
      }
    });
    this.loadedManagedDelegationAuditDays.add(day);
  }

  async auditTranscriptBotMemoryOrigin(
    request: unknown,
  ): Promise<BotMemoryOrigin> {
    if (
      typeof request !== 'object' ||
      request === null ||
      !('id' in request) ||
      !('startedAt' in request) ||
      typeof request.id !== 'string' ||
      typeof request.startedAt !== 'string'
    ) {
      return 'unknown';
    }
    const id = request.id;
    const pending = this.pendingPersistedEntries.filter(
      (entry) => entry.id === id,
    );
    const held =
      pending[pending.length - 1] ??
      this.recentEntries.find((entry) => entry.id === id) ??
      this.managedDelegationAuditEntriesById.get(id);
    if (held !== undefined) return botMemoryOriginForAuditEntry(held);
    let found: AgentAuditEntry | undefined;
    try {
      const contents = await readFile(
        getAgentObservabilityAuditDayFilePath(toIsoDay(request.startedAt)),
        'utf8',
      );
      for (const line of contents.split('\n')) {
        if (!line.includes(id)) continue;
        const parsed = safeJsonParse(line.trim());
        const entry = parsed ? normalizeAuditEntry(parsed) : null;
        if (entry?.id === id) found = entry;
      }
    } catch {
      return 'unknown';
    }
    return botMemoryOriginForAuditEntry(found);
  }

  private readonly workflowTranscriptAvailability = new Map<string, boolean>();
  private readonly workflowTranscriptWrites = new Set<string>();
  private workflowTranscriptWriteEpoch = 0;
  private readonly workflowTranscriptLastWrite = new Map<string, number>();

  private bumpWorkflowTranscriptWrite(path: string): void {
    this.workflowTranscriptWriteEpoch += 1;
    this.workflowTranscriptLastWrite.set(
      path,
      this.workflowTranscriptWriteEpoch,
    );
  }

  private workflowTranscriptWrittenSince(path: string, epoch: number): boolean {
    return (this.workflowTranscriptLastWrite.get(path) ?? 0) > epoch;
  }

  private rememberWorkflowTranscriptAvailability(
    path: string,
    available: boolean,
  ): void {
    this.workflowTranscriptAvailability.delete(path);
    this.workflowTranscriptAvailability.set(path, available);
    if (this.workflowTranscriptAvailability.size > 512) {
      const oldest = this.workflowTranscriptAvailability.keys().next().value;
      if (oldest !== undefined)
        this.workflowTranscriptAvailability.delete(oldest);
    }
  }

  private projectTranscriptAvailability(
    entry: AgentAuditEntry,
  ): AgentAuditEntry {
    if (!isWorkflowAuditTranscript(entry)) return entry;
    let available = false;
    try {
      available =
        this.workflowTranscriptAvailability.get(auditTranscriptPath(entry)) ===
        true;
    } catch {}
    return { ...entry, hasTranscript: available };
  }

  private async hydrateWorkflowTranscriptAvailability(
    entry: AgentAuditEntry,
  ): Promise<void> {
    if (!isWorkflowAuditTranscript(entry)) return;
    try {
      const identity = workflowTranscriptIdentity(entry);
      if (!identity) return;
      const path = workflowTranscriptPath(identity);
      if (
        this.workflowTranscriptAvailability.has(path) ||
        this.workflowTranscriptWrites.has(path)
      )
        return;
      const epoch = this.workflowTranscriptWriteEpoch;
      const generation = this.persistedHistoryGeneration;
      const available = await workflowTranscriptHasDisplayableRecord(
        identity,
        (): boolean => this.disposing,
      );
      if (
        available &&
        !this.workflowTranscriptWrittenSince(path, epoch) &&
        !this.scopePurgedSince(identity.scopeId, generation) &&
        !this.workflowTranscriptWrites.has(path) &&
        !this.disposing &&
        !this.workflowTranscriptAvailability.has(path)
      )
        this.rememberWorkflowTranscriptAvailability(path, true);
    } catch {}
  }

  async loadTranscript(
    request: AgentAuditTranscriptRequest,
  ): Promise<AgentAuditTranscriptResponse> {
    const admittedRevision = selectedWorkflowSelectionRevisionNow();
    for (const openTranscript of Array.from(this.transcriptStates.values())) {
      if (
        openTranscript.request.id === request.id &&
        openTranscript.request.eventType === request.eventType &&
        openTranscript.request.startedAt === request.startedAt
      ) {
        await this.flush();
        break;
      }
    }

    let contents: string;
    let sealedPath: string | undefined;
    let retainedScope:
      | { projectId: string; worktreeId: string | undefined }
      | undefined;
    const readEpoch = this.workflowTranscriptWriteEpoch;
    const readGeneration = this.persistedHistoryGeneration;
    try {
      let retained = this.recentEntries.find(
        (entry) =>
          entry.id === request.id &&
          entry.startedAt === request.startedAt &&
          entry.eventType === request.eventType,
      );
      const workflowProjectChat = isWorkflowProjectChatRequest(request);
      const needsAuditIdentity =
        request.eventType === 'pipeline_editor' ||
        request.eventType === 'chat_summary' ||
        workflowProjectChat;
      if (needsAuditIdentity && !retained) {
        const audit = await readFile(
          getAgentObservabilityAuditDayFilePath(toIsoDay(request.startedAt)),
          'utf8',
        ).catch(() => '');
        for (const line of audit.split('\n')) {
          const parsed = safeJsonParse(line);
          const entry = parsed ? normalizeAuditEntry(parsed) : null;
          if (
            entry?.id === request.id &&
            entry.startedAt === request.startedAt &&
            entry.eventType === request.eventType
          )
            retained = entry;
        }
      }
      if (request.eventType === 'chat_summary') {
        const encodedProject = chatSummaryProjectFromId(request.id);
        if (encodedProject && encodedProject !== retained?.projectId)
          return { type: 'not_available' };
      }
      const identity = retained
        ? workflowTranscriptIdentity(retained)
        : undefined;
      if (
        needsAuditIdentity &&
        (!retained ||
          (request.eventType === 'chat_summary' && !retained.projectId) ||
          (workflowProjectChat && !identity))
      )
        return { type: 'not_available' };
      if (retained?.projectId !== undefined) {
        retainedScope = {
          projectId: retained.projectId,
          worktreeId: retained.worktreeId,
        };
        await assertWorkflowAuditTranscriptAccess(
          retainedScope.projectId,
          retainedScope.worktreeId,
          admittedRevision,
        );
      }
      if (identity) sealedPath = workflowTranscriptPath(identity);
      contents = identity
        ? await readWorkflowTranscript(identity)
        : await readFile(
            getAgentObservabilityTranscriptFilePath(request),
            'utf8',
          );
    } catch {
      if (
        sealedPath &&
        !this.workflowTranscriptWrites.has(sealedPath) &&
        !this.workflowTranscriptWrittenSince(sealedPath, readEpoch)
      )
        this.workflowTranscriptAvailability.delete(sealedPath);
      return { type: 'not_available' };
    }
    try {
      if (retainedScope)
        await assertWorkflowAuditTranscriptAccess(
          retainedScope.projectId,
          retainedScope.worktreeId,
          admittedRevision,
        );
    } catch {
      return { type: 'not_available' };
    }
    if (
      sealedPath &&
      this.scopePurgedSince(basename(dirname(sealedPath)), readGeneration)
    )
      return { type: 'not_available' };
    if (
      sealedPath &&
      !this.workflowTranscriptWrittenSince(sealedPath, readEpoch) &&
      !this.workflowTranscriptWrites.has(sealedPath)
    )
      this.rememberWorkflowTranscriptAvailability(
        sealedPath,
        contents
          .split('\n')
          .some((line) => isPersistedTranscriptContentLine(line)),
      );

    const recent = this.recentEntries.find((entry) => entry.id === request.id);
    const open = Array.from(this.transcriptStates.values()).find(
      (state) =>
        state.request.id === request.id &&
        state.request.eventType === request.eventType &&
        state.request.startedAt === request.startedAt,
    );
    return projectAuditTranscript(
      contents,
      TRANSCRIPT_MAX_BYTES,
      recent?.provider,
      sealedPath ? [] : open?.injectedPrompts,
    );
  }

  getRetentionDays(): number {
    return this.retentionDays;
  }

  setRetentionDays(days: number): void {
    this.retentionDays = days;
    this.recentEntries = this.recentEntries.filter((entry) =>
      this.isEntryWithinRetention(entry),
    );
    this.scheduleFlush();
    void this.pruneOldDayFiles();
    this.emit({ type: 'retention', retentionDays: days });
    this.emitSnapshot();
  }

  recordAppDiagnostic(event: AppDiagnosticRecord): void {
    const sanitized = sanitizeAppDiagnosticRecord(event);
    reportAppDiagnosticToDesktopInstrumentation(
      this.host.instrumentation,
      sanitized,
    );
    this.diagnosticsOutbox.enqueue('app', { ...sanitized });
    this.scheduleFlush(estimatePendingRecordBytes(sanitized));
  }

  private readonly workflowSessionDiagnostics =
    new WorkflowSessionDiagnostics();

  recordSessionDiagnostic(event: SessionDiagnosticRecord): void {
    const sanitizedEvent = this.workflowSessionDiagnostics.project(
      sanitizeTurnDispatchSlowDiagnostic(event),
    );
    this.diagnosticsOutbox.enqueue('session', { ...sanitizedEvent });
    this.scheduleFlush(estimatePendingRecordBytes(sanitizedEvent));
  }

  recordUsageMetricEvent(event: UsageMetricEvent): void {
    if (
      event.type === 'plan_created' ||
      event.type === 'plan_updated' ||
      event.type === 'plan_approved'
    ) {
      if (this.plansAwaitingCountedIds) {
        this.plansAwaitingCountedIds.push({
          event,
          target: this.findPlanUsageTarget(event),
        });
      } else {
        this.applyPlanUsageEventToAuditEntry(event);
      }
    }
    this.pendingUsageMetricEvents.push(projectWorkflowUsageEvent(event));
    this.routeReadGeneration += 1;
    this.emit({ type: 'usage', usage: this.buildUsageOverview() });
    this.scheduleFlush(estimatePendingRecordBytes(event));
  }

  private rememberCountedPlanUsageEventIds(entry: AgentAuditEntry): void {
    for (const id of entry.planEvents?.eventIds ?? []) {
      this.countedPlanUsageEventIds.add(id);
    }
  }

  private async loadCountedPlanUsageEventIds(): Promise<void> {
    let filenames: string[];
    try {
      filenames = await readdir(getAgentObservabilityAuditDir());
    } catch {
      return;
    }
    const storedPlanEvents = new Map<
      string,
      NonNullable<AgentAuditEntry['planEvents']>
    >();
    for (const filename of filenames.sort()) {
      if (!filename.endsWith('.jsonl')) continue;
      let contents: string;
      try {
        contents = await readFile(
          getAgentObservabilityAuditDayFilePath(
            filename.replace(/\.jsonl$/, ''),
          ),
          'utf8',
        );
      } catch {
        continue;
      }
      for (const line of contents.split('\n')) {
        if (!line.includes('"eventIds"')) continue;
        const entry = normalizeAuditEntry(safeJsonParse(line));
        if (!entry?.planEvents) continue;
        this.rememberCountedPlanUsageEventIds(entry);
        storedPlanEvents.set(entry.id, entry.planEvents);
      }
    }
    const heldTargets = (this.plansAwaitingCountedIds ?? []).flatMap(
      ({ target }) => (target ? [target.entry] : []),
    );
    for (const entry of [...this.recentEntries, ...heldTargets]) {
      const stored = storedPlanEvents.get(entry.id);
      const storedIds = stored?.eventIds ?? [];
      const loadedIds = entry.planEvents?.eventIds ?? [];
      if (
        stored &&
        storedIds.length > loadedIds.length &&
        loadedIds.every((id) => storedIds.includes(id))
      ) {
        entry.planEvents = { ...stored, eventIds: [...storedIds] };
      }
    }
  }

  private applyPlanUsageEventToAuditEntry(
    event: PlanUsageEvent,
    pinned?: PlanUsageTarget | null,
  ): void {
    if (event.type === 'plan_updated') {
      return;
    }
    if (this.countedPlanUsageEventIds.has(event.id)) return;

    const target = pinned
      ? (this.findPlanUsageTarget({
          ...event,
          auditEntryId: pinned.entry.id,
        }) ?? { entry: pinned.entry, open: false })
      : this.findPlanUsageTarget(event);
    if (!target || !countPlanUsageEvent(target.entry, event)) return;
    this.countedPlanUsageEventIds.add(event.id);
    for (const state of [
      ...Array.from(this.transcriptStates.values()),
      ...Array.from(this.retiringTranscriptStates),
    ]) {
      if (state.finalizedEntry?.id === target.entry.id) {
        state.finalizedEntry.planEvents = target.entry.planEvents;
      }
    }

    if (target.open) {
      this.upsertRecentEntry(target.entry);
      this.enqueueAuditEntry(target.entry);
    } else {
      this.enqueueAuditEntry(target.entry);
      this.upsertRecentEntry(target.entry);
    }
  }

  private findPlanUsageTarget(event: PlanUsageEvent): PlanUsageTarget | null {
    const isChatTurnEntry = (entry: AgentAuditEntry): boolean =>
      entry.eventType === 'worktree_chat' ||
      entry.eventType === 'standalone_chat' ||
      entry.eventType === 'app_advisor' ||
      entry.eventType === 'pipeline_editor' ||
      entry.eventType === 'worktree_plan_chat';
    const matchesSavedOwner = savedWorktreeOwnerMatcher(
      event.workspaceId,
      event.worktreeId,
    );
    const matchesScope = (entry: AgentAuditEntry): boolean =>
      isChatTurnEntry(entry) &&
      entry.projectId === event.workspaceId &&
      matchesSavedOwner(entry.worktreeId) &&
      entry.chatId === event.chatId;

    let matchedOpenEntry: OpenAuditEntry | undefined;
    if (event.auditEntryId) {
      matchedOpenEntry = Array.from(this.openEntries.values()).find(
        (openEntry) =>
          openEntry.entry.id === event.auditEntryId &&
          matchesScope(openEntry.entry),
      );
    } else if (event.chatId && event.worktreeId) {
      matchedOpenEntry = Array.from(this.openEntries.entries()).find(
        ([key, openEntry]) =>
          key.startsWith('chat:') && matchesScope(openEntry.entry),
      )?.[1];
    }

    const recentEntry = event.auditEntryId
      ? this.recentEntries.find(
          (entry) => entry.id === event.auditEntryId && matchesScope(entry),
        )
      : this.recentEntries.filter(matchesScope).sort(compareEntries)[0];
    if (matchedOpenEntry) return { entry: matchedOpenEntry.entry, open: true };
    return recentEntry ? { entry: recentEntry, open: false } : null;
  }

  recordCreatedPullRequest(options: {
    projectId: string;
    worktreeId: string;
    repoId?: string;
    repoLabel?: string;
    provider: AgentProviderType;
    prNumber: number;
    prUrl: string;
  }): void {
    const timestamp = new Date().toISOString();
    const repoLabel = options.repoLabel ?? repoLabelFromPrUrl(options.prUrl);
    const repoKey = options.repoId ?? repoLabel ?? 'repo';
    const entry: AgentAuditEntry = {
      id: [
        'pr-created',
        options.projectId,
        options.worktreeId,
        repoKey,
        String(options.prNumber),
        timestamp,
      ]
        .map(sanitizeEntryIdPart)
        .filter(Boolean)
        .join(':'),
      eventType: 'pr_generation',
      status: 'success',
      provider: options.provider,
      label: 'PR Created',
      startedAt: timestamp,
      completedAt: timestamp,
      durationMs: 0,
      tokens: defaultTokens(),
      messageCount: 0,
      assistantMessageCount: 0,
      toolUseCount: 0,
      subAgentCount: 0,
      toolCounts: defaultToolCounts(),
      projectId: options.projectId,
      worktreeId: options.worktreeId,
      repoId: options.repoId,
      repoLabel,
      hasTranscript: false,
    };

    this.enqueueAuditEntry(entry);
    this.upsertRecentEntry(entry);
  }

  private getOrCreateCodexSubagentChatTracker(
    key: string,
  ): CodexSubagentUsageTracker | undefined {
    const existing = this.codexSubagentUsageByChat.get(key);
    if (existing) {
      this.codexSubagentUsageByChat.delete(key);
      this.codexSubagentUsageByChat.set(key, existing);
      return existing;
    }

    while (
      this.codexSubagentUsageByChat.size >= MAX_CODEX_SUBAGENT_CHAT_STATES
    ) {
      const oldestIdleKey = Array.from(
        this.codexSubagentUsageByChat.keys(),
      ).find((candidate) => !this.openEntries.has(candidate));
      if (oldestIdleKey === undefined) return undefined;
      this.codexSubagentUsageByChat.delete(oldestIdleKey);
    }

    const tracker = new CodexSubagentUsageTracker();
    this.codexSubagentUsageByChat.set(key, tracker);
    return tracker;
  }

  private updateCodexSubagentAudit(openEntry: OpenAuditEntry): void {
    const tracker = openEntry.codexSubagentUsageTracker;
    if (!tracker) return;
    const subagents = tracker.toAuditUsages({
      serviceTier: openEntry.entry.serviceTier,
      pricingState: this.host.pricing.current(),
      allowCost: openEntry.entry.modelGatewayRouted !== true,
    });
    if (subagents.length > 0) {
      openEntry.entry.subagents = subagents;
    } else {
      delete openEntry.entry.subagents;
    }
  }

  startChatTurn(
    options: ChatTranscriptStartOptions & {
      model?: string;
      agentId?: string;
      requestedModel?: string;
      modelSource?: AgentAuditEntry['modelSource'];
      executionHarness?: AgentAuditEntry['executionHarness'];
      serviceTier?: string;
      aiCreditsRouted?: boolean;
      accountProxyRouted?: boolean;
      modelRouting?: AgentAuditEntry['modelRouting'];
      turnTrigger?: UsageInitiationSource;
      daemonRun?: EndedDaemonRun;
    },
  ): void {
    const { daemonRun } = options;
    const key = chatSessionKey(
      options.projectId,
      options.worktreeId,
      options.chatId,
      daemonRun?.turnRunId,
    );
    if (this.openEntries.has(key)) {
      this.finalizeOpenEntry(key, 'interrupted', 'Superseded by a new turn');
    }
    this.pendingAutonomousTurns.delete(key);
    this.closedTurnAccountProxyResponses.delete(key);
    const daemonStart = daemonRun && this.takeDaemonRunStart(daemonRun);
    const providerSnapshot =
      daemonStart && options.accountProxyRouted !== true
        ? daemonStart
        : this.captureProviderStartSnapshot(
            options.provider,
            options.accountProxyRouted === true,
          );

    const startedAt = new Date(
      daemonRun?.startedAtMs ?? Date.now(),
    ).toISOString();
    const isPlanExplore = options.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID;
    const eventType: AgentAuditEventType =
      options.assistantMode === 'app-advisor'
        ? 'app_advisor'
        : options.assistantMode === 'pipeline-editor' ||
            options.projectId === PIPELINE_EDITOR_PROJECT_ID
          ? 'pipeline_editor'
          : isPlanExplore
            ? 'worktree_plan_chat'
            : options.isStandalone
              ? 'standalone_chat'
              : 'worktree_chat';
    const timestampId = `${key}:${startedAt}`;
    const auditId = daemonRun
      ? daemonTurnEntryId(daemonRun)
      : this.recentEntries.some((entry) => entry.id === timestampId)
        ? `${timestampId}:${randomUUID()}`
        : timestampId;
    const codexSubagentUsageTracker =
      options.provider === 'codex'
        ? this.getOrCreateCodexSubagentChatTracker(key)
        : undefined;
    codexSubagentUsageTracker?.beginEntry();
    const requestedModel = options.requestedModel ?? options.model;
    const entry: AgentAuditEntry = {
      id: auditId,
      eventType,
      status: 'running',
      provider: options.provider,
      billingBasis: billingBasisAtEntryStart(
        options.provider,
        providerSnapshot.billingAccountKind,
        options.aiCreditsRouted === true,
        usedOrganizationGateway(options),
        options.accountProxyRouted === true,
      ),
      modelSource:
        options.modelSource ??
        (options.model ? getModelSource(options.model) : undefined),
      executionHarness:
        options.executionHarness ??
        (options.model
          ? getExecutionHarnessForModel(options.model)
          : options.provider === 'codex'
            ? 'codex'
            : 'claude'),
      label: labelForEventType(eventType),
      startedAt,
      ...observedModelIdentity({
        model: options.model,
        requestedModel,
        agentId: options.agentId,
      }),
      ...(requestedModel !== undefined ? { requestedModel } : {}),
      serviceTier: options.serviceTier,
      ...(options.aiCreditsRouted ? { aiCreditsRouted: true } : {}),
      ...(options.modelRouting ? { modelRouting: options.modelRouting } : {}),
      ...(usedOrganizationGateway(options) ? { modelGatewayRouted: true } : {}),
      tokens: defaultTokens(),
      messageCount: 0,
      assistantMessageCount: 0,
      toolUseCount: 0,
      subAgentCount: 0,
      hasTranscript: false,
      toolCounts: defaultToolCounts(),
      projectId: options.projectId,
      worktreeId: options.worktreeId,
      repoId: options.repoId,
      repoLabel: options.repoLabel,
      chatId: options.chatId,
      ...(options.userMessageId
        ? { userMessageId: options.userMessageId }
        : {}),
      chatMode: options.chatMode ?? 'canopy',
      linkTarget:
        eventType === 'app_advisor'
          ? {
              page: 'main',
              kind: 'app-advisor',
              chatId: options.chatId,
            }
          : eventType === 'pipeline_editor'
            ? {
                page: 'main',
                kind: 'pipeline-editor',
                projectId: options.projectId,
                worktreeId: options.worktreeId,
                chatId: options.chatId,
              }
            : isPlanExplore
              ? undefined
              : options.isStandalone
                ? buildStandaloneChatLinkTarget(
                    options.standaloneProjectId ?? options.worktreeId,
                    options.chatId,
                  )
                : {
                    page: 'main',
                    kind: 'worktree-chat',
                    projectId: options.projectId,
                    worktreeId: options.worktreeId,
                    chatId: options.chatId,
                  },
    };

    if (codexSubagentUsageTracker) {
      const subagents = codexSubagentUsageTracker.toAuditUsages({
        serviceTier: entry.serviceTier,
        pricingState: this.host.pricing.current(),
        allowCost: entry.modelGatewayRouted !== true,
      });
      if (subagents.length > 0) entry.subagents = subagents;
    }

    if (options.sdkSessionId) {
      entry.sdkSessionId = options.sdkSessionId;
    }
    if (options.turnSource !== undefined) {
      entry.turnSource = options.turnSource;
    }

    this.openEntries.set(key, {
      entry,
      providerAccountIdentity: providerSnapshot.providerAccountIdentity,
      billingAccountKind: providerSnapshot.billingAccountKind,
      ...(options.accountProxyRouted ? { accountProxyRouted: true } : {}),
      turnTrigger: options.turnTrigger ?? options.initiationSource ?? 'unknown',
      seenCodexItems: new Set<string>(),
      seenBillableToolItemIds: new Set<string>(),
      usageObserved: false,
      pendingClaudePrCreateToolUses: new Map<string, string>(),
      seenManualPrCreateKeys: new Set<string>(),
      pausedDurationMs: 0,
      seenCompactionIds: new Set<string>(),
      ...(codexSubagentUsageTracker ? { codexSubagentUsageTracker } : {}),
    });
    skillSuggestionTurnRecorder.begin(key, entry.id, options);
    chatLearningTurnRecorder.begin(key, entry.id, options);
    if (entry.provider === 'claude') {
      this.claudeTaskTrackers.get(key)?.applyPending(entry);
    }
    this.initializeTranscriptState(key, entry);
    this.seedTranscript(key, {
      provider: options.provider,
      originalText: options.originalUserText,
      submittedText: options.submittedText,
      fileReferences: options.fileReferences,
      planMode: options.planMode,
      internalRow: options.internalRow,
      managedDelegationDeliveryId: options.managedDelegationDeliveryId,
      injectedPrompts: buildInjectedPrompts(options),
    });
    startAuditOperation(this.host, key, entry);
    this.upsertRecentEntry(entry);

    const startedUsageEvent = chatTurnStartedEvent(entry, options);
    this.chatTurnUsageStartsByAuditEntryId.set(entry.id, startedUsageEvent);
    this.recordUsageMetricEvent(startedUsageEvent);
  }

  noteDaemonChatTurnStarted(turnRunId: string): void {
    for (const oldest of this.daemonRunStarts.keys()) {
      if (this.daemonRunStarts.size < MAX_DAEMON_RUN_STARTS) break;
      this.daemonRunStarts.delete(oldest);
    }
    this.daemonRunStarts.set(turnRunId, {
      claude: this.peekProviderStartSnapshot('claude'),
      codex: this.peekProviderStartSnapshot('codex'),
    });
  }

  private takeDaemonRunStart(run: EndedDaemonRun): ProviderStartSnapshot {
    const { provider, turnRunId } = run;
    const start = this.daemonRunStarts.get(turnRunId);
    this.daemonRunStarts.delete(turnRunId);
    if (provider !== 'claude' && provider !== 'codex')
      return UNKNOWN_PROVIDER_START;
    this.host.accounts.warmIdentity(provider, 'audit-entry-start');
    return start?.[provider] ?? UNKNOWN_PROVIDER_START;
  }

  async recordDaemonChatTurn(turn: DaemonChatTurnImport): Promise<boolean> {
    const { run } = turn;
    const entryId = daemonTurnEntryId(run);
    if (!this.importedDaemonRuns.has(run.turnRunId)) {
      await this.storedStateLoad?.catch((): void => undefined);
      await getClaudeSessionCostLedger().load();
      const stored = await this.readStoredDaemonTurn(run, entryId);
      const usageOnly =
        turn.usageOnly ||
        (this.worktreePurgedAt.get(
          `${run.scope.workspaceId}/${run.scope.worktreeId}`,
        ) ?? -1) >= run.startedAtMs;
      if (!stored.usage || (!stored.entry && !usageOnly)) {
        const options = {
          ...turn.start,
          projectId: run.scope.workspaceId,
          worktreeId: run.scope.worktreeId,
          chatId: run.scope.chatId,
          provider: run.provider,
          initiationSource: run.initiationSource,
        };
        if (stored.entry) {
          const started = chatTurnStartedEvent(stored.entry, options);
          this.chatTurnUsageStartsByAuditEntryId.set(entryId, started);
          this.recordUsageMetricEvent(started);
          this.recordChatTurnCompletedUsageEvent(stored.entry);
        } else this.replayDaemonChatTurn({ ...turn, usageOnly }, options);
      }
      this.importedDaemonRuns.add(run.turnRunId);
      this.daemonRunProxyUsage.forget(run);
    }
    for (let tries = 0; tries < 2; tries += 1) {
      await this.flush();
      if (!this.holdsDaemonTurnWrites(entryId)) {
        await getClaudeSessionCostLedger()
          .flush()
          .catch((): void => undefined);
        return true;
      }
    }
    return false;
  }

  private async readStoredDaemonTurn(
    run: EndedDaemonRun,
    entryId: string,
  ): Promise<{ readonly entry?: AgentAuditEntry; readonly usage: boolean }> {
    const [audit, usage] = await Promise.all([
      readDayFile(
        getAgentObservabilityAuditDayFilePath(
          toIsoDay(new Date(run.startedAtMs)),
        ),
      ),
      readDayFile(
        getAgentObservabilityUsageEventsDayFilePath(
          toIsoDay(new Date(run.end.endedAtMs)),
        ),
      ),
    ]);
    const entry = audit
      .split('\n')
      .filter((line) => line.includes(run.turnRunId))
      .map((line) => {
        const parsed = safeJsonParse(line);
        return parsed ? normalizeAuditEntry(parsed) : null;
      })
      .filter((each) => each?.id === entryId && each.status !== 'running')
      .pop();
    return {
      ...(entry && { entry }),
      usage: usage.includes(
        JSON.stringify(`chat-turn-completed:${entryId}`).slice(1, -1),
      ),
    };
  }

  private replayDaemonChatTurn(
    { run, frames, start, usageOnly }: DaemonChatTurnImport,
    options: Pick<
      ChatTranscriptStartOptions,
      'projectId' | 'worktreeId' | 'chatId' | 'provider' | 'initiationSource'
    >,
  ): void {
    const { projectId, worktreeId, chatId } = options;
    const entryId = daemonTurnEntryId(run);
    const key = chatSessionKey(projectId, worktreeId, chatId, run.turnRunId);
    this.unpublishedEntryIds.add(entryId);
    try {
      this.startChatTurn({
        ...options,
        ...start,
        submittedText: start.originalUserText,
        planMode: run.planMode,
        turnSource: run.turnSource,
        executionHarness: run.executionHarness,
        ...(run.model !== null ? { model: run.model } : {}),
        ...(run.requestedModel !== null
          ? { requestedModel: run.requestedModel }
          : {}),
        ...(run.serviceTier !== null ? { serviceTier: run.serviceTier } : {}),
        ...(run.sdkSessionId !== null
          ? { sdkSessionId: run.sdkSessionId }
          : {}),
        ...(run.userMessageId !== null
          ? { userMessageId: run.userMessageId }
          : {}),
        skillSuggestionEligible:
          !usageOnly &&
          run.turnSource === 'person' &&
          start.originalUserText.length > 0,
        ...daemonRunRouting(run),
        daemonRun: run,
      });
      const served = this.daemonRunProxyUsage.of(run);
      const started = this.openEntries.get(key);
      if (started && served) started.entry.accountProxy = served;
      if (usageOnly) this.transcriptStates.delete(key);
      if (run.provider === 'claude')
        this.beginClaudeQuery(key, run.startedFrom);
      for (const frame of frames)
        try {
          this.observeChatEvent(
            projectId,
            worktreeId,
            chatId,
            daemonChatEvent(run.executionHarness, frame),
            undefined,
            run.turnRunId,
          );
        } catch (error) {
          writeObservabilityError(
            '[observability] failed to read a frame of a daemon chat turn',
            error,
          );
        }
      const openEntry = this.openEntries.get(key);
      if (openEntry) {
        openEntry.entry.completedAt = new Date(run.end.endedAtMs).toISOString();
        openEntry.canonicalDurations = new Map([
          [
            run.turnId,
            { durationMs: run.end.durationMs, pausedMs: run.end.pausedMs },
          ],
        ]);
      }
      if (!usageOnly) this.unpublishedEntryIds.delete(entryId);
      this.finalizeOpenEntry(
        key,
        DAEMON_TURN_STATUSES[run.end.outcome],
        run.end.error ??
          (run.end.outcome === 'failed'
            ? daemonTurnFailure(frames)
            : undefined),
      );
    } finally {
      this.unpublishedEntryIds.delete(entryId);
      this.openEntries.delete(key);
      this.finalizedChatEntryIdsInProcess.delete(entryId);
      if (run.provider === 'claude') this.endClaudeQuery(key);
      this.claudeTaskTrackers.delete(key);
      this.codexSubagentUsageByChat.delete(key);
    }
  }

  private holdsDaemonTurnWrites(entryId: string): boolean {
    return (
      this.pendingPersistedEntries.some(({ id }) => id === entryId) ||
      this.pendingUsageMetricEvents.some(
        (event) => 'auditEntryId' in event && event.auditEntryId === entryId,
      ) ||
      [
        ...Array.from(this.transcriptStates.values()),
        ...Array.from(this.retiringTranscriptStates),
      ].some(
        ({ request, queuedLines }) =>
          request.id === entryId && queuedLines.length > 0,
      )
    );
  }

  beginClaudeQuery(
    queryId: string,
    startedFrom?: { sessionId: string; fork: boolean },
  ): void {
    this.claudeQueryIds.add(queryId);
    getClaudeSessionCostLedger().beginQuery(
      queryId,
      startedFrom?.sessionId.trim() ? startedFrom : undefined,
    );
  }

  endClaudeQuery(queryId: string): void {
    this.claudeQueryIds.delete(queryId);
    getClaudeSessionCostLedger().endQuery(queryId);
  }

  private recordClaudeResultCost(
    key: string,
    entry: AgentAuditEntry,
    data: Record<string, unknown>,
  ): boolean {
    const sessionId = readString(data, 'session_id')?.trim();
    const totals = readClaudeRunningTotals(data);
    if (!sessionId || !totals) return false;
    const cost = getClaudeSessionCostLedger().recordResult(key, {
      sessionId,
      totals,
      mainLoopUsage: readClaudeMainLoopUsage(data),
      mainModel: entry.model,
    });
    entry.sdkSessionId = sessionId;
    entry.totalCostUsd = (entry.totalCostUsd ?? 0) + cost.costUsd;
    entry.sdkCumulativeCostUsd = cost.cumulativeCostUsd;
    if (entry.costDerivation !== 'estimated_unknown_baseline') {
      entry.costDerivation = cost.derivation;
    }
    const merged = new Map(
      (entry.modelUsage ?? []).map((usage) => [usage.model, { ...usage }]),
    );
    for (const usage of cost.modelUsage) {
      const previous = merged.get(usage.model);
      merged.set(
        usage.model,
        previous
          ? {
              ...usage,
              inputTokens: previous.inputTokens + usage.inputTokens,
              outputTokens: previous.outputTokens + usage.outputTokens,
              cacheReadInputTokens:
                previous.cacheReadInputTokens + usage.cacheReadInputTokens,
              cacheCreationInputTokens:
                previous.cacheCreationInputTokens +
                usage.cacheCreationInputTokens,
              webSearchRequests:
                (previous.webSearchRequests ?? 0) +
                (usage.webSearchRequests ?? 0),
              costUsd: previous.costUsd + usage.costUsd,
            }
          : { ...usage },
      );
    }
    entry.modelUsage = Array.from(merged.values());
    return true;
  }

  observeSteeringInput(
    options: Pick<
      ChatTranscriptStartOptions,
      | 'projectId'
      | 'worktreeId'
      | 'chatId'
      | 'provider'
      | 'userMessageId'
      | 'originalUserText'
      | 'submittedText'
      | 'fileReferences'
      | 'planMode'
      | 'initiationSource'
      | 'turnSource'
      | 'internalRow'
      | 'managedDelegationDeliveryId'
    > & { startsTurn: boolean },
  ): void {
    const key = `chat:${options.projectId}/${options.worktreeId}/${options.chatId}`;
    if (!options.startsTurn) {
      if (this.openEntries.has(key))
        this.seedTranscript(key, {
          provider: options.provider,
          originalText: options.originalUserText,
          submittedText: options.submittedText,
          fileReferences: options.fileReferences,
          planMode: options.planMode,
          userMessageId: options.userMessageId,
          internalRow: options.internalRow,
          managedDelegationDeliveryId: options.managedDelegationDeliveryId,
          steering: {
            startsTurn: false,
            rootUserMessageId: this.openEntries.get(key)?.entry.userMessageId,
          },
        });
      return;
    }
    const chatKeys = savedChatKeys(
      options.projectId,
      options.worktreeId,
      options.chatId,
    );
    const previous =
      this.openEntries.get(key)?.entry ??
      this.recentEntries.find((entry) =>
        startsWithSavedChatKey(entry, chatKeys),
      );
    this.startChatTurn({
      ...options,
      model: previous?.model,
      agentId: previous?.agentId,
      requestedModel: previous?.requestedModel ?? previous?.model,
      modelSource: previous?.modelSource,
      executionHarness: previous?.executionHarness,
      serviceTier: previous?.serviceTier,
      aiCreditsRouted: previous?.aiCreditsRouted,
      sdkSessionId: previous?.sdkSessionId,
      isStandalone: previous?.eventType === 'standalone_chat',
      standaloneProjectId:
        previous?.linkTarget?.kind === 'standalone-chat'
          ? previous.linkTarget.projectId
          : undefined,
      assistantMode:
        previous?.eventType === 'app_advisor'
          ? 'app-advisor'
          : previous?.eventType === 'pipeline_editor'
            ? 'pipeline-editor'
            : undefined,
      repoId: previous?.repoId,
      repoLabel: previous?.repoLabel,
      chatMode: previous?.chatMode,
    });
  }

  private matchingChatAuditEntry(
    key: string,
    projectId: string,
    worktreeId: string,
    chatId: string,
    userMessageId?: string,
  ): { entry: AgentAuditEntry; openEntry?: OpenAuditEntry } | undefined {
    const openEntry = this.openEntries.get(key);
    if (
      openEntry &&
      (!userMessageId || openEntry.entry.userMessageId === userMessageId)
    ) {
      return { entry: openEntry.entry, openEntry };
    }
    const matchesSavedOwner = savedWorktreeOwnerMatcher(projectId, worktreeId);
    const matches = this.recentEntries
      .filter(
        (entry) =>
          entry.projectId === projectId &&
          matchesSavedOwner(entry.worktreeId) &&
          entry.chatId === chatId &&
          (userMessageId === undefined ||
            entry.userMessageId === userMessageId),
      )
      .sort(compareEntries);
    const entry = matches[0];
    return entry ? { entry } : undefined;
  }

  private persistCapturedFieldUpdate(
    entry: AgentAuditEntry,
    isOpen: boolean,
  ): void {
    if (!isOpen) this.enqueueAuditEntry(entry);
    this.upsertRecentEntry(entry);
  }

  private observeCanopyContextSnapshot(
    key: string,
    projectId: string,
    worktreeId: string,
    chatId: string,
    data: Record<string, unknown>,
  ): void {
    const context = normalizeAuditContextUsage(data.context);
    if (!context) return;
    const userMessageId = readString(data, 'userMessageId');
    const target = this.matchingChatAuditEntry(
      key,
      projectId,
      worktreeId,
      chatId,
      userMessageId,
    );
    if (!target) return;
    const providerEndTokens = target.openEntry?.contextEndTokens;
    const latestContext =
      providerEndTokens === undefined
        ? context
        : { ...context, endTokens: providerEndTokens };
    mergeAuditContextUsage(target.entry, latestContext);
    this.persistCapturedFieldUpdate(
      target.entry,
      target.openEntry !== undefined,
    );
  }

  private observeCanopyCompaction(
    key: string,
    projectId: string,
    worktreeId: string,
    chatId: string,
    data: Record<string, unknown>,
  ): void {
    const id = readString(data, 'id');
    const at = readString(data, 'at');
    if (!id || !at || !isValidIsoTimestamp(at)) return;
    const triggerValue = readString(data, 'trigger');
    const trigger: 'auto' | 'manual' | 'unknown' =
      triggerValue === 'auto' || triggerValue === 'manual'
        ? triggerValue
        : 'unknown';
    const rawPreTokens = readNumber(data, 'preTokens');
    const preTokens =
      rawPreTokens !== undefined &&
      Number.isSafeInteger(rawPreTokens) &&
      rawPreTokens >= 0
        ? rawPreTokens
        : undefined;
    const target = this.matchingChatAuditEntry(
      key,
      projectId,
      worktreeId,
      chatId,
    );
    if (!target) return;
    const compaction = {
      at,
      trigger,
      ...(preTokens === undefined ? {} : { preTokens }),
    };
    const seenIds = target.openEntry?.seenCompactionIds ?? new Set<string>();
    if (!recordAuditCompaction(target.entry, id, compaction, seenIds)) return;
    this.appendTranscriptRecord(key, {
      type: 'canopy_compaction',
      id,
      at,
      trigger,
      ...(preTokens === undefined ? {} : { preTokens }),
    });
    this.persistCapturedFieldUpdate(
      target.entry,
      target.openEntry !== undefined,
    );
  }

  private matchesChatTurn(key: string, owner?: ChatTurnAuditOwner): boolean {
    if (owner?.expectedUserMessageId === undefined) return true;
    const entry = this.openEntries.get(key)?.entry;
    if (entry?.autonomous && owner.expectedExecutionTurnId !== undefined)
      return (
        this.openedAutonomousTurnIds.get(key) === owner.expectedExecutionTurnId
      );
    return entry?.userMessageId === owner.expectedUserMessageId;
  }

  observeChatEvent(
    projectId: string,
    worktreeId: string,
    chatId: string,
    data: unknown,
    owner?: ChatTurnAuditOwner,
    daemonRunId?: string,
  ): void {
    const key = chatSessionKey(projectId, worktreeId, chatId, daemonRunId);
    if (
      !isRecord(data) ||
      (this.openEntries.has(key) && !this.matchesChatTurn(key, owner))
    ) {
      return;
    }
    skillSuggestionTurnRecorder.observe(key, data);

    if (data.type === 'canopy_context_snapshot') {
      this.observeCanopyContextSnapshot(
        key,
        projectId,
        worktreeId,
        chatId,
        data,
      );
      return;
    }

    if (data.type === 'canopy_compaction') {
      this.observeCanopyCompaction(key, projectId, worktreeId, chatId, data);
      return;
    }

    if (
      data.type === 'canopy_delegation' &&
      isAgentDelegationTranscript(data.delegation)
    ) {
      const child = data.delegation;
      const ownedKey = `${key}:delegation:${child.delegationId}`;
      let owned = this.transcriptStates.get(ownedKey);
      const openParent = this.openEntries.get(key)?.entry;
      const launchedInOpenTurn =
        openParent !== undefined &&
        child.createdAt >= Date.parse(openParent.startedAt);
      const matchesSavedOwner = savedWorktreeOwnerMatcher(
        projectId,
        worktreeId,
      );
      const matchedParentEntry =
        (openParent?.userMessageId === child.parentTurnId || launchedInOpenTurn
          ? openParent
          : undefined) ??
        this.recentEntries.find(
          (candidate) =>
            candidate.projectId === projectId &&
            matchesSavedOwner(candidate.worktreeId) &&
            candidate.chatId === chatId &&
            candidate.userMessageId === child.parentTurnId,
        );
      const parentEntry = matchedParentEntry ?? openParent;
      const ownedEntry =
        owned?.delegationRunGeneration === child.runGeneration
          ? owned.finalizedEntry
          : undefined;
      const replay = data.canopy_replay === true;
      const lineageEntry = replay
        ? (matchedParentEntry ?? owned?.finalizedEntry)
        : (ownedEntry ?? parentEntry);
      this.managedDelegationCapture.observe(
        {
          projectId,
          worktreeId,
          chatId,
          userMessageId: child.parentTurnId,
          ...(lineageEntry?.pipelineExecutionId
            ? { parentPipelineExecutionId: lineageEntry.pipelineExecutionId }
            : {}),
          ...(lineageEntry?.rootPipelineExecutionId
            ? { rootPipelineExecutionId: lineageEntry.rootPipelineExecutionId }
            : {}),
        },
        child,
      );
      if (replay) return;
      const entry = ownedEntry ?? parentEntry;
      if (!entry) return;
      if (!owned || owned.delegationRunGeneration !== child.runGeneration) {
        this.initializeTranscriptState(ownedKey, entry);
        owned = this.transcriptStates.get(ownedKey);
        if (!owned) return;
        owned.firstAppendSucceeded =
          !owned.workflowIdentity && entry.hasTranscript;
        owned.delegationRunGeneration = child.runGeneration;
      }
      owned.finalizedEntry = { ...entry };
      owned.closed = !['pending', 'running'].includes(child.snapshot.status);
      const priorItems = owned.delegationItems;
      if (owned.closed) delete owned.delegationItems;

      const statusOnlyRecord = {
        ...data,
        delegation: { ...child, transcriptMode: 'patch', transcript: [] },
      };
      if (owned.delegationContentSuppressed) {
        if (owned.delegationStatus !== child.snapshot.status) {
          if (
            this.enqueueTranscriptRecord(
              owned,
              statusOnlyRecord,
              'delegation-status',
            )
          ) {
            owned.delegationStatus = child.snapshot.status;
          }
        }
        this.releaseClosedTranscriptState(owned);
        return;
      }

      const priorById = new Map(priorItems?.map((item) => [item.id, item]));
      const changedItems =
        priorItems && child.snapshot.status === 'running'
          ? child.transcript.filter(
              (item) =>
                !sameDelegationTranscriptItem(priorById.get(item.id), item),
            )
          : undefined;
      const persisted =
        changedItems === undefined
          ? data
          : {
              ...data,
              delegation: {
                ...child,
                transcriptMode: 'patch',
                transcript: changedItems,
              },
            };
      const statusOnly =
        changedItems === undefined
          ? child.transcriptMode === 'patch' && child.transcript.length === 0
          : changedItems.length === 0;
      const admitted = this.enqueueTranscriptRecord(
        owned,
        persisted,
        statusOnly ? 'delegation-status' : 'delegation-content',
      );
      if (admitted) {
        owned.delegationStatus = child.snapshot.status;
        if (!owned.closed && !statusOnly) {
          owned.delegationItems = child.transcript;
        }
      } else if (!owned.budget.truncated && !statusOnly) {
        owned.delegationContentSuppressed = true;
        if (owned.delegationStatus !== child.snapshot.status) {
          if (
            this.enqueueTranscriptRecord(
              owned,
              statusOnlyRecord,
              'delegation-status',
            )
          ) {
            owned.delegationStatus = child.snapshot.status;
          }
        }
      }
      this.releaseClosedTranscriptState(owned);
      return;
    }

    const idleCodexEvent =
      data.type === 'codex' && isRecord(data.event) ? data.event : undefined;
    const openEntryForCodexEvent = this.openEntries.get(key);
    if (
      idleCodexEvent &&
      isCodexSubagentEvent(idleCodexEvent) &&
      (!openEntryForCodexEvent ||
        (openEntryForCodexEvent.entry.provider !== 'codex' &&
          openEntryForCodexEvent.entry.executionHarness !== 'codex'))
    ) {
      this.observeIdleCodexSubagentEvent(key, idleCodexEvent);
      return;
    }

    if (!this.openEntries.has(key)) {
      if (!this.turnStateAudit) {
        if (isRootAgentContinuationEvent(data))
          this.reviveChatTurn(key, projectId, worktreeId, chatId);
      } else if (isRootAgentContinuationEvent(data)) {
        this.openAutonomousTurnEntry(key, projectId, worktreeId, chatId);
      } else if (
        data.type !== 'codex' &&
        isTerminalChatEventData(data) &&
        this.pendingAutonomousTurns.get(key)?.[0]?.ended === true
      ) {
        this.pendingAutonomousTurns.get(key)?.shift();
      }
    }

    const openEntry = this.openEntries.get(key);
    if (!openEntry) {
      if (isClaudeChildFrame(data))
        void this.appendFinalizedChatTranscriptRecord(
          projectId,
          worktreeId,
          chatId,
          data,
        ).catch((): void => undefined);
      const chatKeys = savedChatKeys(projectId, worktreeId, chatId);
      const previous = this.recentEntries.find((entry) =>
        startsWithSavedChatKey(entry, chatKeys),
      );
      if (
        (previous?.provider === 'claude' || this.claudeQueryIds.has(key)) &&
        (data.type === 'system' || data.type === 'conversation_reset')
      ) {
        this.observeClaudeEvent(key, data, 'claude');
      }
      return;
    }
    const provider = openEntry.entry.provider;

    openEntry.failureEvidence ??= new ChatTurnFailureEvidence();
    openEntry.failureEvidence.observe(
      data,
      openEntry.entry.sdkSessionId ||
        openEntry.codexActiveProviderTurn?.threadId ||
        undefined,
    );

    if (data.type === CANOPY_AUTH_FAILURE_EVENT_TYPE) {
      this.appendTranscriptRecord(key, data);
      return;
    }

    if (
      data.type === CANOPY_ACCOUNT_PROXY_SWITCH_EVENT_TYPE ||
      data.type === CANOPY_SESSION_RESTART_EVENT_TYPE
    ) {
      this.appendTranscriptRecord(key, data);
      return;
    }

    if (data.type === CANOPY_CLAUDE_MODS_SKIPPED_EVENT_TYPE) {
      this.appendTranscriptRecord(key, data);
      return;
    }

    if (provider === 'claude' && data.type === 'rate_limit_event') {
      this.observeClaudeRateLimitEvent(key, data);
      return;
    }

    if (
      (provider === 'claude' || provider === 'ollama') &&
      isClaudeEventShape(data)
    ) {
      this.appendTranscriptRecord(key, data);
      this.observeClaudeEvent(key, data, provider);
      return;
    }

    if (provider === 'claude' || provider === 'ollama') {
      return;
    }

    if (provider === 'codex' && isSyntheticCodexErrorResult(data)) {
      this.appendTranscriptRecord(key, data);
      return;
    }

    if (
      provider === 'cursor' ||
      provider === 'copilot' ||
      provider === 'antigravity' ||
      provider === 'opencode'
    ) {
      if (data.type === 'canopy_cursor_usage') {
        const reported = parseCursorReportedUsage(data.usage);
        if (data.usage === null || reported) {
          this.appendTranscriptRecord(key, {
            type: 'canopy_cursor_usage',
            provider: 'cursor',
            usage: reported ?? null,
          });
        }
        return;
      }
      if (data.type === 'canopy_assistant_patch') {
        if (data.provider === provider && isAssistantPatch(data)) {
          this.appendTranscriptRecord(key, data);
          if (data.role !== 'system') this.observeCursorPatch(openEntry, data);
        }
        return;
      }
      if (data.type === 'result') {
        if (
          typeof data.is_error === 'boolean' &&
          typeof data.result === 'string'
        ) {
          this.appendTranscriptRecord(key, data);
          if (provider === 'copilot' || provider === 'opencode')
            this.observeClaudeEvent(key, data, provider);
        }
        return;
      }
      if (data.type !== 'system' && data.type !== 'error') return;
    }

    if (data.type === 'codex' && isRecord(data.event)) {
      this.appendTranscriptRecord(key, data.event);
      return;
    }

    if (data.type === 'system' && data.subtype === 'init') {
      const sessionId = readString(data, 'session_id');
      if (sessionId) {
        openEntry.entry.sdkSessionId = sessionId;
        this.upsertRecentEntry(openEntry.entry);
      }
      return;
    }

    if (data.type === 'error') {
      const message = readString(data, 'error') ?? readString(data, 'message');
      if (!message) {
        return;
      }

      const normalizedEvent: Record<string, unknown> = {
        type: 'error',
        message,
        ...(provider === 'cursor' ||
        provider === 'copilot' ||
        provider === 'antigravity' ||
        provider === 'opencode'
          ? { provider, error: message }
          : {}),
      };
      this.appendTranscriptRecord(key, normalizedEvent);
    }
  }

  private recordManualPrGenerationFromCommand(
    openEntry: OpenAuditEntry,
    commandKey: string,
    command: string,
    output: string,
    exitCode?: number,
  ): void {
    if (!commandLooksLikePrCreate(command)) {
      return;
    }
    if (typeof exitCode === 'number' && exitCode !== 0) {
      return;
    }

    const pr = extractGitHubPrUrl(output);
    if (!pr) {
      return;
    }

    const dedupeKey = pr.prUrl || commandKey;
    if (openEntry.seenManualPrCreateKeys.has(dedupeKey)) {
      return;
    }
    openEntry.seenManualPrCreateKeys.add(dedupeKey);

    const sourceEntry = openEntry.entry;
    const timestamp = new Date().toISOString();
    const repoLabel = sourceEntry.repoLabel ?? repoLabelFromPrUrl(pr.prUrl);
    const entry: AgentAuditEntry = {
      id: `${sourceEntry.id}:manual-pr:${repoLabel ?? pr.prUrl}:${pr.prNumber}`,
      eventType: 'pr_generation',
      status: 'success',
      provider: sourceEntry.provider,
      label: 'PR Created',
      startedAt: timestamp,
      completedAt: timestamp,
      durationMs: 0,
      model: sourceEntry.model,
      ...(sourceEntry.agentId ? { agentId: sourceEntry.agentId } : {}),
      tokens: defaultTokens(),
      messageCount: 0,
      assistantMessageCount: 0,
      toolUseCount: 0,
      subAgentCount: 0,
      toolCounts: defaultToolCounts(),
      projectId: sourceEntry.projectId,
      worktreeId: sourceEntry.worktreeId,
      repoId: sourceEntry.repoId,
      repoLabel,
      chatId: sourceEntry.chatId,
      sdkSessionId: sourceEntry.sdkSessionId,
      hasTranscript: false,
      linkTarget:
        sourceEntry.projectId && sourceEntry.worktreeId && sourceEntry.chatId
          ? {
              page: 'main',
              kind: 'worktree-chat',
              projectId: sourceEntry.projectId,
              worktreeId: sourceEntry.worktreeId,
              chatId: sourceEntry.chatId,
            }
          : undefined,
    };

    this.enqueueAuditEntry(entry);
    this.upsertRecentEntry(entry);
  }

  private observeCursorPatch(
    openEntry: OpenAuditEntry,
    data: Record<string, unknown>,
  ): void {
    const messageId = readString(data, 'messageId');
    const revision = readNumber(data, 'revision');
    if (!messageId || revision === undefined) return;
    const messages = (openEntry.cursorMessages ??= new Map<
      string,
      CursorAuditMessage
    >());
    let message = messages.get(messageId);
    if (!message) {
      message = {
        revision: 0,
        counted: false,
        blocks: new Map(),
        toolUseIds: new Set(),
      };
      messages.set(messageId, message);
    }
    if (revision <= message.revision) return;
    message.revision = revision;
    let changed = false;
    for (const patch of readArray(data, 'patches') ?? []) {
      if (!isRecord(patch)) continue;
      const index = readNumber(patch, 'index');
      if (index === undefined) continue;
      const block = readRecord(patch, 'block');
      if (block && !message.counted) {
        message.counted = true;
        openEntry.entry.assistantMessageCount += 1;
        changed = true;
      }
      const type = block ? readString(block, 'type') : undefined;
      if (type === 'text' || type === 'thinking') {
        if (message.blocks.get(index)?.type !== type)
          message.blocks.set(index, { type, counted: false });
      } else if (block) {
        message.blocks.delete(index);
        const toolUseId = readString(block, 'toolUseId');
        if (
          type === 'tool_use' &&
          toolUseId &&
          !message.toolUseIds.has(toolUseId)
        ) {
          message.toolUseIds.add(toolUseId);
          const display = readRecord(block, 'display') ?? block;
          this.countToolUse(
            openEntry.entry,
            readString(display, 'toolName') ?? 'unknown',
            readString(display, 'input') ?? '',
          );
          changed = true;
        }
      }
      const tracked = message.blocks.get(index);
      const text =
        (block ? readString(block, 'text') : readString(patch, 'appendText')) ??
        '';
      if (
        tracked &&
        !tracked.counted &&
        (tracked.type === 'thinking' ? text.trim().length > 0 : text.length > 0)
      ) {
        tracked.counted = true;
        if (tracked.type === 'text') openEntry.entry.messageCount += 1;
        else openEntry.entry.toolCounts.thinking += 1;
        changed = true;
      }
    }
    if (changed) this.upsertRecentEntry(openEntry.entry);
  }

  observeClaudeEvent(
    key: string,
    data: Record<string, unknown>,
    provider: 'claude' | 'ollama' | 'copilot' | 'opencode' | 'antigravity',
  ): void {
    const openEntry = this.openEntries.get(key);
    if (provider === 'claude' && data.type === 'conversation_reset') {
      getClaudeSessionCostLedger().noteConversationReset(key);
    }
    if (provider === 'claude' && data.type === 'system') {
      const subtype = readString(data, 'subtype');
      if (
        subtype === 'task_started' ||
        subtype === 'task_progress' ||
        subtype === 'task_notification'
      ) {
        let tracker = this.claudeTaskTrackers.get(key);
        if (!tracker) {
          tracker = new ClaudeTaskUsageTracker();
          this.claudeTaskTrackers.set(key, tracker);
          if (this.claudeTaskTrackers.size > 256) {
            const oldest = this.claudeTaskTrackers.keys().next().value;
            if (oldest !== undefined) this.claudeTaskTrackers.delete(oldest);
          }
        }
        if (
          tracker.observe(openEntry?.entry, data) &&
          openEntry &&
          subtype === 'task_notification'
        ) {
          this.enqueueAuditEntry(openEntry.entry, 'subagent_ended');
        }
      }
    }
    if (!openEntry) {
      return;
    }

    openEntry.entry.provider = provider;

    switch (data.type) {
      case 'system': {
        const sessionId = readString(data, 'session_id');
        if (sessionId) {
          openEntry.entry.sdkSessionId = sessionId;
        }
        if (readString(data, 'subtype') === 'compact_boundary') {
          const metadata = isRecord(data.compact_metadata)
            ? data.compact_metadata
            : {};
          const triggerValue =
            readString(metadata, 'trigger') ?? readString(metadata, 'reason');
          const trigger =
            triggerValue === 'auto' || triggerValue === 'manual'
              ? triggerValue
              : 'unknown';
          const atCandidate = readString(data, 'timestamp');
          const at =
            atCandidate && isValidIsoTimestamp(atCandidate)
              ? atCandidate
              : new Date().toISOString();
          const rawPreTokens =
            readNumber(metadata, 'pre_tokens') ??
            readNumber(metadata, 'preTokens');
          const preTokens =
            rawPreTokens !== undefined &&
            Number.isSafeInteger(rawPreTokens) &&
            rawPreTokens >= 0
              ? rawPreTokens
              : undefined;
          const eventId =
            readString(data, 'uuid') ??
            `claude-compact:${openEntry.entry.id}:${at}`;
          if (
            recordAuditCompaction(
              openEntry.entry,
              eventId,
              {
                at,
                trigger,
                ...(preTokens === undefined ? {} : { preTokens }),
              },
              openEntry.seenCompactionIds,
            )
          ) {
            this.upsertRecentEntry(openEntry.entry);
          }
        }
        break;
      }
      case 'assistant': {
        const message = isRecord(data.message) ? data.message : null;
        const content = Array.isArray(message?.content) ? message.content : [];
        const parentToolUseId = readString(data, 'parent_tool_use_id');
        const messageModel = message ? readString(message, 'model') : undefined;
        if (
          provider === 'claude' &&
          !parentToolUseId &&
          message &&
          isRecord(message.usage)
        ) {
          const endTokens = claudeContextEndTokens(message.usage);
          if (endTokens !== undefined) {
            openEntry.contextEndTokens = endTokens;
          }
        }
        if (content.length === 0) {
          break;
        }

        openEntry.entry.assistantMessageCount += 1;
        const model = messageModel;
        if (model && model !== CLAUDE_SYNTHETIC_MODEL_SENTINEL) {
          openEntry.entry.model = model;
        }

        for (const contentBlock of content) {
          if (!isRecord(contentBlock)) {
            continue;
          }
          const blockType = readString(contentBlock, 'type');
          if (blockType === 'text' && readString(contentBlock, 'text')) {
            openEntry.entry.messageCount += 1;
            continue;
          }
          if (
            blockType === 'thinking' &&
            (readString(contentBlock, 'thinking') ?? '').trim().length > 0
          ) {
            openEntry.entry.toolCounts.thinking += 1;
            continue;
          }
          if (blockType === 'tool_use') {
            const toolName = readString(contentBlock, 'name') ?? 'unknown';
            const inputValue = contentBlock.input;
            const input =
              typeof inputValue === 'string'
                ? inputValue
                : JSON.stringify(inputValue ?? {});
            this.countToolUse(openEntry.entry, toolName, input);
            const commandText = isRecord(inputValue)
              ? readString(inputValue, 'command')
              : input;
            const toolUseId = readString(contentBlock, 'id');
            if (
              toolUseId &&
              (toolName === 'Bash' ||
                toolName === 'bash' ||
                toolName === 'PowerShell') &&
              commandText &&
              commandLooksLikePrCreate(commandText)
            ) {
              openEntry.pendingClaudePrCreateToolUses.set(
                toolUseId,
                commandText,
              );
            }
          }
        }
        break;
      }
      case 'user': {
        const message = isRecord(data.message) ? data.message : data;
        const content = Array.isArray(message.content) ? message.content : [];
        for (const contentBlock of content) {
          if (!isRecord(contentBlock)) {
            continue;
          }
          if (readString(contentBlock, 'type') !== 'tool_result') {
            continue;
          }
          const toolUseId = readString(contentBlock, 'tool_use_id');
          if (!toolUseId) {
            continue;
          }
          const command =
            openEntry.pendingClaudePrCreateToolUses.get(toolUseId);
          if (!command) {
            continue;
          }
          if (readBoolean(contentBlock, 'is_error') === true) {
            openEntry.pendingClaudePrCreateToolUses.delete(toolUseId);
            continue;
          }
          this.recordManualPrGenerationFromCommand(
            openEntry,
            toolUseId,
            command,
            collectText(contentBlock.content ?? contentBlock),
          );
          openEntry.pendingClaudePrCreateToolUses.delete(toolUseId);
        }
        break;
      }
      case 'result': {
        const usage = isRecord(data.usage) ? data.usage : null;
        const accumulateUsage =
          provider === 'claude' &&
          Boolean(readString(data, 'session_id')?.trim());
        if (usage) {
          openEntry.entry.tokens.input =
            (accumulateUsage ? openEntry.entry.tokens.input : 0) +
            (readNumber(usage, 'input_tokens') ?? 0);
          openEntry.entry.tokens.output =
            (accumulateUsage ? openEntry.entry.tokens.output : 0) +
            (readNumber(usage, 'output_tokens') ?? 0);
          openEntry.entry.tokens.cacheReadInputTokens =
            (accumulateUsage
              ? openEntry.entry.tokens.cacheReadInputTokens
              : 0) + (readNumber(usage, 'cache_read_input_tokens') ?? 0);
          openEntry.entry.tokens.cacheCreationInputTokens =
            (accumulateUsage
              ? openEntry.entry.tokens.cacheCreationInputTokens
              : 0) + (readNumber(usage, 'cache_creation_input_tokens') ?? 0);
          const contextWindowTokens =
            readNumber(usage, 'context_window') ??
            readNumber(data, 'context_window');
          if (
            provider === 'claude' &&
            openEntry.contextEndTokens !== undefined &&
            contextWindowTokens !== undefined
          ) {
            const context = normalizeAuditContextUsage({
              endTokens: openEntry.contextEndTokens,
              windowTokens: contextWindowTokens,
            });
            if (context) mergeAuditContextUsage(openEntry.entry, context);
          }
        }
        if (provider === 'antigravity' && usage) {
          openEntry.entry.tokens.reasoningOutputTokens = readNumber(
            usage,
            'reasoning_tokens',
          );
        }
        const recorded =
          provider === 'claude' &&
          this.recordClaudeResultCost(key, openEntry.entry, data);
        const totalCostUsd = readNumber(data, 'total_cost_usd');
        if (!recorded && typeof totalCostUsd === 'number') {
          openEntry.entry.totalCostUsd = totalCostUsd;
        }
        const durationMs = readNumber(data, 'duration_ms');
        if (typeof durationMs === 'number') {
          openEntry.entry.durationMs = durationMs;
        }
        break;
      }
      default:
        break;
    }

    this.upsertRecentEntry(openEntry.entry);
  }

  private observeCodexThreadEvent(
    openEntry: OpenAuditEntry,
    event: Record<string, unknown>,
  ): void {
    const threadId = readString(event, 'thread_id');
    if (isCodexSubagentThreadStarted(event)) {
      openEntry.codexSubagentUsageTracker?.observeThreadStarted(event);
      this.updateCodexSubagentAudit(openEntry);
      return;
    }
    if (threadId && !openEntry.entry.sdkSessionId) {
      openEntry.entry.sdkSessionId = threadId;
    }
  }

  private formatCodexFileChangeLines(item: Record<string, unknown>): string {
    if (!Array.isArray(item.changes)) {
      return '';
    }
    return item.changes
      .map((changeValue) => {
        if (!isRecord(changeValue)) {
          return '';
        }
        const kind = readString(changeValue, 'kind') ?? 'edit';
        const pathValue = readString(changeValue, 'path') ?? '';
        return `${kind}: ${pathValue}`;
      })
      .filter((line) => line.length > 0)
      .join('\n');
  }

  private observeCodexStartedItem(
    openEntry: OpenAuditEntry,
    item: Record<string, unknown>,
  ): void {
    const itemId = readString(item, 'id') ?? '';
    if (itemId.length > 0 && openEntry.seenCodexItems.has(itemId)) {
      return;
    }

    const itemType = readString(item, 'type') ?? '';
    if (itemType === 'command_execution') {
      openEntry.seenCodexItems.add(itemId);
      this.countToolUse(
        openEntry.entry,
        'command',
        readString(item, 'command') ?? '',
      );
      return;
    }
    if (itemType === 'web_search') {
      openEntry.seenCodexItems.add(itemId);
      this.countToolUse(
        openEntry.entry,
        'web_search',
        readString(item, 'query') ?? '',
      );
      return;
    }
    if (itemType === 'file_change') {
      openEntry.seenCodexItems.add(itemId);
      this.countToolUse(
        openEntry.entry,
        'file_change',
        this.formatCodexFileChangeLines(item),
      );
      return;
    }
    if (itemType === 'dynamic_tool_call' || itemType === 'dynamicToolCall') {
      openEntry.seenCodexItems.add(itemId);
      this.countToolUse(
        openEntry.entry,
        readString(item, 'tool') ?? 'unknown',
        JSON.stringify(item.arguments ?? {}),
      );
      return;
    }
    if (itemType === 'collab_agent_tool_call') {
      openEntry.seenCodexItems.add(itemId);
      if (readString(item, 'tool') === 'spawnAgent') {
        openEntry.entry.toolUseCount += 1;
        openEntry.entry.subAgentCount += 1;
        openEntry.entry.toolCounts.agent += 1;
        openEntry.codexSubagentUsageTracker?.observeSpawnItem(item);
        this.updateCodexSubagentAudit(openEntry);
      }
    }
  }

  private observeCodexCompletedItem(
    openEntry: OpenAuditEntry,
    item: Record<string, unknown>,
    event: Record<string, unknown>,
    options: { billableHostedTools?: boolean } = {},
  ): void {
    const itemId = readString(item, 'id') ?? '';
    const itemType = readString(item, 'type') ?? '';
    if (
      itemType === 'collab_agent_tool_call' &&
      readString(item, 'tool') === 'spawnAgent'
    ) {
      openEntry.codexSubagentUsageTracker?.observeSpawnItem(item);
      this.updateCodexSubagentAudit(openEntry);
      return;
    }
    if (itemType === 'context_compaction') {
      if (!itemId) return;
      const sessionId =
        readString(event, 'thread_id') ??
        openEntry.entry.sdkSessionId ??
        'unknown';
      const atCandidate =
        readString(event, 'timestamp') ?? readString(event, 'completed_at');
      const at =
        atCandidate && isValidIsoTimestamp(atCandidate)
          ? atCandidate
          : new Date().toISOString();
      const rawPreTokens =
        readNumber(item, 'pre_tokens') ?? readNumber(item, 'preTokens');
      const preTokens =
        rawPreTokens !== undefined &&
        Number.isSafeInteger(rawPreTokens) &&
        rawPreTokens >= 0
          ? rawPreTokens
          : undefined;
      if (
        recordAuditCompaction(
          openEntry.entry,
          `codex-context-compaction:${sessionId}:${itemId}`,
          {
            at,
            trigger: 'unknown',
            ...(preTokens === undefined ? {} : { preTokens }),
          },
          openEntry.seenCompactionIds,
        )
      ) {
        this.upsertRecentEntry(openEntry.entry);
      }
      return;
    }
    if (itemType === 'web_search' && itemId.length > 0) {
      if (
        options.billableHostedTools === true &&
        !openEntry.seenBillableToolItemIds.has(itemId)
      ) {
        openEntry.seenBillableToolItemIds.add(itemId);
        openEntry.entry.billableToolCounts = {
          ...openEntry.entry.billableToolCounts,
          openAiWebSearchCalls:
            (openEntry.entry.billableToolCounts?.openAiWebSearchCalls ?? 0) + 1,
        };
      }
      return;
    }
    if (
      itemId.length > 0 &&
      openEntry.seenCodexItems.has(itemId) &&
      (itemType === 'agent_message' || itemType === 'reasoning')
    ) {
      return;
    }

    if (itemType === 'agent_message' || itemType === 'plan') {
      if (itemId.length > 0) {
        openEntry.seenCodexItems.add(itemId);
      }
      const text = readString(item, 'text') ?? '';
      if (text.trim().length > 0) {
        openEntry.entry.assistantMessageCount += 1;
        openEntry.entry.messageCount += 1;
      }
      return;
    }
    if (itemType === 'command_execution') {
      this.recordManualPrGenerationFromCommand(
        openEntry,
        itemId || readString(item, 'command') || 'codex-command',
        readString(item, 'command') ?? '',
        readString(item, 'aggregated_output') ?? '',
        readNumber(item, 'exit_code'),
      );
      return;
    }
    if (itemType === 'reasoning') {
      if (itemId.length > 0) {
        openEntry.seenCodexItems.add(itemId);
      }
      const text = readString(item, 'text') ?? '';
      if (text.trim().length > 0) {
        openEntry.entry.toolCounts.thinking += 1;
      }
    }
  }

  private observeCodexItemEvent(
    openEntry: OpenAuditEntry,
    event: Record<string, unknown>,
  ): void {
    const item = isRecord(event.item) ? event.item : null;
    if (!item) {
      return;
    }
    if (event.type === 'item.started') {
      this.observeCodexStartedItem(openEntry, item);
      return;
    }
    this.observeCodexCompletedItem(openEntry, item, event, {
      billableHostedTools: event.type === 'item.completed',
    });
  }

  private observeCodexPlanDelta(
    openEntry: OpenAuditEntry,
    event: Record<string, unknown>,
  ): void {
    if ((readString(event, 'text') ?? '').trim().length > 0) {
      openEntry.entry.assistantMessageCount = Math.max(
        1,
        openEntry.entry.assistantMessageCount,
      );
    }
  }

  private observeCodexTokenUsage(
    openEntry: OpenAuditEntry,
    event: Record<string, unknown>,
  ): void {
    const threadId =
      readString(event, 'thread_id') ?? readString(event, 'threadId') ?? '';
    const turnId = readCodexEventTurnId(event) ?? '';
    const activeTurn = openEntry.codexActiveProviderTurn;
    if (
      !activeTurn ||
      activeTurn.threadId !== threadId ||
      activeTurn.turnId !== turnId
    ) {
      return;
    }
    const usage = isRecord(event.usage) ? event.usage : null;
    if (!usage) {
      return;
    }
    const contextTokens = readNumber(usage, 'context_tokens');
    const contextWindowTokens = readNumber(usage, 'context_window');
    if (contextTokens !== undefined && contextWindowTokens !== undefined) {
      const context = normalizeAuditContextUsage({
        endTokens: contextTokens,
        windowTokens: contextWindowTokens,
      });
      if (context) {
        openEntry.contextEndTokens = context.endTokens;
        mergeAuditContextUsage(openEntry.entry, context);
      }
    }
    const latestUsage: CodexTurnTokenUsage = {
      inputTokens: readNumber(usage, 'input_tokens'),
      outputTokens: readNumber(usage, 'output_tokens'),
      cacheReadInputTokens: readNumber(usage, 'cached_input_tokens'),
      reasoningOutputTokens: readNumber(usage, 'reasoning_output_tokens'),
    };
    const cumulativeUsage: CodexTurnTokenUsage = {
      inputTokens: readNumber(usage, 'cumulative_input_tokens'),
      outputTokens: readNumber(usage, 'cumulative_output_tokens'),
      cacheReadInputTokens: readNumber(usage, 'cumulative_cached_input_tokens'),
      reasoningOutputTokens: readNumber(
        usage,
        'cumulative_reasoning_output_tokens',
      ),
    };
    if (
      !hasCodexTokenUsage(latestUsage) &&
      !hasCodexTokenUsage(cumulativeUsage)
    ) {
      return;
    }

    if (hasCodexTokenUsage(cumulativeUsage)) {
      const cumulativeByThread = (openEntry.codexCumulativeTokenUsage ??=
        new Map<string, CodexTurnTokenUsage>());
      const previous = cumulativeByThread.get(threadId);
      const increment = previous
        ? (codexCumulativeTokenUsageDelta(cumulativeUsage, previous) ??
          latestUsage)
        : hasCodexTokenUsage(latestUsage)
          ? latestUsage
          : cumulativeUsage;
      const firstRequest =
        openEntry.codexLongContextTokens === undefined &&
        openEntry.entry.tokens.input === 0 &&
        openEntry.entry.tokens.output === 0;
      if (firstRequest) openEntry.codexLongContextTokens = {};
      const threshold = codexLongContextThreshold(
        openEntry.entry.model,
        this.host.pricing.current(),
      );
      if (openEntry.codexLongContextTokens !== undefined) {
        if (threshold === undefined) {
          delete openEntry.codexLongContextTokens;
        } else if ((latestUsage.inputTokens ?? 0) > threshold) {
          if (firstRequest) openEntry.codexFirstRequestLongContext = true;
          openEntry.codexLongContextTokens = addCodexTokenUsage(
            openEntry.codexLongContextTokens,
            increment,
          );
        }
      }
      const updated = addCodexTokenUsage(
        {
          inputTokens: openEntry.entry.tokens.input,
          outputTokens: openEntry.entry.tokens.output,
          cacheReadInputTokens: openEntry.entry.tokens.cacheReadInputTokens,
          reasoningOutputTokens: openEntry.entry.tokens.reasoningOutputTokens,
        },
        increment,
      );
      openEntry.entry.tokens.input = updated.inputTokens ?? 0;
      openEntry.entry.tokens.output = updated.outputTokens ?? 0;
      openEntry.entry.tokens.cacheReadInputTokens =
        updated.cacheReadInputTokens ?? 0;
      openEntry.entry.tokens.reasoningOutputTokens =
        updated.reasoningOutputTokens ?? 0;
      openEntry.entry.tokens.cacheCreationInputTokens = 0;
      cumulativeByThread.set(threadId, cumulativeUsage);
      (openEntry.codexCumulativeUsageTurnIds ??= new Set<string>()).add(turnId);
      openEntry.usageObserved = true;
      return;
    }

    this.observeCodexFallbackTurnUsage(openEntry, event, latestUsage);
  }

  private observeCodexFallbackTurnUsage(
    openEntry: OpenAuditEntry,
    event: Record<string, unknown>,
    usage: CodexTurnTokenUsage,
  ): void {
    if (!hasCodexTokenUsage(usage)) {
      return;
    }
    const turnId = readCodexEventTurnId(event) ?? '';
    const perTurnUsage = (openEntry.codexTurnTokenUsage ??= new Map<
      string,
      CodexTurnTokenUsage
    >());
    const previous = perTurnUsage.get(turnId);
    const updated = {
      inputTokens: usage.inputTokens ?? previous?.inputTokens,
      outputTokens: usage.outputTokens ?? previous?.outputTokens,
      cacheReadInputTokens:
        usage.cacheReadInputTokens ?? previous?.cacheReadInputTokens,
      reasoningOutputTokens:
        usage.reasoningOutputTokens ?? previous?.reasoningOutputTokens,
    };
    perTurnUsage.set(turnId, updated);

    openEntry.entry.tokens.input +=
      (updated.inputTokens ?? 0) - (previous?.inputTokens ?? 0);
    openEntry.entry.tokens.output +=
      (updated.outputTokens ?? 0) - (previous?.outputTokens ?? 0);
    openEntry.entry.tokens.cacheReadInputTokens +=
      (updated.cacheReadInputTokens ?? 0) -
      (previous?.cacheReadInputTokens ?? 0);
    openEntry.entry.tokens.cacheCreationInputTokens = 0;
    openEntry.entry.tokens.reasoningOutputTokens =
      (openEntry.entry.tokens.reasoningOutputTokens ?? 0) +
      (updated.reasoningOutputTokens ?? 0) -
      (previous?.reasoningOutputTokens ?? 0);
    openEntry.usageObserved = true;
  }

  private observeCodexTurnResult(
    openEntry: OpenAuditEntry,
    event: Record<string, unknown>,
  ): void {
    const usage = isRecord(event.usage) ? event.usage : null;
    if (!usage) {
      return;
    }
    const inputTokens = readNumber(usage, 'input_tokens');
    const outputTokens = readNumber(usage, 'output_tokens');
    const cacheReadInputTokens = readNumber(usage, 'cached_input_tokens');
    const reasoningOutputTokens = readNumber(usage, 'reasoning_output_tokens');
    const hasObservedUsage =
      inputTokens !== undefined ||
      outputTokens !== undefined ||
      cacheReadInputTokens !== undefined ||
      reasoningOutputTokens !== undefined;

    const turnId = readCodexEventTurnId(event) ?? '';
    const cumulativeTurns = openEntry.codexCumulativeUsageTurnIds;
    const alreadyObservedCumulatively =
      cumulativeTurns?.has(turnId) === true ||
      cumulativeTurns?.has('') === true;
    if (hasObservedUsage && !alreadyObservedCumulatively) {
      this.observeCodexFallbackTurnUsage(openEntry, event, {
        inputTokens,
        outputTokens,
        cacheReadInputTokens,
        reasoningOutputTokens,
      });
    }
  }

  private observeCodexError(
    openEntry: OpenAuditEntry,
    event: Record<string, unknown>,
  ): void {
    const message = readString(event, 'message');
    if (message) {
      openEntry.entry.error = message;
    }
  }

  private observeCodexTurnStarted(
    openEntry: OpenAuditEntry,
    event: Record<string, unknown>,
  ): void {
    const turnId = readCodexEventTurnId(event);
    if (!turnId) {
      return;
    }
    const threadId =
      readString(event, 'thread_id') ?? readString(event, 'threadId') ?? '';
    if (
      openEntry.entry.sdkSessionId &&
      threadId &&
      threadId !== openEntry.entry.sdkSessionId
    ) {
      return;
    }
    openEntry.codexActiveProviderTurn = {
      threadId,
      turnId,
    };
  }

  private clearCodexActiveTurn(
    openEntry: OpenAuditEntry,
    event: Record<string, unknown>,
  ): void {
    const activeTurn = openEntry.codexActiveProviderTurn;
    const turnId = readCodexEventTurnId(event) ?? '';
    const threadId =
      readString(event, 'thread_id') ?? readString(event, 'threadId') ?? '';
    if (activeTurn?.turnId === turnId && activeTurn.threadId === threadId) {
      openEntry.codexActiveProviderTurn = undefined;
    }
  }

  private observeIdleCodexSubagentEvent(
    key: string,
    event: Record<string, unknown>,
  ): void {
    if (!key.startsWith('chat:')) return;
    const tracker = this.getOrCreateCodexSubagentChatTracker(key);
    if (!tracker) return;

    if (
      event.type === 'thread.started' &&
      isCodexSubagentThreadStarted(event)
    ) {
      tracker.observeThreadStarted(event);
      return;
    }
    if (event.type === 'item.started' && isRecord(event.item)) {
      tracker.observeSpawnItem(event.item);
      return;
    }
    if (event.type === 'thread.subagent_token_usage.updated') {
      tracker.observeUsageEvent(event);
    }
  }

  observeCodexEvent(key: string, event: Record<string, unknown>): void {
    const openEntry = this.openEntries.get(key);
    if (
      !openEntry ||
      (isCodexSubagentEvent(event) &&
        openEntry.entry.provider !== 'codex' &&
        openEntry.entry.executionHarness !== 'codex')
    ) {
      this.observeIdleCodexSubagentEvent(key, event);
      return;
    }

    if (event.type !== 'error') {
      openEntry.entry.provider = 'codex';
    }

    switch (event.type) {
      case 'thread.started':
        this.observeCodexThreadEvent(openEntry, event);
        break;
      case 'thread.subagent_token_usage.updated':
        openEntry.codexSubagentUsageTracker?.observeUsageEvent(event);
        this.updateCodexSubagentAudit(openEntry);
        break;
      case 'turn.started':
        this.observeCodexTurnStarted(openEntry, event);
        break;
      case 'thread.token_usage.updated':
        this.observeCodexTokenUsage(openEntry, event);
        break;
      case 'item.started':
      case 'item.completed':
        this.observeCodexItemEvent(openEntry, event);
        break;
      case 'item.plan.delta':
        this.observeCodexPlanDelta(openEntry, event);
        break;
      case 'turn.completed':
      case 'turn.failed':
        this.observeCodexTurnResult(openEntry, event);
        this.clearCodexActiveTurn(openEntry, event);
        break;
      case 'error':
        this.observeCodexError(openEntry, event);
        break;
      default:
        break;
    }

    this.upsertRecentEntry(openEntry.entry);
  }

  enableTurnStateAudit(): void {
    this.turnStateAudit = true;
  }

  observeTurnState(
    scope: { projectId: string; worktreeId: string; chatId: string },
    state: Pick<PersistedChatTurnState, 'current' | 'lastEnded'>,
  ): void {
    const key = `chat:${scope.projectId}/${scope.worktreeId}/${scope.chatId}`;
    const { current, lastEnded } = state;
    const pending = (this.pendingAutonomousTurns.get(key) ?? [])
      .filter((turn) =>
        [current, lastEnded].every(
          (record) =>
            record?.id !== turn.id ||
            (record.origin === 'autonomous' && record.outcome !== 'cancelled'),
        ),
      )
      .map((turn) => ({
        ...turn,
        ended: turn.ended || turn.id !== current?.id,
      }));
    if (
      current?.origin === 'autonomous' &&
      current.id !== this.openedAutonomousTurnIds.get(key) &&
      !pending.some((turn) => turn.id === current.id)
    ) {
      const userMessageId = current.userMessageId ?? current.inputIds?.[0];
      pending.push({
        id: current.id,
        startedAtMs: current.startedAtMs,
        ...(userMessageId ? { userMessageId } : {}),
        ended: false,
      });
    }
    if (pending.length > 0)
      this.pendingAutonomousTurns.set(key, pending.slice(-4));
    else this.pendingAutonomousTurns.delete(key);
  }

  completeChatTurn(
    projectId: string,
    worktreeId: string,
    chatId: string,
    status: AgentAuditStatus,
    error?: string,
    options?: ChatTurnAuditOwner & { setupFailure?: boolean },
  ): void {
    const key = `chat:${projectId}/${worktreeId}/${chatId}`;
    if (!this.matchesChatTurn(key, options)) return;
    this.finalizeOpenEntry(key, status, error, options);
  }

  pauseChatTurn(projectId: string, worktreeId: string, chatId: string): void {
    const openEntry = this.openEntries.get(
      `chat:${projectId}/${worktreeId}/${chatId}`,
    );
    if (!openEntry || openEntry.currentPauseStartedAtMs !== undefined) {
      return;
    }
    openEntry.currentPauseStartedAtMs = Date.now();
  }

  resumeChatTurn(projectId: string, worktreeId: string, chatId: string): void {
    const openEntry = this.openEntries.get(
      `chat:${projectId}/${worktreeId}/${chatId}`,
    );
    if (!openEntry || openEntry.currentPauseStartedAtMs === undefined) {
      return;
    }
    openEntry.pausedDurationMs += Math.max(
      0,
      Date.now() - openEntry.currentPauseStartedAtMs,
    );
    openEntry.currentPauseStartedAtMs = undefined;
  }

  recordCanonicalTurnDuration(
    projectId: string,
    worktreeId: string,
    chatId: string,
    turn: CanonicalChatTurnDuration,
  ): void {
    const key = `chat:${projectId}/${worktreeId}/${chatId}`;
    const openEntry = this.openEntries.get(key);
    if (
      !openEntry ||
      !CANONICAL_DURATION_EVENT_TYPES.has(openEntry.entry.eventType) ||
      !Number.isFinite(turn.durationMs) ||
      turn.durationMs < 0 ||
      !Number.isFinite(turn.pausedMs) ||
      turn.pausedMs < 0
    ) {
      return;
    }
    const sameMessage =
      turn.userMessageId !== undefined &&
      openEntry.entry.userMessageId === turn.userMessageId;
    const sameAutonomousTurn =
      openEntry.entry.autonomous === true &&
      this.openedAutonomousTurnIds.get(key) === turn.turnId;
    if (!sameMessage && !sameAutonomousTurn) return;
    openEntry.canonicalDurations ??= new Map();
    openEntry.canonicalDurations.set(turn.turnId, {
      durationMs: turn.durationMs,
      pausedMs: turn.pausedMs,
    });
  }

  noteInterfaceToolCallDelivered(
    projectId: string,
    worktreeId: string,
    chatId: string,
    callId: string,
  ): void {
    const openEntry = this.openEntries.get(
      `chat:${projectId}/${worktreeId}/${chatId}`,
    );
    if (!openEntry) return;
    const bound = this.interfaceToolCallEntryIds;
    if (bound.size >= INTERFACE_TOOL_CALL_BINDINGS) {
      const oldest = bound.keys().next();
      if (!oldest.done) bound.delete(oldest.value);
    }
    bound.set(callId, openEntry.entry.id);
  }

  recordInterfaceToolCall(
    projectId: string,
    worktreeId: string,
    chatId: string,
    call: AgentAuditInterfaceToolCall,
  ): void {
    const entryId = this.interfaceToolCallEntryIds.get(call.callId);
    this.interfaceToolCallEntryIds.delete(call.callId);
    const openEntry = this.openEntries.get(
      `chat:${projectId}/${worktreeId}/${chatId}`,
    );
    if (!openEntry || openEntry.entry.id !== entryId) return;
    const calls = (openEntry.entry.interfaceToolCalls ??= []);
    if (calls.length < INTERFACE_TOOL_CALLS_PER_ENTRY) calls.push({ ...call });
  }

  seedTranscript(key: string, options: TranscriptSeedOptions): void {
    const transcriptState = this.transcriptStates.get(key);
    if (!transcriptState) {
      return;
    }

    this.enqueueTranscriptRecord(
      transcriptState,
      buildSyntheticPromptRecord(options),
    );

    for (const prompt of options.injectedPrompts ?? []) {
      const alreadyTracked = transcriptState.injectedPrompts.some(
        (existingPrompt) =>
          existingPrompt.kind === prompt.kind &&
          existingPrompt.provider === prompt.provider &&
          existingPrompt.applicationCondition === prompt.applicationCondition &&
          existingPrompt.text === prompt.text,
      );
      if (!alreadyTracked) {
        transcriptState.injectedPrompts.push(prompt);
        this.enqueueTranscriptRecord(
          transcriptState,
          buildInjectedPromptRecord(prompt),
        );
      }
    }
  }

  recordInjectedPromptForOpenChatTurn(
    projectId: string,
    worktreeId: string,
    chatId: string,
    prompt: AgentTranscriptInjectedPrompt,
  ): void {
    const key = `chat:${projectId}/${worktreeId}/${chatId}`;
    let transcriptState = this.transcriptStates.get(key);
    if (!transcriptState) {
      this.reviveChatTurn(key, projectId, worktreeId, chatId);
      transcriptState = this.transcriptStates.get(key);
    }
    if (!transcriptState) {
      return;
    }
    const alreadyTracked = transcriptState.injectedPrompts.some(
      (existingPrompt) =>
        existingPrompt.kind === prompt.kind &&
        existingPrompt.provider === prompt.provider &&
        existingPrompt.applicationCondition === prompt.applicationCondition &&
        existingPrompt.text === prompt.text &&
        injectedPromptResourcesKey(existingPrompt) ===
          injectedPromptResourcesKey(prompt),
    );
    if (alreadyTracked) {
      return;
    }
    transcriptState.injectedPrompts.push(prompt);
    this.enqueueTranscriptRecord(
      transcriptState,
      buildInjectedPromptRecord(prompt),
    );
  }

  appendTranscriptRecord(key: string, payload: unknown): void {
    const transcriptState = this.transcriptStates.get(key);
    if (transcriptState) {
      for (const record of maskedTranscriptRecords(transcriptState, payload))
        this.enqueueTranscriptRecord(transcriptState, record);
    }

    const openEntry = this.openEntries.get(key);
    if (
      openEntry &&
      isRecord(payload) &&
      (openEntry.entry.provider === 'codex' ||
        (readString(payload, 'type') !== 'error' && isCodexEventShape(payload)))
    ) {
      this.observeCodexEvent(key, payload);
    }
  }

  appendFinalizedChatTranscriptRecord(
    projectId: string,
    worktreeId: string,
    chatId: string,
    payload: unknown,
  ): Promise<void> {
    const trackedAppend = this.appendFinalizedChatTranscriptRecordInternal(
      projectId,
      worktreeId,
      chatId,
      payload,
    ).finally(() => {
      this.pendingFinalizedTranscriptAppends.delete(trackedAppend);
    });
    this.pendingFinalizedTranscriptAppends.add(trackedAppend);
    return trackedAppend;
  }

  private async appendFinalizedChatTranscriptRecordInternal(
    projectId: string,
    worktreeId: string,
    chatId: string,
    payload: unknown,
  ): Promise<void> {
    const key = `chat:${projectId}/${worktreeId}/${chatId}`;
    const chatKeys = savedChatKeys(projectId, worktreeId, chatId);
    let transcriptState = this.transcriptStates.get(key);
    if (!transcriptState) {
      const finalizedEntry = this.recentEntries.find(
        (entry) =>
          startsWithSavedChatKey(entry, chatKeys) && entry.status !== 'running',
      );
      if (!finalizedEntry) {
        return;
      }

      const request = buildTranscriptRequest(finalizedEntry);
      const path = auditTranscriptPath(finalizedEntry);
      const identity = workflowTranscriptIdentity(finalizedEntry);
      const cachedBudget = this.transcriptBudgets.get(path);
      const persistedBytes = cachedBudget
        ? cachedBudget.persistedBytes
        : identity
          ? await readWorkflowTranscript(identity)
              .then((text) => Buffer.byteLength(text))
              .catch(async (error: unknown): Promise<number | undefined> => {
                if (isErrnoException(error) && error.code === 'ENOENT') {
                  return stat(path).then(
                    (): undefined => undefined,
                    (missing: unknown): number | undefined =>
                      isErrnoException(missing) && missing.code === 'ENOENT'
                        ? 0
                        : undefined,
                  );
                }
                return undefined;
              })
          : await stat(path)
              .then((stats) => stats.size)
              .catch(() => 0);

      if (persistedBytes === undefined) return;
      transcriptState = this.transcriptStates.get(key);
      if (!transcriptState) {
        const budget = this.transcriptBudgets.get(path) ?? {
          persistedBytes,
          queuedBytes: 0,
          delegationBytes: 0,
          truncated: false,
          projectId,
          worktreeId,
        };
        this.transcriptBudgets.set(path, budget);
        const restoredState: TranscriptSidecarState = {
          key,
          request,
          path,
          workflowIdentity: workflowTranscriptIdentity(finalizedEntry),
          providerHint: finalizedEntry.provider,
          queuedLines: [],
          queuedBytes: 0,
          budget,
          firstAppendSucceeded:
            !identity && finalizedEntry.hasTranscript === true,
          closed: true,
          injectedPrompts: [],
          finalizedEntry: { ...finalizedEntry },
        };
        this.transcriptStates.set(key, restoredState);
        this.retiringTranscriptStates.add(restoredState);
        transcriptState = restoredState;
      }
    }

    this.enqueueTranscriptRecord(transcriptState, payload);
  }

  private openAutonomousTurnEntry(
    key: string,
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): void {
    const turn = this.pendingAutonomousTurns.get(key)?.shift();
    if (!turn) return;
    const chatKeys = savedChatKeys(projectId, worktreeId, chatId);
    const previous = this.recentEntries.find((entry) =>
      startsWithSavedChatKey(entry, chatKeys),
    );
    if (!previous) return;
    const startedAt = new Date(turn.startedAtMs).toISOString();
    const metadata = chatEntryMetadata(previous);
    const currentWorktreeLinkTarget =
      metadata.linkTarget?.kind === 'worktree-chat' ||
      metadata.linkTarget?.kind === 'pipeline-editor'
        ? { ...metadata.linkTarget, worktreeId }
        : undefined;
    const entry: AgentAuditEntry = {
      ...metadata,
      id: `${key}:${startedAt}:${turn.id}`,
      status: 'running',
      startedAt,
      worktreeId,
      ...(currentWorktreeLinkTarget
        ? { linkTarget: currentWorktreeLinkTarget }
        : {}),
      tokens: defaultTokens(),
      messageCount: 0,
      assistantMessageCount: 0,
      toolUseCount: 0,
      subAgentCount: 0,
      toolCounts: defaultToolCounts(),
      hasTranscript: false,
      autonomous: true,
      turnSource: 'continuation',
      ...(turn.userMessageId ? { userMessageId: turn.userMessageId } : {}),
    };
    const accountProxyRouted = previous.billingBasis === 'account_proxy';
    this.closedTurnAccountProxyResponses.delete(key);
    const providerSnapshot = this.captureProviderStartSnapshot(
      entry.provider,
      accountProxyRouted,
    );
    const codexSubagentUsageTracker =
      entry.provider === 'codex'
        ? this.getOrCreateCodexSubagentChatTracker(key)
        : undefined;
    codexSubagentUsageTracker?.beginEntry();
    this.openEntries.set(key, {
      entry,
      providerAccountIdentity: providerSnapshot.providerAccountIdentity,
      billingAccountKind: providerSnapshot.billingAccountKind,
      ...(accountProxyRouted ? { accountProxyRouted: true } : {}),
      turnTrigger: 'automation',
      seenCodexItems: new Set<string>(),
      seenBillableToolItemIds: new Set<string>(),
      usageObserved: false,
      pendingClaudePrCreateToolUses: new Map<string, string>(),
      seenManualPrCreateKeys: new Set<string>(),
      pausedDurationMs: 0,
      seenCompactionIds: new Set<string>(),
      ...(codexSubagentUsageTracker ? { codexSubagentUsageTracker } : {}),
    });
    this.openedAutonomousTurnIds.set(key, turn.id);
    if (entry.provider === 'claude') {
      this.claudeTaskTrackers.get(key)?.applyPending(entry);
    }
    this.initializeTranscriptState(key, entry);
    startAuditOperation(this.host, key, entry);
    this.upsertRecentEntry(entry);
  }

  private reviveChatTurn(
    key: string,
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): void {
    const chatKeys = savedChatKeys(projectId, worktreeId, chatId);
    const existingEntry = this.recentEntries.find(
      (entry) =>
        startsWithSavedChatKey(entry, chatKeys) && entry.status !== 'running',
    );
    if (
      !existingEntry ||
      !this.finalizedChatEntryIdsInProcess.has(existingEntry.id)
    ) {
      return;
    }

    const entry: AgentAuditEntry = {
      ...existingEntry,
      status: 'running',
    };
    delete entry.completedAt;
    delete entry.error;

    const billingAccountKind: ProviderBillingAccountKind =
      entry.billingBasis === 'subscription'
        ? 'subscription'
        : entry.billingBasis === 'api_key'
          ? 'api_key'
          : 'unknown';
    const codexSubagentUsageTracker =
      entry.provider === 'codex'
        ? this.getOrCreateCodexSubagentChatTracker(key)
        : undefined;
    codexSubagentUsageTracker?.beginEntry(entry.subagents ?? []);

    this.openEntries.set(key, {
      entry,
      providerAccountIdentity: null,
      billingAccountKind,
      ...(entry.billingBasis === 'account_proxy'
        ? { accountProxyRouted: true }
        : {}),
      seenCodexItems: new Set<string>(),
      seenBillableToolItemIds: new Set<string>(),
      usageObserved: false,
      pendingClaudePrCreateToolUses: new Map<string, string>(),
      seenManualPrCreateKeys: new Set<string>(),
      pausedDurationMs: 0,
      seenCompactionIds: new Set<string>(),
      ...(codexSubagentUsageTracker ? { codexSubagentUsageTracker } : {}),
    });
    for (const response of this.closedTurnAccountProxyResponses.get(key) ??
      []) {
      entry.accountProxy = addAccountProxyResponse(
        entry.accountProxy,
        response,
      );
    }
    this.closedTurnAccountProxyResponses.delete(key);

    const transcriptState = this.transcriptStates.get(key);
    if (transcriptState) {
      transcriptState.closed = false;
      transcriptState.finalizedEntry = undefined;
    } else {
      this.initializeTranscriptState(key, entry);
    }

    this.upsertRecentEntry(entry);
  }

  private initializeTranscriptState(key: string, entry: AgentAuditEntry): void {
    const previous = this.transcriptStates.get(key);
    if (previous && previous.queuedLines.length > 0) {
      previous.closed = true;
      delete previous.delegationItems;
      this.retiringTranscriptStates.add(previous);
    }
    const request = buildTranscriptRequest(entry);
    const transcriptPath = auditTranscriptPath(entry);
    const budget = this.transcriptBudgets.get(transcriptPath) ?? {
      persistedBytes: 0,
      queuedBytes: 0,
      delegationBytes: 0,
      truncated: false,
      projectId: entry.projectId,
      worktreeId: entry.worktreeId,
    };
    this.transcriptBudgets.set(transcriptPath, budget);
    const transcriptState: TranscriptSidecarState = {
      key,
      request,
      path: transcriptPath,
      workflowIdentity: workflowTranscriptIdentity(entry),
      providerHint: entry.provider,
      queuedLines: [],
      queuedBytes: 0,
      budget,
      firstAppendSucceeded: false,
      closed: false,
      injectedPrompts: [],
    };

    this.transcriptStates.set(key, transcriptState);
  }

  private enqueueTranscriptRecord(
    transcriptState: TranscriptSidecarState,
    payload: unknown,
    delegationRecord?: 'delegation-content' | 'delegation-status',
  ): boolean {
    if (transcriptState.budget.truncated) {
      this.releaseClosedTranscriptState(transcriptState);
      return false;
    }

    const line = JSON.stringify(payload);
    const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8');
    const totalBytes =
      transcriptState.budget.persistedBytes +
      transcriptState.budget.queuedBytes +
      lineBytes;
    if (
      totalBytes >
      TRANSCRIPT_MAX_BYTES - TRANSCRIPT_MARKER_RESERVATION_BYTES
    ) {
      if (!delegationRecord) {
        this.enqueueTranscriptTruncationMarker(transcriptState);
        this.scheduleFlush();
      }
      return false;
    }
    if (delegationRecord) {
      const delegationLimit =
        delegationRecord === 'delegation-status'
          ? TRANSCRIPT_DELEGATION_MAX_BYTES
          : TRANSCRIPT_DELEGATION_MAX_BYTES -
            TRANSCRIPT_DELEGATION_STATUS_RESERVATION_BYTES;
      if (
        transcriptState.budget.delegationBytes + lineBytes >
        delegationLimit
      ) {
        return false;
      }
    }

    transcriptState.queuedLines.push(line);
    transcriptState.queuedBytes += lineBytes;
    transcriptState.budget.queuedBytes += lineBytes;
    if (delegationRecord) {
      transcriptState.budget.delegationBytes += lineBytes;
    }
    this.scheduleFlush(lineBytes);
    return true;
  }

  private releaseClosedTranscriptState(
    transcriptState: TranscriptSidecarState,
  ): void {
    if (!transcriptState.closed) return;
    delete transcriptState.delegationItems;
    if (transcriptState.queuedLines.length > 0) return;
    this.retiringTranscriptStates.delete(transcriptState);
    if (this.transcriptStates.get(transcriptState.key) === transcriptState) {
      this.transcriptStates.delete(transcriptState.key);
    }
  }

  private enqueueTranscriptTruncationMarker(
    transcriptState: TranscriptSidecarState,
  ): void {
    if (transcriptState.budget.truncated) {
      return;
    }

    transcriptState.budget.truncated = true;
    const markerLine = JSON.stringify(buildTranscriptTruncationMarker());
    const markerBytes = Buffer.byteLength(`${markerLine}\n`, 'utf8');
    if (
      transcriptState.budget.persistedBytes +
        transcriptState.budget.queuedBytes +
        markerBytes >
      TRANSCRIPT_MAX_BYTES
    ) {
      return;
    }

    transcriptState.queuedLines.push(markerLine);
    transcriptState.queuedBytes += markerBytes;
    transcriptState.budget.queuedBytes += markerBytes;
  }

  private markTranscriptAvailable(
    transcriptState: TranscriptSidecarState,
  ): void {
    const recoveredWorkflowAvailability =
      transcriptState.workflowIdentity !== undefined &&
      this.workflowTranscriptAvailability.get(transcriptState.path) !== true;
    if (transcriptState.workflowIdentity)
      this.rememberWorkflowTranscriptAvailability(transcriptState.path, true);
    if (
      transcriptState.firstAppendSucceeded &&
      !recoveredWorkflowAvailability
    ) {
      return;
    }

    transcriptState.firstAppendSucceeded = true;
    const openEntry = this.openEntries.get(transcriptState.key);
    if (openEntry && !transcriptState.closed) {
      if (transcriptState.workflowIdentity || !openEntry.entry.hasTranscript)
        this.enqueueTranscriptIndexRecord(openEntry.entry, transcriptState);
      if (!openEntry.entry.hasTranscript) {
        openEntry.entry.hasTranscript = true;
        this.upsertRecentEntry(openEntry.entry);
      } else if (transcriptState.workflowIdentity) {
        this.upsertRecentEntry(openEntry.entry);
      }
      return;
    }

    if (!transcriptState.finalizedEntry) {
      return;
    }

    if (
      transcriptState.workflowIdentity &&
      transcriptState.finalizedEntry.hasTranscript
    )
      this.enqueueTranscriptIndexRecord(
        transcriptState.finalizedEntry,
        transcriptState,
      );
    if (!transcriptState.finalizedEntry.hasTranscript) {
      const latestEntry = this.recentEntries.find(
        (entry) => entry.id === transcriptState.finalizedEntry?.id,
      );
      if (latestEntry) transcriptState.finalizedEntry = { ...latestEntry };
      transcriptState.finalizedEntry.hasTranscript = true;
      this.enqueueTranscriptIndexRecord(
        transcriptState.finalizedEntry,
        transcriptState,
      );
      this.enqueueAuditEntry(transcriptState.finalizedEntry);
      this.upsertRecentEntry(transcriptState.finalizedEntry);
    } else if (transcriptState.workflowIdentity) {
      const finalized = transcriptState.finalizedEntry;
      const latest = this.recentEntries.find(
        (entry) =>
          entry.id === finalized.id &&
          entry.startedAt === finalized.startedAt &&
          entry.eventType === finalized.eventType,
      );
      if (latest) transcriptState.finalizedEntry = { ...latest };
      this.upsertRecentEntry(transcriptState.finalizedEntry);
    }
  }

  private enqueueTranscriptIndexRecord(
    entry: AgentAuditEntry,
    transcriptState: TranscriptSidecarState,
  ): void {
    if (
      entry.eventType === 'standalone_chat' ||
      entry.eventType === 'app_advisor' ||
      !entry.projectId ||
      !entry.worktreeId
    ) {
      return;
    }

    const record: TranscriptIndexRecord = {
      version: 1,
      projectId: entry.projectId,
      worktreeId: entry.worktreeId,
      entryId: entry.id,
      eventType: entry.eventType,
      startedAt: entry.startedAt,
      transcriptPath: transcriptState.path,
    };
    this.pendingTranscriptIndexRecords.push(record);
    this.scheduleFlush(estimatePendingRecordBytes(record));
  }

  startObservedTask(key: string, entry: AgentAuditEntry): void {
    if (this.openEntries.has(key)) {
      this.finalizeOpenEntry(key, 'interrupted', 'Superseded by a new task');
    }
    const providerSnapshot = this.captureProviderStartSnapshot(entry.provider);
    const rootPipelineExecutionId = entry.pipelineExecutionId
      ? this.rootPipelineExecutionIdFor(entry.pipelineExecutionId)
      : undefined;
    const observedEntry: AgentAuditEntry = {
      ...entry,
      ...observedModelIdentity(entry),
      ...(entry.modelGatewayRouted === true || usedOrganizationGateway(entry)
        ? { modelGatewayRouted: true }
        : {}),
      modelSource:
        entry.modelSource ??
        (entry.model ? getModelSource(entry.model) : undefined),
      executionHarness:
        entry.executionHarness ??
        (entry.model
          ? getExecutionHarnessForModel(entry.model)
          : entry.provider === 'codex'
            ? 'codex'
            : 'claude'),
      billingBasis: billingBasisAtEntryStart(
        entry.provider,
        providerSnapshot.billingAccountKind,
        entry.aiCreditsRouted === true,
        entry.modelGatewayRouted === true || usedOrganizationGateway(entry),
      ),
      ...(!entry.rootPipelineExecutionId && rootPipelineExecutionId
        ? { rootPipelineExecutionId }
        : {}),
    };

    if (key.startsWith('pipeline:')) {
      this.finalizedPipelineStepKeys.delete(key);
    }

    const codexSubagentUsageTracker =
      observedEntry.provider === 'codex' &&
      observedEntry.eventType === 'pipeline_agent_turn' &&
      this.codexPipelineSubagentTrackerKeys.size <
        MAX_CODEX_PIPELINE_SUBAGENT_TRACKERS
        ? new CodexSubagentUsageTracker({
            historyLimit: MAX_CODEX_SUBAGENTS_PER_ENTRY,
          })
        : undefined;
    codexSubagentUsageTracker?.beginEntry(observedEntry.subagents ?? []);
    if (codexSubagentUsageTracker) {
      this.codexPipelineSubagentTrackerKeys.add(key);
    }

    this.openEntries.set(key, {
      entry: observedEntry,
      providerAccountIdentity: providerSnapshot.providerAccountIdentity,
      billingAccountKind: providerSnapshot.billingAccountKind,
      seenCodexItems: new Set<string>(),
      seenBillableToolItemIds: new Set<string>(),
      usageObserved: false,
      pendingClaudePrCreateToolUses: new Map<string, string>(),
      seenManualPrCreateKeys: new Set<string>(),
      pausedDurationMs: 0,
      seenCompactionIds: new Set<string>(),
      ...(codexSubagentUsageTracker ? { codexSubagentUsageTracker } : {}),
    });
    this.observedTaskEntryIdsByKey.set(key, observedEntry.id);
    if (
      observedEntry.pipelineExecutionId &&
      (observedEntry.eventType === 'pipeline_agent_turn' ||
        observedEntry.eventType === 'pipeline_advisor')
    ) {
      this.retainedPipelineEntriesByKey.set(key, observedEntry);
      while (
        this.retainedPipelineEntriesByKey.size > MAX_RETAINED_PIPELINE_ENTRIES
      ) {
        const oldestKey = this.retainedPipelineEntriesByKey.keys().next().value;
        if (oldestKey === undefined) break;
        this.retainedPipelineEntriesByKey.delete(oldestKey);
      }
    }
    if (observedEntry.provider === 'claude') {
      this.claudeTaskTrackers.get(key)?.applyPending(observedEntry);
    }
    this.initializeTranscriptState(key, observedEntry);
    startAuditOperation(this.host, key, observedEntry);
    this.upsertRecentEntry(observedEntry);
  }

  setChatTurnServedModel(sessionKey: string, model: string): void {
    const openEntry = this.openEntries.get(`chat:${sessionKey}`);
    if (!openEntry || openEntry.entry.model === model) {
      return;
    }
    const nextEntry: AgentAuditEntry = { ...openEntry.entry, model };
    Object.assign(nextEntry, observedModelIdentity(nextEntry));
    if (usedOrganizationGateway(nextEntry)) {
      nextEntry.modelGatewayRouted = true;
    } else {
      delete nextEntry.modelGatewayRouted;
    }
    openEntry.entry = nextEntry;
    this.upsertRecentEntry(openEntry.entry);
    this.enqueueAuditEntry(openEntry.entry);
  }

  setChatTurnAccountProxyRouted(sessionKey: string, routed: boolean): void {
    const openEntry = this.openEntries.get(`chat:${sessionKey}`);
    if (!openEntry || (openEntry.accountProxyRouted === true) === routed) {
      return;
    }
    this.applyAccountProxyRoute(openEntry, routed);
  }

  private observeAccountProxyResponse(response: AccountProxyResponse): void {
    if (response.daemonTurn) {
      this.daemonRunProxyUsage.hold(response, Date.now());
      return;
    }
    const key = `chat:${response.sessionId}`;
    const openEntry = this.openEntries.get(key);
    if (!openEntry) {
      this.holdClosedTurnAccountProxyResponse(key, response);
      return;
    }
    openEntry.entry.accountProxy = addAccountProxyResponse(
      openEntry.entry.accountProxy,
      response,
    );
  }

  private holdClosedTurnAccountProxyResponse(
    key: string,
    response: AccountProxyResponse,
  ): void {
    const held = this.closedTurnAccountProxyResponses.get(key) ?? [];
    this.closedTurnAccountProxyResponses.delete(key);
    if (held.length < MAX_HELD_ACCOUNT_PROXY_RESPONSES) held.push(response);
    this.closedTurnAccountProxyResponses.set(key, held);
    while (
      this.closedTurnAccountProxyResponses.size > MAX_HELD_ACCOUNT_PROXY_CHATS
    ) {
      const oldest = this.closedTurnAccountProxyResponses.keys().next().value;
      if (oldest === undefined) break;
      this.closedTurnAccountProxyResponses.delete(oldest);
    }
  }

  markObservedTaskAccountProxyRouted(key: string): void {
    const openEntry = this.openEntries.get(key);
    if (!openEntry) return;
    this.applyAccountProxyRoute(openEntry, true);
  }

  private applyAccountProxyRoute(
    openEntry: OpenAuditEntry,
    routed: boolean,
  ): void {
    const providerSnapshot = this.captureProviderStartSnapshot(
      openEntry.entry.provider,
      routed,
    );
    openEntry.accountProxyRouted = routed;
    openEntry.providerAccountIdentity =
      providerSnapshot.providerAccountIdentity;
    openEntry.billingAccountKind = providerSnapshot.billingAccountKind;
    openEntry.entry.billingBasis = billingBasisAtEntryStart(
      openEntry.entry.provider,
      providerSnapshot.billingAccountKind,
      openEntry.entry.aiCreditsRouted === true,
      openEntry.entry.modelGatewayRouted === true ||
        usedOrganizationGateway(openEntry.entry),
      routed,
    );
  }

  updateObservedTask(
    key: string,
    patch: Partial<
      Pick<
        AgentAuditEntry,
        | 'sdkSessionId'
        | 'model'
        | 'agentId'
        | 'provider'
        | 'modelSource'
        | 'executionHarness'
        | 'chatMode'
        | 'serviceTier'
        | 'aiCreditsRouted'
        | 'modelGatewayRouted'
        | 'attempt'
        | 'rootPipelineExecutionId'
      >
    >,
  ): void {
    const openEntry = this.openEntries.get(key);
    if (!openEntry) {
      const chatKeys = savedChatKeysOfKey(key);
      const auditEntryId =
        this.observedTaskEntryIdsByKey.get(key) ??
        this.recentEntries.find((entry) =>
          startsWithSavedChatKey(entry, chatKeys),
        )?.id;
      const recentEntry = auditEntryId
        ? this.recentEntries.find((entry) => entry.id === auditEntryId)
        : undefined;
      const retainedEntry = this.retainedPipelineEntriesByKey.get(key);
      const previousEntry = recentEntry ?? retainedEntry;
      if (!previousEntry) return;
      const nextEntry: AgentAuditEntry = { ...previousEntry, ...patch };
      Object.assign(nextEntry, observedModelIdentity(nextEntry));
      this.enqueueAuditEntry(nextEntry);
      this.upsertRecentEntry(nextEntry);
      if (retainedEntry) {
        this.retainedPipelineEntriesByKey.set(key, nextEntry);
      }
      return;
    }
    if (
      patch.provider !== undefined &&
      patch.provider !== openEntry.entry.provider
    ) {
      const providerSnapshot = this.captureProviderStartSnapshot(
        patch.provider,
        openEntry.accountProxyRouted === true,
      );
      openEntry.providerAccountIdentity =
        providerSnapshot.providerAccountIdentity;
      openEntry.billingAccountKind = providerSnapshot.billingAccountKind;
    }
    const nextEntry: AgentAuditEntry = {
      ...openEntry.entry,
      ...patch,
    };
    Object.assign(nextEntry, observedModelIdentity(nextEntry));
    if (
      patch.modelGatewayRouted === undefined &&
      (patch.model !== undefined || patch.aiCreditsRouted !== undefined)
    ) {
      if (usedOrganizationGateway(nextEntry)) {
        nextEntry.modelGatewayRouted = true;
      } else {
        delete nextEntry.modelGatewayRouted;
      }
    }
    openEntry.entry = nextEntry;
    if (this.retainedPipelineEntriesByKey.has(key)) {
      this.retainedPipelineEntriesByKey.set(key, nextEntry);
    }
    this.upsertRecentEntry(openEntry.entry);
    this.enqueueAuditEntry(openEntry.entry);
  }

  finalizeObservedTask(
    key: string,
    status: AgentAuditStatus,
    error?: string,
    usage?: {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadInputTokens?: number;
      cacheCreationInputTokens?: number;
      totalCostUsd?: number;
      messageCount?: number;
      assistantMessageCount?: number;
      reasoningOutputTokens?: number;
    },
  ): void {
    if (usage) {
      const openEntry = this.openEntries.get(key);
      if (openEntry) {
        const entry = openEntry.entry;
        const ledgerRecorded =
          entry.provider === 'claude' && entry.costDerivation !== undefined;
        if (!ledgerRecorded && typeof usage.inputTokens === 'number') {
          entry.tokens.input = usage.inputTokens;
        }
        if (!ledgerRecorded && typeof usage.outputTokens === 'number') {
          entry.tokens.output = usage.outputTokens;
        }
        if (!ledgerRecorded && typeof usage.cacheReadInputTokens === 'number') {
          entry.tokens.cacheReadInputTokens = usage.cacheReadInputTokens;
        }
        if (
          !ledgerRecorded &&
          typeof usage.cacheCreationInputTokens === 'number'
        ) {
          entry.tokens.cacheCreationInputTokens =
            usage.cacheCreationInputTokens;
        }
        if (
          !ledgerRecorded &&
          typeof usage.reasoningOutputTokens === 'number'
        ) {
          entry.tokens.reasoningOutputTokens = usage.reasoningOutputTokens;
        }
        if (
          typeof usage.inputTokens === 'number' ||
          typeof usage.outputTokens === 'number' ||
          typeof usage.cacheReadInputTokens === 'number' ||
          typeof usage.cacheCreationInputTokens === 'number' ||
          typeof usage.reasoningOutputTokens === 'number'
        ) {
          openEntry.usageObserved = true;
        }
        if (!ledgerRecorded && typeof usage.totalCostUsd === 'number') {
          entry.totalCostUsd = usage.totalCostUsd;
        }
        if (typeof usage.messageCount === 'number') {
          entry.messageCount = usage.messageCount;
        }
        if (typeof usage.assistantMessageCount === 'number') {
          entry.assistantMessageCount = usage.assistantMessageCount;
        }
      }
    }
    this.finalizeOpenEntry(key, status, error);
  }

  interruptMatchingEntries(prefix: string): void {
    for (const key of Array.from(this.openEntries.keys())) {
      if (key.startsWith(prefix)) {
        this.finalizeOpenEntry(key, 'interrupted', 'Session interrupted');
      }
    }
  }

  async purgeWorktreeData(
    projectId: string,
    worktreeId: string,
  ): Promise<void> {
    this.worktreePurgedAt.set(`${projectId}/${worktreeId}`, Date.now());
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    await this.enqueuePersistenceTask(async (): Promise<void> => {
      await this.runFlush();

      const ownsRecord = savedWorktreeRecordMatcher(projectId, worktreeId);
      const chatKeyPrefixes = worktreeSavedReferences(
        projectId,
        worktreeId,
      ).map((savedWorktreeId) => `chat:${projectId}/${savedWorktreeId}/`);
      const ownsChatKey = (key: string): boolean =>
        chatKeyPrefixes.some((prefix) => key.startsWith(prefix));
      const transcriptPaths = new Set<string>();
      if (this.plansAwaitingCountedIds) {
        this.plansAwaitingCountedIds = this.plansAwaitingCountedIds.filter(
          ({ event }) =>
            !ownsRecord({
              projectId: event.workspaceId,
              worktreeId: event.worktreeId,
            }),
        );
      }
      for (const key of Array.from(this.claudeTaskTrackers.keys())) {
        if (ownsChatKey(key)) this.claudeTaskTrackers.delete(key);
      }
      for (const state of Array.from(this.retiringTranscriptStates)) {
        if (ownsChatKey(state.key)) this.retiringTranscriptStates.delete(state);
      }

      for (const [key, openEntry] of Array.from(this.openEntries.entries())) {
        if (!ownsRecord(openEntry.entry)) {
          continue;
        }

        transcriptPaths.add(auditTranscriptPath(openEntry.entry));
        if (workflowTranscriptIdentity(openEntry.entry)) {
          transcriptPaths.add(
            getAgentObservabilityTranscriptFilePath(
              buildTranscriptRequest(openEntry.entry),
            ),
          );
        }
        this.openEntries.delete(key);
        this.pipelineOutputBuffers.delete(key);
        this.transcriptStates.delete(key);
        if (key.startsWith('pipeline:')) {
          this.finalizedPipelineStepKeys.delete(key);
          this.codexPipelineSubagentTrackerKeys.delete(key);
        }
      }

      for (const key of Array.from(this.codexSubagentUsageByChat.keys())) {
        if (ownsChatKey(key)) {
          this.codexSubagentUsageByChat.delete(key);
        }
      }

      for (const [key, transcriptState] of Array.from(
        this.transcriptStates.entries(),
      )) {
        if (!ownsChatKey(key) && !ownsRecord(transcriptState.budget)) continue;
        transcriptPaths.add(transcriptState.path);
        if (transcriptState.workflowIdentity) {
          transcriptPaths.add(
            getAgentObservabilityTranscriptFilePath(transcriptState.request),
          );
        }
        this.transcriptStates.delete(key);
        this.pipelineOutputBuffers.delete(key);
        if (key.startsWith('pipeline:')) {
          this.finalizedPipelineStepKeys.delete(key);
        }
      }
      for (const [path, budget] of Array.from(
        this.transcriptBudgets.entries(),
      )) {
        if (!ownsRecord(budget)) continue;
        transcriptPaths.add(path);
        this.transcriptBudgets.delete(path);
      }

      this.pendingPersistedEntries = this.pendingPersistedEntries.filter(
        (entry) => !ownsRecord(entry),
      );
      this.removePendingSessionDiagnostics(ownsRecord);
      this.recentEntries = this.recentEntries.filter(
        (entry) => !ownsRecord(entry),
      );
      await Promise.all(
        Array.from(transcriptPaths, async (path): Promise<void> => {
          if (path.endsWith('.cwfenc')) {
            await removeWorkflowTranscript(path).catch(() => {});
            this.workflowTranscriptAvailability.delete(path);
            return;
          }
          forgetWorkflowTranscript(path);
          this.workflowTranscriptAvailability.delete(path);
          return rm(path, { force: true }).catch(() => {});
        }),
      );
      await purgePersistedWorktreeObservabilityData(projectId, worktreeId);
      await this.runFlush();
      this.finishWorktreePurge(projectId, worktreeId);
    });

    this.emitSnapshot();
  }

  async purgePersistedWorktreeData(
    projectId: string,
    worktreeId: string,
  ): Promise<void> {
    this.worktreePurgedAt.set(`${projectId}/${worktreeId}`, Date.now());
    if (projectId === PIPELINE_EDITOR_PROJECT_ID)
      for (const path of this.workflowTranscriptAvailability.keys())
        if (basename(dirname(path)) === worktreeId)
          this.workflowTranscriptAvailability.delete(path);
    const ownsRecord = savedWorktreeRecordMatcher(projectId, worktreeId);
    try {
      await this.enqueuePersistenceTask(async (): Promise<void> => {
        this.removePendingSessionDiagnostics(ownsRecord);
        await purgePersistedWorktreeObservabilityData(projectId, worktreeId);
      });
    } finally {
      this.finishWorktreePurge(projectId, worktreeId);
    }
  }

  async purgeLateWorktreeSessionDiagnostics(
    projectId: string,
    worktreeId: string,
    waitOperationId: string,
    records: number,
  ): Promise<void> {
    await this.enqueuePersistenceTask(async (): Promise<void> => {
      const unwritten = this.diagnosticsOutbox.count(
        ({ stream, record }) =>
          stream === 'session' && record.waitOperationId === waitOperationId,
      );
      const ownsRecord = savedWorktreeRecordMatcher(projectId, worktreeId);
      this.removePendingSessionDiagnostics(ownsRecord);
      if (unwritten < records)
        await purgePersistedWorktreeSessionDiagnostics(projectId, worktreeId);
    });
  }

  syncPipelineExecutionState(state: PipelineExecutionStateSyncInput): void {
    const lineage: PipelineExecutionLineage = {
      id: state.id,
      ...(state.parent_execution_id === undefined
        ? {}
        : { parent_execution_id: state.parent_execution_id }),
    };
    this.pipelineExecutionLineage.set(state.id, lineage);
    this.refreshPipelineRootIds();

    for (const [jobId, job] of Object.entries(state.jobs)) {
      for (const historicalAttempt of job.retry_history ?? []) {
        for (const iteration of historicalAttempt.iteration_history ?? []) {
          for (const [stepId, stepValue] of Object.entries(iteration.steps)) {
            this.syncPipelineStep({
              executionId: state.id,
              pipelineId: state.pipeline_id,
              pipelineName: state.pipeline_snapshot.name,
              projectId: state.project_id,
              worktreeId: state.worktree_id,
              jobId,
              stepId,
              attempt: historicalAttempt.attempt,
              iteration: iteration.iteration,
              step: stepValue,
              modelConfig: mergeAgentModelConfig(
                state.model_config,
                stepValue.agent_model_config ?? {},
              ),
            });
          }
        }
        for (const [stepId, stepValue] of Object.entries(
          historicalAttempt.steps,
        )) {
          this.syncPipelineStep({
            executionId: state.id,
            pipelineId: state.pipeline_id,
            pipelineName: state.pipeline_snapshot.name,
            projectId: state.project_id,
            worktreeId: state.worktree_id,
            jobId,
            stepId,
            attempt: historicalAttempt.attempt,
            iteration: finalIterationForAttempt(
              historicalAttempt.iteration_history,
            ),
            step: stepValue,
            modelConfig: mergeAgentModelConfig(
              state.model_config,
              stepValue.agent_model_config ?? {},
            ),
          });
        }
      }

      const currentAttempt = job.retry_count ?? 0;
      for (const iteration of job.iteration_history ?? []) {
        for (const [stepId, stepValue] of Object.entries(iteration.steps)) {
          this.syncPipelineStep({
            executionId: state.id,
            pipelineId: state.pipeline_id,
            pipelineName: state.pipeline_snapshot.name,
            projectId: state.project_id,
            worktreeId: state.worktree_id,
            jobId,
            stepId,
            attempt: currentAttempt,
            iteration: iteration.iteration,
            step: stepValue,
            modelConfig: mergeAgentModelConfig(
              state.model_config,
              stepValue.agent_model_config ?? {},
            ),
          });
        }
      }
      if (job.status !== 'restarting') {
        for (const [stepId, stepValue] of Object.entries(job.steps)) {
          this.syncPipelineStep({
            executionId: state.id,
            pipelineId: state.pipeline_id,
            pipelineName: state.pipeline_snapshot.name,
            projectId: state.project_id,
            worktreeId: state.worktree_id,
            jobId,
            stepId,
            attempt: currentAttempt,
            iteration: job.iteration_count,
            step: stepValue,
            modelConfig: mergeAgentModelConfig(
              state.model_config,
              stepValue.agent_model_config ?? {},
            ),
          });
        }
      }
    }
  }

  private rootPipelineExecutionIdFor(executionId: string): string | undefined {
    const state = this.pipelineExecutionLineage.get(executionId);
    if (!state || state.parent_execution_id === undefined) return undefined;
    const parentChain: PipelineExecutionLineage[] = [];
    const visited = new Set([state.id]);
    let parentExecutionId: string | undefined = state.parent_execution_id;
    while (parentExecutionId !== undefined) {
      if (visited.has(parentExecutionId)) return undefined;
      visited.add(parentExecutionId);
      const parent = this.pipelineExecutionLineage.get(parentExecutionId);
      if (!parent) return undefined;
      parentChain.push(parent);
      parentExecutionId = parent.parent_execution_id;
    }
    return getNestedRootPipelineExecutionId(state, parentChain);
  }

  private refreshPipelineRootIds(): void {
    const openEntryIds = new Set<string>();
    for (const [key, openEntry] of Array.from(this.openEntries.entries())) {
      const entry = openEntry.entry;
      if (
        (entry.eventType !== 'pipeline_agent_turn' &&
          entry.eventType !== 'pipeline_advisor') ||
        !entry.pipelineExecutionId
      ) {
        continue;
      }
      openEntryIds.add(entry.id);
      const rootPipelineExecutionId = this.rootPipelineExecutionIdFor(
        entry.pipelineExecutionId,
      );
      if (
        rootPipelineExecutionId &&
        rootPipelineExecutionId !== entry.rootPipelineExecutionId
      ) {
        entry.rootPipelineExecutionId = rootPipelineExecutionId;
        if (this.retainedPipelineEntriesByKey.has(key)) {
          this.retainedPipelineEntriesByKey.set(key, entry);
        }
        this.upsertRecentEntry(entry);
      }
    }

    for (const entry of this.recentEntries) {
      if (
        openEntryIds.has(entry.id) ||
        (entry.eventType !== 'pipeline_agent_turn' &&
          entry.eventType !== 'pipeline_advisor') ||
        !entry.pipelineExecutionId
      ) {
        continue;
      }
      const rootPipelineExecutionId = this.rootPipelineExecutionIdFor(
        entry.pipelineExecutionId,
      );
      if (
        !rootPipelineExecutionId ||
        rootPipelineExecutionId === entry.rootPipelineExecutionId
      ) {
        continue;
      }
      const updatedEntry = { ...entry, rootPipelineExecutionId };
      this.enqueueAuditEntry(updatedEntry);
      this.upsertRecentEntry(updatedEntry);
      for (const [key, retainedEntry] of Array.from(
        this.retainedPipelineEntriesByKey.entries(),
      )) {
        if (retainedEntry.id === updatedEntry.id) {
          this.retainedPipelineEntriesByKey.set(key, updatedEntry);
        }
      }
    }

    const recentEntryIds = new Set(this.recentEntries.map((entry) => entry.id));
    for (const [key, entry] of Array.from(
      this.retainedPipelineEntriesByKey.entries(),
    )) {
      if (
        openEntryIds.has(entry.id) ||
        recentEntryIds.has(entry.id) ||
        (entry.eventType !== 'pipeline_agent_turn' &&
          entry.eventType !== 'pipeline_advisor') ||
        !entry.pipelineExecutionId
      ) {
        continue;
      }
      const rootPipelineExecutionId = this.rootPipelineExecutionIdFor(
        entry.pipelineExecutionId,
      );
      if (
        !rootPipelineExecutionId ||
        rootPipelineExecutionId === entry.rootPipelineExecutionId
      ) {
        continue;
      }
      const updatedEntry = { ...entry, rootPipelineExecutionId };
      this.retainedPipelineEntriesByKey.set(key, updatedEntry);
      this.enqueueAuditEntry(updatedEntry);
      this.upsertRecentEntry(updatedEntry);
    }
  }

  getPipelineOutputDiagnostics(): {
    droppedOutputChunks: number;
    droppedOutputBytes: number;
  } {
    return {
      droppedOutputChunks: this.droppedPipelineOutputChunks,
      droppedOutputBytes: this.droppedPipelineOutputBytes,
    };
  }

  observePipelineOutput(event: {
    executionId: string;
    jobId: string;
    stepId: string;
    attempt: number;
    iteration?: number;
    recovery?: number;
    data: string;
  }): void {
    const key = buildPipelineStepObservabilityKey(event);
    const openEntry = this.openEntries.get(key);
    if (!openEntry) {
      if (
        pipelineStepRecovery(event.recovery) >= 1 &&
        !this.finalizedPipelineStepKeys.has(key) &&
        this.holdRecoveryOutput(key, event.data)
      ) {
        return;
      }
      this.droppedPipelineOutputChunks += 1;
      this.droppedPipelineOutputBytes += Buffer.byteLength(event.data, 'utf8');
      this.pipelineOutputBuffers.delete(key);
      return;
    }
    this.parsePipelineOutput(key, openEntry, event.data);
  }

  private holdRecoveryOutput(key: string, data: string): boolean {
    const bytes = Buffer.byteLength(data, 'utf8');
    const held = this.heldRecoveryOutputs.get(key);
    if (held) {
      if (held.bytes + bytes > MAX_HELD_RECOVERY_OUTPUT_BYTES) return false;
      held.chunks.push(data);
      held.bytes += bytes;
      return true;
    }
    if (bytes > MAX_HELD_RECOVERY_OUTPUT_BYTES) return false;
    if (this.heldRecoveryOutputs.size >= MAX_HELD_RECOVERY_OUTPUT_KEYS) {
      const oldest = this.heldRecoveryOutputs.entries().next().value;
      if (oldest !== undefined) {
        const [oldestKey, evicted] = oldest;
        this.heldRecoveryOutputs.delete(oldestKey);
        this.droppedPipelineOutputChunks += evicted.chunks.length;
        this.droppedPipelineOutputBytes += evicted.bytes;
      }
    }
    this.heldRecoveryOutputs.set(key, { chunks: [data], bytes });
    return true;
  }

  private replayHeldRecoveryOutput(key: string): void {
    const held = this.heldRecoveryOutputs.get(key);
    if (!held) return;
    this.heldRecoveryOutputs.delete(key);
    const openEntry = this.openEntries.get(key);
    if (!openEntry) return;
    for (const data of held.chunks) {
      this.parsePipelineOutput(key, openEntry, data);
    }
  }

  private parsePipelineOutput(
    key: string,
    openEntry: OpenAuditEntry,
    data: string,
  ): void {
    const buffered = this.pipelineOutputBuffers.get(key) ?? '';
    const normalized = `${buffered}${data}`
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');
    const lines = normalized.split('\n');
    const trailingFragment = normalized.endsWith('\n')
      ? ''
      : (lines.pop() ?? '');
    if (trailingFragment.length > 0) {
      this.pipelineOutputBuffers.set(key, trailingFragment);
    } else {
      this.pipelineOutputBuffers.delete(key);
    }

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      const parsed = safeJsonParse(trimmed);
      if (!parsed) {
        continue;
      }

      if (
        (parsed.type === 'agent_loop_event' ||
          typeof readNumber(parsed, 'iteration') === 'number') &&
        isRecord(parsed.event)
      ) {
        const normalizedEvent: Record<string, unknown> =
          parsed.type === 'agent_loop_event'
            ? parsed
            : {
                type: 'agent_loop_event',
                iteration: readNumber(parsed, 'iteration'),
                event: parsed.event,
              };
        this.appendTranscriptRecord(key, normalizedEvent);
        const iteration = readNumber(normalizedEvent, 'iteration');
        if (
          iteration !== undefined &&
          iteration !== openEntry.agentLoopIteration
        ) {
          openEntry.agentLoopIteration = iteration;
          if (openEntry.entry.provider === 'claude') {
            getClaudeSessionCostLedger().noteConversationReset(key);
          }
        }
        this.observeClaudeEvent(
          key,
          parsed.event,
          openEntry.entry.provider === 'ollama' ? 'ollama' : 'claude',
        );
        continue;
      }
      if (
        openEntry.entry.provider === 'opencode' ||
        openEntry.entry.provider === 'antigravity' ||
        openEntry.entry.provider === 'copilot'
      ) {
        const provider = openEntry.entry.provider;
        if (parsed.type === 'canopy_assistant_patch') {
          if (parsed.provider === provider && isAssistantPatch(parsed)) {
            this.appendTranscriptRecord(key, parsed);
            if (parsed.role !== 'system')
              this.observeCursorPatch(openEntry, parsed);
          }
        } else if (isClaudeEventShape(parsed)) {
          this.appendTranscriptRecord(key, parsed);
          this.observeClaudeEvent(key, parsed, provider);
        }
        continue;
      }
      if (openEntry.entry.provider === 'cursor') {
        if (parsed.type === 'canopy_cursor_usage') {
          const reported = parseCursorReportedUsage(parsed.usage);
          if (parsed.usage === null || reported) {
            this.appendTranscriptRecord(key, {
              type: 'canopy_cursor_usage',
              provider: 'cursor',
              usage: reported ?? null,
            });
          }
          if (reported) {
            const cachePortion =
              (reported.cacheReadTokens ?? 0) +
              (reported.cacheWriteTokens ?? 0);
            openEntry.entry.tokens.input = reported.inputTokens - cachePortion;
            openEntry.entry.tokens.output = reported.outputTokens;
            if (reported.cacheReadTokens !== undefined) {
              openEntry.entry.tokens.cacheReadInputTokens =
                reported.cacheReadTokens;
            }
            if (reported.cacheWriteTokens !== undefined) {
              openEntry.entry.tokens.cacheCreationInputTokens =
                reported.cacheWriteTokens;
            }
            this.upsertRecentEntry(openEntry.entry);
          }
          continue;
        }
        if (parsed.type === 'canopy_assistant_patch') {
          if (parsed.provider === 'cursor' && isAssistantPatch(parsed)) {
            this.appendTranscriptRecord(key, parsed);
            if (parsed.role !== 'system')
              this.observeCursorPatch(openEntry, parsed);
          }
          continue;
        }
        if (parsed.type === 'result') {
          if (
            typeof parsed.is_error === 'boolean' &&
            typeof parsed.result === 'string'
          ) {
            this.appendTranscriptRecord(key, parsed);
          }
          continue;
        }
        if (parsed.type === 'system' && parsed.subtype === 'init') {
          const sessionId = readString(parsed, 'session_id');
          if (sessionId) {
            openEntry.entry.sdkSessionId = sessionId;
            this.upsertRecentEntry(openEntry.entry);
          }
          continue;
        }
        if (parsed.type === 'error') {
          const message =
            readString(parsed, 'error') ?? readString(parsed, 'message');
          if (message) {
            this.appendTranscriptRecord(key, {
              type: 'error',
              message,
              provider: 'cursor',
              error: message,
            });
          }
          continue;
        }
      }
      if (
        parsed.type === 'agent_loop_iteration' ||
        parsed.type === 'canopy_user_prompt' ||
        parsed.type === 'canopy_injected_prompt' ||
        parsed.type === 'claude_terminal_projected_messages' ||
        parsed.type === 'canopy_transcript_truncated'
      ) {
        this.appendTranscriptRecord(key, parsed);
        continue;
      }
      if (isCodexEventShape(parsed)) {
        this.appendTranscriptRecord(key, parsed);
        continue;
      }
      if (isClaudeEventShape(parsed)) {
        this.appendTranscriptRecord(key, parsed);
        this.observeClaudeEvent(
          key,
          parsed,
          openEntry.entry.provider === 'ollama' ? 'ollama' : 'claude',
        );
      }
    }
  }

  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    if (this.flushPromise) {
      await this.flushPromise;
      return;
    }

    this.flushWindowStartedAt = null;
    this.scheduledWriteBytes = 0;

    let failed = true;
    const flushPromise = this.enqueuePersistenceTask(
      async (): Promise<void> => {
        failed = await this.runFlush();
        this.lastFlushFailed = failed;
        this.routeReadGeneration += 1;
      },
    );
    this.flushPromise = flushPromise;
    try {
      await flushPromise;
    } finally {
      if (this.flushPromise === flushPromise) {
        this.flushPromise = null;
        if (this.flushWindowStartedAt !== null) {
          if (!this.hasPendingWrites()) {
            this.flushWindowStartedAt = null;
            this.scheduledWriteBytes = 0;
          } else if (!failed && !this.disposing) {
            this.scheduleFlush();
          }
        }
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    await settleLocalSessionDiagnostics();
    await this.storedStateLoad?.catch((): void => undefined);
    await this.workflowAvailabilityHydration;
    if (this.costHistoryRepairTimer) {
      clearTimeout(this.costHistoryRepairTimer);
      this.costHistoryRepairTimer = null;
    }
    this.clearClaudeUsageRefreshDebounce();
    this.managedDelegationCapture.dispose();
    this.claudeTaskTrackers.clear();
    this.invalidateCursorUsage();
    this.unsubscribeCopilotUsage?.();
    this.unsubscribeCopilotUsage = null;
    this.unsubscribeOpenCodeAccounts?.();
    this.unsubscribeOpenCodeAccounts = null;
    this.unsubscribeAntigravityAccount?.();
    this.unsubscribeAntigravityAccount = null;
    this.unsubscribeAccountProxyResponses?.();
    this.unsubscribeAccountProxyResponses = null;
    this.unsubscribeAccountProxyInventory?.();
    this.unsubscribeAccountProxyInventory = null;
    this.accountProxyQuotaUsage.dispose();
    const copilotRefresh = this.copilotUsageRefresh?.done;
    this.invalidateCopilotUsage();
    await copilotRefresh;
    for (const key of Array.from(this.openEntries.keys())) {
      this.finalizeOpenEntry(key, 'interrupted', 'Application shutdown');
    }
    this.codexSubagentUsageByChat.clear();
    this.codexPipelineSubagentTrackerKeys.clear();
    for (const queryId of Array.from(this.claudeQueryIds))
      this.endClaudeQuery(queryId);
    await getClaudeSessionCostLedger()
      .flush()
      .catch(() => undefined);
    this.codexMonitor?.dispose();
    this.codexMonitor = null;
    await Promise.allSettled(
      Array.from(this.pendingFinalizedTranscriptAppends),
    );
    await this.flush();
  }

  private enqueuePersistenceTask<T>(task: () => Promise<T>): Promise<T> {
    const runTask = this.persistenceQueue.then(task, task);
    this.persistenceQueue = runTask.then(
      (): void => undefined,
      (): void => undefined,
    );
    return runTask;
  }

  private syncPipelineStep(options: {
    executionId: string;
    pipelineId: string;
    pipelineName: string;
    projectId?: string;
    worktreeId?: string;
    jobId: string;
    stepId: string;
    attempt: number;
    iteration?: number;
    step: StepResult;
    modelConfig?: AgentModelConfig;
  }): void {
    const recovery = pipelineStepRecovery(options.step.recovery_count);
    const key = buildPipelineStepObservabilityKey({ ...options, recovery });
    const status = options.step.status;
    const isTerminalStatus =
      status === 'success' ||
      status === 'failure' ||
      status === 'cancelled' ||
      status === 'skipped';
    const provider = options.step.agent_provider;
    const logFormatHint = options.step.log_format_hint;
    const identity = observedModelIdentity({
      model:
        options.step.agent_runtime_model ??
        options.step.agent_model_config?.baseModel ??
        options.step.agent_model,
      agentId: options.step.agent_model_config?.agentId,
      requestedModel:
        options.step.agent_model_config?.requestedModel ??
        options.step.agent_model,
    });
    const model = identity.model;
    const shouldTrack =
      provider === undefined
        ? logFormatHint === 'agent'
        : isTrackedPipelineProvider(provider);

    if (!shouldTrack) {
      return;
    }

    const startedAt = options.step.started_at ?? new Date().toISOString();
    if (
      recovery >= 1 &&
      !this.openEntries.has(key) &&
      status !== 'running' &&
      !isTerminalStatus
    ) {
      return;
    }
    if (!this.openEntries.has(key)) {
      const recorded =
        this.retainedPipelineEntriesByKey.get(key) ??
        this.recentEntries.find(
          (entry) =>
            entry.eventType === 'pipeline_agent_turn' &&
            entry.id.startsWith(`${key}:`),
        );
      if (isTerminalStatus && recorded && recorded.status !== 'running') {
        this.finalizedPipelineStepKeys.add(key);
        this.observedTaskEntryIdsByKey.set(key, recorded.id);
        this.heldRecoveryOutputs.delete(key);
        this.correctReplayedStepBillingRoute(key, recorded, options.step);
        return;
      }
      if (isTerminalStatus && this.finalizedPipelineStepKeys.has(key)) {
        this.heldRecoveryOutputs.delete(key);
        return;
      }
      const earlier =
        isTerminalStatus && !recorded && !this.heldRecoveryOutputs.has(key)
          ? this.earlierRecoveryEntry(options, recovery)
          : undefined;
      if (earlier !== undefined) {
        this.finalizedPipelineStepKeys.add(key);
        const earlierEntry = this.openEntries.get(earlier.key);
        if (earlier.open && earlierEntry) {
          if (options.step.completed_at) {
            earlierEntry.entry.completedAt = options.step.completed_at;
          }
          this.finalizeOpenEntry(
            earlier.key,
            pipelineStepAuditStatus(status),
            options.step.error,
          );
        }
        return;
      }

      const entry: AgentAuditEntry = {
        id: `${key}:${startedAt}`,
        eventType: 'pipeline_agent_turn',
        status: 'running',
        provider: provider ?? 'claude',
        modelSource: model ? getModelSource(model) : undefined,
        executionHarness:
          options.step.agent_harness ??
          (model ? getExecutionHarnessForModel(model) : undefined),
        label: labelForEventType('pipeline_agent_turn'),
        startedAt,
        ...identity,
        serviceTier:
          options.step.agent_harness === 'codex' || provider === 'codex'
            ? codexServiceTierForModelConfig(options.modelConfig)
            : undefined,
        tokens: defaultTokens(),
        messageCount: 0,
        assistantMessageCount: 0,
        toolUseCount: 0,
        subAgentCount: 0,
        hasTranscript: false,
        toolCounts: defaultToolCounts(),
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        pipelineId: options.pipelineId,
        pipelineName: options.pipelineName,
        pipelineExecutionId: options.executionId,
        jobId: options.jobId,
        stepId: options.stepId,
        attempt: options.attempt,
        ...(recovery >= 1 ? { recovery } : {}),
        linkTarget: {
          page: 'pipelines',
          kind: 'pipeline-execution',
          pipelineExecutionId: options.executionId,
        },
      };
      if (recorded) {
        Object.assign(entry, recorded, { status: 'running' });
        delete entry.completedAt;
        delete entry.error;
        if (provider !== undefined && entry.provider !== provider) {
          entry.provider = provider;
          delete entry.providerAccountKey;
          delete entry.providerAccountEmail;
          delete entry.providerPlanType;
        }
      }
      if (entry.provider === 'claude') {
        const resumeSessionId = options.step.agent_recovery?.session_id?.trim();
        this.beginClaudeQuery(
          key,
          resumeSessionId
            ? { sessionId: resumeSessionId, fork: false }
            : undefined,
        );
      }
      for (let earlier = recovery - 1; earlier >= 0; earlier -= 1) {
        this.finalizeOpenEntry(
          buildPipelineStepObservabilityKey({ ...options, recovery: earlier }),
          'interrupted',
        );
      }
      this.startObservedTask(key, entry);
      this.replayHeldRecoveryOutput(key);
    }

    const openEntry = this.openEntries.get(key);
    if (!openEntry) {
      return;
    }

    if (model) {
      Object.assign(openEntry.entry, identity);
    }
    if (options.step.agent_harness === 'codex' || provider === 'codex') {
      openEntry.entry.serviceTier = codexServiceTierForModelConfig(
        options.modelConfig,
      );
    }

    const route = stepBillingRoute(options.step.outputs);
    this.applyPipelineStepRoute(openEntry, route, options.step.outputs);
    if (route === 'account_proxy') {
      const routeSessionId =
        options.step.outputs[ACCOUNT_PROXY_SESSION_OUTPUT_KEY];
      const usage = routeSessionId
        ? this.host.accountProxy.sessionUsage(routeSessionId)
        : null;
      if (routeSessionId && usage) {
        const routes =
          openEntry.accountProxyRoutes ??
          new Map<string, AgentAuditAccountProxyUsage>();
        routes.delete(routeSessionId);
        routes.set(routeSessionId, usage);
        openEntry.accountProxyRoutes = routes;
        openEntry.entry.accountProxy = mergeAccountProxyUsages(
          Array.from(routes.values()),
        );
      }
    }

    const outputSessionId = options.step.outputs.session_id?.trim();
    if (outputSessionId) {
      openEntry.entry.sdkSessionId = outputSessionId;
    }

    if (isTerminalStatus) {
      const error = options.step.error;
      const completedAt = options.step.completed_at;
      if (completedAt) {
        openEntry.entry.completedAt = completedAt;
      }
      this.finalizeOpenEntry(key, pipelineStepAuditStatus(status), error);
    }
  }

  private applyPipelineStepRoute(
    openEntry: OpenAuditEntry,
    route: StepBillingRoute | undefined,
    outputs: Readonly<Record<string, string>>,
  ): void {
    if (route === undefined) return;
    const entry = openEntry.entry;
    const before = entry.billingBasis;
    if (route === 'account_proxy') {
      if (openEntry.accountProxyRouted !== true) {
        this.applyAccountProxyRoute(openEntry, true);
      }
    } else {
      if (route === 'ai_credits') {
        entry.aiCreditsRouted = true;
      } else {
        entry.modelGatewayRouted = true;
        if (outputs[AI_CREDITS_ROUTED_OUTPUT_KEY] === 'true') {
          entry.aiCreditsRouted = true;
        }
      }
      if (entry.billingBasis !== undefined) {
        entry.billingBasis = billingBasisAtEntryStart(
          entry.provider,
          openEntry.billingAccountKind,
          entry.aiCreditsRouted === true,
          entry.modelGatewayRouted === true || usedOrganizationGateway(entry),
          openEntry.accountProxyRouted === true,
        );
      }
    }
    if (entry.billingBasis !== before) {
      this.upsertRecentEntry(entry);
    }
  }

  private correctReplayedStepBillingRoute(
    key: string,
    recorded: AgentAuditEntry,
    step: StepResult,
  ): void {
    const route = stepBillingRoute(step.outputs);
    if (route === undefined) return;
    if (recorded.billingBasis === undefined) return;
    if (
      recorded.billingBasis === 'org_gateway' ||
      recorded.billingBasis === 'ai_credits' ||
      recorded.billingBasis === 'account_proxy' ||
      recorded.aiCreditsRouted === true ||
      recorded.modelGatewayRouted === true
    ) {
      return;
    }
    const billingBasis = stepRouteBillingBasis(route);
    if (recorded.billingBasis === billingBasis) return;
    const corrected: AgentAuditEntry = { ...recorded, billingBasis };
    if (route === 'ai_credits') {
      corrected.aiCreditsRouted = true;
    } else if (route === 'model_gateway') {
      corrected.modelGatewayRouted = true;
      if (step.outputs[AI_CREDITS_ROUTED_OUTPUT_KEY] === 'true') {
        corrected.aiCreditsRouted = true;
      }
    }
    if (corrected.aiCreditsRouted === true || route === 'account_proxy') {
      delete corrected.providerAccountKey;
      delete corrected.providerAccountEmail;
      delete corrected.providerPlanType;
    }
    this.enqueueAuditEntry(corrected);
    this.upsertRecentEntry(corrected);
    if (this.retainedPipelineEntriesByKey.has(key)) {
      this.retainedPipelineEntriesByKey.set(key, corrected);
    }
  }

  private earlierRecoveryEntry(
    options: {
      executionId: string;
      jobId: string;
      stepId: string;
      attempt: number;
      iteration?: number;
    },
    recovery: number,
  ): { key: string; open: boolean } | undefined {
    for (let earlier = recovery - 1; earlier >= 0; earlier -= 1) {
      const earlierKey = buildPipelineStepObservabilityKey({
        ...options,
        recovery: earlier,
      });
      if (this.openEntries.has(earlierKey)) {
        return { key: earlierKey, open: true };
      }
      if (this.finalizedPipelineStepKeys.has(earlierKey)) {
        return { key: earlierKey, open: false };
      }
      const recorded =
        this.retainedPipelineEntriesByKey.get(earlierKey) ??
        this.recentEntries.find(
          (entry) =>
            entry.eventType === 'pipeline_agent_turn' &&
            entry.id.startsWith(`${earlierKey}:`),
        );
      if (recorded && recorded.status !== 'running') {
        return { key: earlierKey, open: false };
      }
    }
    return undefined;
  }

  private countToolUse(
    entry: AgentAuditEntry,
    toolName: string,
    input: string,
  ): void {
    if (
      toolName === 'EnterPlanMode' ||
      toolName === 'ExitPlanMode' ||
      toolName === 'TaskOutput'
    ) {
      return;
    }

    entry.toolUseCount += 1;
    if (toolName === 'Task' || toolName === 'Agent') {
      if (entry.provider !== 'claude') entry.subAgentCount += 1;
      entry.toolCounts.agent += 1;
      return;
    }

    if (toolName === 'file_change') {
      const lines = input
        .trim()
        .split('\n')
        .filter((line) => line.length > 0);
      if (lines.length === 0) {
        entry.toolCounts.fileEdit += 1;
        return;
      }
      for (const line of lines) {
        const match = line.match(/^(\w+):\s*.+$/);
        const kind = match?.[1]?.toLowerCase();
        if (kind === 'delete') {
          entry.toolCounts.fileDelete += 1;
        } else if (kind === 'add' || kind === 'create') {
          entry.toolCounts.fileAdd += 1;
        } else {
          entry.toolCounts.fileEdit += 1;
        }
      }
      return;
    }

    const category = getToolCategory(toolName);
    entry.toolCounts[category] += 1;
  }

  private finalizeOpenEntry(
    key: string,
    status: AgentAuditStatus,
    error?: string,
    options?: { setupFailure?: boolean },
  ): void {
    const openEntry = this.openEntries.get(key);
    if (!openEntry) {
      return;
    }

    this.updateCodexSubagentAudit(openEntry);
    openEntry.codexSubagentUsageTracker?.endEntry();
    this.openEntries.delete(key);
    if (key.startsWith('chat:')) {
      this.finalizedChatEntryIdsInProcess.add(openEntry.entry.id);
      skillSuggestionTurnRecorder.complete(key, openEntry.entry.id, status);
      chatLearningTurnRecorder.complete(key, openEntry.entry.id, status);
    }
    if (!key.startsWith('chat:') && openEntry.entry.provider === 'claude') {
      this.endClaudeQuery(key);
      this.claudeTaskTrackers.delete(key);
    }
    this.pipelineOutputBuffers.delete(key);
    if (key.startsWith('pipeline:')) {
      this.finalizedPipelineStepKeys.add(key);
      this.codexPipelineSubagentTrackerKeys.delete(key);
    }
    openEntry.entry.status = status;
    openEntry.entry.completedAt =
      openEntry.entry.completedAt ?? new Date().toISOString();
    const completedAtMs = new Date(openEntry.entry.completedAt).getTime();
    const startedAtMs = new Date(openEntry.entry.startedAt).getTime();
    const openPauseMs =
      openEntry.currentPauseStartedAtMs === undefined
        ? 0
        : Math.max(0, completedAtMs - openEntry.currentPauseStartedAtMs);
    const canonical =
      key.startsWith('chat:') && openEntry.canonicalDurations
        ? Array.from(openEntry.canonicalDurations.values()).reduce(
            (sum, turn) => ({
              durationMs: sum.durationMs + turn.durationMs,
              pausedMs: sum.pausedMs + turn.pausedMs,
            }),
            { durationMs: 0, pausedMs: 0 },
          )
        : undefined;
    const pausedDurationMs =
      canonical?.pausedMs ?? openEntry.pausedDurationMs + openPauseMs;
    const providerSuppliedDuration = openEntry.entry.durationMs !== undefined;
    const rawDurationMs =
      openEntry.entry.durationMs ?? Math.max(0, completedAtMs - startedAtMs);
    openEntry.entry.durationMs =
      canonical?.durationMs ?? Math.max(0, rawDurationMs - pausedDurationMs);
    if (
      openEntry.entry.durationMs > MAX_TELEMETRY_TURN_DURATION_MS &&
      openEntry.entry.projectId &&
      openEntry.entry.worktreeId
    ) {
      this.recordSessionDiagnostic({
        version: 1,
        timestamp: new Date().toISOString(),
        kind: 'implausible_turn_duration',
        sessionKey: key,
        projectId: openEntry.entry.projectId,
        worktreeId: openEntry.entry.worktreeId,
        chatId: openEntry.entry.chatId ?? '',
        providerType: openEntry.entry.provider,
        eventType: openEntry.entry.eventType,
        implausibleDurationMs: openEntry.entry.durationMs,
        implausibleDurationStartedAt: openEntry.entry.startedAt,
        implausibleDurationCompletedAt: openEntry.entry.completedAt,
        implausibleDurationPausedMs: pausedDurationMs,
        implausibleDurationProviderSupplied: providerSuppliedDuration,
      });
    }
    if (error) {
      openEntry.entry.error = error;
    }

    this.stampProviderAccountIdentity(
      openEntry.entry,
      openEntry.providerAccountIdentity,
    );
    if (openEntry.entry.billingBasis !== undefined) {
      openEntry.entry.billingBasis = billingBasisAtEntryStart(
        openEntry.entry.provider,
        openEntry.billingAccountKind,
        openEntry.entry.aiCreditsRouted === true,
        openEntry.entry.modelGatewayRouted === true ||
          usedOrganizationGateway(openEntry.entry),
        openEntry.accountProxyRouted === true,
      );
    }

    if (openEntry.entry.modelGatewayRouted === true) {
      delete openEntry.entry.totalCostUsd;
      delete openEntry.entry.observedCost;
    }

    if (
      openEntry.entry.provider === 'codex' &&
      openEntry.entry.modelGatewayRouted !== true &&
      (openEntry.entry.observedCost === undefined || openEntry.usageObserved)
    ) {
      const observedCost = computeCodexObservedCost(
        {
          model: openEntry.entry.model,
          serviceTier: openEntry.entry.serviceTier,
          usageObserved: openEntry.usageObserved,
          tokens: openEntry.entry.tokens,
          billableToolCounts: openEntry.entry.billableToolCounts,
          ...codexLongContextCostInput(openEntry),
        },
        this.host.pricing.current(),
      );
      openEntry.entry.observedCost = observedCost;
      if (typeof observedCost.totalUsd === 'number') {
        openEntry.entry.totalCostUsd = observedCost.totalUsd;
      } else {
        delete openEntry.entry.totalCostUsd;
      }
    }

    if (openEntry.entry.modelRouting !== undefined) {
      const attribution = openEntry.entry.modelRouting;
      const benchmarkUsage = benchmarkModelRoutingUsage(
        {
          input: openEntry.entry.tokens.input,
          output: openEntry.entry.tokens.output,
          cacheReadInput: openEntry.entry.tokens.cacheReadInputTokens,
          cacheCreationInput: openEntry.entry.tokens.cacheCreationInputTokens,
        },
        attribution.cacheMissContextTokens,
      );
      const benchmarkTokens = {
        ...openEntry.entry.tokens,
        cacheReadInputTokens: benchmarkUsage.cacheReadInput,
        cacheCreationInputTokens: benchmarkUsage.cacheCreationInput,
      };
      let benchmark:
        | {
            status: 'priced';
            costUsd: number;
            pricingRevision: string;
          }
        | { status: 'unpriced_model' }
        | undefined;
      if (
        attribution.benchmarkModelId !== undefined &&
        (openEntry.entry.executionHarness === 'codex' ||
          openEntry.entry.provider === 'codex')
      ) {
        const pricingState = this.host.pricing.current();
        const benchmarkCost = computeCodexObservedCost(
          {
            model: attribution.benchmarkModelId,
            serviceTier: openEntry.entry.serviceTier,
            usageObserved: openEntry.usageObserved,
            tokens: benchmarkTokens,
            billableToolCounts: openEntry.entry.billableToolCounts,
            ...benchmarkLongContextCostInput(
              openEntry,
              attribution.cacheMissContextTokens,
            ),
          },
          pricingState,
        );
        benchmark =
          benchmarkCost.status === 'priced' &&
          benchmarkCost.totalUsd !== undefined &&
          pricingState.payload !== undefined
            ? {
                status: 'priced',
                costUsd: benchmarkCost.totalUsd,
                pricingRevision: `openai-v1:${pricingState.payload.source.fetchedAt}`,
              }
            : { status: 'unpriced_model' };
      } else if (attribution.benchmarkModelId !== undefined) {
        const benchmarkCost = priceModelRoutingUsage(
          attribution.benchmarkModelId,
          benchmarkUsage,
        );
        benchmark =
          benchmarkCost.status === 'priced'
            ? {
                status: 'priced',
                costUsd: benchmarkCost.costUsd,
                pricingRevision: benchmarkCost.pricingRevision,
              }
            : benchmarkCost;
      }
      openEntry.entry.modelRouting = finalizeModelRoutingSavings({
        attribution,
        usageComplete: openEntry.usageObserved,
        ...(openEntry.entry.totalCostUsd !== undefined
          ? { selectedExecutionCostUsd: openEntry.entry.totalCostUsd }
          : {}),
        selectedCostBasis: 'api_equivalent',
        ...(benchmark ? { benchmark } : {}),
      });
    }

    finishAuditOperation(
      this.host,
      key,
      openEntry.entry,
      status,
      key.startsWith('chat:')
        ? {
            trigger: openEntry.turnTrigger ?? 'unknown',
            ...resolveChatTurnFailures(openEntry, status, error, options),
          }
        : undefined,
    );

    const transcriptState = this.transcriptStates.get(key);
    if (transcriptState) {
      transcriptState.closed = true;
      transcriptState.finalizedEntry = { ...openEntry.entry };
    }

    this.recordChatTurnCompletedUsageEvent(openEntry.entry);
    this.enqueueAuditEntry(openEntry.entry);
    this.upsertRecentEntry(openEntry.entry);
    this.scheduleTerminalProviderUsageRefresh(openEntry.entry);
    void this.flush();
  }

  private captureProviderStartSnapshot(
    provider: AgentProviderType,
    accountProxyRouted = false,
  ): ProviderStartSnapshot {
    if (accountProxyRouted) return UNKNOWN_PROVIDER_START;
    if (provider === 'claude' || provider === 'codex') {
      const snapshot = this.peekProviderStartSnapshot(provider);
      this.host.accounts.warmIdentity(provider, 'audit-entry-start');
      return snapshot;
    }
    return UNKNOWN_PROVIDER_START;
  }

  private peekProviderStartSnapshot(
    provider: 'claude' | 'codex',
  ): ProviderStartSnapshot {
    return {
      providerAccountIdentity: this.host.accounts.peekIdentity(provider),
      billingAccountKind: this.host.accounts.peekBillingAccountKind(provider),
    };
  }

  private stampProviderAccountIdentity(
    entry: AgentAuditEntry,
    identity: ProviderAccountIdentity | null,
  ): void {
    if (entry.aiCreditsRouted === true) {
      return;
    }
    if (entry.providerAccountKey !== undefined) {
      return;
    }
    if (!identity) {
      return;
    }
    entry.providerAccountKey = identity.providerAccountKey;
    entry.providerAccountEmail = identity.accountEmail;
    if (identity.planType) {
      entry.providerPlanType = identity.planType;
    }
  }

  private recordChatTurnCompletedUsageEvent(entry: AgentAuditEntry): void {
    if (
      entry.eventType !== 'worktree_chat' &&
      entry.eventType !== 'standalone_chat' &&
      entry.eventType !== 'app_advisor' &&
      entry.eventType !== 'pipeline_editor'
    ) {
      return;
    }
    if (!entry.projectId || !entry.worktreeId || !entry.chatId) {
      return;
    }

    const startedEvent = this.chatTurnUsageStartsByAuditEntryId.get(entry.id);
    const completedAt = entry.completedAt ?? new Date().toISOString();
    const completedEvent: ChatTurnUsageEvent = {
      version: 1,
      id: `chat-turn-completed:${entry.id}`,
      type: 'chat_turn_completed',
      timestamp: completedAt,
      workspaceId: entry.projectId,
      workspaceLabel: startedEvent?.workspaceLabel,
      worktreeId: entry.worktreeId,
      repoId: entry.repoId ?? startedEvent?.repoId,
      repoLabel: entry.repoLabel ?? startedEvent?.repoLabel,
      provider: entry.provider,
      initiationSource:
        startedEvent?.initiationSource ??
        (entry.eventType === 'app_advisor' ? 'app_advisor' : 'unknown'),
      chatId: entry.chatId,
      auditEntryId: entry.id,
      model: entry.model ?? startedEvent?.model,
      ...((entry.agentId ?? startedEvent?.agentId)
        ? { agentId: entry.agentId ?? startedEvent?.agentId }
        : {}),
      turnStartedAt: entry.startedAt,
      turnCompletedAt: completedAt,
      turnDurationMs: entry.durationMs,
      tokens: entry.tokens,
      totalCostUsd: entry.totalCostUsd,
      observedCost: entry.observedCost,
      toolUseCount: entry.toolUseCount,
      toolCounts: entry.toolCounts,
      status: entry.status,
      error: entry.error,
    };
    this.recordUsageMetricEvent(completedEvent);
    this.chatTurnUsageStartsByAuditEntryId.delete(entry.id);
  }

  private scheduleTerminalProviderUsageRefresh(entry: AgentAuditEntry): void {
    const provider = entry.provider;
    if (
      !allowsAutomaticCall('usage.anthropic-poll') ||
      !this.started ||
      this.disposing ||
      (entry.eventType !== 'worktree_chat' &&
        entry.eventType !== 'standalone_chat' &&
        entry.eventType !== 'app_advisor') ||
      (provider !== 'claude' &&
        provider !== 'codex' &&
        provider !== 'cursor' &&
        provider !== 'copilot')
    ) {
      return;
    }

    if (provider === 'claude') {
      if (
        entry.billingBasis !== undefined &&
        entry.billingBasis !== 'subscription'
      ) {
        return;
      }
      this.scheduleClaudeUsageRefresh();
      return;
    }

    this.pendingProviderUsageRefreshes.add(provider);
    if (this.providerUsageRefreshes.has(provider)) {
      return;
    }

    this.runProviderUsageRefresh(provider);
  }

  private runProviderUsageRefresh(
    provider: RefreshableUsageProvider,
    claudeFreshnessMs?: number,
  ): void {
    const refreshPromise = (async (): Promise<void> => {
      while (
        !this.disposing &&
        this.pendingProviderUsageRefreshes.delete(provider)
      ) {
        await this.startProviderUsageRefresh(provider, claudeFreshnessMs).catch(
          (): void => undefined,
        );
      }

      if (this.disposing) {
        this.pendingProviderUsageRefreshes.delete(provider);
      }
    })().finally((): void => {
      this.providerUsageRefreshes.delete(provider);
      if (this.disposing) {
        this.pendingProviderUsageRefreshes.delete(provider);
        return;
      }
      if (this.pendingProviderUsageRefreshes.has(provider)) {
        this.runProviderUsageRefresh(provider, claudeFreshnessMs);
      }
    });

    this.providerUsageRefreshes.set(provider, refreshPromise);
  }

  private scheduleClaudeUsageRefresh(): void {
    const trailingDelayMs = claudeUsageRefreshDelayMs(false);
    const maxWaitMs = claudeUsageRefreshDelayMs(true);
    let debounce = this.claudeUsageRefreshDebounce;
    if (debounce === null) {
      debounce = { trailing: null, maxWait: null };
      this.claudeUsageRefreshDebounce = debounce;
    }
    if (debounce.trailing !== null) clearTimeout(debounce.trailing);
    debounce.trailing = setTimeout(
      () => this.flushClaudeUsageRefreshDebounce(),
      trailingDelayMs,
    );
    if (debounce.maxWait === null) {
      debounce.maxWait = setTimeout(
        () => this.flushClaudeUsageRefreshDebounce(),
        maxWaitMs,
      );
    }
  }

  private flushClaudeUsageRefreshDebounce(): void {
    const debounce = this.claudeUsageRefreshDebounce;
    if (debounce === null) return;
    if (debounce.trailing !== null) clearTimeout(debounce.trailing);
    if (debounce.maxWait !== null) clearTimeout(debounce.maxWait);
    this.claudeUsageRefreshDebounce = null;
    if (this.disposing) {
      this.pendingProviderUsageRefreshes.delete('claude');
      return;
    }
    this.pendingProviderUsageRefreshes.add('claude');
    if (!this.providerUsageRefreshes.has('claude')) {
      this.runProviderUsageRefresh('claude', claudeUsageFreshnessMs(true));
    }
  }

  private clearClaudeUsageRefreshDebounce(): void {
    const debounce = this.claudeUsageRefreshDebounce;
    if (debounce !== null) {
      if (debounce.trailing !== null) clearTimeout(debounce.trailing);
      if (debounce.maxWait !== null) clearTimeout(debounce.maxWait);
      this.claudeUsageRefreshDebounce = null;
    }
    this.pendingProviderUsageRefreshes.delete('claude');
  }

  private upsertRecentEntry(entry: AgentAuditEntry): void {
    if (this.unpublishedEntryIds.has(entry.id)) return;
    this.routeReadGeneration += 1;
    const nextEntries = this.recentEntries.filter(
      (existingEntry) => existingEntry.id !== entry.id,
    );
    nextEntries.push({ ...entry });
    nextEntries.sort(compareEntries);
    this.recentEntries = nextEntries.slice(0, RECENT_ENTRY_LIMIT);
    this.emit({
      type: 'entries',
      entries: [
        withCurrentWorktreeOwner(this.projectTranscriptAvailability(entry)),
      ],
    });
  }

  private recordActiveAccountSnapshot(summary: ProviderUsageSummary): void {
    if (summary.authState !== 'authenticated') {
      return;
    }
    const accountKey = computeAccountKey(
      summary.provider,
      summary.accountEmail,
      summary.subscriptionLabel,
    );
    if (!accountKey) {
      return;
    }
    if (!summary.rateLimits) {
      return;
    }
    this.retainedAccountSnapshots.set(accountKey, {
      provider: summary.provider,
      accountKey,
      accountEmail: summary.accountEmail,
      accountLabel: summary.accountLabel,
      subscriptionLabel: summary.subscriptionLabel,
      rateLimits: summary.rateLimits,
      capturedAt: new Date().toISOString(),
    });
    const pruned = pruneRetainedAccountSnapshots(
      Array.from(this.retainedAccountSnapshots.values()),
      Date.now(),
    );
    this.retainedAccountSnapshots = new Map(
      pruned.map((snapshot) => [snapshot.accountKey, snapshot]),
    );
  }

  private antigravityAccountOverview(): Pick<
    AgentUsageOverview,
    'antigravityAccount'
  > {
    const host = this.host.antigravity;
    const account = host?.peekAccount();
    return account ? { antigravityAccount: account } : {};
  }

  private buildUsageOverview(): AgentUsageOverview {
    const accountSnapshots = pruneRetainedAccountSnapshots(
      Array.from(this.retainedAccountSnapshots.values()),
      Date.now(),
    );
    return {
      updatedAt: new Date().toISOString(),
      openCodeAccounts: this.host.openCode.peekAccounts(),
      ...this.antigravityAccountOverview(),
      providers: [
        { ...this.usageProviders.claude },
        this.isCodexAccountUsagePending()
          ? createEmptyProviderUsage('codex')
          : { ...this.usageProviders.codex },
        ...(this.copilotUsage ? [{ ...this.copilotUsage }] : []),
        ...(this.cursorUsage ? [{ ...this.cursorUsage }] : []),
      ],
      accountSnapshots,
    };
  }

  private emit(event: AgentObservabilityUpdateEvent): void {
    for (const listener of Array.from(this.listeners)) {
      listener(event);
    }
  }

  private emitSnapshot(): void {
    this.emit({ type: 'snapshot', snapshot: this.loadSnapshot() });
  }

  private enqueueAuditEntry(
    entry: AgentAuditEntry,
    cause?: AuditEntryEnqueueCause,
  ): void {
    if (this.unpublishedEntryIds.has(entry.id)) return;
    const pending = projectWorkflowAuditEntry({
      ...this.projectTranscriptAvailability(entry),
    });
    this.pendingPersistedEntries.push(pending);
    this.routeReadGeneration += 1;
    for (const held of this.plansAwaitingCountedIds ?? []) {
      if (held.target?.entry.id === entry.id && held.target.entry !== entry) {
        held.target = { entry: { ...entry }, open: false };
      }
    }
    if (pending.eventType === 'managed_delegation') {
      this.managedDelegationAuditEntriesById.set(pending.id, pending);
      this.managedDelegationEntryIdsUpdatedInProcess.add(pending.id);
    }
    this.scheduleFlush(estimatePendingRecordBytes(pending));
    notifyAuditEntryEnqueued(pending, cause);
  }

  private scheduleFlush(addedBytes = 0): void {
    if (this.disposing) return;
    const now = Date.now();
    this.flushWindowStartedAt ??= now;
    this.scheduledWriteBytes += addedBytes;
    if (this.flushPromise) return;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
    }
    const maxAgeRemaining = Math.max(
      0,
      this.flushWindowStartedAt + FLUSH_MAX_PENDING_AGE_MS - now,
    );
    const delay =
      this.scheduledWriteBytes >= FLUSH_BYTE_TRIGGER
        ? 0
        : Math.min(FLUSH_DEBOUNCE_MS, maxAgeRemaining);
    const timer = setTimeout(() => {
      void this.flush();
    }, delay);
    if (
      typeof timer === 'object' &&
      timer !== null &&
      'unref' in timer &&
      typeof timer.unref === 'function'
    ) {
      timer.unref();
    }
    this.flushTimer = timer;
  }

  private async loadSnapshotFromDisk(): Promise<{
    recoveryCandidates: AgentAuditEntry[];
    snapshotMtimeMs: number;
  }> {
    const snapshotPath = getAgentObservabilitySnapshotPath();
    const entriesBeforeRead = [...this.recentEntries];
    try {
      const raw = await readFile(snapshotPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) {
        return { recoveryCandidates: [], snapshotMtimeMs: 0 };
      }

      const recentEntries = Array.isArray(parsed.recentEntries)
        ? parsed.recentEntries
            .map((value) => normalizeAuditEntry(value))
            .filter((value): value is AgentAuditEntry => value !== null)
        : [];
      recentEntries.sort(compareEntries);
      const retainedRestoredEntries = recentEntries
        .filter((entry) => this.isEntryWithinRetention(entry))
        .slice(0, RECENT_ENTRY_LIMIT);
      const entriesAtHydration = [...this.recentEntries];
      const memoryIds = new Set(
        [...entriesBeforeRead, ...entriesAtHydration].map((entry) => entry.id),
      );
      const mergedEntriesById = new Map(
        retainedRestoredEntries.map((entry) => [entry.id, entry]),
      );
      for (const entry of entriesAtHydration) {
        mergedEntriesById.set(entry.id, entry);
      }
      this.recentEntries = Array.from(mergedEntriesById.values())
        .filter((entry) => this.isEntryWithinRetention(entry))
        .sort(compareEntries)
        .slice(0, RECENT_ENTRY_LIMIT);
      const recoveryCandidates = retainedRestoredEntries.filter(
        (entry) =>
          entry.status === 'running' &&
          entry.eventType !== 'pipeline_agent_turn' &&
          entry.eventType !== 'managed_delegation' &&
          !memoryIds.has(entry.id) &&
          !this.isOpenEntryId(entry.id),
      );

      const usage = isRecord(parsed.usage) ? parsed.usage : null;
      const rawSnapshots =
        usage && Array.isArray(usage.accountSnapshots)
          ? usage.accountSnapshots
          : [];
      const hydrated = rawSnapshots
        .map((value) => normalizeRetainedAccountSnapshot(value))
        .filter(
          (value): value is RetainedAccountUsageSnapshot => value !== null,
        );
      const prunedHydrated = pruneRetainedAccountSnapshots(
        hydrated,
        Date.now(),
      );
      this.retainedAccountSnapshots = new Map(
        prunedHydrated.map((snapshot) => [snapshot.accountKey, snapshot]),
      );
      if (recoveryCandidates.length === 0) {
        return { recoveryCandidates, snapshotMtimeMs: 0 };
      }

      const snapshotStats = await stat(snapshotPath).catch(() => undefined);
      const stillRecoverable = recoveryCandidates.filter((entry) =>
        this.getRecoverableRunningEntry(entry.id),
      );
      return {
        recoveryCandidates: stillRecoverable,
        snapshotMtimeMs: snapshotStats?.mtimeMs ?? Date.now(),
      };
    } catch {
      return { recoveryCandidates: [], snapshotMtimeMs: 0 };
    }
  }

  private isOpenEntryId(id: string): boolean {
    return Array.from(this.openEntries.values()).some(
      (openEntry) => openEntry.entry.id === id,
    );
  }

  private getRecoverableRunningEntry(id: string): AgentAuditEntry | undefined {
    if (this.isOpenEntryId(id)) return undefined;
    return this.recentEntries.find(
      (entry) => entry.id === id && entry.status === 'running',
    );
  }

  private async recoverInterruptedEntries(
    candidates: readonly AgentAuditEntry[],
    snapshotMtimeMs: number,
  ): Promise<void> {
    if (candidates.length === 0) return;

    const candidateIdsByDay = new Map<string, Set<string>>();
    for (const candidate of candidates) {
      const day = toIsoDay(candidate.startedAt);
      const ids = candidateIdsByDay.get(day) ?? new Set<string>();
      ids.add(candidate.id);
      candidateIdsByDay.set(day, ids);
    }

    const lastJournalRows = new Map<string, AgentAuditEntry>();
    for (const [day, candidateIds] of Array.from(candidateIdsByDay.entries())) {
      let contents = '';
      try {
        contents = await readFile(
          getAgentObservabilityAuditDayFilePath(day),
          'utf8',
        );
      } catch {}
      const stillRecoverableIds = new Set<string>();
      candidateIds.forEach((id) => {
        if (this.getRecoverableRunningEntry(id)) {
          stillRecoverableIds.add(id);
        }
      });
      for (const line of contents.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const parsed = safeJsonParse(trimmed);
        const entry = parsed ? normalizeAuditEntry(parsed) : null;
        if (entry && stillRecoverableIds.has(entry.id)) {
          lastJournalRows.set(entry.id, entry);
        }
      }
    }

    const toSettle: AgentAuditEntry[] = [];
    for (const candidate of candidates) {
      if (!this.getRecoverableRunningEntry(candidate.id)) continue;
      const journalEntry = lastJournalRows.get(candidate.id);
      if (journalEntry && journalEntry.status !== 'running') {
        this.upsertRecentEntry(journalEntry);
        continue;
      }
      toSettle.push(candidate);
    }

    for (const candidate of toSettle) {
      let transcriptMtimeMs: number | undefined;
      const liveEntry = this.getRecoverableRunningEntry(candidate.id);
      if (!liveEntry) continue;
      if (liveEntry.hasTranscript) {
        transcriptMtimeMs = await Promise.resolve()
          .then(() => stat(auditTranscriptPath(liveEntry)))
          .then((stats) => stats.mtimeMs)
          .catch(() => undefined);
      }
      const currentEntry = this.getRecoverableRunningEntry(candidate.id);
      if (!currentEntry) continue;
      const startedAtMs = Date.parse(currentEntry.startedAt);
      const completedAtMs = Math.max(
        startedAtMs,
        transcriptMtimeMs ?? snapshotMtimeMs,
      );
      const settled: AgentAuditEntry = {
        ...currentEntry,
        status: 'interrupted',
        error: 'Application stopped before the turn finished',
        completedAt: new Date(completedAtMs).toISOString(),
        durationMs: completedAtMs - startedAtMs,
      };
      this.enqueueAuditEntry(settled);
      this.upsertRecentEntry(settled);
    }
  }

  private initializeAccountProxyUsage(): Promise<void> {
    if (this.accountProxyUsageInitialization) {
      return this.accountProxyUsageInitialization;
    }
    this.accountProxyUsageInitialization = this.host.accountProxy
      .loadUsagePorts()
      .then((ports): void => {
        if (this.disposing) return;
        this.accountProxyUsagePorts = ports;
        this.unsubscribeAccountProxyInventory =
          ports.onAccountProxyInventoryChanged((): void =>
            this.accountProxyQuotaUsage.reconcile(),
          );
        this.accountProxyQuotaUsage.reconcile();
      });
    return this.accountProxyUsageInitialization;
  }

  public getAccountProxyUsage(
    connectionId: string,
    authIndex: string,
  ): AccountProxyUsageSnapshot | undefined {
    return this.accountProxyQuotaUsage.get(connectionId, authIndex);
  }

  public async refreshAccountProxyUsage(
    options: {
      readonly interactive?: boolean;
      readonly provider?: 'claude' | 'codex';
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    if (options.signal?.aborted) return;
    await this.initializeAccountProxyUsage();
    if (!this.disposing && !options.signal?.aborted) {
      await this.accountProxyQuotaUsage.refresh(options);
    }
  }

  async refreshProviderUsage(
    provider: AgentProviderType,
    options: { joinInFlight?: boolean } = {},
  ): Promise<void> {
    switch (provider) {
      case 'claude':
      case 'codex':
        await (options.joinInFlight
          ? this.joinProviderUsageRefresh(provider)
          : this.startMergedProviderUsageRefresh(provider));
        break;
      case 'cursor':
        await this.refreshCursorUsage();
        break;
      case 'copilot':
        await this.refreshCopilotUsage();
        break;
      case 'opencode':
        await (
          await import('../opencode/connection')
        ).refreshOpenCodeAccounts();
        break;
      case 'antigravity':
        await this.host.antigravity?.refreshAccount();
        break;
      default:
        throw new Error(
          `Unknown provider type in refreshProviderUsage: ${String(provider)}`,
        );
    }
  }

  private startProviderUsageRefresh(
    provider: RefreshableUsageProvider,
    claudeFreshnessMs?: number,
  ): Promise<void> {
    switch (provider) {
      case 'claude':
        return this.refreshClaudeUsage(
          claudeFreshnessMs ?? claudeUsageFreshnessMs(false),
        );
      case 'codex':
        return this.refreshCodexUsage();
      case 'cursor':
        return this.refreshCursorUsage();
      case 'copilot':
        return this.refreshCopilotUsage(true);
    }
  }

  private joinProviderUsageRefresh(
    provider: MergedUsageRefreshProvider,
  ): Promise<void> {
    const inFlight = this.mergedProviderUsageRefreshes.get(provider);
    if (
      inFlight &&
      this.isCurrentProviderUsageRefresh(provider, inFlight.version)
    ) {
      return inFlight.done;
    }
    return this.startMergedProviderUsageRefresh(provider);
  }

  private startMergedProviderUsageRefresh(
    provider: MergedUsageRefreshProvider,
  ): Promise<void> {
    const done = this.startProviderUsageRefresh(provider);
    const refresh: MergedUsageRefresh = {
      version: this.providerUsageRefreshVersions[provider],
      done,
    };
    this.mergedProviderUsageRefreshes.set(provider, refresh);
    const settle = (): void => {
      if (this.mergedProviderUsageRefreshes.get(provider) === refresh) {
        this.mergedProviderUsageRefreshes.delete(provider);
      }
    };
    void done.then(settle, settle);
    return done;
  }

  private async refreshUsageAdapters(): Promise<void> {
    void this.refreshCursorUsage();
    void this.refreshCopilotUsage();
    await Promise.all([
      this.refreshClaudeUsage(),
      this.refreshCodexUsage(),
    ]).catch(() => {});
  }

  invalidateCursorUsage(): void {
    this.beginProviderUsageRefresh('cursor');
    this.cursorUsageRefresh?.controller.abort();
    this.cursorUsageRefresh = null;
    this.cursorUsage = null;
    if (!this.disposing)
      this.emit({ type: 'usage', usage: this.buildUsageOverview() });
  }

  private refreshCursorUsage(): Promise<void> {
    if (this.disposing) return Promise.resolve();
    if (this.cursorUsageRefresh) return this.cursorUsageRefresh.done;
    const version = this.beginProviderUsageRefresh('cursor');
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(45_000),
    ]);
    const done = this.host
      .readPreferences()
      .then(async (preferences): Promise<ProviderUsageSummary | null> => {
        if (!preferences.cursorEnabled || signal.aborted) return null;
        return this.host.cursor.readUsage(signal);
      })
      .then((summary): void => {
        if (
          this.disposing ||
          !this.isCurrentProviderUsageRefresh('cursor', version)
        )
          return;
        this.cursorUsage = summary;
        if (summary) this.recordActiveAccountSnapshot(summary);
        this.emit({ type: 'usage', usage: this.buildUsageOverview() });
      })
      .catch((): void => {
        if (
          this.disposing ||
          !this.isCurrentProviderUsageRefresh('cursor', version)
        )
          return;
        this.cursorUsage = {
          provider: 'cursor',
          authState: 'unknown',
          hasRemainingLimits: false,
          errorInfo: { kind: 'service' },
        };
        this.emit({ type: 'usage', usage: this.buildUsageOverview() });
      })
      .finally((): void => {
        if (this.cursorUsageRefresh?.controller === controller)
          this.cursorUsageRefresh = null;
      });
    this.cursorUsageRefresh = { controller, done };
    return done;
  }

  invalidateCopilotUsage(): void {
    const hadUsage = this.copilotUsage !== null;
    this.beginProviderUsageRefresh('copilot');
    this.copilotUsageRefresh?.controller.abort();
    this.copilotUsageRefresh = null;
    this.copilotUsage = null;
    if (hadUsage && !this.disposing)
      this.emit({ type: 'usage', usage: this.buildUsageOverview() });
  }

  private refreshCopilotUsage(fresh = false): Promise<void> {
    if (this.disposing) return Promise.resolve();
    if (this.copilotUsageRefresh && !fresh)
      return this.copilotUsageRefresh.done;
    this.copilotUsageRefresh?.controller.abort();
    const version = this.beginProviderUsageRefresh('copilot');
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(45_000),
    ]);
    const current = (): boolean =>
      !this.disposing && this.isCurrentProviderUsageRefresh('copilot', version);
    const done = this.host
      .readPreferences()
      .then(async (preferences): Promise<ProviderUsageSummary | null> => {
        if (!preferences.copilotEnabled || signal.aborted) return null;
        return this.host.copilot.readUsage(signal);
      })
      .then((summary): void => {
        if (!current() || summary === this.copilotUsage) return;
        this.copilotUsage = summary;
        this.emit({ type: 'usage', usage: this.buildUsageOverview() });
      })
      .catch((): void => {
        if (!current()) return;
        this.copilotUsage = {
          provider: 'copilot',
          authState: 'error',
          hasRemainingLimits: false,
          errorInfo: { kind: 'service' },
          lastUpdatedAt: new Date().toISOString(),
        };
        this.emit({ type: 'usage', usage: this.buildUsageOverview() });
      })
      .finally((): void => {
        if (this.copilotUsageRefresh?.controller === controller)
          this.copilotUsageRefresh = null;
      });
    this.copilotUsageRefresh = { controller, done };
    return done;
  }

  private async refreshClaudeUsage(
    freshnessMs = claudeUsageFreshnessMs(false),
  ): Promise<void> {
    const refreshVersion = this.beginProviderUsageRefresh('claude');
    const authStatus = await readClaudeAuthStatus(this.host);
    if (
      this.disposing ||
      !this.isCurrentProviderUsageRefresh('claude', refreshVersion)
    ) {
      return;
    }

    this.claudeUsageAuthInconclusive = authStatus === null;
    if (
      authStatus === null &&
      this.usageProviders.claude.authState === 'authenticated'
    )
      return;
    if (authStatus?.loggedIn !== true) {
      const previousSummary = this.usageProviders.claude;
      if (
        previousSummary.authState === 'authenticated' &&
        !this.claudeUsageAuthDisagreement
      ) {
        const credentialResult = await this.host.claude.readOauthCredentials();
        if (
          this.disposing ||
          !this.isCurrentProviderUsageRefresh('claude', refreshVersion)
        ) {
          return;
        }
        if (credentialResult.status === 'success') {
          this.claudeUsageAuthDisagreement = true;
          return;
        }
      }
      this.claudeUsageAuthDisagreement = false;
      this.publishClaudeUsageSummary({
        provider: 'claude',
        authState: authStatus === null ? 'unknown' : 'unauthenticated',
        accountEmail: authStatus?.email,
        accountLabel: authStatus?.email,
        authMethod: authStatus?.authMethod,
        subscriptionLabel: claudeSubscriptionLabel(authStatus, null),
        hasRemainingLimits: false,
      });
      return;
    }

    this.claudeUsageAuthDisagreement = false;
    const accountKey = normalizeClaudeAccountKey(authStatus.email);
    const currentSummary = this.usageProviders.claude;
    const currentSummaryMatchesAccount =
      currentSummary.authState === 'authenticated' &&
      normalizeClaudeAccountKey(currentSummary.accountEmail) === accountKey;
    const hasUnpublishedSuccessfulRead =
      (this.claudeLatestSuccessfulReadOrderByAccount.get(accountKey) ?? 0) !==
      (this.claudePublishedSuccessfulReadOrderByAccount.get(accountKey) ?? 0);
    const gateResult = await this.claudeUsageFetchGate.run(
      accountKey,
      currentSummaryMatchesAccount && !hasUnpublishedSuccessfulRead
        ? freshnessMs
        : 0,
      async (): Promise<ClaudeUsageDetailsReadResult> => {
        const readOrder = ++this.claudeUsageEventOrder;
        const result = await readClaudeUsageDetails(this.host);
        this.claudeUsageReadOrderByResult.set(result, readOrder);
        return result;
      },
      (result) => {
        if (result.status === 'success') {
          this.claudeLatestSuccessfulReadOrderByAccount.set(
            accountKey,
            this.claudeUsageReadOrderByResult.get(result) ?? 0,
          );
          return { status: 'success' };
        }

        if ('retryAfter' in result) {
          return {
            status: 'failure',
            rateLimited: true,
            retryAfter: result.retryAfter,
          };
        }

        return { status: 'failure' };
      },
    );

    if (
      this.disposing ||
      !this.isCurrentProviderUsageRefresh('claude', refreshVersion)
    ) {
      return;
    }

    if (gateResult.kind === 'fresh') {
      return;
    }
    if (gateResult.kind === 'cooldown') {
      this.publishClaudeCooldownSummary(
        authStatus,
        accountKey,
        gateResult.retryAt,
      );
      return;
    }

    const previousSummary = this.usageProviders.claude;
    const sameAccount =
      normalizeClaudeAccountKey(previousSummary.accountEmail) === accountKey;
    const usageResult = gateResult.value;
    const usageDetails =
      usageResult.status === 'success' ? usageResult.details : null;
    const usageError =
      usageResult.status === 'failure' ? usageResult.error : undefined;
    const usageErrorInfo =
      usageResult.status === 'failure' ? usageResult.errorInfo : undefined;
    const authenticationFailure = usageErrorInfo?.kind === 'auth';
    const retainedFailure =
      usageResult.status === 'failure' && sameAccount && !authenticationFailure;
    const readOrder = this.claudeUsageReadOrderByResult.get(usageResult) ?? 0;
    const rateLimits =
      usageDetails === null
        ? retainedFailure
          ? previousSummary.rateLimits
          : undefined
        : this.mergeClaudeUsageWithSdkPatches(
            usageDetails.rateLimits,
            sameAccount ? previousSummary.rateLimits : undefined,
            accountKey,
            gateResult.startedAt,
            readOrder,
          );
    const lastUpdatedAt =
      usageDetails !== null
        ? new Date().toISOString()
        : retainedFailure
          ? previousSummary.lastUpdatedAt
          : undefined;
    const errorInfo =
      usageErrorInfo === undefined
        ? undefined
        : {
            ...usageErrorInfo,
            ...(gateResult.retryAt === undefined
              ? {}
              : { retryAt: new Date(gateResult.retryAt).toISOString() }),
          };

    const readSummary: ProviderUsageSummary = {
      provider: 'claude',
      authState: 'authenticated',
      accountEmail: authStatus.email,
      accountLabel: authStatus.email,
      authMethod: authStatus.authMethod,
      subscriptionLabel: claudeSubscriptionLabel(authStatus, usageDetails),
      hasRemainingLimits:
        usageDetails !== null
          ? (rateLimits?.length ?? 0) > 0
          : retainedFailure
            ? previousSummary.hasRemainingLimits
            : false,
      ...(rateLimits === undefined ? {} : { rateLimits }),
      ...(lastUpdatedAt === undefined ? {} : { lastUpdatedAt }),
      ...(usageError === undefined ? {} : { error: usageError }),
      ...(errorInfo === undefined ? {} : { errorInfo }),
    };
    if (usageDetails !== null)
      this.usageReadBySummary.set(
        readSummary,
        startQuotaObservation(gateResult.startedAt),
      );
    else if (retainedFailure)
      this.carryUsageReadObservation(previousSummary, readSummary);
    this.publishClaudeUsageSummary(readSummary);
    if (usageResult.status === 'success') {
      this.claudePublishedSuccessfulReadOrderByAccount.set(
        accountKey,
        readOrder,
      );
      this.clearClaudePatchesCoveredByRead(
        accountKey,
        readOrder,
        usageResult.details.rateLimits,
      );
      const fetchedSubscriptionLimits = subscriptionUsageLimits({
        provider: 'claude',
        rateLimits: usageResult.details.rateLimits,
      });
      const previousSubscriptionLimits = subscriptionUsageLimits({
        provider: 'claude',
        rateLimits: sameAccount ? previousSummary.rateLimits : undefined,
      }).filter((limit) =>
        claudeSubscriptionWindowPending(limit, gateResult.startedAt),
      );
      const coversKnownWindows = previousSubscriptionLimits.every(
        (previousLimit) =>
          previousLimit.limitId !== undefined &&
          fetchedSubscriptionLimits.some(
            (fetchedLimit) =>
              claudeSubscriptionWindowKey(fetchedLimit) ===
                claudeSubscriptionWindowKey(previousLimit) &&
              (previousLimit.primary === undefined ||
                fetchedLimit.primary !== undefined) &&
              (previousLimit.secondary === undefined ||
                fetchedLimit.secondary !== undefined),
          ),
      );
      if (
        accountKey !== null &&
        coversKnownWindows &&
        classifySubscriptionUsage({
          provider: 'claude',
          rateLimits: usageResult.details.rateLimits,
        }).status === 'available' &&
        classifySubscriptionUsage({
          provider: 'claude',
          rateLimits,
        }).status === 'available'
      ) {
        const observationOrder = this.claudeUsageEventOrder;
        await recordNativeSubscriptionRestored(
          'claude',
          accountKey,
          gateResult.startedAt,
          () =>
            !this.disposing &&
            this.isCurrentProviderUsageRefresh('claude', refreshVersion) &&
            this.claudeUsageEventOrder === observationOrder &&
            this.usageProviders.claude.authState === 'authenticated' &&
            normalizeClaudeAccountKey(
              this.usageProviders.claude.accountEmail,
            ) === accountKey,
        );
      }
    }
  }

  private publishClaudeUsageSummary(summary: ProviderUsageSummary): void {
    const priorAccountKey = normalizeClaudeAccountKey(
      this.usageProviders.claude.accountEmail,
    );
    const nextAccountKey = normalizeClaudeAccountKey(summary.accountEmail);
    if (
      priorAccountKey !== nextAccountKey ||
      summary.authState !== 'authenticated' ||
      summary.rateLimits === undefined
    ) {
      this.claudeUsageWindowPatches.clear();
    }
    this.usageProviders.claude = summary;
    this.recordActiveAccountSnapshot(summary);
    this.emit({ type: 'usage', usage: this.buildUsageOverview() });
  }

  private publishClaudeCooldownSummary(
    authStatus: ClaudeAuthStatus,
    accountKey: string | null,
    retryAt: number,
  ): void {
    const currentSummary = this.usageProviders.claude;
    const canRetain =
      currentSummary.authState === 'authenticated' &&
      normalizeClaudeAccountKey(currentSummary.accountEmail) === accountKey;
    const message = 'Claude usage request failed (HTTP 429).';
    const cooldownSummary: ProviderUsageSummary = {
      ...(canRetain ? currentSummary : createEmptyProviderUsage('claude')),
      provider: 'claude',
      authState: 'authenticated',
      accountEmail: authStatus.email,
      accountLabel: authStatus.email,
      authMethod: authStatus.authMethod,
      subscriptionLabel: claudeSubscriptionLabel(authStatus, null),
      hasRemainingLimits: canRetain && currentSummary.hasRemainingLimits,
      ...(canRetain && currentSummary.rateLimits !== undefined
        ? { rateLimits: currentSummary.rateLimits }
        : {}),
      ...(canRetain && currentSummary.lastUpdatedAt !== undefined
        ? { lastUpdatedAt: currentSummary.lastUpdatedAt }
        : {}),
      error: message,
      errorInfo: {
        kind: 'rate_limited',
        detail: 'GET /api/oauth/usage responded 429',
        retryAt: new Date(retryAt).toISOString(),
      },
    };
    if (canRetain)
      this.carryUsageReadObservation(currentSummary, cooldownSummary);
    this.publishClaudeUsageSummary(cooldownSummary);
  }

  private mergeClaudeUsageWithSdkPatches(
    fetched: ProviderRateLimitSnapshot[],
    previous: readonly ProviderRateLimitSnapshot[] | undefined,
    accountKey: string | null,
    startedAt: number,
    readOrder: number,
  ): ProviderRateLimitSnapshot[] {
    const isNewer = (
      patch: ClaudeUsageFieldPatch<number | string> | undefined,
    ): boolean =>
      patch !== undefined &&
      (patch.at > startedAt ||
        (patch.at === startedAt && patch.order > readOrder));
    const merged: ProviderRateLimitSnapshot[] = fetched.map((snapshot) => {
      if (snapshot.limitId === undefined) return snapshot;
      const patch = this.claudeUsageWindowPatches.get(
        claudePatchedWindowKey(accountKey, snapshot),
      );
      if (patch === undefined) return snapshot;
      const usedPercent = patch.usedPercent;
      const resetsAt = patch.resetsAt;
      const applyUsedPercent =
        usedPercent !== undefined &&
        (snapshot.primary?.usedPercent === undefined || isNewer(usedPercent));
      const applyResetsAt =
        resetsAt !== undefined &&
        (snapshot.primary?.resetsAt === undefined || isNewer(resetsAt));
      if (!applyUsedPercent && !applyResetsAt) return snapshot;
      return {
        ...snapshot,
        primary: {
          ...snapshot.primary,
          ...(applyUsedPercent ? { usedPercent: usedPercent.value } : {}),
          ...(applyResetsAt ? { resetsAt: resetsAt.value } : {}),
        },
      };
    });
    const fetchedIds = new Set(fetched.map(claudeSubscriptionWindowKey));
    const previousWindows = subscriptionUsageLimits({
      provider: 'claude',
      rateLimits: previous,
    });
    for (let index = 0; index < previousWindows.length; index += 1) {
      const snapshot = previousWindows[index];
      if (
        snapshot === undefined ||
        snapshot.limitId === undefined ||
        fetchedIds.has(claudeSubscriptionWindowKey(snapshot)) ||
        !claudeSubscriptionWindowPending(snapshot, startedAt)
      )
        continue;
      merged.splice(Math.min(index, merged.length), 0, snapshot);
      fetchedIds.add(claudeSubscriptionWindowKey(snapshot));
    }
    return merged;
  }

  private clearClaudePatchesCoveredByRead(
    accountKey: string | null,
    readOrder: number,
    fetched: ProviderRateLimitSnapshot[],
  ): void {
    for (const snapshot of fetched) {
      if (snapshot.limitId === undefined) continue;
      const key = claudePatchedWindowKey(accountKey, snapshot);
      const patch = this.claudeUsageWindowPatches.get(key);
      if (patch?.accountKey !== accountKey) continue;
      if (
        patch.usedPercent !== undefined &&
        patch.usedPercent.order <= readOrder &&
        snapshot.primary?.usedPercent !== undefined
      )
        delete patch.usedPercent;
      if (
        patch.resetsAt !== undefined &&
        patch.resetsAt.order <= readOrder &&
        snapshot.primary?.resetsAt !== undefined
      )
        delete patch.resetsAt;
      if (patch.usedPercent === undefined && patch.resetsAt === undefined)
        this.claudeUsageWindowPatches.delete(key);
    }
  }

  private observeClaudeRateLimitEvent(
    key: string,
    data: Record<string, unknown>,
  ): void {
    const openEntry = this.openEntries.get(key);
    const summary = this.usageProviders.claude;
    if (
      openEntry?.entry.provider !== 'claude' ||
      openEntry.entry.billingBasis !== 'subscription' ||
      summary.authState !== 'authenticated' ||
      summary.rateLimits === undefined
    ) {
      return;
    }

    const entryAccountKey = normalizeClaudeAccountKey(
      openEntry.providerAccountIdentity?.accountEmail,
    );
    const summaryAccountKey = normalizeClaudeAccountKey(summary.accountEmail);
    if (
      entryAccountKey === null ||
      summaryAccountKey === null ||
      entryAccountKey !== summaryAccountKey
    ) {
      return;
    }

    const info = readRecord(data, 'rate_limit_info');
    if (info === null) return;
    const observation = observeClaudeRateLimitWindows(summary.rateLimits, info);
    if (observation === null) return;

    const order = ++this.claudeUsageEventOrder;
    const at = Date.now();
    for (const window of observation.windows) {
      const snapshot = summary.rateLimits.find(
        (limit) => limit.limitId === window.limitId,
      );
      if (snapshot === undefined) continue;
      const patchKey = claudePatchedWindowKey(summaryAccountKey, snapshot);
      const prior = this.claudeUsageWindowPatches.get(patchKey);
      this.claudeUsageWindowPatches.set(patchKey, {
        ...prior,
        accountKey: summaryAccountKey,
        ...(window.usedPercent === undefined
          ? {}
          : { usedPercent: { value: window.usedPercent, at, order } }),
        ...(window.resetsAt === undefined
          ? {}
          : { resetsAt: { value: window.resetsAt, at, order } }),
      });
    }
    const patched = observation.rateLimits;
    if (patched === null) return;
    const patchedSummary: ProviderUsageSummary = {
      ...summary,
      hasRemainingLimits: patched.length > 0,
      rateLimits: patched,
    };
    this.carryUsageReadObservation(summary, patchedSummary);
    this.usageProviders.claude = patchedSummary;
    this.emit({ type: 'usage', usage: this.buildUsageOverview() });
  }

  private async refreshCodexUsage(): Promise<void> {
    if (
      this.isCodexCutoverUnconfirmed() ||
      isCodexAccountTransitionDraining() ||
      isCodexAccountCutoverPending()
    ) {
      this.beginProviderUsageRefresh('codex');
      return;
    }
    const read = startQuotaObservation();
    const startedFenceGeneration = this.codexAccountFenceGeneration;
    const refreshVersion = this.beginProviderUsageRefresh('codex');
    const isCurrentCodexRead = (): boolean =>
      this.isCurrentProviderUsageRefresh('codex', refreshVersion) &&
      startedFenceGeneration === this.codexAccountFenceGeneration &&
      !this.isCodexCutoverUnconfirmed() &&
      !isCodexAccountTransitionDraining() &&
      !isCodexAccountCutoverPending();
    try {
      const sources = await this.readCodexUsageSources(isCurrentCodexRead);
      if (!sources) {
        return;
      }
      const { account, rateLimits } = sources;
      const bucketSnapshots = rateLimits?.rateLimitsByLimitId
        ? Object.values(rateLimits.rateLimitsByLimitId).filter(
            (value): value is NonNullable<typeof value> => value !== undefined,
          )
        : [];
      const snapshots =
        bucketSnapshots.length > 0
          ? bucketSnapshots
          : rateLimits
            ? [rateLimits.rateLimits]
            : [];

      if (!isCurrentCodexRead()) {
        return;
      }
      this.codexAccountUsageClearedGeneration = startedFenceGeneration;
      this.usageProviders.codex = {
        ...this.usageProviders.codex,
        ...buildCodexAccountUsageSummary(account),
        hasRemainingLimits: snapshots.length > 0,
        rateLimits: snapshots.map((snapshot) => ({
          limitId: toOptionalString(snapshot.limitId),
          limitName: toOptionalString(snapshot.limitName),
          planType: toOptionalString(snapshot.planType),
          primary: snapshot.primary
            ? {
                usedPercent: snapshot.primary.usedPercent ?? undefined,
                resetsAt: toIsoStringFromEpoch(snapshot.primary.resetsAt),
                windowDurationMins:
                  snapshot.primary.windowDurationMins ?? undefined,
              }
            : undefined,
          secondary: snapshot.secondary
            ? {
                usedPercent: snapshot.secondary.usedPercent ?? undefined,
                resetsAt: toIsoStringFromEpoch(snapshot.secondary.resetsAt),
                windowDurationMins:
                  snapshot.secondary.windowDurationMins ?? undefined,
              }
            : undefined,
          credits: snapshot.credits
            ? {
                remainingUsd:
                  snapshot.credits.balance !== null
                    ? Number.parseFloat(snapshot.credits.balance)
                    : undefined,
              }
            : undefined,
        })),
        lastUpdatedAt: new Date().toISOString(),
        error: undefined,
        errorInfo: undefined,
      };
      this.usageReadBySummary.set(this.usageProviders.codex, read);
      this.recordActiveAccountSnapshot(this.usageProviders.codex);
      this.emit({ type: 'usage', usage: this.buildUsageOverview() });
    } catch (error) {
      if (!isCurrentCodexRead()) {
        return;
      }
      this.codexAccountUsageClearedGeneration = startedFenceGeneration;
      const accountSummary =
        error instanceof CodexRateLimitsReadError
          ? buildCodexAccountUsageSummary(error.account)
          : {
              authState: 'unknown' as const,
              accountEmail: undefined,
              accountLabel: undefined,
              subscriptionLabel: undefined,
            };
      const rawMessage =
        error instanceof Error
          ? error.message
          : 'Failed to read Codex account state';
      this.usageProviders.codex = {
        ...this.usageProviders.codex,
        ...accountSummary,
        hasRemainingLimits: false,
        rateLimits: undefined,
        error: rawMessage,
        errorInfo: {
          kind: classifyUsageFetchErrorMessage(rawMessage),
          detail: rawMessage,
        },
        lastUpdatedAt: new Date().toISOString(),
      };
      this.emit({ type: 'usage', usage: this.buildUsageOverview() });
    }
  }

  private async readCodexUsageSources(isCurrentRead: () => boolean): Promise<{
    account: GetAccountResponse;
    rateLimits: GetAccountRateLimitsResponse | null;
  } | null> {
    if (__CANOPY_E2E__) {
      const mockOrigin = this.host.e2e.mockLlmOrigin();
      if (!mockOrigin) {
        throw new Error(
          'E2E Codex usage probe requires CANOPY_MOCK_LLM_BASE_URL.',
        );
      }
      const accountPayload = await this.host.e2e.fetchControlPlaneRecord(
        mockOrigin,
        '/__mock/codex/account',
      );
      if (!isCurrentRead()) return null;
      const account = parseGetAccountResponsePayload(accountPayload);
      if (!account) {
        throw new Error('Invalid mock Codex account payload');
      }
      if (account.account === null) {
        return { account, rateLimits: null };
      }
      const rateLimitsPayload = await this.host.e2e.fetchControlPlaneRecord(
        mockOrigin,
        '/__mock/codex/ratelimits',
      );
      if (!isCurrentRead()) return null;
      const rateLimits = parseGetAccountRateLimitsPayload(rateLimitsPayload);
      if (!rateLimits) {
        throw new Error('Invalid mock Codex rate-limit payload');
      }
      return { account, rateLimits };
    }

    const client = this.getCodexMonitor();
    const account = await client.readAccount(false);
    if (!isCurrentRead()) return null;
    if (account.account === null) {
      return { account, rateLimits: null };
    }
    try {
      return { account, rateLimits: await client.readRateLimits() };
    } catch (error) {
      if (!isCodexInvalidatedOAuthError(error)) {
        throw new CodexRateLimitsReadError(
          error instanceof Error
            ? error.message
            : 'Failed to fetch Codex rate limits',
          account,
        );
      }

      if (!isCurrentRead()) {
        return null;
      }

      this.resetCodexMonitor(client);
      const retryClient = this.getCodexMonitor();
      const retryAccount = await retryClient.readAccount(false);
      if (!isCurrentRead()) return null;
      if (retryAccount.account === null) {
        return { account: retryAccount, rateLimits: null };
      }
      try {
        return {
          account: retryAccount,
          rateLimits: await retryClient.readRateLimits(),
        };
      } catch (retryError) {
        throw new CodexRateLimitsReadError(
          retryError instanceof Error
            ? retryError.message
            : 'Failed to fetch Codex rate limits',
          retryAccount,
        );
      }
    }
  }

  private beginProviderUsageRefresh(
    provider: RefreshableUsageProvider,
  ): number {
    this.providerUsageRefreshVersions[provider] += 1;
    return this.providerUsageRefreshVersions[provider];
  }

  private isCurrentProviderUsageRefresh(
    provider: RefreshableUsageProvider,
    refreshVersion: number,
  ): boolean {
    return this.providerUsageRefreshVersions[provider] === refreshVersion;
  }

  private getCodexMonitor(): CodexUsageMonitor {
    if (this.codexMonitor) {
      return this.codexMonitor;
    }

    const admin = this.host.codexAdmin();
    const unsubscribes: Array<() => void> = [];
    const monitor: CodexUsageMonitor = {
      readAccount: async (refreshToken): Promise<GetAccountResponse> => {
        const response = await admin.request('account/read', { refreshToken });
        const parsed = parseGetAccountResponsePayload(response);
        if (!parsed) {
          throw new Error(
            'Codex app-server returned an invalid account payload',
          );
        }
        return parsed;
      },
      readRateLimits: async (): Promise<GetAccountRateLimitsResponse> => {
        const response = await admin.request(
          'account/rateLimits/read',
          undefined,
        );
        const parsed = parseGetAccountRateLimitsPayload(response);
        if (!parsed) {
          throw new Error(
            'Codex app-server returned an invalid rate limits payload',
          );
        }
        return parsed;
      },
      dispose: (): void => {
        for (const unsubscribe of unsubscribes.splice(0)) {
          unsubscribe();
        }
      },
    };
    unsubscribes.push(
      admin.onAccountUpdated((notification) => {
        if (notification.reason !== 'workspaceRoutingReady') {
          this.fenceCodexAccountUsage();
        }
        this.resetCodexMonitor(monitor);
        if (
          !this.isCodexCutoverUnconfirmed() &&
          !isCodexAccountTransitionDraining() &&
          !isCodexAccountCutoverPending()
        ) {
          void this.refreshCodexUsage();
        }
      }),
      admin.onRateLimitsUpdated(() => {
        void this.refreshCodexUsage();
      }),
    );
    this.codexMonitor = monitor;
    return monitor;
  }

  private resetCodexMonitor(expected?: CodexUsageMonitor): void {
    if (!this.codexMonitor) {
      return;
    }
    if (expected && this.codexMonitor !== expected) {
      return;
    }
    const monitor = this.codexMonitor;
    this.codexMonitor = null;
    monitor.dispose();
  }

  private hasPendingTranscriptWrites(): boolean {
    return [
      ...Array.from(this.transcriptStates.values()),
      ...Array.from(this.retiringTranscriptStates),
    ].some((state) => state.queuedLines.length > 0);
  }

  private hasPendingDiagnosticWrites(): boolean {
    return this.diagnosticsOutbox.hasPending();
  }

  private removePendingSessionDiagnostics(
    ownsRecord: (record: SessionDiagnosticRecord) => boolean,
  ): void {
    this.diagnosticsOutbox.remove(
      ({ stream, record }) =>
        stream === 'session' &&
        ownsRecord(record as unknown as SessionDiagnosticRecord),
    );
  }

  private holdsUsageMetricWrites(): boolean {
    return (this.plansAwaitingCountedIds?.length ?? 0) > 0;
  }

  private hasPendingUsageMetricWrites(): boolean {
    return (
      !this.holdsUsageMetricWrites() && this.pendingUsageMetricEvents.length > 0
    );
  }

  private hasPendingTranscriptIndexWrites(): boolean {
    return this.pendingTranscriptIndexRecords.length > 0;
  }

  private hasPendingWrites(): boolean {
    return (
      this.hasPendingTranscriptWrites() ||
      this.pendingPersistedEntries.length > 0 ||
      this.hasPendingUsageMetricWrites() ||
      this.hasPendingTranscriptIndexWrites() ||
      this.hasPendingDiagnosticWrites()
    );
  }

  private async flushTranscriptSidecars(): Promise<boolean> {
    const pendingTranscriptStates = Array.from(
      new Set([
        ...Array.from(this.retiringTranscriptStates),
        ...Array.from(this.transcriptStates.values()),
      ]),
    ).filter((state) => {
      this.releaseClosedTranscriptState(state);
      return state.queuedLines.length > 0;
    });
    if (pendingTranscriptStates.length === 0) {
      return false;
    }

    try {
      for (const transcriptState of pendingTranscriptStates) {
        const capturedCount = transcriptState.queuedLines.length;
        let cursor = 0;
        let committedBytes = 0;
        try {
          if (!transcriptState.workflowIdentity) {
            await mkdir(dirname(transcriptState.path), { recursive: true });
          }
          while (cursor < capturedCount) {
            const lines: string[] = [];
            let batchBytes = 0;
            for (let index = cursor; index < capturedCount; index += 1) {
              const line = transcriptState.queuedLines[index];
              if (line === undefined) break;
              const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8');
              if (
                lines.length > 0 &&
                batchBytes + lineBytes > APPEND_BATCH_MAX_BYTES
              ) {
                break;
              }
              lines.push(line);
              batchBytes += lineBytes;
              if (batchBytes >= APPEND_BATCH_MAX_BYTES) break;
            }
            if (lines.length === 0) break;
            if (transcriptState.workflowIdentity) {
              this.workflowTranscriptWrites.add(transcriptState.path);
              this.bumpWorkflowTranscriptWrite(transcriptState.path);
              try {
                await appendWorkflowTranscript(
                  transcriptState.workflowIdentity,
                  lines,
                );
              } catch {
                this.workflowTranscriptAvailability.delete(
                  transcriptState.path,
                );
                if (
                  lines.some((line) =>
                    line.includes('"type":"canopy_transcript_truncated"'),
                  )
                ) {
                  transcriptState.budget.truncated = false;
                }
                cursor += lines.length;
                continue;
              } finally {
                this.workflowTranscriptWrites.delete(transcriptState.path);
                this.bumpWorkflowTranscriptWrite(transcriptState.path);
              }
            } else {
              await appendJsonlLines(
                transcriptState.path,
                `${lines.join('\n')}\n`,
              );
            }
            cursor += lines.length;
            committedBytes += batchBytes;
            if (lines.some((line) => isPersistedTranscriptContentLine(line))) {
              this.markTranscriptAvailable(transcriptState);
            }
          }
        } finally {
          if (cursor > 0) {
            const removedBytes = transcriptState.queuedLines
              .slice(0, cursor)
              .reduce((sum, line) => sum + Buffer.byteLength(`${line}\n`), 0);
            transcriptState.queuedLines.splice(0, cursor);
            transcriptState.budget.persistedBytes += committedBytes;
            transcriptState.budget.queuedBytes = Math.max(
              0,
              transcriptState.budget.queuedBytes - removedBytes,
            );
            transcriptState.queuedBytes = Math.max(
              0,
              transcriptState.queuedBytes - removedBytes,
            );
          }
          this.releaseClosedTranscriptState(transcriptState);
        }
      }
      return false;
    } catch (error) {
      writeObservabilityError(
        '[observability] failed to append transcript sidecars',
        error,
      );
      return true;
    }
  }

  private async flushJsonlQueue<T>(options: {
    pending: () => T[];
    replacePending: (entries: T[]) => void;
    directory: string;
    dayFor: (entry: T) => string;
    pathForDay: (day: string) => string;
    errorMessage: string;
  }): Promise<boolean> {
    const captured = [...options.pending()];
    if (captured.length === 0) return false;
    const byDay = new Map<string, T[]>();
    for (const entry of captured) {
      const day = options.dayFor(entry);
      const dayEntries = byDay.get(day) ?? [];
      dayEntries.push(entry);
      byDay.set(day, dayEntries);
    }
    const committed: T[] = [];
    try {
      await mkdir(options.directory, { recursive: true });
      for (const [day, entries] of Array.from(byDay)) {
        let cursor = 0;
        let lookahead: { line: string; bytes: number } | undefined;
        while (cursor < entries.length) {
          const lines: string[] = [];
          let batchBytes = 0;
          while (cursor + lines.length < entries.length) {
            let candidate = lookahead;
            if (!candidate) {
              const entry = entries[cursor + lines.length];
              const serialized = JSON.stringify(entry);
              if (serialized === undefined) {
                throw new Error('Cannot serialize observability JSONL record');
              }
              const line = `${serialized}\n`;
              candidate = { line, bytes: Buffer.byteLength(line, 'utf8') };
            }
            if (
              lines.length > 0 &&
              batchBytes + candidate.bytes > APPEND_BATCH_MAX_BYTES
            ) {
              lookahead = candidate;
              break;
            }
            lines.push(candidate.line);
            batchBytes += candidate.bytes;
            lookahead = undefined;
            if (batchBytes >= APPEND_BATCH_MAX_BYTES) break;
          }
          await appendJsonlLines(options.pathForDay(day), lines.join(''));
          for (let index = 0; index < lines.length; index += 1) {
            const entry = entries[cursor + index];
            if (entry !== undefined) committed.push(entry);
          }
          cursor += lines.length;
        }
      }
      return false;
    } catch (error) {
      writeObservabilityError(options.errorMessage, error);
      return true;
    } finally {
      if (committed.length > 0) {
        options.replacePending(
          withoutCommittedEntries(options.pending(), committed),
        );
      }
    }
  }

  private async flushAuditQueue(): Promise<boolean> {
    return this.flushJsonlQueue({
      pending: () => this.pendingPersistedEntries,
      replacePending: (entries) => {
        this.pendingPersistedEntries = entries;
      },
      directory: getAgentObservabilityAuditDir(),
      dayFor: (entry) => toIsoDay(entry.startedAt),
      pathForDay: getAgentObservabilityAuditDayFilePath,
      errorMessage: '[observability] failed to append audit entries',
    });
  }

  async flushUsageMetricEvents(): Promise<boolean> {
    return this.enqueuePersistenceTask(() => this.flushUsageMetricQueue());
  }

  private async flushUsageMetricQueue(): Promise<boolean> {
    if (this.holdsUsageMetricWrites()) return false;
    return this.flushJsonlQueue({
      pending: () => this.pendingUsageMetricEvents,
      replacePending: (entries) => {
        this.pendingUsageMetricEvents = entries;
      },
      directory: getAgentObservabilityUsageEventsDir(),
      dayFor: (event) => toIsoDay(event.timestamp),
      pathForDay: getAgentObservabilityUsageEventsDayFilePath,
      errorMessage: '[observability] failed to append usage metric events',
    });
  }

  private async flushTranscriptIndexRecords(): Promise<boolean> {
    return this.flushJsonlQueue({
      pending: () => this.pendingTranscriptIndexRecords,
      replacePending: (entries) => {
        this.pendingTranscriptIndexRecords = entries;
      },
      directory: getAgentObservabilityTranscriptIndexDir(),
      dayFor: (entry) => toIsoDay(entry.startedAt),
      pathForDay: getAgentObservabilityTranscriptIndexDayFilePath,
      errorMessage: '[observability] failed to append transcript index records',
    });
  }

  private async flushDiagnostics(): Promise<boolean> {
    return this.diagnosticsOutbox.flush();
  }

  private async flushSnapshot(): Promise<void> {
    const snapshotPath = getAgentObservabilitySnapshotPath();
    const snapshot: AgentObservabilitySnapshot = {
      ...this.savedAuditOverview(),
      usage: this.buildUsageOverview(),
    };
    snapshot.recentEntries = snapshot.recentEntries.map(
      projectWorkflowAuditEntry,
    );
    delete snapshot.usage.openCodeAccounts;
    delete snapshot.usage.antigravityAccount;
    snapshot.usage.accountSnapshots = pruneRetainedAccountSnapshots(
      Array.from(this.retainedAccountSnapshots.values()),
      Date.now(),
    );
    const serializedSnapshot = serializedSnapshotForComparison(snapshot);
    if (
      this.persistedSnapshotIdentity &&
      sameSnapshotContent(this.persistedSnapshot, serializedSnapshot)
    ) {
      try {
        const current = snapshotFileIdentity(
          await stat(snapshotPath, { bigint: true }),
        );
        if (current === this.persistedSnapshotIdentity) return;
      } catch {}
    }
    const tempPath = `${snapshotPath}.tmp`;
    try {
      await mkdir(dirname(snapshotPath), { recursive: true });
      await writeFile(tempPath, serializedSnapshot.text, 'utf8');
      let stagedIdentity: string | null = null;
      try {
        stagedIdentity = snapshotOwnedFileIdentity(
          await stat(tempPath, { bigint: true }),
        );
      } catch {}
      await rename(tempPath, snapshotPath);
      this.persistedSnapshot = serializedSnapshot;
      this.persistedSnapshotIdentity = null;
      if (stagedIdentity) {
        try {
          const destination = await stat(snapshotPath, { bigint: true });
          if (snapshotOwnedFileIdentity(destination) === stagedIdentity) {
            this.persistedSnapshotIdentity = snapshotFileIdentity(destination);
          }
        } catch {}
      }
    } catch (error) {
      this.persistedSnapshotIdentity = null;
      writeObservabilityError(
        '[observability] failed to write snapshot',
        error,
      );
      await rm(tempPath, { force: true }).catch(() => {});
    }
  }

  private async runFlush(): Promise<boolean> {
    while (true) {
      const transcriptFailed = await this.flushTranscriptSidecars();
      const auditFailed = await this.flushAuditQueue();
      const usageMetricFailed = await this.flushUsageMetricQueue();
      const transcriptIndexFailed = await this.flushTranscriptIndexRecords();
      const diagnosticsFailed = await this.flushDiagnostics();
      await this.flushSnapshot();

      if (
        transcriptFailed ||
        auditFailed ||
        usageMetricFailed ||
        transcriptIndexFailed ||
        diagnosticsFailed
      )
        return true;
      if (!this.hasPendingWrites()) return false;
    }
  }

  private isEntryWithinRetention(entry: AgentAuditEntry): boolean {
    return (
      new Date(entry.startedAt).getTime() >=
      getRetentionCutoffTime(this.retentionDays)
    );
  }

  private async loadRetentionDaysFromPreferences(): Promise<void> {
    if (this.retentionDaysLoadPromise) {
      await this.retentionDaysLoadPromise;
      return;
    }

    this.retentionDaysLoadPromise = this.host
      .readAuditRetentionDays()
      .then((days) => {
        if (days !== undefined && days !== this.retentionDays) {
          this.retentionDays = days;
          this.routeReadGeneration += 1;
        }
      })
      .catch(() => {})
      .finally(() => {
        this.retentionDaysLoadPromise = null;
      });

    await this.retentionDaysLoadPromise;
  }

  private async pruneOldDayFiles(): Promise<void> {
    const auditDir = getAgentObservabilityAuditDir();
    let filenames: string[] = [];
    try {
      filenames = await readdir(auditDir);
    } catch {
      filenames = [];
    }

    const cutoffTime = getRetentionCutoffTime(this.retentionDays);
    const retentionDays = this.retentionDays;

    await Promise.all(
      filenames
        .filter((name) => name.endsWith('.jsonl'))
        .map(async (filename) => {
          const day = filename.replace(/\.jsonl$/, '');
          const fileDayTime = retainedDayStartTime(day);
          if (fileDayTime === null || fileDayTime >= cutoffTime) {
            return;
          }
          const decision = await mayPruneAuditDayFile({
            dayFilename: filename,
            fileDayTime,
            cutoffTime,
            retentionDays,
          });
          if (!decision.prune) {
            return;
          }
          const filePath = getAgentObservabilityAuditDayFilePath(day);
          const verified = decision.verified;
          if (verified === undefined) {
            await rm(filePath, { force: true });
            return;
          }
          await this.enqueuePersistenceTask(async (): Promise<void> => {
            const current = await stat(filePath);
            if (
              !sameAuditDayFileIdentity(verified, {
                size: current.size,
                mtimeMs: current.mtimeMs,
                ino: current.ino,
              })
            ) {
              return;
            }
            await rm(filePath, { force: true });
          });
        }),
    ).catch(() => {});

    const usageEventsDir = getAgentObservabilityUsageEventsDir();
    let usageEventDays: string[] = [];
    try {
      usageEventDays = await readdir(usageEventsDir);
    } catch {
      usageEventDays = [];
    }

    const usageEventCutoffTime =
      Date.now() - USAGE_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

    await Promise.all(
      usageEventDays
        .filter((name) => name.endsWith('.jsonl'))
        .map(async (filename) => {
          const day = filename.replace(/\.jsonl$/, '');
          const fileDayTime = retainedDayStartTime(day);
          if (fileDayTime === null || fileDayTime >= usageEventCutoffTime) {
            return;
          }
          await rm(getAgentObservabilityUsageEventsDayFilePath(day), {
            force: true,
          });
        }),
    ).catch(() => {});

    void appendDiagnosticsOnDaemon([]).catch(() => undefined);

    await retainWorkflowTranscripts(cutoffTime).catch(() => {});
    for (const path of this.workflowTranscriptAvailability.keys()) {
      const day = basename(path).slice(0, 10);
      if (Date.parse(day) < cutoffTime)
        this.workflowTranscriptAvailability.delete(path);
    }
    const transcriptsDir = getAgentObservabilityTranscriptsDir();
    let transcriptDays: string[] = [];
    try {
      transcriptDays = await readdir(transcriptsDir);
    } catch {
      transcriptDays = [];
    }

    await Promise.all(
      transcriptDays.map(async (day) => {
        const directoryDayTime = retainedDayStartTime(day);
        if (directoryDayTime === null || directoryDayTime >= cutoffTime) {
          return;
        }
        await rm(getAgentObservabilityTranscriptDayDir(day), {
          force: true,
          recursive: true,
        });
      }),
    ).catch(() => {});

    const transcriptIndexDir = getAgentObservabilityTranscriptIndexDir();
    let transcriptIndexDays: string[] = [];
    try {
      transcriptIndexDays = await readdir(transcriptIndexDir);
    } catch {
      transcriptIndexDays = [];
    }

    await Promise.all(
      transcriptIndexDays
        .filter((name) => name.endsWith('.jsonl'))
        .map(async (filename) => {
          const day = filename.replace(/\.jsonl$/, '');
          const fileDayTime = retainedDayStartTime(day);
          if (fileDayTime === null || fileDayTime >= cutoffTime) {
            return;
          }
          await rm(getAgentObservabilityTranscriptIndexDayFilePath(day), {
            force: true,
          });
        }),
    ).catch(() => {});
  }
}

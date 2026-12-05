// Phase 01e2 of the workflow assistant history plan (CAN-8244): workflow
// assistant turns and helpers are written to the plaintext audit, snapshot,
// usage and diagnostics records only through a positive, content-free
// projection. Ids, closed enums, fixed labels and numeric metrics pass; free
// text (errors, provider-supplied labels, display names) never does.

import {
  PIPELINE_EDITOR_PROJECT_ID,
  type AgentAuditEntry,
  type UsageMetricEvent,
} from '@canopy/desktop-shared/types';
import { normalizeAuditEntry } from '@canopy/core-runtime/observability';
import { ALL_MODELS, resolveModelAlias } from '@canopy/desktop-shared/types';
import {
  CHAT_TURN_FAILURE_CATEGORIES,
  classifyChatTurnFailure,
} from './chat-turn-failure';
import { isWorkflowAuditTranscript } from './workflow-transcripts';
import type { SessionDiagnosticRecord } from './service';

/** Optional fields that are ids, closed enums, fixed labels or numbers. */
const COPIED_ENTRY_FIELDS = [
  'modelSource',
  'executionHarness',
  'completedAt',
  'durationMs',
  'model',
  'agentId',
  'requestedModel',
  'totalCostUsd',
  'observedCost',
  'modelRouting',
  'serviceTier',
  'billableToolCounts',
  'projectId',
  'worktreeId',
  'contextWorkspaceId',
  'repoId',
  'chatId',
  'userMessageId',
  'sdkSessionId',
  'pipelineId',
  'pipelineExecutionId',
  'jobId',
  'stepId',
  'attempt',
  'recovery',
  'chatMode',
  'linkTarget',
  'aiCreditsRouted',
  'modelGatewayRouted',
  // Billing attribution of the account that paid, not workflow content.
  'providerAccountKey',
  'providerAccountEmail',
  'providerPlanType',
  'autonomous',
  'billingBasis',
  'compactions',
  'interfaceToolCalls',
  'planEvents',
  'rootPipelineExecutionId',
  'sdkCumulativeCostUsd',
  'costDerivation',
  'modelUsage',
  'costRepair',
] as const satisfies readonly (keyof AgentAuditEntry)[];

/**
 * A provider-dated Claude id (`claude-opus-4-5-20251101`): a fixed family
 * vocabulary, version numbers, an optional date and context suffix, so it
 * can carry no free text.
 */
const DATED_CLAUDE_MODEL_ID =
  /^claude-(?:opus|sonnet|haiku)-\d{1,2}(?:-\d{1,2})?(?:-\d{8})?(?:\[1m\])?$/;

/**
 * A provider can report its own model string, so a workflow record keeps a
 * model id only when it, or the alias it names, is a registered entry of the
 * app's model list, or when it is a provider-dated Claude id; anything else
 * is `unknown`. Membership is exact: a vendor-prefixed id that is merely well
 * formed (`cursor:…`, `copilot:…`) is not registered, so it is `unknown`.
 */
export function workflowModelId(model: string): string {
  return ALL_MODELS.includes(resolveModelAlias(model)) ||
    DATED_CLAUDE_MODEL_ID.test(model)
    ? model
    : 'unknown';
}

/** The closed codes a projected error can hold. */
const WORKFLOW_FAILURE_CODES: ReadonlySet<string> = new Set(
  CHAT_TURN_FAILURE_CATEGORIES.map((category) => `failure:${category}`),
);

/**
 * A closed failure code; never the provider's error text. Idempotent: a value
 * that is already a closed code is kept, since a restored snapshot row is
 * projected again on the next write and its text no longer classifies.
 */
export function workflowFailureCode(
  provider: AgentAuditEntry['provider'],
  error: string,
): string {
  if (WORKFLOW_FAILURE_CODES.has(error)) return error;
  const failure = classifyChatTurnFailure({ provider, error });
  return `failure:${failure?.category ?? 'other'}`;
}

/**
 * The content-free form of a workflow assistant audit entry. Any other entry
 * is returned unchanged.
 */
export function projectWorkflowAuditEntry(
  entry: AgentAuditEntry,
): AgentAuditEntry {
  if (!isWorkflowAuditTranscript(entry)) return entry;
  const projected: AgentAuditEntry = {
    id: entry.id,
    eventType: entry.eventType,
    status: entry.status,
    provider: entry.provider,
    label: entry.label,
    startedAt: entry.startedAt,
    tokens: entry.tokens,
    messageCount: entry.messageCount,
    assistantMessageCount: entry.assistantMessageCount,
    toolUseCount: entry.toolUseCount,
    subAgentCount: entry.subAgentCount,
    toolCounts: entry.toolCounts,
    hasTranscript: entry.hasTranscript,
  };
  for (const key of COPIED_ENTRY_FIELDS) {
    if (entry[key] !== undefined)
      Object.assign(projected, { [key]: entry[key] });
  }
  if (entry.error !== undefined)
    projected.error = workflowFailureCode(entry.provider, entry.error);
  if (entry.model !== undefined) projected.model = workflowModelId(entry.model);
  if (entry.observedCost?.model !== undefined)
    projected.observedCost = {
      ...entry.observedCost,
      model: workflowModelId(entry.observedCost.model),
    };
  if (entry.modelUsage)
    projected.modelUsage = entry.modelUsage.map((usage) => ({
      ...usage,
      model: workflowModelId(usage.model),
    }));
  if (entry.context)
    projected.context = {
      endTokens: entry.context.endTokens,
      windowTokens: entry.context.windowTokens,
      ...(entry.context.peakTokens === undefined
        ? {}
        : { peakTokens: entry.context.peakTokens }),
    };
  if (entry.subagents)
    projected.subagents = entry.subagents.map(
      ({ id, kind, model, tokens, totalTokens, costUsd, inclusion }) => ({
        id,
        kind,
        tokens,
        inclusion,
        ...(model === undefined ? {} : { model: workflowModelId(model) }),
        ...(totalTokens === undefined ? {} : { totalTokens }),
        ...(costUsd === undefined ? {} : { costUsd }),
      }),
    );
  if (entry.delegation) {
    const delegation = { ...entry.delegation };
    delete delegation.label;
    projected.delegation = delegation;
  }
  // Ids and counts only: an account label can be credential metadata or a
  // configured group name, and cost attribution never reads it.
  if (entry.accountProxy)
    projected.accountProxy = {
      connectionId: entry.accountProxy.connectionId,
      accounts: entry.accountProxy.accounts.map(({ authIndex, requests }) => ({
        authIndex,
        requests,
      })),
    };
  return projected;
}

/** Workflow usage events lose display labels and free-text errors. */
export function projectWorkflowUsageEvent(
  event: UsageMetricEvent,
): UsageMetricEvent {
  if (event.workspaceId !== PIPELINE_EDITOR_PROJECT_ID) return event;
  const projected = { ...event };
  delete projected.workspaceLabel;
  delete projected.repoLabel;
  if ('model' in projected && projected.model !== undefined)
    projected.model = workflowModelId(projected.model);
  if ('error' in projected && projected.error !== undefined)
    projected.error = workflowFailureCode(
      projected.provider === 'codex' ? 'codex' : 'claude',
      projected.error,
    );
  return projected;
}

/**
 * Session diagnostic fields that may stay on a workflow session's record:
 * ids and closed enums. Every number and boolean also stays. Anything else,
 * such as an error message, stderr tail, resource name or path, is dropped.
 */
const KEPT_SESSION_DIAGNOSTIC_STRINGS: ReadonlySet<string> = new Set([
  'version',
  'timestamp',
  'kind',
  'sessionKey',
  'projectId',
  'worktreeId',
  'chatId',
  'providerType',
  'turnUserMessageId',
  'eventTurnUserMessageId',
  'emptyCompletionTurnUserMessageId',
  'sessionInstanceId',
  'delegationId',
  'endpoint',
  'claudeAiCredits402Outcome',
  'claudeProcessUntrackedReason',
  'mainErrorKind',
  'reason',
  'resourceKind',
  'queueGateSource',
  'queueGateOwnerId',
  'waitOperationId',
  'waitOutcome',
  'queueDrainGuard',
  'queueDrainWakeEvent',
  'sendFailureReason',
  'recoveryStatus',
  'recoveryStrategy',
  'outcome',
  'source',
  'chatEventDropGate',
  'inputAttemptId',
  'inputGeneration',
  'inputOrigin',
  'inputDeliveryOutcome',
  'inputErrorClass',
  'turnStateInvariant',
  'chatCommandType',
  'chatCommandId',
  'chatCommandOutcome',
  'chatStorageKind',
  'chatStorageAuthority',
  'chatStorageJournalTailReason',
  'chatStorageMaintenanceReason',
  'chatStorageGapStaleComponent',
  'authResumeStatus',
  'authResumeTrigger',
  'decision',
  'scope',
  'targetKind',
  'approvalDecisionSource',
  'worktreeStatsMode',
  'worktreeStatsOutcome',
  'archiveIoStage',
  'archiveIoChildCleanup',
  'archiveIoOutcome',
]);

/** Remembers workflow sessions so later records that carry only a session id classify too. */
export class WorkflowSessionDiagnostics {
  private readonly sessionKeys = new Set<string>();
  private readonly sessionInstanceIds = new Set<string>();

  /** Trusted project and session identity, before and after any audit entry. */
  isWorkflowSession(record: SessionDiagnosticRecord): boolean {
    const workflowProject =
      record.projectId === PIPELINE_EDITOR_PROJECT_ID ||
      record.waitScope?.projectId === PIPELINE_EDITOR_PROJECT_ID ||
      record.sessionKey?.startsWith(`${PIPELINE_EDITOR_PROJECT_ID}/`) ===
        true ||
      record.sessionKey?.startsWith(`chat:${PIPELINE_EDITOR_PROJECT_ID}/`) ===
        true;
    if (workflowProject) {
      if (record.sessionKey) this.sessionKeys.add(record.sessionKey);
      if (record.sessionInstanceId)
        this.sessionInstanceIds.add(record.sessionInstanceId);
      return true;
    }
    return (
      (record.sessionKey !== undefined &&
        this.sessionKeys.has(record.sessionKey)) ||
      (record.sessionInstanceId !== undefined &&
        this.sessionInstanceIds.has(record.sessionInstanceId))
    );
  }

  /** The content-free form of a workflow session's record. */
  project(record: SessionDiagnosticRecord): SessionDiagnosticRecord {
    return this.isWorkflowSession(record)
      ? contentFreeSessionDiagnostic(record)
      : record;
  }
}

/** Keeps only numbers, booleans, null and allowlisted id and enum strings. */
export function contentFreeSessionDiagnostic<T extends object>(record: T): T {
  const projected = { ...record };
  for (const key of Object.keys(projected)) {
    const value: unknown = Reflect.get(projected, key);
    const kept =
      value === null ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      (typeof value === 'string' && KEPT_SESSION_DIAGNOSTIC_STRINGS.has(key));
    if (!kept) Reflect.deleteProperty(projected, key);
  }
  return projected;
}

/** Workflow identity read from a persisted row's stored fields, before any full parse. */
function isWorkflowRow(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const eventType: unknown = Reflect.get(value, 'eventType');
  const projectId: unknown = Reflect.get(value, 'projectId');
  const id: unknown = Reflect.get(value, 'id');
  return (
    typeof eventType === 'string' &&
    isWorkflowAuditTranscript({
      eventType,
      ...(typeof projectId === 'string' ? { projectId } : {}),
      ...(typeof id === 'string' ? { id } : {}),
    })
  );
}

/** Id and closed-enum strings a parser-rejected workflow row may keep. */
const LEGACY_ROW_STRINGS: ReadonlySet<string> = new Set([
  'id',
  'eventType',
  'status',
  'provider',
  'label',
  'startedAt',
  'completedAt',
  'projectId',
  'worktreeId',
  'chatId',
  'userMessageId',
  'model',
  'agentId',
  'requestedModel',
  'sdkSessionId',
  'pipelineId',
  'pipelineExecutionId',
  'chatMode',
  'billingBasis',
  'executionHarness',
  'modelSource',
  'serviceTier',
  'contextWorkspaceId',
  'repoId',
  'jobId',
  'stepId',
]);

/**
 * A workflow row in content-free form. A row the audit parser rejects, such
 * as one written by an older build for a provider the parser no longer
 * accepts, keeps only numbers, booleans and allowlisted id and enum strings,
 * and its error becomes a closed failure code.
 */
function contentFreeWorkflowRow(value: Record<string, unknown>): unknown {
  const entry = normalizeAuditEntry(value);
  if (entry) return projectWorkflowAuditEntry(entry);
  const row: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (
      typeof field === 'number' ||
      typeof field === 'boolean' ||
      (typeof field === 'string' && LEGACY_ROW_STRINGS.has(key))
    )
      row[key] = field;
  }
  if (typeof row.model === 'string') row.model = workflowModelId(row.model);
  if (typeof value.error === 'string')
    row.error = WORKFLOW_FAILURE_CODES.has(value.error)
      ? value.error
      : 'failure:other';
  return row;
}

/**
 * The content-free JSON for a retained persisted row that a cleanup rewrite
 * carries forward. Rows written before phase 01e2 may still hold free text;
 * any other row keeps its exact bytes.
 */
export function contentFreeAuditLine(line: string, parsed: unknown): string {
  return isWorkflowRow(parsed)
    ? JSON.stringify(contentFreeWorkflowRow(parsed))
    : line;
}

/** The same for a retained snapshot row. */
export function contentFreeSnapshotRow(row: unknown): unknown {
  return isWorkflowRow(row) ? contentFreeWorkflowRow(row) : row;
}

/** The same for a retained session diagnostic record. */
export function contentFreeSessionDiagnosticLine(
  line: string,
  parsed: Record<string, unknown>,
): string {
  const scope = parsed.waitScope;
  const workflow =
    parsed.projectId === PIPELINE_EDITOR_PROJECT_ID ||
    (typeof scope === 'object' &&
      scope !== null &&
      Reflect.get(scope, 'projectId') === PIPELINE_EDITOR_PROJECT_ID);
  return workflow ? JSON.stringify(contentFreeSessionDiagnostic(parsed)) : line;
}

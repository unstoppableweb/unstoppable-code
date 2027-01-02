import {
  ATTENTION_DETAIL_MAX_CHARS,
  clampTelemetryClientId,
  MAX_TELEMETRY_BODY_BYTES,
  MAX_TELEMETRY_CLIENT_ID_LENGTH,
  MAX_TELEMETRY_LABEL_LENGTH,
  MAX_TELEMETRY_NAME_LENGTH,
  MAX_TELEMETRY_PIPELINE_RUNS_PER_WORKTREE,
  MAX_TELEMETRY_PLANS_PER_WORKTREE,
  MAX_TELEMETRY_PR_URL_LENGTH,
  MAX_TELEMETRY_PULL_REQUESTS_PER_WORKTREE,
  MAX_TELEMETRY_REVIEW_STATUS_LENGTH,
  MAX_TELEMETRY_SUMMARIES_PER_WORKTREE,
  MAX_TELEMETRY_SUMMARY_BYTES,
  MAX_TELEMETRY_TURN_DURATION_MS,
  MAX_TELEMETRY_TURNS_PER_WORKTREE,
  PIPELINE_RUN_STATUSES,
  TELEMETRY_TOOL_CATEGORIES,
  type PipelineRunStatusValue,
  type TelemetryAttention,
  type TelemetryEventType,
  type TelemetryIngestRequest,
  type TelemetryPipelineRunPayload,
  type TelemetryPlanPayload,
  type TelemetryPullRequestPayload,
  type TelemetryObservedCost,
  type TelemetryShareScope,
  type TelemetryTokenTotals,
  type TelemetryToolCategory,
  type TelemetryToolCountMap,
  type TelemetryTurnPayload,
  type TelemetryWorktreePayload,
  type TelemetryWorktreeSummarySnapshot,
} from '@canopy/protocol';
import type { TelemetrySharingVisibility, TrackedPlanData } from '../types';
import type { WorktreeSummaryData } from '../types';
import type { WorktreePrStatus } from '../types/github';
import type {
  AgentAuditEntry,
  AgentAuditEventType,
  PipelineRunUsageEvent,
} from '@canopy/execution-engine/types/observability';
import { redactSecrets } from '@canopy/execution-engine/lib/redaction';
import {
  redactSecretsForUpload,
  redactSerializedLines,
} from '@canopy/protocol/secret-redaction/json';

export const AUDIT_EVENT_TELEMETRY_MAPPING: Record<
  AgentAuditEventType,
  TelemetryEventType | null
> = {
  worktree_chat: 'worktree_chat',
  standalone_chat: 'standalone_chat',
  app_advisor: 'app_advisor',
  pipeline_editor: 'pipeline_editor',
  pipeline_agent_turn: 'pipeline_agent_turn',
  pipeline_advisor: 'pipeline_advisor',
  pr_generation: 'pr_generation',
  pr_split_planning: null,
  commit_message_generation: 'commit_message_generation',
  branch_naming: 'branch_naming',
  cron_generation: 'cron_generation',
  automation_if_command_generation: 'automation_if_command_generation',
  worktree_summary: 'worktree_summary',
  chat_summary: 'chat_summary',
  chat_handoff_summary: null,
  archive_summary: 'archive_summary',
  worktree_plan_chat: 'worktree_plan_chat',
  worktree_plan_diagram: 'worktree_plan_diagram',
  code_review_annotations: null,
  code_review_diagram: null,
  local_memory_consolidation: null,
  local_memory_chat_profile: null,
  skill_suggestion_scan: null,
  managed_delegation: null,
};

export interface TruncateToBytesOptions {
  lineAware?: boolean;
}

export function truncateToBytes(
  text: string,
  maxBytes: number,
  options: TruncateToBytesOptions = {},
): string {
  const encoder = new TextEncoder();
  const encoded = encoder.encode(text);
  if (encoded.length <= maxBytes) {
    return text;
  }
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const truncated = decoder
    .decode(encoded.subarray(0, maxBytes))
    .replace(/\uFFFD+$/, '');
  if (options.lineAware === true) {
    const lastNewline = truncated.lastIndexOf('\n');
    if (lastNewline >= 0) {
      return truncated.slice(0, lastNewline);
    }
  }
  return truncated;
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function clampText(value: string, maxLen: number): string {
  return value.length <= maxLen ? value : value.slice(0, maxLen);
}

export function clampId(value: string, maxLen: number): string {
  return clampTelemetryClientId(value, maxLen);
}

export function prepareTelemetryBody(
  text: string,
  maxBytes: number = MAX_TELEMETRY_BODY_BYTES,
): string {
  return truncateToBytes(redactSerializedLines(text), maxBytes, {
    lineAware: true,
  });
}

export function mapVisibilityToShareScope(
  visibility: TelemetrySharingVisibility,
): TelemetryShareScope | null {
  if (visibility === 'off') {
    return null;
  }
  return visibility;
}

export function toSparseToolCounts(
  counts: AgentAuditEntry['toolCounts'],
): TelemetryToolCountMap | undefined {
  const sparse: TelemetryToolCountMap = {};
  let any = false;
  for (const category of TELEMETRY_TOOL_CATEGORIES) {
    const key: TelemetryToolCategory = category;
    const value = counts[key];
    if (typeof value === 'number' && value > 0) {
      sparse[key] = value;
      any = true;
    }
  }
  return any ? sparse : undefined;
}

function mapTokenTotals(
  tokens: AgentAuditEntry['tokens'],
): TelemetryTokenTotals {
  return {
    input: tokens.input,
    output: tokens.output,
    cacheReadInput: tokens.cacheReadInputTokens,
    cacheCreationInput: tokens.cacheCreationInputTokens,
  };
}

function mapObservedCost(
  observedCost: AgentAuditEntry['observedCost'],
): TelemetryObservedCost | undefined {
  if (!observedCost) {
    return undefined;
  }
  return {
    status: observedCost.status,
    reason: observedCost.reason,
    ...(typeof observedCost.tokenUsd === 'number'
      ? { tokenUsd: observedCost.tokenUsd }
      : {}),
    ...(typeof observedCost.nonTokenUsd === 'number'
      ? { nonTokenUsd: observedCost.nonTokenUsd }
      : {}),
    ...(observedCost.pricingBasis
      ? { pricingBasis: observedCost.pricingBasis }
      : {}),
    ...(observedCost.contextTier
      ? { contextTier: observedCost.contextTier }
      : {}),
    ...(observedCost.canonicalServiceTier
      ? { canonicalServiceTier: observedCost.canonicalServiceTier }
      : {}),
  };
}

export interface TurnMappingOptions {
  transcriptBody?: string;
  maxBodyBytes?: number;
}

export function toTelemetryEventType(
  eventType: AgentAuditEntry['eventType'],
): TelemetryEventType | null {
  return AUDIT_EVENT_TELEMETRY_MAPPING[eventType];
}

export function isPlausibleTurnDurationMs(
  durationMs: number | undefined,
): durationMs is number {
  return (
    durationMs !== undefined &&
    Number.isInteger(durationMs) &&
    durationMs >= 0 &&
    durationMs <= MAX_TELEMETRY_TURN_DURATION_MS
  );
}

export function mapAuditEntryToTurnPayload(
  entry: AgentAuditEntry,
  options: TurnMappingOptions = {},
): TelemetryTurnPayload | null {
  if (
    entry.provider === 'cursor' ||
    entry.provider === 'copilot' ||
    entry.provider === 'antigravity' ||
    entry.provider === 'opencode'
  )
    return null;
  const eventType = toTelemetryEventType(entry.eventType);
  if (eventType === null) {
    return null;
  }
  const payload: TelemetryTurnPayload = {
    clientTurnId: clampId(entry.id, MAX_TELEMETRY_CLIENT_ID_LENGTH),
    eventType,
    status: entry.status,
    provider: entry.provider,
    label: clampText(entry.label, MAX_TELEMETRY_LABEL_LENGTH),
    startedAt: entry.startedAt,
    tokens: mapTokenTotals(entry.tokens),
    messageCount: entry.messageCount,
    assistantMessageCount: entry.assistantMessageCount,
    toolUseCount: entry.toolUseCount,
    subAgentCount: entry.subAgentCount,
  };

  if (entry.chatMode !== undefined) {
    payload.chatMode = entry.chatMode;
  }
  if (entry.model !== undefined) {
    payload.model = clampText(entry.model, MAX_TELEMETRY_NAME_LENGTH);
  }
  if (entry.completedAt !== undefined) {
    payload.completedAt = entry.completedAt;
  }
  if (isPlausibleTurnDurationMs(entry.durationMs)) {
    payload.durationMs = entry.durationMs;
  }
  if (entry.totalCostUsd !== undefined) {
    payload.totalCostUsd = entry.totalCostUsd;
  }
  const observedCost = mapObservedCost(entry.observedCost);
  if (observedCost !== undefined) {
    payload.observedCost = observedCost;
  }
  const toolCounts = toSparseToolCounts(entry.toolCounts);
  if (toolCounts) {
    payload.toolCounts = toolCounts;
  }
  if (entry.chatId !== undefined) {
    payload.clientChatId = clampId(
      entry.chatId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    );
  }
  if (entry.userMessageId !== undefined) {
    payload.clientUserMessageId = clampId(
      entry.userMessageId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    );
  }
  if (entry.repoId !== undefined) {
    payload.clientRepoId = clampId(
      entry.repoId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    );
  }
  if (entry.pipelineId !== undefined) {
    payload.clientPipelineId = clampId(
      entry.pipelineId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    );
  }
  if (entry.turnSource !== undefined) {
    payload.turnSource = entry.turnSource;
  }
  if (entry.pipelineExecutionId !== undefined) {
    payload.clientPipelineExecutionId = clampId(
      entry.pipelineExecutionId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    );
  }

  if (entry.aiCreditsRouted === true) {
    payload.aiCreditsRouted = true;
  } else {
    if (entry.providerAccountKey !== undefined) {
      payload.providerAccountKey = clampId(
        entry.providerAccountKey,
        MAX_TELEMETRY_CLIENT_ID_LENGTH,
      );
    }
    if (entry.providerAccountEmail !== undefined) {
      payload.providerAccountEmail = clampText(
        entry.providerAccountEmail,
        MAX_TELEMETRY_NAME_LENGTH,
      );
    }
    if (entry.providerPlanType !== undefined) {
      payload.providerPlanType = clampText(
        entry.providerPlanType,
        MAX_TELEMETRY_NAME_LENGTH,
      );
    }
  }

  const body = options.transcriptBody;
  if (body !== undefined && body.length > 0) {
    payload.body = prepareTelemetryBody(body, options.maxBodyBytes);
  }

  return payload;
}

export interface PlanMappingOptions {
  clientChatId?: string;
  maxBodyBytes?: number;
}

export function mapTrackedPlanToPlanPayload(
  plan: TrackedPlanData,
  options: PlanMappingOptions = {},
): TelemetryPlanPayload {
  const body = prepareTelemetryBody(plan.content, options.maxBodyBytes);
  const payload: TelemetryPlanPayload = {
    clientPlanId: clampId(plan.id, MAX_TELEMETRY_CLIENT_ID_LENGTH),
    title: clampText(
      redactSecretsForUpload(plan.title),
      MAX_TELEMETRY_NAME_LENGTH,
    ),
    reviewStatus: clampText(
      plan.reviewStatus,
      MAX_TELEMETRY_REVIEW_STATUS_LENGTH,
    ),
    planVersion: plan.latestRevisionNumber,
    planTextBytes: utf8ByteLength(body),
    planLineCount: body.length === 0 ? 0 : body.split('\n').length,
  };
  if (options.clientChatId !== undefined) {
    payload.clientChatId = clampId(
      options.clientChatId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    );
  }
  if (body.length > 0) {
    payload.body = body;
  }
  const implementationStartedAt =
    plan.approvedAt ??
    (plan.linkedExecutionIds.length > 0 ? plan.updatedAt : undefined);
  if (implementationStartedAt !== undefined) {
    payload.implementationStartedAt = implementationStartedAt;
  }
  return payload;
}

export function mapWorktreePrStatusToPayloads(
  status: WorktreePrStatus,
): TelemetryPullRequestPayload[] {
  const payloads: TelemetryPullRequestPayload[] = [];
  for (const repo of status.repos) {
    const pr = repo.status;
    if (!pr) {
      continue;
    }
    const payload: TelemetryPullRequestPayload = {
      repoId: clampId(repo.repoId, MAX_TELEMETRY_CLIENT_ID_LENGTH),
      repoName: clampText(repo.repoName, MAX_TELEMETRY_NAME_LENGTH),
      prNumber: pr.prNumber,
      prUrl: clampText(pr.prUrl, MAX_TELEMETRY_PR_URL_LENGTH),
      title: clampText(
        redactSecretsForUpload(pr.title),
        MAX_TELEMETRY_LABEL_LENGTH,
      ),
      state: pr.state,
      checkStatus: pr.checkStatus,
      reviewStatus: pr.reviewStatus,
      hasConflicts: pr.hasConflicts,
      commentCount: pr.commentCount,
      prUpdatedAt: pr.updatedAt,
      lastCheckedAt: status.lastCheckedAt,
    };
    if (pr.openedAt !== undefined) {
      payload.openedAt = pr.openedAt;
    }
    if (pr.mergedAt !== undefined) {
      payload.mergedAt = pr.mergedAt;
    }
    if (pr.additions !== undefined) {
      payload.additions = pr.additions;
    }
    if (pr.deletions !== undefined) {
      payload.deletions = pr.deletions;
    }
    if (pr.changedFiles !== undefined) {
      payload.changedFiles = pr.changedFiles;
    }
    payloads.push(payload);
  }
  return payloads;
}

function isPipelineRunStatus(
  value: string | undefined,
): value is PipelineRunStatusValue {
  return (
    value !== undefined &&
    (PIPELINE_RUN_STATUSES as readonly string[]).includes(value)
  );
}

export function mapPipelineRunUsageEventToPayload(
  event: PipelineRunUsageEvent,
): TelemetryPipelineRunPayload | null {
  if (!isPipelineRunStatus(event.status)) {
    return null;
  }
  const payload: TelemetryPipelineRunPayload = {
    clientPipelineRunId: clampId(
      event.pipelineExecutionId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    pipelineId: clampId(event.pipelineId, MAX_TELEMETRY_CLIENT_ID_LENGTH),
    pipelineName: clampText(event.pipelineName, MAX_TELEMETRY_NAME_LENGTH),
    status: event.status,
    startedAt: event.runStartedAt,
  };
  if (event.runCompletedAt !== undefined) {
    payload.completedAt = event.runCompletedAt;
  }
  if (event.runDurationMs !== undefined) {
    payload.runDurationMs = event.runDurationMs;
  }
  if (event.jobCount !== undefined) {
    payload.jobCount = event.jobCount;
  }
  if (event.stepCount !== undefined) {
    payload.stepCount = event.stepCount;
  }
  if (event.agentStepCount !== undefined) {
    payload.agentStepCount = event.agentStepCount;
  }
  if (event.retryCount !== undefined) {
    payload.retryCount = event.retryCount;
  }
  return payload;
}

export function mapWorktreeSummaryToText(
  summary: WorktreeSummaryData,
  beforeMasking: (text: string) => string = (text) => text,
): string {
  const parts: string[] = [summary.title.trim(), summary.description.trim()];
  for (const highlight of summary.highlights) {
    const trimmed = highlight.trim();
    if (trimmed.length > 0) {
      parts.push(`- ${trimmed}`);
    }
  }
  const text = parts.filter((part) => part.length > 0).join('\n');
  return truncateToBytes(
    redactSecretsForUpload(beforeMasking(text)),
    MAX_TELEMETRY_SUMMARY_BYTES,
  );
}

interface IngestPieceCollections {
  turns: TelemetryTurnPayload[];
  plans: TelemetryPlanPayload[];
  pullRequests: TelemetryPullRequestPayload[];
  pipelineRuns: TelemetryPipelineRunPayload[];
  summaries: TelemetryWorktreeSummarySnapshot[];
}

function emptyIngestPieceCollections(): IngestPieceCollections {
  return {
    turns: [],
    plans: [],
    pullRequests: [],
    pipelineRuns: [],
    summaries: [],
  };
}

function buildIngestPiece(
  request: TelemetryIngestRequest,
  worktree: TelemetryWorktreePayload,
  collections: IngestPieceCollections,
  isFirstPiece: boolean,
  omitEmptyCollections: boolean,
): TelemetryIngestRequest {
  const wt: TelemetryWorktreePayload = {
    clientLocalId: worktree.clientLocalId,
    ...(worktree.sourceClientLocalId !== undefined
      ? { sourceClientLocalId: worktree.sourceClientLocalId }
      : {}),
    ...(worktree.sourceRelayDeviceId !== undefined
      ? { sourceRelayDeviceId: worktree.sourceRelayDeviceId }
      : {}),
    ...(worktree.notificationSpace !== undefined
      ? { notificationSpace: worktree.notificationSpace }
      : {}),
    branchName: worktree.branchName,
  };
  if (worktree.status !== undefined) {
    wt.status = worktree.status;
  }
  if (worktree.clientCreatedAt !== undefined) {
    wt.clientCreatedAt = worktree.clientCreatedAt;
  }
  if (worktree.userActiveAt !== undefined) {
    wt.userActiveAt = worktree.userActiveAt;
  }
  if (isFirstPiece && worktree.summary !== undefined) {
    wt.summary = worktree.summary;
  }
  const include = (length: number): boolean =>
    omitEmptyCollections ? length > 0 : true;
  if (include(collections.turns.length)) {
    wt.turns = collections.turns;
  }
  if (include(collections.plans.length)) {
    wt.plans = collections.plans;
  }
  if (include(collections.pullRequests.length)) {
    wt.pullRequests = collections.pullRequests;
  }
  if (include(collections.pipelineRuns.length)) {
    wt.pipelineRuns = collections.pipelineRuns;
  }
  if (include(collections.summaries.length)) {
    wt.summaries = collections.summaries;
  }
  const piece: TelemetryIngestRequest = {
    workspace: {
      clientLocalId: request.workspace.clientLocalId,
      name: request.workspace.name,
      workspaceType: request.workspace.workspaceType,
      ...(request.workspace.memoryExcluded === true
        ? { memoryExcluded: true }
        : {}),
      ...(request.workspace.sourceProjectId !== undefined
        ? { sourceProjectId: request.workspace.sourceProjectId }
        : {}),
      ...(request.workspace.sourceOrganizationId !== undefined
        ? { sourceOrganizationId: request.workspace.sourceOrganizationId }
        : {}),
      worktrees: [wt],
    },
  };
  if (request.workspace.sourceProjectId !== undefined) {
    piece.workspace.sourceProjectId = request.workspace.sourceProjectId;
  }
  if (request.workspace.sourceOrganizationId !== undefined) {
    piece.workspace.sourceOrganizationId =
      request.workspace.sourceOrganizationId;
  }
  if (request.shareScope !== undefined) {
    piece.shareScope = request.shareScope;
  }
  if (request.teamId !== undefined) {
    piece.teamId = request.teamId;
  }
  if (request.organizationId !== undefined) {
    piece.organizationId = request.organizationId;
  }
  if (request.fullSession !== undefined) {
    piece.fullSession = request.fullSession;
  }
  if (isFirstPiece && request.attention !== undefined) {
    piece.attention = request.attention;
  }
  return piece;
}

export function splitTelemetryIngestRequest(
  request: TelemetryIngestRequest,
  maxBytes: number,
): TelemetryIngestRequest[] {
  const worktrees = request.workspace.worktrees;
  if (!worktrees || worktrees.length !== 1) {
    return [request];
  }
  const worktree = worktrees[0];
  if (!worktree) {
    return [request];
  }

  const skeletonBytes = (isFirstPiece: boolean): number =>
    utf8ByteLength(
      JSON.stringify(
        buildIngestPiece(
          request,
          worktree,
          emptyIngestPieceCollections(),
          isFirstPiece,
          false,
        ),
      ),
    );

  const pieces: IngestPieceCollections[] = [];
  let current = emptyIngestPieceCollections();
  let currentBytes = skeletonBytes(true);
  let currentHasItems = false;

  const seal = (): void => {
    pieces.push(current);
    current = emptyIngestPieceCollections();
    currentBytes = skeletonBytes(false);
    currentHasItems = false;
  };

  const packCollection = <T>(
    items: readonly T[],
    cap: number,
    select: (piece: IngestPieceCollections) => T[],
  ): void => {
    for (const item of items) {
      const itemCost = utf8ByteLength(JSON.stringify(item)) + 1;
      const overCount = select(current).length + 1 > cap;
      const overBytes = currentBytes + itemCost > maxBytes;
      if ((overCount || overBytes) && currentHasItems) {
        seal();
      }
      select(current).push(item);
      currentBytes += itemCost;
      currentHasItems = true;
    }
  };

  packCollection(
    worktree.turns ?? [],
    MAX_TELEMETRY_TURNS_PER_WORKTREE,
    (piece) => piece.turns,
  );
  packCollection(
    worktree.plans ?? [],
    MAX_TELEMETRY_PLANS_PER_WORKTREE,
    (piece) => piece.plans,
  );
  packCollection(
    worktree.pullRequests ?? [],
    MAX_TELEMETRY_PULL_REQUESTS_PER_WORKTREE,
    (piece) => piece.pullRequests,
  );
  packCollection(
    worktree.pipelineRuns ?? [],
    MAX_TELEMETRY_PIPELINE_RUNS_PER_WORKTREE,
    (piece) => piece.pipelineRuns,
  );
  packCollection(
    worktree.summaries ?? [],
    MAX_TELEMETRY_SUMMARIES_PER_WORKTREE,
    (piece) => piece.summaries,
  );

  pieces.push(current);

  return pieces.map((collections, index) =>
    buildIngestPiece(request, worktree, collections, index === 0, true),
  );
}

export function buildTelemetryAttentionDetail(
  detail: string | undefined,
): string | undefined {
  if (detail === undefined) {
    return undefined;
  }
  const scrubbed = redactSecrets(detail).replace(/\s+/g, ' ').trim();
  if (scrubbed.length === 0) {
    return undefined;
  }
  if (scrubbed.length <= ATTENTION_DETAIL_MAX_CHARS) {
    return scrubbed;
  }
  const budget = ATTENTION_DETAIL_MAX_CHARS - 1;
  const head = scrubbed.slice(0, budget);
  const lastSpace = head.lastIndexOf(' ');
  const body = lastSpace > budget / 2 ? head.slice(0, lastSpace) : head;
  return `${body.trimEnd()}…`;
}

export function buildTelemetryAttention(input: {
  clientChatId: string;
  clientWorktreeId: string;
  state: TelemetryAttention['state'];
  reason: TelemetryAttention['reason'];
  since: string;
  detail?: string;
}): TelemetryAttention {
  const detail = buildTelemetryAttentionDetail(input.detail);
  return {
    clientChatId: clampId(input.clientChatId, MAX_TELEMETRY_CLIENT_ID_LENGTH),
    clientWorktreeId: clampId(
      input.clientWorktreeId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    state: input.state,
    reason: input.reason,
    since: input.since,
    ...(detail !== undefined ? { detail } : {}),
  };
}

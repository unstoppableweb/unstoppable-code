import { createHash } from 'node:crypto';
import { spaceNotificationRef } from '@canopy/core-runtime/node/notifications/space-policy';
import { worktreePublishedId } from '@canopy/core-runtime/node/w5/worktree-publication';
import {
  ADVISORY_WORKSPACE_PROJECT_IDS,
  ATTENTION_DETAIL_MAX_CHARS,
  clampTelemetryClientId,
  MAX_TELEMETRY_BODY_BYTES,
  MAX_TELEMETRY_CLIENT_ID_LENGTH,
  MAX_TELEMETRY_LABEL_LENGTH,
  MAX_TELEMETRY_NAME_LENGTH,
  MAX_TELEMETRY_PIPELINE_RUNS_PER_WORKTREE,
  MAX_TELEMETRY_PLANS_PER_WORKTREE,
  MAX_TELEMETRY_PULL_REQUESTS_PER_WORKTREE,
  MAX_TELEMETRY_REVIEW_STATUS_LENGTH,
  MAX_TELEMETRY_SUMMARIES_PER_WORKTREE,
  MAX_TELEMETRY_SUMMARY_BYTES,
  MAX_TELEMETRY_TURN_DURATION_MS,
  MAX_TELEMETRY_TURNS_PER_WORKTREE,
  PR_RECONCILIATION_CLIENT_LOCAL_ID,
  TELEMETRY_TOOL_CATEGORIES,
  type PrStateValue,
  type TelemetryAttention,
  type TelemetryEventType,
  type TelemetryIngestRequest,
  type TelemetryObservedCost,
  type TelemetryPipelineRunPayload,
  type TelemetryPlanPayload,
  type TelemetryPullRequestPayload,
  type TelemetryShareScope,
  type TelemetryTokenTotals,
  type TelemetryToolCategory,
  type TelemetryToolCountMap,
  type TelemetryTurnPayload,
  type TelemetryWorkspaceType,
  type TelemetryWorktreePayload,
  type TelemetryWorktreeSummarySnapshot,
} from '@canopy/protocol';
import {
  botMemoryOriginForAuditEntry,
  redactBotMemoryTranscript,
  scrubBotMemoryText,
} from './bot-memory-redaction';
import type {
  AgentAuditEntry,
  AgentAuditEventType,
} from '@canopy/protocol/observability';
import { redactSecrets } from '@canopy/protocol/secret-redaction';
import {
  redactSecretsForUpload,
  redactSerializedLines,
} from '@canopy/protocol/secret-redaction/json';
import type { SpaceNotificationSource } from '@canopy/protocol/space-notifications';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';

export type TelemetrySharingVisibility =
  | 'off'
  | 'private'
  | 'team'
  | 'organization';

export type TelemetryScopeKey =
  | 'transcripts'
  | 'plans'
  | 'metadata'
  | 'summaries';

export const TELEMETRY_SHARING_SCOPES: readonly TelemetryScopeKey[] = [
  'transcripts',
  'plans',
  'metadata',
  'summaries',
];

export interface TelemetrySharingPreferences {
  transcripts: TelemetrySharingVisibility;
  plans: TelemetrySharingVisibility;
  metadata: TelemetrySharingVisibility;
  summaries: TelemetrySharingVisibility;
}

export interface DataSharingOptInHistoryEntry {
  enabledAt: string;
  sharing: TelemetrySharingPreferences;
}

export interface EnforcedTelemetryScopes {
  transcripts: boolean;
  plans: boolean;
  metadata: boolean;
  summaries: boolean;
}

export interface TelemetryEnforcement {
  required: EnforcedTelemetryScopes;
  prohibited: EnforcedTelemetryScopes;
}

export interface OrgTelemetryEnforcement {
  organizationName: string;
  enforcement: TelemetryEnforcement;
}

export type StoredTelemetryEnforcementByOrganization = ReadonlyMap<
  string,
  OrgTelemetryEnforcement
>;

export const DEFAULT_SHARING: TelemetrySharingPreferences = {
  transcripts: 'off',
  plans: 'off',
  metadata: 'off',
  summaries: 'off',
};

export const PR_RECONCILIATION_WORKTREE_ID = PR_RECONCILIATION_CLIENT_LOCAL_ID;

const PR_STATE_RANK: Readonly<Record<PrStateValue, number>> = {
  draft: 0,
  open: 1,
  closed: 2,
  merged: 3,
};

export function prStateIsBehind(
  recorded: PrStateValue | undefined,
  observed: PrStateValue,
): boolean {
  if (recorded === undefined) return true;
  return PR_STATE_RANK[recorded] < PR_STATE_RANK[observed];
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function clampId(value: string, maxLen: number): string {
  return clampTelemetryClientId(value, maxLen);
}

export function clampText(value: string, maxLen: number): string {
  return value.length <= maxLen ? value : value.slice(0, maxLen);
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function truncateToBytes(
  text: string,
  maxBytes: number,
  options: { lineAware?: boolean } = {},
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

export function prepareTelemetrySummary(text: string): string {
  return truncateToBytes(
    redactSecretsForUpload(text),
    MAX_TELEMETRY_SUMMARY_BYTES,
  );
}

export function prepareTelemetryBody(
  text: string,
  maxBytes: number = MAX_TELEMETRY_BODY_BYTES,
  onClipped?: () => void,
): string {
  const redacted = redactSerializedLines(text);
  if (onClipped !== undefined && utf8ByteLength(redacted) > maxBytes) {
    onClipped();
  }
  return truncateToBytes(redacted, maxBytes, { lineAware: true });
}

export function mapVisibilityToShareScope(
  visibility: TelemetrySharingVisibility,
): TelemetryShareScope | null {
  return visibility === 'off' ? null : visibility;
}

const AUDIENCE_ORDER: Readonly<Record<TelemetrySharingVisibility, number>> = {
  off: 0,
  private: 1,
  team: 2,
  organization: 3,
};

export function capTelemetrySharingToConsentHistory(
  current: TelemetrySharingPreferences,
  history: readonly DataSharingOptInHistoryEntry[],
  capturedAt: string,
): TelemetrySharingPreferences {
  const next: TelemetrySharingPreferences = { ...current };
  const at = Date.parse(capturedAt);
  for (const entry of history) {
    if (Number.isFinite(at) && at >= Date.parse(entry.enabledAt)) continue;
    for (const scope of TELEMETRY_SHARING_SCOPES) {
      if (AUDIENCE_ORDER[entry.sharing[scope]] < AUDIENCE_ORDER[next[scope]]) {
        next[scope] = entry.sharing[scope];
      }
    }
  }
  return next;
}

function emptyScopes(): EnforcedTelemetryScopes {
  return {
    transcripts: false,
    plans: false,
    metadata: false,
    summaries: false,
  };
}

export function emptyTelemetryEnforcementByOrganization(): StoredTelemetryEnforcementByOrganization {
  return new Map();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resolveTelemetryEnforcementByOrganizationFromAccount(
  account: unknown,
): StoredTelemetryEnforcementByOrganization {
  const byOrg = new Map<string, OrgTelemetryEnforcement>();
  if (!isPlainRecord(account)) return byOrg;
  const settings = account['enforcedSettings'];
  if (!Array.isArray(settings)) return byOrg;

  for (const org of settings) {
    if (!isPlainRecord(org)) continue;
    const rawOrgId = org['organizationId'];
    const organizationId =
      typeof rawOrgId === 'string' ? normalizeUuid(rawOrgId) : null;
    if (!organizationId) continue;
    const organizationName =
      typeof org['organizationName'] === 'string'
        ? org['organizationName']
        : '';
    const policies = org['policies'];
    if (!Array.isArray(policies)) continue;

    const existing = byOrg.get(organizationId);
    const required = existing
      ? { ...existing.enforcement.required }
      : emptyScopes();
    const prohibited = existing
      ? { ...existing.enforcement.prohibited }
      : emptyScopes();

    for (const policy of policies) {
      if (!isPlainRecord(policy) || policy['kind'] !== 'telemetry-sync') {
        continue;
      }
      const scopes = isPlainRecord(policy['scopes']) ? policy['scopes'] : null;
      const prohibitedScopes = isPlainRecord(policy['prohibitedScopes'])
        ? policy['prohibitedScopes']
        : null;
      for (const scope of TELEMETRY_SHARING_SCOPES) {
        if (scopes?.[scope] === true) required[scope] = true;
        if (prohibitedScopes?.[scope] === true) prohibited[scope] = true;
      }
    }

    for (const scope of TELEMETRY_SHARING_SCOPES) {
      if (prohibited[scope]) required[scope] = false;
    }

    byOrg.set(organizationId, {
      organizationName,
      enforcement: { required, prohibited },
    });
  }

  return byOrg;
}

export function enforcementForOrganization(
  byOrg: StoredTelemetryEnforcementByOrganization,
  orgId: string | null,
): TelemetryEnforcement {
  const normalizedId = normalizeUuid(orgId);
  const match = normalizedId ? byOrg.get(normalizedId) : undefined;
  return (
    match?.enforcement ?? {
      required: emptyScopes(),
      prohibited: emptyScopes(),
    }
  );
}

export function resolveEffectiveTelemetrySharing(
  sharing: TelemetrySharingPreferences,
  enforcement: TelemetryEnforcement,
): TelemetrySharingPreferences {
  const next: TelemetrySharingPreferences = { ...sharing };
  for (const scope of TELEMETRY_SHARING_SCOPES) {
    if (enforcement.prohibited[scope]) {
      next[scope] = 'off';
    } else if (enforcement.required[scope]) {
      next[scope] = 'organization';
    }
  }
  if (
    !enforcement.prohibited.metadata &&
    (enforcement.required.transcripts || enforcement.required.summaries)
  ) {
    next.metadata = 'organization';
  }
  return next;
}

export interface TelemetryDeliveryTarget {
  readonly scope: TelemetryShareScope;
  readonly organizationId: string | null;
  readonly ownerRoute: boolean;
}

export function resolveTelemetryDeliveryTarget(input: {
  readonly preferredScope: TelemetryShareScope;
  readonly ownerOrganizationId: string | null;
  readonly explicitOrganizationId: string | null;
}): TelemetryDeliveryTarget {
  const destination = input.explicitOrganizationId ?? input.ownerOrganizationId;
  if (input.preferredScope === 'private' || destination === null) {
    return { scope: 'private', organizationId: null, ownerRoute: true };
  }
  return {
    scope: input.preferredScope,
    organizationId: destination,
    ownerRoute: destination === input.ownerOrganizationId,
  };
}

const DISPLAY_NAMES: Readonly<Record<string, string>> = {
  'app-advisor': ORCHESTRATOR_LABEL,
  'plan-explore-chat': 'Plan Explore',
  'code-review-chat': 'Code Review Chat',
  'pipeline-editor': 'Pipeline Assistant',
};

const SENTINEL_TELEMETRY_WORKSPACES: ReadonlyMap<
  string,
  { readonly name: string; readonly type: TelemetryWorkspaceType }
> = new Map(
  ADVISORY_WORKSPACE_PROJECT_IDS.map((projectId) => [
    projectId,
    { name: DISPLAY_NAMES[projectId] ?? projectId, type: 'cowork' as const },
  ]),
);

export function getSentinelTelemetryWorkspace(
  projectId: string,
): { readonly name: string; readonly type: TelemetryWorkspaceType } | null {
  return SENTINEL_TELEMETRY_WORKSPACES.get(projectId) ?? null;
}

export function spaceNotificationSourceRef(
  producerId: string,
  source: SpaceNotificationSource,
  publishedSpaceId = worktreePublishedId(source.workspaceId, source.spaceId),
): SpaceNotificationSource {
  return {
    workspaceId: spaceNotificationRef(producerId, source.workspaceId),
    spaceId: spaceNotificationRef(producerId, publishedSpaceId),
  };
}

export function isWorkflowAuditTranscriptLike(entry: {
  readonly eventType?: string;
  readonly projectId?: string;
  readonly id?: string;
}): boolean {
  if (
    entry.eventType === 'pipeline_editor' ||
    entry.eventType === 'pipeline_agent_turn' ||
    entry.eventType === 'pipeline_advisor'
  ) {
    return true;
  }
  return (
    entry.projectId === 'pipeline-editor' ||
    (typeof entry.id === 'string' &&
      (entry.id.startsWith('pipeline-editor:') ||
        entry.id.startsWith('pipeline:')))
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
  readonly clientChatId: string;
  readonly clientWorktreeId: string;
  readonly state: TelemetryAttention['state'];
  readonly reason: TelemetryAttention['reason'];
  readonly since: string;
  readonly detail?: string;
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
  if (worktree.status !== undefined) wt.status = worktree.status;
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
  if (include(collections.turns.length)) wt.turns = collections.turns;
  if (include(collections.plans.length)) wt.plans = collections.plans;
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
  if (request.shareScope !== undefined) piece.shareScope = request.shareScope;
  if (request.teamId !== undefined) piece.teamId = request.teamId;
  if (request.organizationId !== undefined) {
    piece.organizationId = request.organizationId;
  }
  if (request.fullSession !== undefined) {
    piece.fullSession = request.fullSession;
  }
  if (isFirstPiece && request.attention !== undefined) {
    piece.attention = request.attention;
  }
  if (isFirstPiece && request.decisionAlerts !== undefined) {
    piece.decisionAlerts = request.decisionAlerts;
  }
  return piece;
}

export function splitTelemetryIngestRequest(
  request: TelemetryIngestRequest,
  maxBytes: number,
): TelemetryIngestRequest[] {
  const worktrees = request.workspace.worktrees;
  if (!worktrees || worktrees.length !== 1) return [request];
  const worktree = worktrees[0];
  if (!worktree) return [request];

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

const AUDIT_EVENT_TELEMETRY_MAPPING: Record<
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

function toSparseToolCounts(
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
  if (!observedCost) return undefined;
  const result: TelemetryObservedCost = {
    status: observedCost.status,
    reason: observedCost.reason,
  };
  if (observedCost.tokenUsd !== undefined) {
    result.tokenUsd = observedCost.tokenUsd;
  }
  if (observedCost.nonTokenUsd !== undefined) {
    result.nonTokenUsd = observedCost.nonTokenUsd;
  }
  if (observedCost.pricingBasis !== undefined) {
    result.pricingBasis = observedCost.pricingBasis;
  }
  if (observedCost.contextTier !== undefined) {
    result.contextTier = observedCost.contextTier;
  }
  if (observedCost.canonicalServiceTier !== undefined) {
    result.canonicalServiceTier = observedCost.canonicalServiceTier;
  }
  return result;
}

export function isTelemetryTurnAuditEntry(entry: AgentAuditEntry): boolean {
  return AUDIT_EVENT_TELEMETRY_MAPPING[entry.eventType] != null;
}

export interface MaskedTranscript {
  readonly body: string;
  readonly contentHash: string;
}

export function mapAuditEntryToTurnPayload(
  entry: AgentAuditEntry,
  options: {
    readonly maskedTranscript?: MaskedTranscript;
    readonly transcriptBody?: string;
    readonly maxBodyBytes?: number;
    readonly onBodyClipped?: () => void;
  } = {},
): TelemetryTurnPayload | null {
  const eventType = AUDIT_EVENT_TELEMETRY_MAPPING[entry.eventType];
  if (eventType === null) return null;
  if (entry.status === 'running') {
    return null;
  }
  const provider =
    entry.provider === 'claude' ||
    entry.provider === 'codex' ||
    entry.provider === 'ollama'
      ? entry.provider
      : null;
  if (provider === null) return null;

  const durationMs =
    typeof entry.durationMs === 'number' &&
    Number.isFinite(entry.durationMs) &&
    entry.durationMs >= 0
      ? Math.min(entry.durationMs, MAX_TELEMETRY_TURN_DURATION_MS)
      : undefined;

  const scrubLabel =
    botMemoryOriginForAuditEntry(entry) !== 'other'
      ? scrubBotMemoryText(entry.label)
      : entry.label;
  const payload: TelemetryTurnPayload = {
    clientTurnId: clampId(entry.id, MAX_TELEMETRY_CLIENT_ID_LENGTH),
    eventType,
    status: entry.status,
    provider,
    label: clampText(
      redactSecretsForUpload(scrubLabel),
      MAX_TELEMETRY_LABEL_LENGTH,
    ),
    startedAt: entry.startedAt,
    ...(entry.chatMode ? { chatMode: entry.chatMode } : {}),
    ...(entry.model
      ? { model: clampText(entry.model, MAX_TELEMETRY_NAME_LENGTH) }
      : {}),
    ...(entry.completedAt ? { completedAt: entry.completedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    tokens: mapTokenTotals(entry.tokens),
    ...(typeof entry.totalCostUsd === 'number' &&
    Number.isFinite(entry.totalCostUsd) &&
    entry.totalCostUsd >= 0
      ? { totalCostUsd: entry.totalCostUsd }
      : {}),
  };

  const observedCost = mapObservedCost(entry.observedCost);
  if (observedCost) payload.observedCost = observedCost;
  if (typeof entry.messageCount === 'number') {
    payload.messageCount = entry.messageCount;
  }
  if (typeof entry.assistantMessageCount === 'number') {
    payload.assistantMessageCount = entry.assistantMessageCount;
  }
  if (typeof entry.toolUseCount === 'number') {
    payload.toolUseCount = entry.toolUseCount;
  }
  if (typeof entry.subAgentCount === 'number') {
    payload.subAgentCount = entry.subAgentCount;
  }
  const toolCounts = toSparseToolCounts(entry.toolCounts);
  if (toolCounts) payload.toolCounts = toolCounts;
  if (entry.chatId) {
    payload.clientChatId = clampId(
      entry.chatId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    );
  }
  if (entry.userMessageId) {
    payload.clientUserMessageId = clampId(
      entry.userMessageId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    );
  }
  if (entry.repoId) {
    payload.clientRepoId = clampId(
      entry.repoId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    );
  }
  if (entry.pipelineId) {
    payload.clientPipelineId = clampId(
      entry.pipelineId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    );
  }
  if (entry.pipelineExecutionId) {
    payload.clientPipelineExecutionId = clampId(
      entry.pipelineExecutionId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    );
  }
  if (entry.turnSource) payload.turnSource = entry.turnSource;
  if (entry.aiCreditsRouted === true) payload.aiCreditsRouted = true;
  if (entry.providerAccountKey) {
    payload.providerAccountKey = clampText(
      entry.providerAccountKey,
      MAX_TELEMETRY_NAME_LENGTH,
    );
  }
  if (entry.providerAccountEmail) {
    payload.providerAccountEmail = clampText(
      entry.providerAccountEmail,
      MAX_TELEMETRY_NAME_LENGTH,
    );
  }
  if (entry.providerPlanType) {
    payload.providerPlanType = clampText(
      entry.providerPlanType,
      MAX_TELEMETRY_NAME_LENGTH,
    );
  }
  if (options.transcriptBody !== undefined) {
    const body = prepareTelemetryBody(
      options.transcriptBody,
      options.maxBodyBytes ?? MAX_TELEMETRY_BODY_BYTES,
      options.onBodyClipped,
    );
    if (body.length > 0) {
      payload.body = body;
      payload.contentHash = sha256(body);
    }
  }
  if (options.maskedTranscript && options.maskedTranscript.body.length > 0) {
    payload.body = options.maskedTranscript.body;
    payload.contentHash = options.maskedTranscript.contentHash;
  }
  return payload;
}

export interface StoredTrackedPlan {
  readonly id: string;
  readonly title: string;
  readonly reviewStatus: string;
  readonly version?: number;
  readonly content?: string;
  readonly chatId?: string;
  readonly summary?: string;
  readonly implementationStartedAt?: string;
  readonly linkedExecutionIds?: readonly string[];
  readonly createdAt?: string;
  readonly leftOutOfTitles?: true;
}

export function mapTrackedPlanToPlanPayload(
  plan: StoredTrackedPlan,
  options: {
    readonly clientChatId?: string;
    readonly maxBodyBytes?: number;
    readonly scrubBotMemory?: boolean;
    readonly onBodyClipped?: () => void;
  } = {},
): TelemetryPlanPayload {
  const scrub = (text: string): string =>
    options.scrubBotMemory === true ? scrubBotMemoryText(text) : text;
  const rawBody = plan.content !== undefined ? scrub(plan.content) : '';
  const body =
    rawBody.length > 0
      ? prepareTelemetryBody(
          rawBody,
          options.maxBodyBytes ?? MAX_TELEMETRY_BODY_BYTES,
          options.onBodyClipped,
        )
      : undefined;
  const summary =
    typeof plan.summary === 'string' && plan.summary.trim().length > 0
      ? prepareTelemetrySummary(scrub(plan.summary))
      : undefined;
  const chatId = options.clientChatId ?? plan.chatId;
  return {
    clientPlanId: clampId(plan.id, MAX_TELEMETRY_CLIENT_ID_LENGTH),
    title: clampText(
      redactSecretsForUpload(scrub(plan.title)),
      MAX_TELEMETRY_LABEL_LENGTH,
    ),
    reviewStatus: clampText(
      plan.reviewStatus,
      MAX_TELEMETRY_REVIEW_STATUS_LENGTH,
    ),
    ...(typeof plan.version === 'number' ? { planVersion: plan.version } : {}),
    ...(rawBody.length > 0
      ? {
          planTextBytes: utf8ByteLength(rawBody),
          planLineCount: rawBody.split('\n').length,
        }
      : {}),
    ...(chatId
      ? { clientChatId: clampId(chatId, MAX_TELEMETRY_CLIENT_ID_LENGTH) }
      : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(body !== undefined ? { body, contentHash: sha256(body) } : {}),
    ...(plan.implementationStartedAt
      ? { implementationStartedAt: plan.implementationStartedAt }
      : {}),
  };
}

export function filterBotTranscriptLines(
  entry: Pick<AgentAuditEntry, 'projectId' | 'eventType'>,
  lines: readonly string[],
  injectedPrompts: readonly {
    readonly kind?: string;
    readonly provider?: string;
    readonly applicationCondition?: string;
    readonly text?: string;
  }[],
): string {
  const normalizedPrompts = injectedPrompts.map((prompt) => ({
    kind: typeof prompt.kind === 'string' ? prompt.kind : '',
    provider: prompt.provider,
    applicationCondition: prompt.applicationCondition,
    text: typeof prompt.text === 'string' ? prompt.text : '',
  }));
  const { lines: filteredLines, injectedPrompts: filteredPrompts } =
    botMemoryOriginForAuditEntry(entry) === 'other'
      ? { lines, injectedPrompts: normalizedPrompts }
      : redactBotMemoryTranscript({
          lines,
          injectedPrompts: normalizedPrompts,
        });
  const anchorLines = filteredPrompts
    .filter((prompt) => prompt.kind === 'org_memory')
    .map((prompt) =>
      JSON.stringify({
        type: 'canopy_injected_prompt',
        kind: prompt.kind,
        provider: prompt.provider,
        application_condition: prompt.applicationCondition,
        text: prompt.text,
      }),
    );
  return [...anchorLines, ...filteredLines].join('\n');
}

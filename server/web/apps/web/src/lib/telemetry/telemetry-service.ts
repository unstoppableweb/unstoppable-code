import { requireNonPersonalOrganization } from '@/lib/teams/personal-organization';

import {
  AGENT_TURN_SOURCES,
  type AgentTurnSource,
} from '@canopy/protocol/observability';
import { BotDecisionIdSchema } from '@canopy/protocol/canopy-core';
import { createHash, randomUUID } from 'node:crypto';
import {
  RUN_SHARE_ID_SUFFIX,
  ATTENTION_DETAIL_MAX_CHARS,
  DECISION_ALERT_BOT_NAME_MAX_CHARS,
  MAX_TELEMETRY_BODY_BYTES,
  MAX_TELEMETRY_ATTENTION_PER_REQUEST,
  MAX_TELEMETRY_DECISION_ALERTS_PER_REQUEST,
  MAX_TELEMETRY_SHARE_BODY_BYTES,
  MAX_TELEMETRY_CLIENT_ID_LENGTH,
  MAX_TELEMETRY_CONTENT_HASH_LENGTH,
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
  MAX_TELEMETRY_WORKTREES_PER_REQUEST,
  PIPELINE_RUN_STATUSES,
  PR_CHECK_STATUSES,
  PR_REVIEW_STATUSES,
  PR_STATES,
  TELEMETRY_TRACKED_SOURCE_ACCESS_DENIED_CODE,
  TELEMETRY_TRACKED_SOURCE_ORGANIZATION_TARGET_CODE,
  TELEMETRY_CHAT_MODES,
  TELEMETRY_ATTENTION_REASONS_BY_STATE,
  TELEMETRY_ATTENTION_STATES,
  TELEMETRY_DECISION_ALERT_STATES,
  type TelemetryDecisionAlert,
  TELEMETRY_EVENT_TYPES,
  TELEMETRY_OWNER_SCOPE_CONFLICT_CODE,
  type TelemetryOwnerScopeConflictErrorBody,
  TELEMETRY_PERMANENT_WRITE_ERROR_CODE,
  type TelemetryPermanentWriteErrorBody,
  TELEMETRY_PROVIDERS,
  TELEMETRY_SHARE_SCOPES,
  TELEMETRY_TOOL_CATEGORIES,
  TELEMETRY_TURN_STATUSES,
  TELEMETRY_WORKSPACE_TYPES,
  TELEMETRY_WORKTREE_STATUSES,
  TELEMETRY_SCOPE_PROHIBITED_CODE,
  type TelemetryProhibitedScopeKey,
  type PipelineRunStatusValue,
  type PrCheckStatusValue,
  type PrReviewStatusValue,
  type PrStateValue,
  type TelemetryChatMode,
  type TelemetryAttention,
  type TelemetryEventType,
  type TelemetryIngestRequest,
  type TelemetryIngestResponse,
  type TelemetryPipelineRunPayload,
  type TelemetryPipelineRunRef,
  type TelemetryPlanPayload,
  type TelemetryPlanRef,
  type TelemetryProvider,
  type TelemetryPullRequestPayload,
  type TelemetryPullRequestRef,
  type TelemetryToolCategory,
  type TelemetryToolCountMap,
  type TelemetryTokenTotals,
  type TelemetryTurnPayload,
  type TelemetryTurnRef,
  type TelemetryTurnStatus,
  type TelemetryWorkspacePayload,
  type TelemetryWorkspaceType,
  type TelemetryWorktreePayload,
  type TelemetryWorktreeRef,
  type TelemetryWorktreeStatus,
  type TelemetryWorktreeSummaryRef,
  type TelemetryWorktreeSummarySnapshot,
} from '@canopy/protocol/telemetry';
import {
  benchmarkModelRoutingUsage,
  finalizeModelRoutingSavings,
  MODEL_ROUTING_MAX_CONTEXT_TOKENS,
  priceModelRoutingUsage,
  type ModelRoutingAttributionV1,
  type ModelRoutingSavingsV1,
} from '@canopy/protocol/model-routing';
import { notificationSpaceProvenanceSchema } from '@canopy/protocol/space-notifications';
import { isDeviceId } from '@canopy/protocol/device-relay';
import { prisma } from '@/lib/prisma';
import { isWriteConflict } from '@/lib/prisma-serializable';
import { resolveTrackedWorkspaceAccess } from '@/lib/tracked-workspaces/tracked-workspace-authorizer';
import { loggerFor } from '@/lib/logger';
import {
  enqueueMemoryEpisodes,
  messageOf,
  type MemoryEpisodeCandidate,
} from '@/lib/memory/enqueue';
import { isPermanentPrismaWriteError } from '@/lib/prisma-resilience';
import { isUuid } from '@/lib/uuid';
import { registerTelemetryNotificationSpace } from '@/lib/space-notifications/service';
import {
  feedScopeFromOwner,
  publishFeedItemsForWorktrees,
} from '@/lib/feed/feed-publish';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  resolveSharedResourceOwnerWithOrganizationForCreate,
  SharedResourceAuthError,
  type SharedResourceOwnerData,
} from '@/lib/shared-resources/shared-resource-auth';
import {
  PipelineRunStatus,
  Prisma,
  PullRequestCheckStatus,
  PullRequestReviewStatus,
  PullRequestState,
  ProductActivityEventType,
  ProductActivitySurface,
  ProductActivitySurfaceSource,
  TelemetryAgentProvider,
  TelemetryChatMode as PrismaChatMode,
  TelemetryTurnSource as PrismaTurnSource,
  TelemetryEventType as PrismaEventType,
  TelemetryTurnStatus as PrismaTurnStatus,
  ToolCategory,
  WorkspaceType,
  WorktreeStatus,
} from '../../../generated/client';
import {
  buildTelemetryAad,
  encryptSecret,
  type TelemetryEnv,
} from './secret-encryption';
import {
  fetchPullRequest,
  parsePrUrl,
  type GitHubPullRequest,
  type ParsedPrUrl,
} from '@/lib/github/app-client';
import {
  notifyAttentionTransitions,
  persistAttentionUpdates,
  type AttentionTransition,
} from '@/lib/push/attention-notifier';
import {
  deliverDecisionAlerts,
  type DecisionAlertDelivery,
} from '@/lib/push/decision-notifier';
import { resolveOrganizationGitHubConnection } from '@/lib/github/org-connection';
import { writePrProvenance } from '@/lib/github/provenance-writer';
import {
  productActivityTurnKey,
  recordProductActivityEvents,
  type ProductActivityEventRow,
} from '@/lib/product-activity/product-activity-service';
import {
  TeamServiceError,
  resolveProhibitedTelemetryScopesForOrganization,
  type ProhibitedTelemetryScopes,
} from '@/lib/teams/team-service';
import {
  isPullRequestIdentityConflict,
  isPullRequestStorageKeyConflict,
  pullRequestOwnerScopeKey,
} from './pull-request-owner-scope';

const logger = loggerFor('telemetry-service');

export class TelemetryServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'TelemetryServiceError';
  }
}

class TelemetryParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelemetryParseError';
  }
}

export const TELEMETRY_CROSS_ORGANIZATION_TARGET_CODE =
  'cross-organization-target';

export { TELEMETRY_TRACKED_SOURCE_ORGANIZATION_TARGET_CODE } from '@canopy/protocol/telemetry';

const SHARED_CONTAINER_WORKSPACE_TYPE_INVARIANT =
  'shared_container_workspace_type_invariant';

function driverAdapterPayload(
  error: Record<string, unknown>,
): Record<string, unknown> | null {
  if (isRecord(error.cause)) return error.cause;
  if (!isRecord(error.meta)) return null;
  const adapterError = error.meta.driverAdapterError;
  return isRecord(adapterError) && isRecord(adapterError.cause)
    ? adapterError.cause
    : null;
}

function isSharedContainerWorkspaceTypeConflict(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const adapterPayload = driverAdapterPayload(error);
  const prismaCode = typeof error.code === 'string' ? error.code : undefined;
  const postgresCode =
    adapterPayload && typeof adapterPayload.code === 'string'
      ? adapterPayload.code
      : adapterPayload && typeof adapterPayload.originalCode === 'string'
        ? adapterPayload.originalCode
        : undefined;
  if (
    prismaCode !== 'P2004' &&
    prismaCode !== 'P2010' &&
    postgresCode !== '23514'
  ) {
    return false;
  }
  const details = [
    typeof error.message === 'string' ? error.message : undefined,
    adapterPayload && typeof adapterPayload.message === 'string'
      ? adapterPayload.message
      : undefined,
    adapterPayload && typeof adapterPayload.originalMessage === 'string'
      ? adapterPayload.originalMessage
      : undefined,
  ];
  if (isRecord(error.meta)) {
    details.push(
      ...Object.values(error.meta).filter(
        (value): value is string => typeof value === 'string',
      ),
    );
  }
  return details.some((detail) =>
    detail?.includes(SHARED_CONTAINER_WORKSPACE_TYPE_INVARIANT),
  );
}

export function serializeTelemetryError(error: unknown): Response | null {
  if (isSharedContainerWorkspaceTypeConflict(error)) {
    return Response.json(
      {
        error:
          'Workspace type cannot change after a shared container is published',
      },
      { status: 409 },
    );
  }
  if (isPermanentPrismaWriteError(error)) {
    const field =
      typeof error === 'object' && error !== null
        ? permanentWriteFieldContexts.get(error)
        : undefined;
    logger.warn('Rejecting permanently invalid telemetry payload', {
      error,
      ...(field ? { field } : {}),
    });
    const body: TelemetryPermanentWriteErrorBody = {
      code: TELEMETRY_PERMANENT_WRITE_ERROR_CODE,
    };
    return Response.json(body, { status: 422 });
  }
  if (error instanceof TelemetryServiceError) {
    return Response.json(error.body ?? { error: error.message }, {
      status: error.status,
    });
  }
  if (error instanceof TelemetryParseError) {
    return Response.json({ error: error.message }, { status: 400 });
  }
  if (error instanceof SharedResourceAuthError) {
    return Response.json(
      error.code === undefined
        ? { error: error.message }
        : { error: error.message, code: error.code },
      { status: error.status },
    );
  }
  return null;
}

const MAX_PRISMA_INT = 2_147_483_647;
const PRISMA_INT_COLUMNS: Readonly<Record<string, string>> = {
  agentStepCount: 'agent_step_count',
  assistantMessageCount: 'assistant_message_count',
  additions: 'additions',
  changedFiles: 'changed_files',
  commentCount: 'comment_count',
  deletions: 'deletions',
  durationMs: 'duration_ms',
  jobCount: 'job_count',
  messageCount: 'message_count',
  planLineCount: 'plan_line_count',
  planTextBytes: 'plan_text_bytes',
  planVersion: 'plan_version',
  prNumber: 'pr_number',
  retryCount: 'retry_count',
  runDurationMs: 'run_duration_ms',
  stepCount: 'step_count',
  subAgentCount: 'sub_agent_count',
  toolUseCount: 'tool_use_count',
};
const permanentWriteFieldContexts = new WeakMap<object, string>();

function findOutOfRangePrismaInt(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const field = findOutOfRangePrismaInt(item);
      if (field) return field;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;

  for (const [key, entryValue] of Object.entries(value)) {
    const column = PRISMA_INT_COLUMNS[key];
    if (
      column &&
      typeof entryValue === 'number' &&
      entryValue > MAX_PRISMA_INT
    ) {
      return column;
    }
    if (key === 'toolCounts' && isRecord(entryValue)) {
      if (
        Object.values(entryValue).some(
          (count) => typeof count === 'number' && count > MAX_PRISMA_INT,
        )
      ) {
        return 'count';
      }
    }
    const nestedField = findOutOfRangePrismaInt(entryValue);
    if (nestedField) return nestedField;
  }
  return undefined;
}

function rememberPermanentWriteField(error: unknown, request: unknown): void {
  if (
    typeof error !== 'object' ||
    error === null ||
    !isPermanentPrismaWriteError(error)
  ) {
    return;
  }
  const field = findOutOfRangePrismaInt(request);
  if (field) permanentWriteFieldContexts.set(error, field);
}

const PROVIDER_MAP: Record<TelemetryProvider, TelemetryAgentProvider> = {
  claude: TelemetryAgentProvider.CLAUDE,
  codex: TelemetryAgentProvider.CODEX,
  ollama: TelemetryAgentProvider.OLLAMA,
};

const EVENT_TYPE_MAP: Record<TelemetryEventType, PrismaEventType> = {
  worktree_chat: PrismaEventType.WORKTREE_CHAT,
  standalone_chat: PrismaEventType.STANDALONE_CHAT,
  app_advisor: PrismaEventType.APP_ADVISOR,
  pipeline_editor: PrismaEventType.PIPELINE_EDITOR,
  pipeline_agent_turn: PrismaEventType.PIPELINE_AGENT_TURN,
  pipeline_advisor: PrismaEventType.PIPELINE_ADVISOR,
  pr_generation: PrismaEventType.PR_GENERATION,
  commit_message_generation: PrismaEventType.COMMIT_MESSAGE_GENERATION,
  branch_naming: PrismaEventType.BRANCH_NAMING,
  cron_generation: PrismaEventType.CRON_GENERATION,
  automation_if_command_generation:
    PrismaEventType.AUTOMATION_IF_COMMAND_GENERATION,
  worktree_summary: PrismaEventType.WORKTREE_SUMMARY,
  chat_summary: PrismaEventType.CHAT_SUMMARY,
  archive_summary: PrismaEventType.ARCHIVE_SUMMARY,
  worktree_plan_chat: PrismaEventType.WORKTREE_PLAN_CHAT,
  worktree_plan_diagram: PrismaEventType.WORKTREE_PLAN_DIAGRAM,
};

const PRODUCT_ACTIVITY_EVENT_TYPES = new Set<PrismaEventType>([
  PrismaEventType.WORKTREE_CHAT,
  PrismaEventType.STANDALONE_CHAT,
  PrismaEventType.APP_ADVISOR,
  PrismaEventType.WORKTREE_PLAN_CHAT,
]);

const STATUS_MAP: Record<TelemetryTurnStatus, PrismaTurnStatus> = {
  running: PrismaTurnStatus.RUNNING,
  success: PrismaTurnStatus.SUCCESS,
  failure: PrismaTurnStatus.FAILURE,
  cancelled: PrismaTurnStatus.CANCELLED,
  interrupted: PrismaTurnStatus.INTERRUPTED,
};

const CHAT_MODE_MAP: Record<TelemetryChatMode, PrismaChatMode> = {
  canopy: PrismaChatMode.CANOPY,
  terminal: PrismaChatMode.TERMINAL,
};

const TURN_SOURCE_MAP: Record<AgentTurnSource, PrismaTurnSource> = {
  person: PrismaTurnSource.PERSON,
  agent: PrismaTurnSource.AGENT,
  continuation: PrismaTurnSource.CONTINUATION,
};

const WORKSPACE_TYPE_MAP: Record<TelemetryWorkspaceType, WorkspaceType> = {
  'single-repo': WorkspaceType.SINGLE_REPO,
  'multi-repo': WorkspaceType.MULTI_REPO,
  cowork: WorkspaceType.COWORK,
};

const WORKTREE_STATUS_MAP: Record<TelemetryWorktreeStatus, WorktreeStatus> = {
  active: WorktreeStatus.ACTIVE,
  done: WorktreeStatus.DONE,
};

const TOOL_CATEGORY_MAP: Record<TelemetryToolCategory, ToolCategory> = {
  thinking: ToolCategory.THINKING,
  bash: ToolCategory.BASH,
  read: ToolCategory.READ,
  readLines: ToolCategory.READ_LINES,
  writeEdit: ToolCategory.WRITE_EDIT,
  plan: ToolCategory.PLAN,
  fileEdit: ToolCategory.FILE_EDIT,
  fileAdd: ToolCategory.FILE_ADD,
  fileDelete: ToolCategory.FILE_DELETE,
  search: ToolCategory.SEARCH,
  grep: ToolCategory.GREP,
  web: ToolCategory.WEB,
  agent: ToolCategory.AGENT,
  workflow: ToolCategory.WORKFLOW,
  tasks: ToolCategory.TASKS,
  taskStop: ToolCategory.TASK_STOP,
  skills: ToolCategory.SKILLS,
  monitor: ToolCategory.MONITOR,
  claude: ToolCategory.CLAUDE,
  scheduleWakeup: ToolCategory.SCHEDULE_WAKEUP,
  askUser: ToolCategory.ASK_USER,
  scriptOutput: ToolCategory.SCRIPT_OUTPUT,
  watcher: ToolCategory.WATCHER,
  canopy: ToolCategory.CANOPY,
  graph: ToolCategory.GRAPH,
  appAdvisor: ToolCategory.APP_ADVISOR,
  pipelineEditor: ToolCategory.PIPELINE_EDITOR,
  mcp: ToolCategory.MCP,
  other: ToolCategory.OTHER,
};

const PR_STATE_MAP: Record<PrStateValue, PullRequestState> = {
  open: PullRequestState.OPEN,
  merged: PullRequestState.MERGED,
  closed: PullRequestState.CLOSED,
  draft: PullRequestState.DRAFT,
};

const PR_CHECK_MAP: Record<PrCheckStatusValue, PullRequestCheckStatus> = {
  passing: PullRequestCheckStatus.PASSING,
  failing: PullRequestCheckStatus.FAILING,
  pending: PullRequestCheckStatus.PENDING,
  neutral: PullRequestCheckStatus.NEUTRAL,
  none: PullRequestCheckStatus.NONE,
};

const PR_REVIEW_MAP: Record<PrReviewStatusValue, PullRequestReviewStatus> = {
  approved: PullRequestReviewStatus.APPROVED,
  changes_requested: PullRequestReviewStatus.CHANGES_REQUESTED,
  pending: PullRequestReviewStatus.PENDING,
  none: PullRequestReviewStatus.NONE,
};

const PIPELINE_RUN_STATUS_MAP: Record<
  PipelineRunStatusValue,
  PipelineRunStatus
> = {
  running: PipelineRunStatus.RUNNING,
  success: PipelineRunStatus.SUCCESS,
  failure: PipelineRunStatus.FAILURE,
  cancelled: PipelineRunStatus.CANCELLED,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObject(bodyText: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new TelemetryParseError('Request body is not valid JSON');
  }
  if (!isRecord(parsed)) {
    throw new TelemetryParseError('Request body must be a JSON object');
  }
  return parsed;
}

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function clampString(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

function clampId(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength < 9) {
    return value.slice(0, maxLength);
  }
  return `${value.slice(0, maxLength - 9)}~${fnv1aHex(value)}`;
}

function reqClampedString(
  obj: Record<string, unknown>,
  field: string,
  maxLength: number,
  options: { allowEmpty?: boolean } = {},
): string {
  const value = obj[field];
  if (typeof value !== 'string') {
    throw new TelemetryParseError(`${field} must be a string`);
  }
  if (!options.allowEmpty && value.trim().length === 0) {
    throw new TelemetryParseError(`${field} must not be empty`);
  }
  return clampString(value, maxLength);
}

function reqClampedId(
  obj: Record<string, unknown>,
  field: string,
  maxLength: number,
): string {
  const value = obj[field];
  if (typeof value !== 'string') {
    throw new TelemetryParseError(`${field} must be a string`);
  }
  if (value.trim().length === 0) {
    throw new TelemetryParseError(`${field} must not be empty`);
  }
  return clampId(value, maxLength);
}

function optClampedString(
  obj: Record<string, unknown>,
  field: string,
  maxLength: number,
): string | undefined {
  if (obj[field] === undefined || obj[field] === null) {
    return undefined;
  }
  return reqClampedString(obj, field, maxLength, { allowEmpty: true });
}

function optClampedId(
  obj: Record<string, unknown>,
  field: string,
  maxLength: number,
): string | undefined {
  if (obj[field] === undefined || obj[field] === null) {
    return undefined;
  }
  return reqClampedId(obj, field, maxLength);
}

function optByteLimitedString(
  obj: Record<string, unknown>,
  field: string,
  maxBytes: number,
): string | undefined {
  const value = obj[field];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new TelemetryParseError(`${field} must be a string`);
  }
  if (Buffer.byteLength(value, 'utf8') > maxBytes) {
    throw new TelemetryParseError(`${field} payload is too large`);
  }
  return value;
}

function reqEnum<T extends string>(
  obj: Record<string, unknown>,
  field: string,
  allowed: readonly T[],
): T {
  const value = obj[field];
  if (typeof value === 'string') {
    const match = allowed.find((entry) => entry === value);
    if (match !== undefined) {
      return match;
    }
  }
  throw new TelemetryParseError(
    `${field} must be one of: ${allowed.join(', ')}`,
  );
}

function optEnum<T extends string>(
  obj: Record<string, unknown>,
  field: string,
  allowed: readonly T[],
): T | undefined {
  if (obj[field] === undefined || obj[field] === null) {
    return undefined;
  }
  return reqEnum(obj, field, allowed);
}

function reqInt(
  obj: Record<string, unknown>,
  field: string,
  options: { min?: number } = {},
): number {
  const value = obj[field];
  const min = options.min ?? 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new TelemetryParseError(`${field} must be an integer >= ${min}`);
  }
  return value;
}

function optNonNegInt(
  obj: Record<string, unknown>,
  field: string,
): number | undefined {
  if (obj[field] === undefined || obj[field] === null) {
    return undefined;
  }
  return reqInt(obj, field, { min: 0 });
}

function optBoundedNonNegInt(
  obj: Record<string, unknown>,
  field: string,
  max: number,
): { value: number | undefined; rejectedValue?: number } {
  const value = optNonNegInt(obj, field);
  if (value !== undefined && value > max) {
    return { value: undefined, rejectedValue: value };
  }
  return { value };
}

function optNonNegNumber(
  obj: Record<string, unknown>,
  field: string,
): number | undefined {
  const value = obj[field];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TelemetryParseError(`${field} must be a non-negative number`);
  }
  return value;
}

function reqBool(obj: Record<string, unknown>, field: string): boolean {
  const value = obj[field];
  if (typeof value !== 'boolean') {
    throw new TelemetryParseError(`${field} must be a boolean`);
  }
  return value;
}

function optBool(
  obj: Record<string, unknown>,
  field: string,
): boolean | undefined {
  if (obj[field] === undefined || obj[field] === null) {
    return undefined;
  }
  return reqBool(obj, field);
}

function optIso(
  obj: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = obj[field];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string' || Number.isNaN(new Date(value).getTime())) {
    throw new TelemetryParseError(`${field} must be an ISO timestamp string`);
  }
  return value;
}

function reqIso(obj: Record<string, unknown>, field: string): string {
  const value = optIso(obj, field);
  if (value === undefined) {
    throw new TelemetryParseError(`${field} must be an ISO timestamp string`);
  }
  return value;
}

function optionalSourceProject(value: Record<string, unknown>): {
  sourceProjectId?: string;
  sourceOrganizationId?: string;
} {
  const sourceProjectId = optUuid(value.sourceProjectId, 'sourceProjectId');
  const sourceOrganizationId = optUuid(
    value.sourceOrganizationId,
    'sourceOrganizationId',
  );
  if (sourceProjectId === undefined && sourceOrganizationId !== undefined) {
    throw new TelemetryParseError(
      'sourceOrganizationId requires sourceProjectId',
    );
  }
  return {
    ...(sourceProjectId !== undefined ? { sourceProjectId } : {}),
    ...(sourceOrganizationId !== undefined ? { sourceOrganizationId } : {}),
  };
}

function optUuid(
  value: unknown,
  field:
    | 'teamId'
    | 'organizationId'
    | 'sourceProjectId'
    | 'sourceOrganizationId',
): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string' || !isUuid(value)) {
    throw new TelemetryParseError(`${field} must be a valid UUID`);
  }
  return field === 'sourceProjectId' || field === 'sourceOrganizationId'
    ? value.toLowerCase()
    : value;
}

function parseTokens(value: unknown): TelemetryTokenTotals | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new TelemetryParseError('tokens must be an object');
  }
  return {
    input: optNonNegInt(value, 'input') ?? 0,
    output: optNonNegInt(value, 'output') ?? 0,
    cacheReadInput: optNonNegInt(value, 'cacheReadInput') ?? 0,
    cacheCreationInput: optNonNegInt(value, 'cacheCreationInput') ?? 0,
  };
}

function parseToolCounts(value: unknown): TelemetryToolCountMap | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new TelemetryParseError('toolCounts must be an object');
  }
  const result: TelemetryToolCountMap = {};
  for (const [key, raw] of Object.entries(value)) {
    const category = TELEMETRY_TOOL_CATEGORIES.find((entry) => entry === key);
    if (category === undefined) {
      throw new TelemetryParseError(`toolCounts has unknown category: ${key}`);
    }
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
      throw new TelemetryParseError(
        `toolCounts.${key} must be a non-negative integer`,
      );
    }
    result[category] = raw;
  }
  return result;
}

function parseObservedCost(
  value: unknown,
): TelemetryTurnPayload['observedCost'] {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new TelemetryParseError('observedCost must be an object');
  }
  const observedCost: TelemetryTurnPayload['observedCost'] = {
    status: reqEnum(value, 'status', [
      'priced',
      'partially_priced',
      'unpriced',
    ] as const),
    reason: reqClampedString(value, 'reason', 128),
  };
  const tokenUsd = optNonNegNumber(value, 'tokenUsd');
  if (tokenUsd !== undefined) observedCost.tokenUsd = tokenUsd;
  const nonTokenUsd = optNonNegNumber(value, 'nonTokenUsd');
  if (nonTokenUsd !== undefined) observedCost.nonTokenUsd = nonTokenUsd;
  const pricingBasis = optClampedString(value, 'pricingBasis', 128);
  if (pricingBasis !== undefined) observedCost.pricingBasis = pricingBasis;
  const contextTier = optClampedString(value, 'contextTier', 64);
  if (contextTier !== undefined) observedCost.contextTier = contextTier;
  const canonicalServiceTier = optClampedString(
    value,
    'canonicalServiceTier',
    64,
  );
  if (canonicalServiceTier !== undefined) {
    observedCost.canonicalServiceTier = canonicalServiceTier;
  }
  return observedCost;
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new TelemetryParseError(`${field}.${unknown} is not allowed`);
  }
}

function optFiniteNumber(
  value: Record<string, unknown>,
  field: string,
  options: { nonNegative?: boolean } = {},
): number | undefined {
  const raw = value[field];
  if (raw === undefined || raw === null) return undefined;
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    (options.nonNegative === true && raw < 0)
  ) {
    throw new TelemetryParseError(`${field} must be a valid number`);
  }
  return raw;
}

function parseModelRoutingSavings(
  value: unknown,
): ModelRoutingSavingsV1 | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) {
    throw new TelemetryParseError('modelRouting.savings must be an object');
  }
  rejectUnknownKeys(
    value,
    [
      'status',
      'pricingRevision',
      'selectedCostBasis',
      'benchmarkEstimatedExecutionCostUsd',
      'selectedExecutionCostUsd',
      'actualWithAutoCostUsd',
      'netEstimatedSavingsUsd',
    ],
    'modelRouting.savings',
  );
  const status = reqEnum(value, 'status', [
    'computed',
    'default_unavailable',
    'unpriced_model',
    'incomplete_usage',
    'incomparable_basis',
    'unresolved_routing_cost',
  ] as const);
  const pricingRevision = optClampedString(value, 'pricingRevision', 64);
  const selectedCostBasis = optEnum(value, 'selectedCostBasis', [
    'gateway_actual',
    'api_equivalent',
  ] as const);
  const benchmarkEstimatedExecutionCostUsd = optFiniteNumber(
    value,
    'benchmarkEstimatedExecutionCostUsd',
    { nonNegative: true },
  );
  const selectedExecutionCostUsd = optFiniteNumber(
    value,
    'selectedExecutionCostUsd',
    { nonNegative: true },
  );
  const actualWithAutoCostUsd = optFiniteNumber(
    value,
    'actualWithAutoCostUsd',
    { nonNegative: true },
  );
  const netEstimatedSavingsUsd = optFiniteNumber(
    value,
    'netEstimatedSavingsUsd',
  );
  if (
    status === 'computed' &&
    (pricingRevision === undefined ||
      selectedCostBasis === undefined ||
      benchmarkEstimatedExecutionCostUsd === undefined ||
      selectedExecutionCostUsd === undefined ||
      actualWithAutoCostUsd === undefined ||
      netEstimatedSavingsUsd === undefined)
  ) {
    throw new TelemetryParseError(
      'modelRouting.savings computed status requires all pricing fields',
    );
  }
  return {
    status,
    ...(pricingRevision !== undefined ? { pricingRevision } : {}),
    ...(selectedCostBasis !== undefined ? { selectedCostBasis } : {}),
    ...(benchmarkEstimatedExecutionCostUsd !== undefined
      ? { benchmarkEstimatedExecutionCostUsd }
      : {}),
    ...(selectedExecutionCostUsd !== undefined
      ? { selectedExecutionCostUsd }
      : {}),
    ...(actualWithAutoCostUsd !== undefined ? { actualWithAutoCostUsd } : {}),
    ...(netEstimatedSavingsUsd !== undefined ? { netEstimatedSavingsUsd } : {}),
  };
}

function parseModelRouting(
  value: unknown,
): ModelRoutingAttributionV1 | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) {
    throw new TelemetryParseError('modelRouting must be an object');
  }
  rejectUnknownKeys(
    value,
    [
      'schemaVersion',
      'selectionMode',
      'outcome',
      'executionLane',
      'benchmarkModelId',
      'selectedModelId',
      'routingCostUsd',
      'routingCredits',
      'cacheMissContextTokens',
      'savings',
    ],
    'modelRouting',
  );
  if (value.schemaVersion !== 1) {
    throw new TelemetryParseError('modelRouting.schemaVersion must be 1');
  }
  const benchmarkModelId = optClampedString(
    value,
    'benchmarkModelId',
    MAX_TELEMETRY_NAME_LENGTH,
  );
  const routingCostUsd = optFiniteNumber(value, 'routingCostUsd', {
    nonNegative: true,
  });
  const routingCredits = optFiniteNumber(value, 'routingCredits', {
    nonNegative: true,
  });
  const cacheMissContextTokens = optBoundedNonNegInt(
    value,
    'cacheMissContextTokens',
    MODEL_ROUTING_MAX_CONTEXT_TOKENS,
  ).value;
  const savings = parseModelRoutingSavings(value.savings);
  return {
    schemaVersion: 1,
    selectionMode: reqEnum(value, 'selectionMode', ['auto'] as const),
    outcome: reqEnum(value, 'outcome', ['selected', 'fallback'] as const),
    executionLane: reqEnum(value, 'executionLane', [
      'provider_subscription',
      'ai_credits',
    ] as const),
    ...(benchmarkModelId !== undefined ? { benchmarkModelId } : {}),
    selectedModelId: reqClampedString(
      value,
      'selectedModelId',
      MAX_TELEMETRY_NAME_LENGTH,
    ),
    ...(routingCostUsd !== undefined ? { routingCostUsd } : {}),
    ...(routingCredits !== undefined ? { routingCredits } : {}),
    ...(cacheMissContextTokens !== undefined ? { cacheMissContextTokens } : {}),
    ...(savings !== undefined ? { savings } : {}),
  };
}

function parseTurn(value: unknown, bodyMaxBytes: number): TelemetryTurnPayload {
  if (!isRecord(value)) {
    throw new TelemetryParseError('turns entries must be objects');
  }
  const clientTurnId = reqClampedId(
    value,
    'clientTurnId',
    MAX_TELEMETRY_CLIENT_ID_LENGTH,
  );
  const startedAt = reqIso(value, 'startedAt');
  const completedAt = optIso(value, 'completedAt');
  const duration = optBoundedNonNegInt(
    value,
    'durationMs',
    MAX_TELEMETRY_TURN_DURATION_MS,
  );
  if (duration.rejectedValue !== undefined) {
    logger.warn('Dropped implausible telemetry turn duration', {
      field: 'durationMs',
      rejectedValue: duration.rejectedValue,
      clientTurnId,
      startedAt,
      completedAt,
    });
  }
  return {
    clientTurnId,
    eventType: reqEnum(value, 'eventType', TELEMETRY_EVENT_TYPES),
    status: reqEnum(value, 'status', TELEMETRY_TURN_STATUSES),
    provider: reqEnum(value, 'provider', TELEMETRY_PROVIDERS),
    chatMode: optEnum(value, 'chatMode', TELEMETRY_CHAT_MODES),
    label: reqClampedString(value, 'label', MAX_TELEMETRY_LABEL_LENGTH, {
      allowEmpty: true,
    }),
    model: optClampedString(value, 'model', MAX_TELEMETRY_NAME_LENGTH),
    startedAt,
    completedAt,
    durationMs: duration.value,
    tokens: parseTokens(value.tokens),
    totalCostUsd: optNonNegNumber(value, 'totalCostUsd'),
    observedCost: parseObservedCost(value.observedCost),
    modelRouting: parseModelRouting(value.modelRouting),
    messageCount: optNonNegInt(value, 'messageCount'),
    assistantMessageCount: optNonNegInt(value, 'assistantMessageCount'),
    toolUseCount: optNonNegInt(value, 'toolUseCount'),
    subAgentCount: optNonNegInt(value, 'subAgentCount'),
    toolCounts: parseToolCounts(value.toolCounts),
    clientChatId: optClampedId(
      value,
      'clientChatId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    clientUserMessageId: optClampedId(
      value,
      'clientUserMessageId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    clientRepoId: optClampedId(
      value,
      'clientRepoId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    clientPipelineId: optClampedId(
      value,
      'clientPipelineId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    clientPipelineExecutionId: optClampedId(
      value,
      'clientPipelineExecutionId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    turnSource: optEnum(value, 'turnSource', AGENT_TURN_SOURCES),
    awaitingWake: optBool(value, 'awaitingWake') === true ? true : undefined,
    summary: optByteLimitedString(
      value,
      'summary',
      MAX_TELEMETRY_SUMMARY_BYTES,
    ),
    body: optByteLimitedString(value, 'body', bodyMaxBytes),
    contentHash: optClampedString(
      value,
      'contentHash',
      MAX_TELEMETRY_CONTENT_HASH_LENGTH,
    ),
    aiCreditsRouted: optBool(value, 'aiCreditsRouted'),
    providerAccountKey: optClampedId(value, 'providerAccountKey', 128),
    providerAccountEmail: optClampedString(value, 'providerAccountEmail', 256),
    providerPlanType: optClampedString(value, 'providerPlanType', 64),
  };
}

function parsePlan(value: unknown, bodyMaxBytes: number): TelemetryPlanPayload {
  if (!isRecord(value)) {
    throw new TelemetryParseError('plans entries must be objects');
  }
  return {
    clientPlanId: reqClampedId(
      value,
      'clientPlanId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    title: reqClampedString(value, 'title', MAX_TELEMETRY_NAME_LENGTH),
    reviewStatus: reqClampedString(
      value,
      'reviewStatus',
      MAX_TELEMETRY_REVIEW_STATUS_LENGTH,
    ),
    planVersion: optNonNegInt(value, 'planVersion'),
    planTextBytes: optNonNegInt(value, 'planTextBytes'),
    planLineCount: optNonNegInt(value, 'planLineCount'),
    clientChatId: optClampedId(
      value,
      'clientChatId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    summary: optByteLimitedString(
      value,
      'summary',
      MAX_TELEMETRY_SUMMARY_BYTES,
    ),
    body: optByteLimitedString(value, 'body', bodyMaxBytes),
    contentHash: optClampedString(
      value,
      'contentHash',
      MAX_TELEMETRY_CONTENT_HASH_LENGTH,
    ),
    implementationStartedAt: optIso(value, 'implementationStartedAt'),
  };
}

function parsePullRequest(value: unknown): TelemetryPullRequestPayload {
  if (!isRecord(value)) {
    throw new TelemetryParseError('pullRequests entries must be objects');
  }
  return {
    repoId: reqClampedId(value, 'repoId', MAX_TELEMETRY_CLIENT_ID_LENGTH),
    repoName: reqClampedString(value, 'repoName', MAX_TELEMETRY_NAME_LENGTH),
    prNumber: reqInt(value, 'prNumber', { min: 1 }),
    prUrl: reqClampedString(value, 'prUrl', MAX_TELEMETRY_PR_URL_LENGTH),
    title: reqClampedString(value, 'title', MAX_TELEMETRY_LABEL_LENGTH, {
      allowEmpty: true,
    }),
    state: reqEnum(value, 'state', PR_STATES),
    checkStatus: reqEnum(value, 'checkStatus', PR_CHECK_STATUSES),
    reviewStatus: reqEnum(value, 'reviewStatus', PR_REVIEW_STATUSES),
    hasConflicts: reqBool(value, 'hasConflicts'),
    commentCount: reqInt(value, 'commentCount', { min: 0 }),
    prUpdatedAt: optIso(value, 'prUpdatedAt'),
    lastCheckedAt: optIso(value, 'lastCheckedAt'),
    openedAt: optIso(value, 'openedAt'),
    mergedAt: optIso(value, 'mergedAt'),
    additions: optNonNegInt(value, 'additions'),
    deletions: optNonNegInt(value, 'deletions'),
    changedFiles: optNonNegInt(value, 'changedFiles'),
  };
}

function parsePipelineRun(value: unknown): TelemetryPipelineRunPayload {
  if (!isRecord(value)) {
    throw new TelemetryParseError('pipelineRuns entries must be objects');
  }
  return {
    clientPipelineRunId: reqClampedId(
      value,
      'clientPipelineRunId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    pipelineId: reqClampedId(
      value,
      'pipelineId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    pipelineName: reqClampedString(
      value,
      'pipelineName',
      MAX_TELEMETRY_NAME_LENGTH,
      { allowEmpty: true },
    ),
    status: reqEnum(value, 'status', PIPELINE_RUN_STATUSES),
    startedAt: reqIso(value, 'startedAt'),
    completedAt: optIso(value, 'completedAt'),
    runDurationMs: optNonNegInt(value, 'runDurationMs'),
    jobCount: optNonNegInt(value, 'jobCount'),
    stepCount: optNonNegInt(value, 'stepCount'),
    agentStepCount: optNonNegInt(value, 'agentStepCount'),
    retryCount: optNonNegInt(value, 'retryCount'),
  };
}

function parseWorktreeSummarySnapshot(
  value: unknown,
): TelemetryWorktreeSummarySnapshot {
  if (!isRecord(value)) {
    throw new TelemetryParseError('summaries entries must be objects');
  }
  const summary = optByteLimitedString(
    value,
    'summary',
    MAX_TELEMETRY_SUMMARY_BYTES,
  );
  if (summary === undefined) {
    throw new TelemetryParseError('summaries entries must include a summary');
  }
  return {
    clientSnapshotId: reqClampedId(
      value,
      'clientSnapshotId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    generatedAt: reqIso(value, 'generatedAt'),
    summary,
  };
}

function parseArray(value: unknown, field: string): unknown[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new TelemetryParseError(`${field} must be an array`);
  }
  return value;
}

function parseWorktree(
  value: unknown,
  bodyMaxBytes: number,
  workspaceIdIsExact: boolean,
): TelemetryWorktreePayload {
  if (!isRecord(value)) {
    throw new TelemetryParseError('worktrees entries must be objects');
  }

  const turnsRaw = parseArray(value.turns, 'turns');
  if (turnsRaw.length > MAX_TELEMETRY_TURNS_PER_WORKTREE) {
    throw new TelemetryParseError('too many turns in a worktree');
  }
  const plansRaw = parseArray(value.plans, 'plans');
  if (plansRaw.length > MAX_TELEMETRY_PLANS_PER_WORKTREE) {
    throw new TelemetryParseError('too many plans in a worktree');
  }
  const prsRaw = parseArray(value.pullRequests, 'pullRequests');
  if (prsRaw.length > MAX_TELEMETRY_PULL_REQUESTS_PER_WORKTREE) {
    throw new TelemetryParseError('too many pull requests in a worktree');
  }
  const pipelineRunsRaw = parseArray(value.pipelineRuns, 'pipelineRuns');
  if (pipelineRunsRaw.length > MAX_TELEMETRY_PIPELINE_RUNS_PER_WORKTREE) {
    throw new TelemetryParseError('too many pipeline runs in a worktree');
  }
  const summariesRaw = parseArray(value.summaries, 'summaries');
  if (summariesRaw.length > MAX_TELEMETRY_SUMMARIES_PER_WORKTREE) {
    throw new TelemetryParseError('too many summaries in a worktree');
  }

  const provenance =
    value.notificationSpace === undefined
      ? undefined
      : notificationSpaceProvenanceSchema.safeParse(value.notificationSpace);
  if (provenance && !provenance.success)
    logger.warn('Ignoring unreadable notification space provenance', {
      issues: provenance.error.issues.length,
    });
  const replicaIdIsExact =
    workspaceIdIsExact &&
    typeof value.clientLocalId === 'string' &&
    value.clientLocalId.length <= MAX_TELEMETRY_CLIENT_ID_LENGTH;
  if (provenance?.success && !replicaIdIsExact)
    logger.warn('Ignoring notification space provenance for a clamped id');
  const notificationSpace =
    provenance?.success && replicaIdIsExact ? provenance.data : undefined;
  const sourceRelayDeviceId = isDeviceId(value.sourceRelayDeviceId)
    ? value.sourceRelayDeviceId
    : undefined;
  if (
    value.sourceRelayDeviceId !== undefined &&
    sourceRelayDeviceId === undefined
  )
    logger.warn('Ignoring invalid worktree source relay device id');
  return {
    ...(notificationSpace ? { notificationSpace } : {}),
    ...(sourceRelayDeviceId ? { sourceRelayDeviceId } : {}),
    clientLocalId: reqClampedId(
      value,
      'clientLocalId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    sourceClientLocalId: optClampedId(
      value,
      'sourceClientLocalId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    branchName: reqClampedString(
      value,
      'branchName',
      MAX_TELEMETRY_LABEL_LENGTH,
      { allowEmpty: true },
    ),
    status: optEnum(value, 'status', TELEMETRY_WORKTREE_STATUSES),
    summary: optByteLimitedString(
      value,
      'summary',
      MAX_TELEMETRY_SUMMARY_BYTES,
    ),
    clientCreatedAt: optIso(value, 'clientCreatedAt'),
    userActiveAt: optIso(value, 'userActiveAt'),
    turns: turnsRaw.map((turn) => parseTurn(turn, bodyMaxBytes)),
    plans: plansRaw.map((plan) => parsePlan(plan, bodyMaxBytes)),
    pullRequests: prsRaw.map(parsePullRequest),
    pipelineRuns: pipelineRunsRaw.map(parsePipelineRun),
    summaries: summariesRaw.map(parseWorktreeSummarySnapshot),
  };
}

function parseAttention(value: unknown): TelemetryAttention {
  if (!isRecord(value)) {
    throw new TelemetryParseError('attention entries must be objects');
  }
  const state = reqEnum(value, 'state', TELEMETRY_ATTENTION_STATES);
  const reason = reqEnum(
    value,
    'reason',
    TELEMETRY_ATTENTION_REASONS_BY_STATE[state],
  );
  return {
    clientChatId: reqClampedId(
      value,
      'clientChatId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    clientWorktreeId: reqClampedId(
      value,
      'clientWorktreeId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    state,
    reason,
    since: reqIso(value, 'since'),
    detail: optClampedString(value, 'detail', ATTENTION_DETAIL_MAX_CHARS),
  };
}

function parseDecisionAlert(value: unknown): TelemetryDecisionAlert {
  if (!isRecord(value)) {
    throw new TelemetryParseError('decisionAlerts entries must be objects');
  }
  const decisionId = BotDecisionIdSchema.safeParse(value.decisionId);
  if (!decisionId.success) {
    throw new TelemetryParseError('decisionId must be a decision ID');
  }
  const state = reqEnum(value, 'state', TELEMETRY_DECISION_ALERT_STATES);
  const title =
    state === 'waiting'
      ? optClampedString(value, 'title', ATTENTION_DETAIL_MAX_CHARS)
      : undefined;
  return {
    decisionId: decisionId.data,
    clientChatId: reqClampedId(
      value,
      'clientChatId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    clientWorktreeId: reqClampedId(
      value,
      'clientWorktreeId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    state,
    since: new Date(reqIso(value, 'since')).toISOString(),
    botName: reqClampedString(
      value,
      'botName',
      DECISION_ALERT_BOT_NAME_MAX_CHARS,
      { allowEmpty: true },
    ),
    ...(title ? { title } : {}),
  };
}

function parseWorkspace(
  value: unknown,
  bodyMaxBytes: number,
): TelemetryWorkspacePayload {
  if (!isRecord(value)) {
    throw new TelemetryParseError('workspace must be an object');
  }
  const worktreesRaw = parseArray(value.worktrees, 'worktrees');
  if (worktreesRaw.length > MAX_TELEMETRY_WORKTREES_PER_REQUEST) {
    throw new TelemetryParseError('too many worktrees in a request');
  }
  const workspaceIdIsExact =
    typeof value.clientLocalId === 'string' &&
    value.clientLocalId.length <= MAX_TELEMETRY_CLIENT_ID_LENGTH;
  if (
    value.memoryExcluded !== undefined &&
    typeof value.memoryExcluded !== 'boolean'
  ) {
    throw new TelemetryParseError('workspace.memoryExcluded must be a boolean');
  }
  return {
    clientLocalId: reqClampedId(
      value,
      'clientLocalId',
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    ),
    name: reqClampedString(value, 'name', MAX_TELEMETRY_NAME_LENGTH, {
      allowEmpty: true,
    }),
    workspaceType: reqEnum(value, 'workspaceType', TELEMETRY_WORKSPACE_TYPES),
    ...(value.memoryExcluded !== undefined
      ? { memoryExcluded: value.memoryExcluded }
      : {}),
    ...optionalSourceProject(value),
    worktrees: worktreesRaw.map((worktree) =>
      parseWorktree(worktree, bodyMaxBytes, workspaceIdIsExact),
    ),
  };
}

export function parseIngestRequest(bodyText: string): TelemetryIngestRequest {
  const body = parseJsonObject(bodyText);
  const attentionRaw = parseArray(body.attention, 'attention');
  if (attentionRaw.length > MAX_TELEMETRY_ATTENTION_PER_REQUEST) {
    throw new TelemetryParseError('too many attention entries in a request');
  }
  const decisionAlertsRaw = parseArray(body.decisionAlerts, 'decisionAlerts');
  if (decisionAlertsRaw.length > MAX_TELEMETRY_DECISION_ALERTS_PER_REQUEST) {
    throw new TelemetryParseError('too many decisionAlerts in a request');
  }
  const shareScope = optEnum(body, 'shareScope', TELEMETRY_SHARE_SCOPES);
  const fullSession = optBool(body, 'fullSession') === true;
  const fullSessionHonored = fullSession && shareScope === 'private';
  const bodyMaxBytes = fullSessionHonored
    ? MAX_TELEMETRY_SHARE_BODY_BYTES
    : MAX_TELEMETRY_BODY_BYTES;
  const teamId = optUuid(body.teamId, 'teamId');
  const organizationId = optUuid(body.organizationId, 'organizationId');
  if (shareScope === 'team' && !teamId) {
    throw new TelemetryParseError(
      'teamId is required when shareScope is "team"',
    );
  }
  if (shareScope === 'organization' && !organizationId) {
    throw new TelemetryParseError(
      'organizationId is required when shareScope is "organization"',
    );
  }
  if (teamId && shareScope !== 'team') {
    throw new TelemetryParseError('teamId is only valid for team shareScope');
  }
  if (organizationId && shareScope !== 'organization') {
    throw new TelemetryParseError(
      'organizationId is only valid for organization shareScope',
    );
  }
  if (!isRecord(body.workspace)) {
    throw new TelemetryParseError('workspace is required');
  }
  const workspace = parseWorkspace(body.workspace, bodyMaxBytes);
  const attention = attentionRaw.map(parseAttention);
  const decisionAlerts = decisionAlertsRaw.map(parseDecisionAlert);
  const worktreeIds = new Set(
    (workspace.worktrees ?? []).map((worktree) => worktree.clientLocalId),
  );
  if (attention.some((entry) => !worktreeIds.has(entry.clientWorktreeId))) {
    throw new TelemetryParseError(
      'attention entry references a worktree outside the request',
    );
  }
  if (
    decisionAlerts.some((entry) => !worktreeIds.has(entry.clientWorktreeId))
  ) {
    throw new TelemetryParseError(
      'decision alert references a worktree outside the request',
    );
  }
  return {
    shareScope,
    teamId: shareScope === 'team' ? teamId : undefined,
    organizationId: shareScope === 'organization' ? organizationId : undefined,
    ...(fullSessionHonored ? { fullSession: true } : {}),
    ...(attention.length > 0 ? { attention } : {}),
    ...(decisionAlerts.length > 0 ? { decisionAlerts } : {}),
    workspace,
  };
}

interface StoredOwnerScope {
  ownerType: SharedResourceOwnerData['ownerType'];
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
}

function assertOwnerScopeUnchanged(
  existing: StoredOwnerScope,
  ownerData: SharedResourceOwnerData,
): void {
  if (
    existing.ownerType !== ownerData.ownerType ||
    existing.ownerUserId !== ownerData.ownerUserId ||
    existing.ownerOrganizationTeamId !== ownerData.ownerOrganizationTeamId ||
    existing.ownerOrganizationId !== ownerData.ownerOrganizationId
  ) {
    const message = 'Telemetry record owner scope cannot change on re-sync';
    const body: TelemetryOwnerScopeConflictErrorBody = {
      error: message,
      code: TELEMETRY_OWNER_SCOPE_CONFLICT_CODE,
    };
    throw new TelemetryServiceError(409, message, body);
  }
}

function aadFor(
  externalId: string,
  ownerData: SharedResourceOwnerData,
): string {
  return buildTelemetryAad({
    externalId,
    ownerType: ownerData.ownerType,
    ownerUserId: ownerData.ownerUserId,
    ownerOrganizationTeamId: ownerData.ownerOrganizationTeamId,
    ownerOrganizationId: ownerData.ownerOrganizationId,
  });
}

interface BodyWrite {
  encryptedBody?: string;
  keyVersion?: string;
  contentHash?: string | null;
}

interface ExistingBodyRow {
  hasEncryptedBody: boolean;
  bodyArchiveKey?: string | null;
  contentHash: string | null;
}

function computeBodyWrite(
  body: string | undefined,
  existing: ExistingBodyRow | null,
  externalId: string,
  ownerData: SharedResourceOwnerData,
  env: TelemetryEnv,
): BodyWrite {
  if (body === undefined) {
    return {};
  }
  const bodyContentHash = createHash('sha256').update(body).digest('hex');
  if (
    existing !== null &&
    existing.contentHash !== null &&
    existing.contentHash === bodyContentHash &&
    (existing.hasEncryptedBody || (existing.bodyArchiveKey ?? null) !== null)
  ) {
    return {};
  }
  const { envelope, keyVersion } = encryptSecret(
    body,
    aadFor(externalId, ownerData),
    env,
  );
  return {
    encryptedBody: envelope,
    keyVersion,
    contentHash: bodyContentHash,
  };
}

const OWNER_SELECT = {
  ownerType: true,
  ownerUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
} as const;

async function upsertWorkspace(
  tx: Prisma.TransactionClient,
  workspace: TelemetryWorkspacePayload,
  user: CurrentCanopyApiUser,
  ownerData: SharedResourceOwnerData,
): Promise<{ id: number; externalId: string }> {
  const existing = await tx.workspace.findUnique({
    where: {
      createdByUserId_clientLocalId: {
        createdByUserId: user.id,
        clientLocalId: workspace.clientLocalId,
      },
    },
    select: { id: true, externalId: true, ...OWNER_SELECT },
  });

  if (existing) {
    assertOwnerScopeUnchanged(existing, ownerData);
    const updated = await tx.workspace.update({
      where: { id: existing.id },
      data: {
        name: workspace.name,
        workspaceType: WORKSPACE_TYPE_MAP[workspace.workspaceType],
      },
      select: { id: true, externalId: true },
    });
    return updated;
  }

  const created = await tx.workspace.create({
    data: {
      clientLocalId: workspace.clientLocalId,
      name: workspace.name,
      workspaceType: WORKSPACE_TYPE_MAP[workspace.workspaceType],
      createdByUserId: user.id,
      ...ownerData,
    },
    select: { id: true, externalId: true },
  });
  return created;
}

const WORKTREE_UPSERT_SELECT = {
  id: true,
  externalId: true,
  summary: true,
  sourceRelayDeviceId: true,
} satisfies Prisma.WorktreeSelect;

async function upsertWorktree(
  tx: Prisma.TransactionClient,
  workspaceId: number,
  worktree: TelemetryWorktreePayload,
  user: CurrentCanopyApiUser,
  ownerData: SharedResourceOwnerData,
): Promise<{
  id: number;
  externalId: string;
  summary: string | null;
  sourceRelayDeviceId: string | null;
}> {
  const receivedAt = new Date();
  const incomingUserActiveAt = worktree.userActiveAt
    ? new Date(
        Math.min(
          new Date(worktree.userActiveAt).getTime(),
          receivedAt.getTime(),
        ),
      )
    : undefined;
  const existing = await tx.worktree.findUnique({
    where: {
      workspaceId_createdByUserId_clientLocalId: {
        workspaceId,
        createdByUserId: user.id,
        clientLocalId: worktree.clientLocalId,
      },
    },
    select: {
      id: true,
      externalId: true,
      workspaceId: true,
      summary: true,
      userActiveAt: true,
      ...OWNER_SELECT,
    },
  });

  const mutable = {
    workspaceId,
    branchName: worktree.branchName,
    status: worktree.status ? WORKTREE_STATUS_MAP[worktree.status] : null,
    clientCreatedAt: worktree.clientCreatedAt
      ? new Date(worktree.clientCreatedAt)
      : null,
  };

  if (existing) {
    assertOwnerScopeUnchanged(existing, ownerData);
    const summaryChanged =
      worktree.summary !== undefined &&
      worktree.summary !== (existing.summary ?? undefined);
    const presenceAdvanced =
      incomingUserActiveAt !== undefined &&
      (existing.userActiveAt === null ||
        existing.userActiveAt > receivedAt ||
        existing.userActiveAt < incomingUserActiveAt);
    const updated = await tx.worktree.update({
      where: { id: existing.id },
      data: {
        ...mutable,
        ...(worktree.sourceClientLocalId !== undefined
          ? { sourceClientLocalId: worktree.sourceClientLocalId }
          : {}),
        ...(worktree.sourceRelayDeviceId !== undefined
          ? { sourceRelayDeviceId: worktree.sourceRelayDeviceId }
          : {}),
        ...(worktree.summary !== undefined
          ? { summary: worktree.summary }
          : {}),
        ...(summaryChanged ? { summaryUpdatedAt: new Date() } : {}),
        ...(presenceAdvanced ? { userActiveAt: incomingUserActiveAt } : {}),
      },
      select: WORKTREE_UPSERT_SELECT,
    });
    return updated;
  }

  const hasSummary =
    worktree.summary !== undefined && worktree.summary.length > 0;
  const created = await tx.worktree.create({
    data: {
      ...mutable,
      clientLocalId: worktree.clientLocalId,
      sourceClientLocalId:
        worktree.sourceClientLocalId ??
        (ownerData.ownerType === 'USER' ? worktree.clientLocalId : null),
      createdByUserId: user.id,
      ...ownerData,
      summary: worktree.summary ?? null,
      summaryUpdatedAt: hasSummary ? new Date() : null,
      userActiveAt: incomingUserActiveAt ?? null,
      sourceRelayDeviceId: worktree.sourceRelayDeviceId ?? null,
    },
    select: WORKTREE_UPSERT_SELECT,
  });
  return created;
}

interface TurnMetadataColumns {
  eventType: PrismaEventType;
  status: PrismaTurnStatus;
  provider: TelemetryAgentProvider;
  chatMode: PrismaChatMode | null;
  label: string;
  model: string | null;
  startedAt: Date;
  completedAt: Date | null;
  durationMs: number | null;
  inputTokens: bigint;
  outputTokens: bigint;
  cacheReadInputTokens: bigint;
  cacheCreationInputTokens: bigint;
  totalCostUsd: Prisma.Decimal | null;
  observedCostJson: Prisma.InputJsonValue | typeof Prisma.JsonNull;
  modelRoutingJson: Prisma.InputJsonValue | typeof Prisma.JsonNull;
  messageCount: number;
  assistantMessageCount: number;
  toolUseCount: number;
  subAgentCount: number;
  clientChatId: string | null;
  clientUserMessageId: string | null;
  clientRepoId: string | null;
  clientPipelineId: string | null;
  clientPipelineExecutionId: string | null;
  turnSource: PrismaTurnSource | null;
  awaitingWake: boolean;
  aiCreditsRouted: boolean | null;
  providerAccountKey: string | null;
  providerAccountEmail: string | null;
  providerPlanType: string | null;
}

function toPrismaJsonValue(value: unknown): Prisma.InputJsonValue {
  const parsed: Prisma.InputJsonValue = JSON.parse(JSON.stringify(value));
  return parsed;
}

function buildTurnMetadata(turn: TelemetryTurnPayload): TurnMetadataColumns {
  const tokens = turn.tokens;
  return {
    eventType: EVENT_TYPE_MAP[turn.eventType],
    status: STATUS_MAP[turn.status],
    provider: PROVIDER_MAP[turn.provider],
    chatMode: turn.chatMode ? CHAT_MODE_MAP[turn.chatMode] : null,
    label: turn.label,
    model: turn.model ?? null,
    startedAt: new Date(turn.startedAt),
    completedAt: turn.completedAt ? new Date(turn.completedAt) : null,
    durationMs: turn.durationMs ?? null,
    inputTokens: BigInt(tokens?.input ?? 0),
    outputTokens: BigInt(tokens?.output ?? 0),
    cacheReadInputTokens: BigInt(tokens?.cacheReadInput ?? 0),
    cacheCreationInputTokens: BigInt(tokens?.cacheCreationInput ?? 0),
    totalCostUsd:
      turn.totalCostUsd !== undefined
        ? new Prisma.Decimal(turn.totalCostUsd)
        : null,
    observedCostJson:
      turn.observedCost !== undefined
        ? toPrismaJsonValue(turn.observedCost)
        : Prisma.JsonNull,
    modelRoutingJson:
      turn.modelRouting !== undefined
        ? toPrismaJsonValue(turn.modelRouting)
        : Prisma.JsonNull,
    messageCount: turn.messageCount ?? 0,
    assistantMessageCount: turn.assistantMessageCount ?? 0,
    toolUseCount: turn.toolUseCount ?? 0,
    subAgentCount: turn.subAgentCount ?? 0,
    clientChatId: turn.clientChatId ?? null,
    clientUserMessageId: turn.clientUserMessageId ?? null,
    clientRepoId: turn.clientRepoId ?? null,
    clientPipelineId: turn.clientPipelineId ?? null,
    clientPipelineExecutionId: turn.clientPipelineExecutionId ?? null,
    turnSource: turn.turnSource ? TURN_SOURCE_MAP[turn.turnSource] : null,
    awaitingWake: turn.awaitingWake === true,
    aiCreditsRouted: turn.aiCreditsRouted ?? null,
    providerAccountKey: turn.providerAccountKey ?? null,
    providerAccountEmail: turn.providerAccountEmail ?? null,
    providerPlanType: turn.providerPlanType ?? null,
  };
}

async function resolveStoredModelRoutingAttribution(
  tx: Prisma.TransactionClient,
  userId: number,
  turn: TelemetryTurnPayload,
  persistedValue?: unknown,
): Promise<ModelRoutingAttributionV1 | undefined> {
  const persisted =
    isRecord(persistedValue) &&
    persistedValue.schemaVersion === 1 &&
    persistedValue.selectionMode === 'auto' &&
    (persistedValue.outcome === 'selected' ||
      persistedValue.outcome === 'fallback') &&
    (persistedValue.executionLane === 'provider_subscription' ||
      persistedValue.executionLane === 'ai_credits') &&
    typeof persistedValue.selectedModelId === 'string'
      ? (persistedValue as unknown as ModelRoutingAttributionV1)
      : undefined;
  const supplied = turn.modelRouting
    ? {
        ...persisted,
        ...turn.modelRouting,
        benchmarkModelId:
          turn.modelRouting.benchmarkModelId ?? persisted?.benchmarkModelId,
        routingCostUsd:
          turn.modelRouting.routingCostUsd ?? persisted?.routingCostUsd,
        routingCredits:
          turn.modelRouting.routingCredits ?? persisted?.routingCredits,
        savings:
          persisted?.savings?.status === 'computed' &&
          turn.modelRouting.savings?.status !== 'computed'
            ? persisted.savings
            : (turn.modelRouting.savings ?? persisted?.savings),
      }
    : persisted;
  const finalize = (
    attribution: ModelRoutingAttributionV1,
  ): ModelRoutingAttributionV1 => {
    if (attribution.savings?.status === 'computed') return attribution;
    const benchmark =
      attribution.benchmarkModelId === undefined || turn.tokens === undefined
        ? undefined
        : priceModelRoutingUsage(
            attribution.benchmarkModelId,
            benchmarkModelRoutingUsage(
              turn.tokens,
              attribution.cacheMissContextTokens,
            ),
          );
    return finalizeModelRoutingSavings({
      attribution,
      usageComplete: turn.tokens !== undefined,
      ...(turn.totalCostUsd === undefined
        ? {}
        : { selectedExecutionCostUsd: turn.totalCostUsd }),
      selectedCostBasis:
        attribution.executionLane === 'ai_credits'
          ? 'gateway_actual'
          : 'api_equivalent',
      ...(benchmark === undefined ? {} : { benchmark }),
    });
  };
  if (
    supplied?.routingCostUsd !== undefined &&
    supplied.routingCredits !== undefined &&
    supplied.benchmarkModelId !== undefined
  ) {
    return finalize(supplied);
  }
  if (turn.clientUserMessageId === undefined) {
    return supplied;
  }
  const decision = await tx.modelRoutingDecision.findUnique({
    where: {
      userId_requestId: { userId, requestId: turn.clientUserMessageId },
    },
    select: {
      status: true,
      executionLane: true,
      fallbackModelId: true,
      selectedModelId: true,
      benchmarkModelId: true,
      costUsd: true,
      billedCredits: true,
    },
  });
  if (
    !decision ||
    (decision.status !== 'SELECTED' && decision.status !== 'FALLBACK') ||
    (decision.executionLane !== 'provider_subscription' &&
      decision.executionLane !== 'ai_credits')
  ) {
    return supplied;
  }
  const selectedModelId = decision.selectedModelId ?? decision.fallbackModelId;
  const routingCostUsd = decision.costUsd?.toNumber();
  const attribution: ModelRoutingAttributionV1 = supplied
    ? {
        ...supplied,
        ...(supplied.benchmarkModelId === undefined &&
        decision.benchmarkModelId !== null
          ? { benchmarkModelId: decision.benchmarkModelId }
          : {}),
        ...(supplied.routingCostUsd === undefined &&
        routingCostUsd !== undefined
          ? { routingCostUsd }
          : {}),
        ...(supplied.routingCredits === undefined &&
        decision.billedCredits !== null
          ? { routingCredits: decision.billedCredits.toNumber() }
          : {}),
      }
    : {
        schemaVersion: 1,
        selectionMode: 'auto',
        outcome: decision.status === 'SELECTED' ? 'selected' : 'fallback',
        executionLane: decision.executionLane,
        ...(decision.benchmarkModelId
          ? { benchmarkModelId: decision.benchmarkModelId }
          : {}),
        selectedModelId,
        ...(routingCostUsd === undefined ? {} : { routingCostUsd }),
        ...(decision.billedCredits === null
          ? {}
          : { routingCredits: decision.billedCredits.toNumber() }),
      };
  return finalize(attribution);
}

async function replaceToolCounts(
  tx: Prisma.TransactionClient,
  transcriptTurnId: number,
  toolCounts: TelemetryToolCountMap | undefined,
): Promise<void> {
  if (!toolCounts) {
    return;
  }
  const rows = [];
  for (const category of TELEMETRY_TOOL_CATEGORIES) {
    const count = toolCounts[category];
    if (typeof count === 'number' && count > 0) {
      rows.push({
        transcriptTurnId,
        toolCategory: TOOL_CATEGORY_MAP[category],
        count,
      });
    }
  }
  if (rows.length === 0) {
    return;
  }
  await tx.transcriptTurnToolCount.deleteMany({ where: { transcriptTurnId } });
  await tx.transcriptTurnToolCount.createMany({ data: rows });
}

async function upsertProviderSubscriptionAccount(
  tx: Prisma.TransactionClient,
  organizationId: number,
  turn: TelemetryTurnPayload,
): Promise<void> {
  if (
    turn.aiCreditsRouted === true ||
    turn.providerAccountKey === undefined ||
    turn.providerAccountEmail === undefined
  ) {
    return;
  }
  const startedAt = new Date(turn.startedAt);
  await tx.providerSubscriptionAccount.upsert({
    where: {
      organizationId_accountKey: {
        organizationId,
        accountKey: turn.providerAccountKey,
      },
    },
    create: {
      organizationId,
      provider: PROVIDER_MAP[turn.provider],
      accountKey: turn.providerAccountKey,
      accountEmail: turn.providerAccountEmail,
      planType: turn.providerPlanType ?? null,
      firstSeenAt: startedAt,
      lastSeenAt: startedAt,
    },
    update: {},
  });
  await tx.providerSubscriptionAccount.updateMany({
    where: {
      organizationId,
      accountKey: turn.providerAccountKey,
      lastSeenAt: { lt: startedAt },
    },
    data: {
      accountEmail: turn.providerAccountEmail,
      planType: turn.providerPlanType ?? null,
      lastSeenAt: startedAt,
    },
  });
}

async function upsertTurn(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  turn: TelemetryTurnPayload,
  user: CurrentCanopyApiUser,
  ownerData: SharedResourceOwnerData,
  env: TelemetryEnv,
  memoryExcluded: boolean,
): Promise<TelemetryTurnRef> {
  if (turn.clientUserMessageId !== undefined) {
    await tx.$queryRaw`
      SELECT id
      FROM model_routing_decisions
      WHERE user_id = ${user.id}
        AND request_id = ${turn.clientUserMessageId}
      FOR UPDATE
    `;
  }
  const lockedTurns = await tx.$queryRaw<{ hasEncryptedBody: boolean }[]>`
    SELECT id, encrypted_body IS NOT NULL AS "hasEncryptedBody"
    FROM transcript_turns
    WHERE worktree_id = ${worktreeId}
      AND client_turn_id = ${turn.clientTurnId}
    FOR UPDATE
  `;
  const existing = await tx.transcriptTurn.findUnique({
    where: {
      worktreeId_clientTurnId: { worktreeId, clientTurnId: turn.clientTurnId },
    },
    select: {
      id: true,
      externalId: true,
      bodyArchiveKey: true,
      contentHash: true,
      modelRoutingJson: true,
      memoryExcluded: true,
      awaitingWake: true,
      ...OWNER_SELECT,
    },
  });
  if (existing) {
    assertOwnerScopeUnchanged(existing, ownerData);
  }

  const externalId = existing?.externalId ?? randomUUID();
  const bodyWrite = computeBodyWrite(
    turn.body,
    existing && {
      ...existing,
      hasEncryptedBody: lockedTurns.some((row) => row.hasEncryptedBody),
    },
    externalId,
    ownerData,
    env,
  );
  const storedModelRouting = await resolveStoredModelRoutingAttribution(
    tx,
    user.id,
    turn,
    existing?.modelRoutingJson,
  );
  const metadata = buildTurnMetadata(
    storedModelRouting === undefined
      ? turn
      : { ...turn, modelRouting: storedModelRouting },
  );

  if (existing) {
    await tx.transcriptTurn.update({
      where: { id: existing.id },
      data: {
        memoryExcluded: existing.memoryExcluded || memoryExcluded,
        ...metadata,
        awaitingWake: existing.awaitingWake || metadata.awaitingWake,
        ...(turn.summary !== undefined ? { summary: turn.summary } : {}),
        ...bodyWrite,
        ...(bodyWrite.encryptedBody !== undefined &&
        (existing.bodyArchiveKey ?? null) !== null
          ? {
              bodyArchiveKey: null,
              bodyArchivedAt: null,
              bodyPlaintextBytes: null,
            }
          : {}),
      },
      select: { id: true },
    });
    await replaceToolCounts(tx, existing.id, turn.toolCounts);
    if (ownerData.ownerOrganizationId !== null) {
      await upsertProviderSubscriptionAccount(
        tx,
        ownerData.ownerOrganizationId,
        turn,
      );
    }
    return { clientTurnId: turn.clientTurnId, externalId };
  }

  const created = await tx.transcriptTurn.create({
    data: {
      memoryExcluded,
      externalId,
      clientTurnId: turn.clientTurnId,
      worktreeId,
      createdByUserId: user.id,
      ...ownerData,
      summary: turn.summary ?? null,
      encryptedBody: bodyWrite.encryptedBody ?? null,
      keyVersion: bodyWrite.keyVersion ?? null,
      contentHash: bodyWrite.contentHash ?? null,
      ...metadata,
    },
    select: { id: true },
  });
  await replaceToolCounts(tx, created.id, turn.toolCounts);
  if (ownerData.ownerOrganizationId !== null) {
    await upsertProviderSubscriptionAccount(
      tx,
      ownerData.ownerOrganizationId,
      turn,
    );
  }
  return { clientTurnId: turn.clientTurnId, externalId };
}

async function upsertPlan(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  plan: TelemetryPlanPayload,
  user: CurrentCanopyApiUser,
  ownerData: SharedResourceOwnerData,
  env: TelemetryEnv,
): Promise<TelemetryPlanRef> {
  const existing = await tx.plan.findUnique({
    where: {
      worktreeId_clientPlanId: { worktreeId, clientPlanId: plan.clientPlanId },
    },
    select: {
      id: true,
      externalId: true,
      encryptedBody: true,
      contentHash: true,
      ...OWNER_SELECT,
    },
  });
  if (existing) {
    assertOwnerScopeUnchanged(existing, ownerData);
  }

  const externalId = existing?.externalId ?? randomUUID();
  const bodyWrite = computeBodyWrite(
    plan.body,
    existing && {
      ...existing,
      hasEncryptedBody: existing.encryptedBody !== null,
    },
    externalId,
    ownerData,
    env,
  );

  const mutable = {
    title: plan.title,
    reviewStatus: plan.reviewStatus,
    planVersion: plan.planVersion ?? null,
    planTextBytes: plan.planTextBytes ?? null,
    planLineCount: plan.planLineCount ?? null,
    clientChatId: plan.clientChatId ?? null,
    implementationStartedAt: plan.implementationStartedAt
      ? new Date(plan.implementationStartedAt)
      : null,
  };

  if (existing) {
    await tx.plan.update({
      where: { id: existing.id },
      data: {
        ...mutable,
        ...(plan.summary !== undefined ? { summary: plan.summary } : {}),
        ...bodyWrite,
      },
      select: { id: true },
    });
    return { clientPlanId: plan.clientPlanId, externalId };
  }

  await tx.plan.create({
    data: {
      externalId,
      clientPlanId: plan.clientPlanId,
      worktreeId,
      createdByUserId: user.id,
      ...ownerData,
      ...mutable,
      summary: plan.summary ?? null,
      encryptedBody: bodyWrite.encryptedBody ?? null,
      keyVersion: bodyWrite.keyVersion ?? null,
      contentHash: bodyWrite.contentHash ?? null,
    },
    select: { id: true },
  });
  return { clientPlanId: plan.clientPlanId, externalId };
}

const AUTHORITATIVE_PR_TTL_MS = 5 * 60 * 1000;

const AUTHORITATIVE_PR_FETCH_CONCURRENCY = 5;

interface PrAuthoritativeOverride {
  state: PullRequestState;
  mergedAt: Date | null;
  openedAt: Date | null;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  authoritativeFetchedAt: Date;
}

function prOverrideKey(
  worktreeClientLocalId: string,
  repoId: string,
  prNumber: number,
): string {
  return JSON.stringify([worktreeClientLocalId, repoId, prNumber]);
}

function githubStateToPrStateValue(gh: GitHubPullRequest): PrStateValue {
  if (gh.merged) {
    return 'merged';
  }
  if (gh.draft) {
    return 'draft';
  }
  return gh.state === 'closed' ? 'closed' : 'open';
}

async function enrichPullRequestsFromGitHub(
  user: CurrentCanopyApiUser,
  workspaceClientLocalId: string,
  worktrees: readonly TelemetryWorktreePayload[],
  ownerData: SharedResourceOwnerData,
): Promise<Map<string, PrAuthoritativeOverride>> {
  const overrides = new Map<string, PrAuthoritativeOverride>();
  try {
    const connection = await resolveOrganizationGitHubConnection(ownerData);
    if (!connection) {
      return overrides;
    }

    const items: {
      worktreeClientLocalId: string;
      pr: TelemetryPullRequestPayload;
    }[] = [];
    const worktreeClientLocalIds = new Set<string>();
    for (const worktree of worktrees) {
      for (const pr of worktree.pullRequests ?? []) {
        items.push({ worktreeClientLocalId: worktree.clientLocalId, pr });
        worktreeClientLocalIds.add(worktree.clientLocalId);
      }
    }
    if (items.length === 0) {
      return overrides;
    }

    const existingRows = await prisma.worktreePullRequest.findMany({
      where: {
        createdByUserId: user.id,
        worktree: {
          createdByUserId: user.id,
          clientLocalId: { in: Array.from(worktreeClientLocalIds) },
          workspace: {
            createdByUserId: user.id,
            clientLocalId: workspaceClientLocalId,
          },
        },
      },
      select: {
        repoId: true,
        prNumber: true,
        state: true,
        mergedAt: true,
        openedAt: true,
        additions: true,
        deletions: true,
        changedFiles: true,
        authoritativeFetchedAt: true,
        worktree: { select: { clientLocalId: true } },
      },
    });
    const existingByKey = new Map<
      string,
      {
        state: PullRequestState;
        mergedAt: Date | null;
        openedAt: Date | null;
        additions: number | null;
        deletions: number | null;
        changedFiles: number | null;
        authoritativeFetchedAt: Date | null;
      }
    >();
    for (const row of existingRows) {
      existingByKey.set(
        prOverrideKey(row.worktree.clientLocalId, row.repoId, row.prNumber),
        {
          state: row.state,
          mergedAt: row.mergedAt,
          openedAt: row.openedAt,
          additions: row.additions,
          deletions: row.deletions,
          changedFiles: row.changedFiles,
          authoritativeFetchedAt: row.authoritativeFetchedAt,
        },
      );
    }

    const now = new Date();
    const toFetch: { key: string; parsed: ParsedPrUrl }[] = [];
    for (const { worktreeClientLocalId, pr } of items) {
      const key = prOverrideKey(worktreeClientLocalId, pr.repoId, pr.prNumber);
      const clientState = PR_STATE_MAP[pr.state];
      const existing = existingByKey.get(key);
      if (
        existing?.authoritativeFetchedAt &&
        now.getTime() - existing.authoritativeFetchedAt.getTime() <
          AUTHORITATIVE_PR_TTL_MS &&
        existing.state === clientState
      ) {
        overrides.set(key, {
          state: existing.state,
          mergedAt: existing.mergedAt,
          openedAt: existing.openedAt,
          additions: existing.additions,
          deletions: existing.deletions,
          changedFiles: existing.changedFiles,
          authoritativeFetchedAt: existing.authoritativeFetchedAt,
        });
        continue;
      }

      const parsed = parsePrUrl(pr.prUrl);
      if (!parsed) {
        continue;
      }
      toFetch.push({ key, parsed });
    }

    for (
      let i = 0;
      i < toFetch.length;
      i += AUTHORITATIVE_PR_FETCH_CONCURRENCY
    ) {
      const batch = toFetch.slice(i, i + AUTHORITATIVE_PR_FETCH_CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map(({ parsed }) =>
          fetchPullRequest(
            connection.installationId,
            parsed.owner,
            parsed.repo,
            parsed.prNumber,
          ),
        ),
      );
      results.forEach((result, idx) => {
        if (result.status !== 'fulfilled') {
          return;
        }
        const gh = result.value;
        overrides.set(batch[idx].key, {
          state: PR_STATE_MAP[githubStateToPrStateValue(gh)],
          mergedAt: gh.mergedAt ? new Date(gh.mergedAt) : null,
          openedAt: gh.openedAt ? new Date(gh.openedAt) : null,
          additions: gh.additions,
          deletions: gh.deletions,
          changedFiles: gh.changedFiles,
          authoritativeFetchedAt: now,
        });
      });
    }
  } catch {
    return overrides;
  }
  return overrides;
}

interface PersistedPullRequest {
  ref: TelemetryPullRequestRef;
  worktreeId: number;
}

async function upsertPullRequest(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  pr: TelemetryPullRequestPayload,
  user: CurrentCanopyApiUser,
  ownerData: SharedResourceOwnerData,
  override?: PrAuthoritativeOverride,
): Promise<PersistedPullRequest> {
  const ownerScopeKey = pullRequestOwnerScopeKey(ownerData);
  const occupant = await tx.worktreePullRequest.findUnique({
    where: {
      worktreeId_repoId_prNumber: {
        worktreeId,
        repoId: pr.repoId,
        prNumber: pr.prNumber,
      },
    },
    select: { id: true, externalId: true, prUrl: true, ...OWNER_SELECT },
  });
  const existing = occupant && occupant.prUrl === pr.prUrl ? occupant : null;
  if (existing) {
    assertOwnerScopeUnchanged(existing, ownerData);
  }

  const mutable = {
    repoName: pr.repoName,
    prUrl: pr.prUrl,
    title: pr.title,
    state: override ? override.state : PR_STATE_MAP[pr.state],
    checkStatus: PR_CHECK_MAP[pr.checkStatus],
    reviewStatus: PR_REVIEW_MAP[pr.reviewStatus],
    hasConflicts: pr.hasConflicts,
    commentCount: pr.commentCount,
    prUpdatedAt: pr.prUpdatedAt ? new Date(pr.prUpdatedAt) : null,
    lastCheckedAt: pr.lastCheckedAt ? new Date(pr.lastCheckedAt) : null,
    openedAt: override
      ? override.openedAt
      : pr.openedAt
        ? new Date(pr.openedAt)
        : null,
    mergedAt: override
      ? override.mergedAt
      : pr.mergedAt
        ? new Date(pr.mergedAt)
        : null,
    additions: override ? override.additions : (pr.additions ?? null),
    deletions: override ? override.deletions : (pr.deletions ?? null),
    changedFiles: override ? override.changedFiles : (pr.changedFiles ?? null),
    ...(override
      ? { authoritativeFetchedAt: override.authoritativeFetchedAt }
      : {}),
  };

  if (existing) {
    await tx.worktreePullRequest.update({
      where: { id: existing.id },
      data: mutable,
    });
    return {
      ref: {
        repoId: pr.repoId,
        prNumber: pr.prNumber,
        externalId: existing.externalId,
      },
      worktreeId,
    };
  }

  const urlMatch = await tx.worktreePullRequest.findFirst({
    where: {
      createdByUserId: user.id,
      prUrl: pr.prUrl,
      ownerType: ownerData.ownerType,
      ownerScopeKey,
    },
    select: {
      id: true,
      externalId: true,
      worktreeId: true,
      repoId: true,
      prNumber: true,
    },
  });
  if (urlMatch) {
    const identityChanged =
      urlMatch.repoId !== pr.repoId || urlMatch.prNumber !== pr.prNumber;
    let repairIdentity = false;
    if (identityChanged) {
      const holder = await tx.worktreePullRequest.findUnique({
        where: {
          worktreeId_repoId_prNumber: {
            worktreeId: urlMatch.worktreeId,
            repoId: pr.repoId,
            prNumber: pr.prNumber,
          },
        },
        select: { id: true },
      });
      repairIdentity = holder === null || holder.id === urlMatch.id;
    }
    await tx.worktreePullRequest.update({
      where: { id: urlMatch.id },
      data: repairIdentity
        ? {
            ...mutable,
            repoId: pr.repoId,
            repoName: pr.repoName,
            prNumber: pr.prNumber,
          }
        : mutable,
    });
    return {
      ref: {
        repoId: pr.repoId,
        prNumber: pr.prNumber,
        externalId: urlMatch.externalId,
      },
      worktreeId: urlMatch.worktreeId,
    };
  }

  if (occupant) {
    assertOwnerScopeUnchanged(occupant, ownerData);
    await tx.worktreePullRequest.update({
      where: { id: occupant.id },
      data: mutable,
    });
    return {
      ref: {
        repoId: pr.repoId,
        prNumber: pr.prNumber,
        externalId: occupant.externalId,
      },
      worktreeId,
    };
  }

  const created = await tx.worktreePullRequest.create({
    data: {
      ...mutable,
      repoId: pr.repoId,
      prNumber: pr.prNumber,
      worktreeId,
      createdByUserId: user.id,
      ...ownerData,
    },
    select: { externalId: true },
  });
  return {
    ref: {
      repoId: pr.repoId,
      prNumber: pr.prNumber,
      externalId: created.externalId,
    },
    worktreeId,
  };
}

async function upsertPipelineRun(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  run: TelemetryPipelineRunPayload,
  user: CurrentCanopyApiUser,
  ownerData: SharedResourceOwnerData,
): Promise<TelemetryPipelineRunRef> {
  const existing = await tx.pipelineRun.findUnique({
    where: {
      worktreeId_clientPipelineRunId: {
        worktreeId,
        clientPipelineRunId: run.clientPipelineRunId,
      },
    },
    select: { id: true, externalId: true, status: true, ...OWNER_SELECT },
  });
  if (existing) {
    assertOwnerScopeUnchanged(existing, ownerData);
  }

  const metadata = {
    pipelineId: run.pipelineId,
    pipelineName: run.pipelineName,
    startedAt: new Date(run.startedAt),
    jobCount: run.jobCount ?? null,
    stepCount: run.stepCount ?? null,
    ...(run.agentStepCount === undefined
      ? {}
      : { agentStepCount: run.agentStepCount }),
    retryCount: run.retryCount ?? null,
  };
  const statusFields = {
    status: PIPELINE_RUN_STATUS_MAP[run.status],
    completedAt: run.completedAt ? new Date(run.completedAt) : null,
    runDurationMs: run.runDurationMs ?? null,
  };
  const mutable = { ...metadata, ...statusFields };

  if (existing) {
    const wouldDowngrade =
      statusFields.status === PipelineRunStatus.RUNNING &&
      existing.status !== PipelineRunStatus.RUNNING;
    await tx.pipelineRun.update({
      where: { id: existing.id },
      data: wouldDowngrade ? metadata : mutable,
    });
    return {
      clientPipelineRunId: run.clientPipelineRunId,
      externalId: existing.externalId,
    };
  }

  const created = await tx.pipelineRun.create({
    data: {
      ...mutable,
      clientPipelineRunId: run.clientPipelineRunId,
      worktreeId,
      createdByUserId: user.id,
      ...ownerData,
    },
    select: { externalId: true },
  });
  return {
    clientPipelineRunId: run.clientPipelineRunId,
    externalId: created.externalId,
  };
}

async function appendWorktreeSummaries(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  summaries: TelemetryWorktreeSummarySnapshot[],
  user: CurrentCanopyApiUser,
): Promise<TelemetryWorktreeSummaryRef[]> {
  if (summaries.length === 0) {
    return [];
  }
  await tx.worktreeSummary.createMany({
    data: summaries.map((snapshot) => ({
      worktreeId,
      clientSnapshotId: snapshot.clientSnapshotId,
      summary: snapshot.summary,
      generatedAt: new Date(snapshot.generatedAt),
      createdByUserId: user.id,
    })),
    skipDuplicates: true,
  });
  const rows = await tx.worktreeSummary.findMany({
    where: {
      worktreeId,
      clientSnapshotId: {
        in: summaries.map((snapshot) => snapshot.clientSnapshotId),
      },
    },
    select: { clientSnapshotId: true, externalId: true },
  });
  return rows.map((row) => ({
    clientSnapshotId: row.clientSnapshotId,
    externalId: row.externalId,
  }));
}

export { TELEMETRY_SCOPE_PROHIBITED_CODE } from '@canopy/protocol/telemetry';

const PROHIBITED_SCOPES_TTL_MS = 30_000;

const PROHIBITED_SCOPES_CACHE_MAX = 5_000;

const PROHIBITED_SCOPES_EVICT_BATCH = 100;

interface ProhibitedScopesCacheEntry {
  expiresAt: number;
  scopes: ProhibitedTelemetryScopes;
}

const prohibitedScopesCache = new Map<number, ProhibitedScopesCacheEntry>();

export function clearProhibitedTelemetryScopesCache(): void {
  prohibitedScopesCache.clear();
}

export function invalidateProhibitedTelemetryScopesForOrganization(
  organizationId: number,
): void {
  prohibitedScopesCache.delete(organizationId);
}

function evictOldestProhibitedScopes(): void {
  let remaining = PROHIBITED_SCOPES_EVICT_BATCH;
  for (const organizationId of prohibitedScopesCache.keys()) {
    prohibitedScopesCache.delete(organizationId);
    remaining -= 1;
    if (remaining <= 0) {
      return;
    }
  }
}

async function loadProhibitedScopesForOrganization(
  organizationId: number,
): Promise<ProhibitedTelemetryScopes> {
  const now = Date.now();
  const cached = prohibitedScopesCache.get(organizationId);
  if (cached && cached.expiresAt > now) {
    return cached.scopes;
  }
  const scopes =
    await resolveProhibitedTelemetryScopesForOrganization(organizationId);
  prohibitedScopesCache.delete(organizationId);
  if (prohibitedScopesCache.size >= PROHIBITED_SCOPES_CACHE_MAX) {
    evictOldestProhibitedScopes();
  }
  prohibitedScopesCache.set(organizationId, {
    expiresAt: now + PROHIBITED_SCOPES_TTL_MS,
    scopes,
  });
  return scopes;
}

function rejectProhibitedScope(scope: TelemetryProhibitedScopeKey): never {
  const message = `Your organization prohibits sharing ${scope}`;
  throw new TelemetryServiceError(403, message, {
    error: message,
    code: TELEMETRY_SCOPE_PROHIBITED_CODE,
    scope,
  });
}

export function assertIngestAllowedByOrgPolicy(
  request: TelemetryIngestRequest,
  prohibited: ProhibitedTelemetryScopes,
): void {
  if (
    !prohibited.metadata &&
    !prohibited.transcripts &&
    !prohibited.plans &&
    !prohibited.summaries
  ) {
    return;
  }
  if (prohibited.metadata) {
    rejectProhibitedScope('metadata');
  }
  for (const worktree of request.workspace.worktrees ?? []) {
    if (
      prohibited.transcripts &&
      (worktree.turns ?? []).some(
        (turn) => typeof turn.body === 'string' && turn.body.length > 0,
      )
    ) {
      rejectProhibitedScope('transcripts');
    }
    if (prohibited.plans && (worktree.plans ?? []).length > 0) {
      rejectProhibitedScope('plans');
    }
    if (
      prohibited.summaries &&
      ((typeof worktree.summary === 'string' && worktree.summary.length > 0) ||
        (worktree.summaries ?? []).length > 0 ||
        (worktree.turns ?? []).some(
          (turn) => typeof turn.summary === 'string' && turn.summary.length > 0,
        ))
    ) {
      rejectProhibitedScope('summaries');
    }
  }
  if (
    prohibited.transcripts &&
    ((request.attention ?? []).some(
      (attention) =>
        typeof attention.detail === 'string' && attention.detail.length > 0,
    ) ||
      (request.decisionAlerts ?? []).some((alert) => alert.title !== undefined))
  ) {
    rejectProhibitedScope('transcripts');
  }
}

function sourceProjectConflict(): never {
  const message =
    'Telemetry workspace is already bound to another source project';
  throw new TelemetryServiceError(409, message, {
    error: message,
    code: 'source-project-conflict',
  });
}

function carriesWorktreeActivity(request: TelemetryIngestRequest): boolean {
  if ((request.attention ?? []).length > 0) return true;
  if ((request.decisionAlerts ?? []).length > 0) return true;
  return (request.workspace.worktrees ?? []).some(
    (worktree) =>
      (worktree.turns ?? []).length > 0 ||
      (worktree.plans ?? []).length > 0 ||
      (worktree.pullRequests ?? []).length > 0 ||
      (worktree.pipelineRuns ?? []).length > 0 ||
      (worktree.summaries ?? []).length > 0 ||
      (typeof worktree.summary === 'string' && worktree.summary.length > 0),
  );
}

function assertPersonalWorkEnvelopeOnly(request: TelemetryIngestRequest): void {
  if (!carriesWorktreeActivity(request)) return;
  const message = 'Personal activity can only be uploaded to private scope';
  throw new TelemetryServiceError(403, message, {
    error: message,
    code: TELEMETRY_TRACKED_SOURCE_ORGANIZATION_TARGET_CODE,
  });
}

export async function assertTargetMatchesSourceOrganization(
  user: CurrentCanopyApiUser,
  request: TelemetryIngestRequest,
  ownerData: SharedResourceOwnerData,
  targetOrganizationId: number | null,
  tx: Prisma.TransactionClient,
  workspaceId: number,
): Promise<boolean> {
  const binding = await tx.telemetryWorkspaceTrackedBinding.findUnique({
    where: { workspaceId },
    include: {
      trackedWorkspace: {
        select: { externalId: true },
      },
    },
  });
  const sourceProjectId = request.workspace.sourceProjectId;
  const boundSourceId = binding?.trackedWorkspace.externalId;
  const sourceId = boundSourceId ?? sourceProjectId;
  if (sourceId === undefined) {
    if (ownerData.ownerType !== 'USER') assertPersonalWorkEnvelopeOnly(request);
    return false;
  }
  const access = await resolveTrackedWorkspaceAccess(
    user,
    sourceId.toLowerCase(),
    'USE',
    tx,
  );
  if (
    !access.ok ||
    access.workspace.ownerType !== 'ORGANIZATION' ||
    access.workspace.state !== 'ACTIVE' ||
    !access.capabilities.use ||
    access.workspace.ownerOrganizationId === null
  ) {
    const message = 'Access to the tracked source project is denied';
    throw new TelemetryServiceError(403, message, {
      error: message,
      code: TELEMETRY_TRACKED_SOURCE_ACCESS_DENIED_CODE,
    });
  }
  if (
    boundSourceId !== undefined &&
    sourceProjectId !== undefined &&
    boundSourceId.toLowerCase() !== sourceProjectId.toLowerCase()
  ) {
    sourceProjectConflict();
  }
  const source = access.workspace;
  const sourceOrganizationId = access.workspace.ownerOrganizationId;
  const sourceOrganization = await tx.organization.findFirst({
    where: { id: sourceOrganizationId },
    select: { externalId: true },
  });
  assertIngestAllowedByOrgPolicy(
    request,
    await loadProhibitedScopesForOrganization(sourceOrganizationId),
  );
  if (
    ownerData.ownerType !== 'USER' &&
    targetOrganizationId !== sourceOrganizationId
  ) {
    const message =
      'Organization project activity can only be uploaded to private scope or its owning organization';
    throw new TelemetryServiceError(403, message, {
      error: message,
      code: TELEMETRY_TRACKED_SOURCE_ORGANIZATION_TARGET_CODE,
    });
  }
  if (
    request.workspace.sourceOrganizationId !== undefined &&
    request.workspace.sourceOrganizationId.toLowerCase() !==
      sourceOrganization?.externalId.toLowerCase()
  ) {
    const message =
      'Source organization does not match the source project owner';
    throw new TelemetryServiceError(403, message, {
      error: message,
      code: TELEMETRY_CROSS_ORGANIZATION_TARGET_CODE,
    });
  }
  if (binding === null) {
    const stored = await tx.telemetryWorkspaceTrackedBinding.upsert({
      where: { workspaceId },
      create: {
        workspaceId,
        trackedWorkspaceId: source.id,
        organizationId: sourceOrganizationId,
      },
      update: {},
    });
    if (stored.trackedWorkspaceId !== source.id) {
      sourceProjectConflict();
    }
    await tx.sharedRun.deleteMany({
      where: { ownerType: { not: 'USER' }, worktree: { workspaceId } },
    });
  }
  return true;
}

const INGEST_MAX_ATTEMPTS = 3;

function delayBeforeIngestRetry(attempt: number): Promise<void> {
  const ms = 50 * attempt + Math.floor(Math.random() * 50);
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function ingestTelemetry(
  user: CurrentCanopyApiUser,
  bodyText: string,
  env: TelemetryEnv = process.env,
): Promise<TelemetryIngestResponse> {
  const request = parseIngestRequest(bodyText);

  const { ownerData, targetOrganizationId } =
    await resolveSharedResourceOwnerWithOrganizationForCreate(user, {
      shareScope: request.shareScope ?? 'private',
      teamId: request.teamId,
      organizationId: request.organizationId,
    });
  if (ownerData.ownerOrganizationId != null) {
    try {
      await requireNonPersonalOrganization(ownerData.ownerOrganizationId);
    } catch (error) {
      if (!(error instanceof TeamServiceError) || error.status !== 404)
        throw error;
      throw new TelemetryServiceError(403, error.message, {
        error: error.message,
        code: TELEMETRY_TRACKED_SOURCE_ORGANIZATION_TARGET_CODE,
      });
    }
  }

  if (
    request.workspace.sourceProjectId === undefined &&
    targetOrganizationId !== null
  ) {
    assertIngestAllowedByOrgPolicy(
      request,
      await loadProhibitedScopesForOrganization(targetOrganizationId),
    );
  }

  const prOverrides = await enrichPullRequestsFromGitHub(
    user,
    request.workspace.clientLocalId,
    request.workspace.worktrees ?? [],
    ownerData,
  );

  const runIngestTransaction = async (): Promise<{
    result: TelemetryIngestResponse;
    touchedWorktreeIds: number[];
    memoryEpisodeCandidates: MemoryEpisodeCandidate[];
    productActivityCandidates: ProductActivityEventRow[];
    hasTrackedBinding: boolean;
    attentionTransitions: AttentionTransition[];
    decisionDeliveries: DecisionAlertDelivery[];
  }> => {
    const touchedWorktreeIds: number[] = [];
    const memoryEpisodeCandidates: MemoryEpisodeCandidate[] = [];
    const productActivityCandidates: ProductActivityEventRow[] = [];
    let hasTrackedBinding = false;
    const attentionTransitions: AttentionTransition[] = [];
    const decisionDeliveries: DecisionAlertDelivery[] = [];

    const result = await prisma.$transaction(
      async (tx) => {
        const workspace = await upsertWorkspace(
          tx,
          request.workspace,
          user,
          ownerData,
        );

        hasTrackedBinding = await assertTargetMatchesSourceOrganization(
          user,
          request,
          ownerData,
          targetOrganizationId,
          tx,
          workspace.id,
        );
        const trackedSource = hasTrackedBinding
          ? await tx.telemetryWorkspaceTrackedBinding.findUnique({
              where: { workspaceId: workspace.id },
              select: { trackedWorkspace: { select: { privateMemory: true } } },
            })
          : null;
        const memoryExcluded =
          request.workspace.memoryExcluded === true ||
          trackedSource?.trackedWorkspace.privateMemory === true;

        const personalEnvelope =
          !hasTrackedBinding && ownerData.ownerType !== 'USER';
        const worktreeRefs: TelemetryWorktreeRef[] = [];
        for (const worktree of request.workspace.worktrees ?? []) {
          const worktreeRow = await upsertWorktree(
            tx,
            workspace.id,
            personalEnvelope
              ? { ...worktree, userActiveAt: undefined }
              : worktree,
            user,
            ownerData,
          );
          if (
            worktree.notificationSpace &&
            request.fullSession !== true &&
            !worktree.clientLocalId.endsWith(`-${RUN_SHARE_ID_SUFFIX}`)
          ) {
            await registerTelemetryNotificationSpace(
              tx,
              user.id,
              worktreeRow.id,
              worktree.notificationSpace,
            );
          }
          touchedWorktreeIds.push(worktreeRow.id);

          attentionTransitions.push(
            ...(await persistAttentionUpdates(
              tx,
              user.id,
              ownerData,
              {
                worktreeId: worktreeRow.id,
                clientWorktreeId: worktree.clientLocalId,
                sourceClientWorktreeId:
                  worktree.sourceClientLocalId ?? worktree.clientLocalId,
                worktreeExternalId: worktreeRow.externalId,
                workspaceName: request.workspace.name,
                branchName: worktree.branchName,
                worktreeSummary: worktreeRow.summary,
                sourceRelayDeviceId: worktreeRow.sourceRelayDeviceId,
              },
              (request.attention ?? []).filter(
                (entry) => entry.clientWorktreeId === worktree.clientLocalId,
              ),
            )),
          );

          decisionDeliveries.push(
            ...(request.decisionAlerts ?? [])
              .filter(
                (entry) => entry.clientWorktreeId === worktree.clientLocalId,
              )
              .map((alert) => ({
                userId: user.id,
                worktreeExternalId: worktreeRow.externalId,
                sourceClientWorktreeId:
                  worktree.sourceClientLocalId ?? worktree.clientLocalId,
                sourceRelayDeviceId: worktreeRow.sourceRelayDeviceId,
                alert,
              })),
          );

          const turns: TelemetryTurnRef[] = [];
          for (const turn of worktree.turns ?? []) {
            const turnRef = await upsertTurn(
              tx,
              worktreeRow.id,
              turn,
              user,
              ownerData,
              env,
              memoryExcluded,
            );
            turns.push(turnRef);
            memoryEpisodeCandidates.push({
              memoryExcluded,
              organizationId: ownerData.ownerOrganizationId,
              createdByUserId: user.id,
              ownerType: ownerData.ownerType,
              worktreeId: worktreeRow.id,
              eventType: EVENT_TYPE_MAP[turn.eventType],
              clientChatId: turn.clientChatId ?? null,
              externalId: turnRef.externalId,
            });
            const eventType = EVENT_TYPE_MAP[turn.eventType];
            if (
              request.fullSession !== true &&
              PRODUCT_ACTIVITY_EVENT_TYPES.has(eventType)
            ) {
              const occurredAtMs = new Date(turn.startedAt).getTime();
              if (Number.isFinite(occurredAtMs)) {
                const turnKey = productActivityTurnKey(turn.clientTurnId);
                productActivityCandidates.push({
                  occurredAt: new Date(occurredAtMs),
                  eventType: ProductActivityEventType.DESKTOP_CHAT_TURN,
                  surface: ProductActivitySurface.DESKTOP,
                  surfaceSource: ProductActivitySurfaceSource.INGEST,
                  clientVersion: null,
                  userId: user.id,
                  organizationId: ownerData.ownerOrganizationId,
                  actorIsOwner: true,
                  actorIsGuest: user.isAnonymous,
                  sourceExternalId: turnKey,
                  eventExternalId: turnKey,
                });
              } else {
                logger.warn('Skipped product activity with invalid timestamp', {
                  turnExternalId: turnRef.externalId,
                });
              }
            }
          }

          const plans: TelemetryPlanRef[] = [];
          for (const plan of worktree.plans ?? []) {
            plans.push(
              await upsertPlan(tx, worktreeRow.id, plan, user, ownerData, env),
            );
          }

          const pullRequests: TelemetryPullRequestRef[] = [];
          for (const pr of worktree.pullRequests ?? []) {
            const persisted = await upsertPullRequest(
              tx,
              worktreeRow.id,
              pr,
              user,
              ownerData,
              prOverrides.get(
                prOverrideKey(worktree.clientLocalId, pr.repoId, pr.prNumber),
              ),
            );
            pullRequests.push(persisted.ref);
            if (!touchedWorktreeIds.includes(persisted.worktreeId)) {
              touchedWorktreeIds.push(persisted.worktreeId);
            }
          }

          const pipelineRuns: TelemetryPipelineRunRef[] = [];
          for (const run of worktree.pipelineRuns ?? []) {
            pipelineRuns.push(
              await upsertPipelineRun(tx, worktreeRow.id, run, user, ownerData),
            );
          }

          const summaries = await appendWorktreeSummaries(
            tx,
            worktreeRow.id,
            worktree.summaries ?? [],
            user,
          );

          worktreeRefs.push({
            clientLocalId: worktree.clientLocalId,
            externalId: worktreeRow.externalId,
            turns,
            plans,
            pullRequests,
            pipelineRuns,
            summaries,
          });
        }

        return {
          workspace: {
            clientLocalId: request.workspace.clientLocalId,
            externalId: workspace.externalId,
            worktrees: worktreeRefs,
          },
        };
      },
      { maxWait: 5_000, timeout: 30_000 },
    );
    return {
      result,
      touchedWorktreeIds,
      memoryEpisodeCandidates,
      productActivityCandidates,
      hasTrackedBinding,
      attentionTransitions,
      decisionDeliveries,
    };
  };

  let ingest: Awaited<ReturnType<typeof runIngestTransaction>> | undefined;
  let pullRequestRaceRetried = false;
  for (let attempt = 1; ingest === undefined; attempt += 1) {
    try {
      ingest = await runIngestTransaction();
    } catch (error) {
      const pullRequestRace =
        !pullRequestRaceRetried &&
        (isPullRequestIdentityConflict(error) ||
          isPullRequestStorageKeyConflict(error));
      const writeConflict = isWriteConflict(error);
      if (
        attempt >= INGEST_MAX_ATTEMPTS ||
        (!pullRequestRace && !writeConflict)
      ) {
        rememberPermanentWriteField(error, request);
        throw error;
      }
      if (pullRequestRace) pullRequestRaceRetried = true;
      if (writeConflict) await delayBeforeIngestRetry(attempt);
    }
  }
  const {
    result,
    touchedWorktreeIds,
    memoryEpisodeCandidates,
    productActivityCandidates,
    hasTrackedBinding,
    attentionTransitions,
    decisionDeliveries,
  } = ingest;

  await notifyAttentionTransitions(attentionTransitions);
  await deliverDecisionAlerts(decisionDeliveries);

  await publishFeedItemsForWorktrees(
    feedScopeFromOwner(ownerData),
    touchedWorktreeIds,
  );

  try {
    await recordProductActivityEvents(productActivityCandidates);
  } catch (error) {
    logger.warn('Failed to record product activity events', {
      candidateCount: productActivityCandidates.length,
      error: messageOf(error),
    });
  }

  if (hasTrackedBinding === false) {
    await writePrProvenance({
      user,
      ownerData,
      worktreeIds: touchedWorktreeIds,
    });

    try {
      await enqueueMemoryEpisodes(memoryEpisodeCandidates, prisma);
    } catch (error) {
      logger.warn('Failed to enqueue memory ingestion jobs', {
        error: messageOf(error),
      });
    }
  }

  return result;
}

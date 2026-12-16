import { requireNonPersonalOrganization } from '@/lib/teams/personal-organization';
// ---------------------------------------------------------------------------
// Telemetry ingest service (CAN-401).
//
// One combined nested upsert (workspace -> worktrees -> {turns, plans, PRs})
// in a single transaction. Idempotent and amend-in-place at every level,
// keyed by the client-stable id within its parent scope. Sensitive `body`
// free-text is encrypted at rest here (after the stable externalId is known);
// the plaintext rollup tier stays queryable without decryption.
//
// Mirrors `plan-service.ts` for error/parse shape; uses manual parsing (no
// zod) and explicit enum maps (no `as` casting).
// ---------------------------------------------------------------------------

import {
  AGENT_TURN_SOURCES,
  type AgentTurnSource,
} from '@canopy/protocol/observability';
import { createHash, randomUUID } from 'node:crypto';
import {
  RUN_SHARE_ID_SUFFIX,
  ATTENTION_DETAIL_MAX_CHARS,
  MAX_TELEMETRY_BODY_BYTES,
  MAX_TELEMETRY_ATTENTION_PER_REQUEST,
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

// ===========================================================================
// Errors.
// ===========================================================================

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

/** Structured code for a source-organization consistency refusal (CAN-2948). */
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
    // Typed against the shared contract so the wire body cannot drift from what
    // the desktop outbox is documented to receive. The Prisma code and the
    // offending column stay in the log line above, never on the wire.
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
    // Forward the structured code when there is one. The desktop flush loop
    // branches on `code`, never on the prose message, so an org-lapse 403 that
    // arrived without it was classified as transient and re-queued every 60s
    // forever (CAN-2311).
    return Response.json(
      error.code === undefined
        ? { error: error.message }
        : { error: error.message, code: error.code },
      { status: error.status },
    );
  }
  // Anything else (including crypto failures) is returned as a generic 500 by
  // the route's rethrow path; the message is never leaked here.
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

// ===========================================================================
// Enum maps (protocol union -> Prisma enum). Explicit, no `as` casting.
// ===========================================================================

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

// ===========================================================================
// Parsing (manual, no zod).
// ===========================================================================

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

// ---------------------------------------------------------------------------
// Tolerant length clamping (Postel's law for rollup string fields).
//
// Over-length string fields are clamped to the storage bound rather than
// rejected with a 400, so a single oversized id/label can never poison a whole
// batch. Structural validations (enums, timestamps, required presence, byte
// caps, count caps) stay hard 400s. Bounds come from the shared protocol
// constants so the client and server can never drift.
// ---------------------------------------------------------------------------

/**
 * Tiny non-cryptographic FNV-1a 32-bit hash rendered as 8 lowercase hex chars.
 * Identical to the desktop client's `clampId` hash (`telemetry-mapping.ts`) so
 * a long id clamps to the same stored key whether the client or the server
 * performs the truncation.
 */
function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Plain truncate a free-text/display string to at most `maxLength` chars. */
function clampString(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

/**
 * Collision-safe clamp for correlation-key ids: short ids pass through; an
 * over-length id becomes `value.slice(0, maxLength - 9) + '~' + <8-hex hash>`
 * (exactly `maxLength` chars). Deterministic, so the same long id always clamps
 * to the same key on both client and server. The 32-bit FNV-1a suffix makes a
 * collision between two distinct long ids very low probability, not impossible
 * (hash collisions exist by definition) — it is a strong mitigation for the
 * `@@unique([worktreeId, clientTurnId])` / `clientPlanId` keys, not a guarantee.
 *
 * `maxLength` is expected to be >= 9 (callers pass 128). For a smaller bound the
 * `~` + 8-hex suffix cannot fit, so degrade to a plain truncation rather than
 * build a malformed/negative slice. Kept byte-identical to the client `clampId`
 * in `telemetry-mapping.ts` so the two sides never drift.
 */
function clampId(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength < 9) {
    return value.slice(0, maxLength);
  }
  return `${value.slice(0, maxLength - 9)}~${fnv1aHex(value)}`;
}

/**
 * Validate a required string field (type + optional non-emptiness) and clamp an
 * over-length value to `maxLength` instead of throwing.
 */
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

/** Like {@link reqClampedString} but for required, collision-safe id fields. */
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

/** Optional variant of {@link reqClampedString}. */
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

/** Optional variant of {@link reqClampedId}. */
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

/**
 * Organization-project provenance (CAN-2948). The organization id is only an
 * optional consistency check; the catalog supplies the authoritative owner.
 */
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
    // Correlation key for turn-level feedback (CAN-1521). `clientTurnId` is
    // clamp-rewritten client-side and cannot be reproduced here, so the
    // renderer's per-turn message id is threaded through instead.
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
  // Provenance only maps the upload to a notification space. A shape this
  // server cannot read (a newer desktop) keeps default delivery for the space
  // rather than rejecting the whole upload.
  if (provenance && !provenance.success)
    logger.warn('Ignoring unreadable notification space provenance', {
      issues: provenance.error.issues.length,
    });
  // The space may differ from the uploaded worktree: a plan or review chat
  // syncs under a placeholder workspace but belongs to the real worktree it
  // serves. Identity always includes the authenticated user, so a declaration
  // can only ever address the uploader's own preferences. A replica id that
  // must be clamped could map to the wrong space, so its provenance is
  // dropped (default delivery) rather than failing the upload.
  const replicaIdIsExact =
    workspaceIdIsExact &&
    typeof value.clientLocalId === 'string' &&
    value.clientLocalId.length <= MAX_TELEMETRY_CLIENT_ID_LENGTH;
  if (provenance?.success && !replicaIdIsExact)
    logger.warn('Ignoring notification space provenance for a clamped id');
  const notificationSpace =
    provenance?.success && replicaIdIsExact ? provenance.data : undefined;
  // The relay id only routes a push tap to the uploader's computer, so an
  // unreadable value is dropped rather than rejecting the upload.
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
  // Pairing comes from the shared contract, not a local copy: the enums and the
  // table that partitions them have to move together or a newly wired desktop
  // reason fails the entire ingest request instead of just its own entry.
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
  const shareScope = optEnum(body, 'shareScope', TELEMETRY_SHARE_SCOPES);
  // Only the explicit full-session run share (CAN-396) sets `fullSession`;
  // normal ambient sync never sets it, so in practice ambient stays at the
  // 1 MiB `MAX_TELEMETRY_BODY_BYTES` default. The relaxed 3 MiB cap is
  // additionally gated to `private` scope (the only scope
  // `ingestSessionForShare` ingests at), so it can never be unlocked on
  // team/org sync. NOTE: `private` is also the scope ordinary personal ambient
  // sync uses, so this gate is a guardrail for the normal client paths, not a
  // hard boundary against a modified client — a caller asserting
  // `fullSession: true` on a private payload still only writes its own
  // USER-owned data, bounded by `MAX_TELEMETRY_SHARE_BODY_BYTES` (3 MiB, lowered
  // so a single share turn still fits the client's 8 MiB ingest chunk target
  // after JSON escaping).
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
  const worktreeIds = new Set(
    (workspace.worktrees ?? []).map((worktree) => worktree.clientLocalId),
  );
  if (attention.some((entry) => !worktreeIds.has(entry.clientWorktreeId))) {
    throw new TelemetryParseError(
      'attention entry references a worktree outside the request',
    );
  }
  return {
    shareScope,
    teamId: shareScope === 'team' ? teamId : undefined,
    organizationId: shareScope === 'organization' ? organizationId : undefined,
    ...(fullSessionHonored ? { fullSession: true } : {}),
    ...(attention.length > 0 ? { attention } : {}),
    workspace,
  };
}

// ===========================================================================
// Owner-scope freeze.
// ===========================================================================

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

// ===========================================================================
// Encrypted-body write decision (shared by turns and plans).
// ===========================================================================

interface BodyWrite {
  encryptedBody?: string;
  keyVersion?: string;
  contentHash?: string | null;
}

interface ExistingBodyRow {
  encryptedBody: string | null;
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
  // Metadata-only amend: do not touch the stored body/keyVersion/contentHash.
  if (body === undefined) {
    return {};
  }
  const bodyContentHash = createHash('sha256').update(body).digest('hex');
  // No-op short-circuit: body unchanged. The client may send `contentHash` as a
  // cache hint, but write suppression uses the server-derived hash only.
  if (
    existing !== null &&
    existing.contentHash !== null &&
    existing.contentHash === bodyContentHash &&
    (existing.encryptedBody !== null ||
      (existing.bodyArchiveKey ?? null) !== null)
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

// ===========================================================================
// Per-entity upserts.
// ===========================================================================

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
    // Worktree identity is workspace-scoped (CAN-1482).
    // Only stamp `summaryUpdatedAt` when the incoming summary actually differs
    // from the stored one. A re-sync that re-sends an unchanged summary must
    // not bump the timestamp (which would resurface a stale worktree_updated
    // feed item).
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
        // An upload without a relay id (an older desktop, or one whose relay
        // has not started) keeps the stored id instead of clearing it.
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

  // First insert: stamp `summaryUpdatedAt` only when a summary is present so a
  // brand-new worktree with a summary surfaces a worktree_updated item.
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
  // An all-zero (or empty) count map resolves to no rows. Skip the
  // delete-then-recreate entirely so an amend that omits real counts neither
  // wipes existing rows nor incurs two no-op round-trips.
  if (rows.length === 0) {
    return;
  }
  await tx.transcriptTurnToolCount.deleteMany({ where: { transcriptTurnId } });
  await tx.transcriptTurnToolCount.createMany({ data: rows });
}

/**
 * Record the provider subscription account that drove an attributed turn so
 * org admins can see and price the finite set of accounts their team uses.
 * No-op for AI-Credits-routed turns (billed to UD credits, not a native
 * subscription) and turns with no attributed account. Advances the identity
 * metadata only when the turn is newer than the last one recorded, so
 * out-of-order deliveries don't rewind `lastSeenAt`/`planType`.
 *
 * Intentionally scoped to ORGANIZATION-shared turns: callers gate on
 * `ownerData.ownerOrganizationId !== null`. TEAM-shared turns still write the
 * denormalized `provider_account_*` columns onto `transcript_turns` (so the
 * team-scoped billed-cost rollup can estimate spend), but they do NOT surface a
 * row here, because that would expose team-private account identities on the
 * org-level Subscription Pricing settings page. The org pricing/override table
 * (fed by this row) and the team-stats billed-cost estimate are therefore
 * deliberately different scopes and can report different account sets.
 */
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
  // Atomic create-or-touch. Using upsert (native INSERT ... ON CONFLICT on the
  // organizationId_accountKey unique constraint) avoids the check-then-create
  // race where two concurrent first-ever deliveries both observe no row and the
  // second create violates @@unique([organizationId, accountKey]). Inside the
  // ingest tx that P2002 would poison the transaction and roll back the whole
  // turn delivery, not just this account row.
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
  // Advance the identity metadata only when this turn is newer than what is
  // recorded, so out-of-order deliveries don't rewind lastSeenAt/planType. The
  // lastSeenAt guard also makes the freshly-created row (lastSeenAt === startedAt)
  // a no-op here.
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
    // Debit reconciliation locks the durable decision before touching any
    // matching transcript turns. Take the same stable lock first so a first
    // telemetry insert cannot read unsettled routing evidence while the
    // reconciler observes no row and permanently loses its backfill target.
    await tx.$queryRaw`
      SELECT id
      FROM model_routing_decisions
      WHERE user_id = ${user.id}
        AND request_id = ${turn.clientUserMessageId}
      FOR UPDATE
    `;
  }
  await tx.$queryRaw`
    SELECT id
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
      encryptedBody: true,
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
    existing,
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
        // Sticky: a re-upload after the armed watcher fired must not make the
        // turn look finished while its continuation is still running.
        awaitingWake: existing.awaitingWake || metadata.awaitingWake,
        ...(turn.summary !== undefined ? { summary: turn.summary } : {}),
        ...bodyWrite,
        // CAN-2622: a body lives in exactly one place. When an amend writes a
        // fresh envelope onto a previously archived turn, the old pointer must
        // go with it — otherwise the row reads hot while GC still counts the
        // stale object as live, and `bodyPlaintextBytes`/`bodyArchivedAt`
        // describe a body that is no longer the row's. Nulling the pointer also
        // fires the delete-enqueue trigger, so the orphan is swept.
        ...(bodyWrite.encryptedBody !== undefined &&
        (existing.bodyArchiveKey ?? null) !== null
          ? {
              bodyArchiveKey: null,
              bodyArchivedAt: null,
              bodyPlaintextBytes: null,
            }
          : {}),
      },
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
    existing,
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

// ===========================================================================
// Authoritative pull-request enrichment (CAN-405).
//
// When the owning org has connected the GitHub App, fetch authoritative PR data
// from GitHub before the ingest transaction and override the client-supplied
// fields in place. Best-effort throughout: any failure falls back to client
// data and never fails or stalls ingest. USER-scoped records are never touched.
// ===========================================================================

/** Freshness throttle window for re-fetching authoritative PR data. */
const AUTHORITATIVE_PR_TTL_MS = 5 * 60 * 1000;

/**
 * Max concurrent GitHub PR fetches during enrichment. Bounds worst-case
 * wall-clock latency (this runs outside the ingest transaction) while staying
 * well under GitHub's installation-token rate limits.
 */
const AUTHORITATIVE_PR_FETCH_CONCURRENCY = 5;

/** Verified GitHub fields that override the client-supplied PR row in place. */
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
  // JSON-encode the tuple so the key is unambiguous (no separator can appear
  // inside an encoded element) and stays human-readable in logs/debugging.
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

    // Freshness pre-read (outside the ingest transaction): existing
    // authoritative timestamp/state plus the previously-verified fields per
    // (worktree, repoId, prNumber). The non-state fields are needed so the
    // TTL-skip path can preserve authoritative data instead of letting
    // client-supplied values clobber it.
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
      // Throttle: skip the refetch when recently verified AND the client still
      // reports the same state. Seed an override from the previously-verified
      // row so the upsert re-writes the authoritative fields in place rather
      // than overwriting them with (possibly null/stale) client values, while
      // leaving the existing `authoritativeFetchedAt` marker untouched.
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

    // Bounded-concurrency fetch: cap simultaneous GitHub round-trips so a large
    // PR set cannot serialize into a long wall-clock stall before ingest.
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
          // Best-effort: GitHub error/timeout keeps the client-supplied values.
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
    // Never let enrichment fail or stall ingest.
    return overrides;
  }
  return overrides;
}

/**
 * `upsertPullRequest` result: the wire ref plus the worktree the persisted row
 * actually lives on. A cross-worktree URL adoption (CAN-2755) keeps the row on
 * its original worktree, which post-commit consumers must be told about.
 */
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
  // `(worktreeId, repoId, prNumber)` is the storage key, not the PR identity
  // (CAN-2755). The row holding it is only "this PR" when its URL agrees; a
  // different URL means another PR (a fork twin) or a legacy mislabel occupies
  // the slot, and adopting it would rewrite that row's URL onto this PR.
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

  // When an org GitHub connection produced authoritative data, the verified
  // GitHub fields override the client-supplied ones in place (state / merge /
  // open instant / diff stats). `checkStatus`/`reviewStatus` stay client-sourced.
  // `authoritativeFetchedAt` is stamped only when overriding, so freshness-skip
  // re-syncs leave the existing marker untouched.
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

  // No same-URL row on this worktree. Look for the same PR under this creator
  // + owner scope on ANY worktree: the reconciliation sweep re-ingests merged
  // PRs under a synthetic worktree and a canonical repo id, while legacy rows
  // carry the worktree name as repo id. Adopt the existing row — keeping its
  // original worktree — and repair its identity fields. `ownerScopeKey` is a
  // STORED generated column mirrored by `pullRequestOwnerScopeKey`; the scope
  // is part of the lookup, so `assertOwnerScopeUnchanged` holds by construction.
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
    // Repair `repoId`/`prNumber` in place ONLY when the row's target storage
    // key is free (or its own). A survivor whose repair the migration guard
    // skipped can still be occupied by an unrelated row, and a storage-key
    // P2002 is deliberately not an identity race, so it would fail the whole
    // ingest for good. Left unrepaired, the row stays findable by URL.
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
    // The adopted row keeps its ORIGINAL worktree; report it so post-commit
    // consumers (feed publish, provenance) include that worktree.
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
    // The slot is held by a row with a different URL and no row exists for
    // this URL. This worktree's (repo, number) slot now reports a different
    // PR, so re-point the row — the behavior that predates the identity key.
    // The URL rewrite cannot collide with the identity index: the lookup
    // above just proved no row for this URL exists in this scope.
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

  // A concurrent ingest can still win the identity insert between the url
  // lookup above and this create. Postgres aborts the surrounding transaction
  // on the unique violation, so there is no in-transaction recovery:
  // `ingestTelemetry` retries the whole transaction once on
  // `isPullRequestIdentityConflict`.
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

  // Always-safe metadata that any (re)sync may refresh.
  //
  // `agentStepCount` is deliberately absent-preserving rather than
  // `?? null`: the client only counts agent steps that actually started, so it
  // omits the field on `RUNNING` payloads. Coercing that absence to `null`
  // would let a replayed RUNNING payload erase a terminal record's real count.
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
  // Status/completion fields move a record forward to a terminal state but must
  // never roll one backward (see the downgrade guard below).
  const statusFields = {
    status: PIPELINE_RUN_STATUS_MAP[run.status],
    completedAt: run.completedAt ? new Date(run.completedAt) : null,
    runDurationMs: run.runDurationMs ?? null,
  };
  const mutable = { ...metadata, ...statusFields };

  if (existing) {
    // A replayed `RUNNING` payload (e.g. resent from the desktop queue after a
    // crash, before the terminal event was recorded) must not overwrite a
    // terminal record back to `RUNNING`. Refresh metadata only in that case.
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

/**
 * Idempotently append summary-history snapshots for a worktree. Keyed by
 * `(worktreeId, clientSnapshotId)` with `skipDuplicates`, so re-syncs and
 * debounce coalescing never duplicate a snapshot. No owner columns are stored:
 * ACL for the history endpoint is enforced at the parent worktree. Returns the
 * `(clientSnapshotId → externalId)` refs for every snapshot seen this request
 * (both freshly inserted and already present).
 */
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
  // createMany does not return rows; look up external ids for every snapshot id
  // in this request so the client can record the mapping.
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

// ===========================================================================
// Public entry point.
// ===========================================================================

/**
 * Re-exported so route handlers, tests, and the desktop error branch reference
 * one constant instead of a duplicated string literal.
 */
export { TELEMETRY_SCOPE_PROHIBITED_CODE } from '@canopy/protocol/telemetry';

/**
 * How long a user's org prohibition set is memoized in-process. Ingest is the
 * hottest authenticated endpoint here, so the policy lookup must not become a
 * per-request query. A stale ALLOW for a few seconds is acceptable: the client
 * filters too, and this is the narrow window between an admin's change and the
 * client's next enforced-settings re-probe.
 */
const PROHIBITED_SCOPES_TTL_MS = 30_000;

/** Hard cap on memo entries, so a busy instance cannot grow it without bound. */
const PROHIBITED_SCOPES_CACHE_MAX = 5_000;

/**
 * How many entries one cap-hit eviction drops. Evicting a batch rather than a
 * single entry keeps a saturated instance from re-hitting the cap on every
 * subsequent ingest; evicting rather than `clear()`ing keeps it from dumping
 * every warm user at once and stampeding the policy query.
 */
const PROHIBITED_SCOPES_EVICT_BATCH = 100;

interface ProhibitedScopesCacheEntry {
  expiresAt: number;
  scopes: ProhibitedTelemetryScopes;
}

const prohibitedScopesCache = new Map<number, ProhibitedScopesCacheEntry>();

/** Test seam: drop every memoized prohibition set. */
export function clearProhibitedTelemetryScopesCache(): void {
  prohibitedScopesCache.clear();
}

/**
 * Drop the memoized prohibition set for specific users.
 *
 * Called by the org config write path (`updateOrganizationConfig`) so an admin's
 * policy change takes effect on the next ingest instead of waiting out
 * {@link PROHIBITED_SCOPES_TTL_MS}. The memo's stale-ALLOW window is acceptable
 * for propagation delay; it is not acceptable as the ONLY thing standing between
 * a just-saved prohibition and an upload.
 */
export function invalidateProhibitedTelemetryScopesForOrganization(
  organizationId: number,
): void {
  prohibitedScopesCache.delete(organizationId);
}

/** Drop the oldest-written entries once the memo hits its cap. */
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
  // A `Map` iterates in insertion order and re-`set`ting an existing key does
  // NOT move it, so the delete-then-set keeps eviction order meaningful
  // (oldest write first) rather than pinning whoever happened to arrive first.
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

/**
 * Constrain the parameter to the closed scope union rather than a bare
 * `string`. The consumer side (`TelemetryScopeProhibitedErrorBody.scope`) is
 * already narrowed; narrowing the producer is the half that actually keeps an
 * invalid or newly-added scope key from reaching the wire, because a new scope
 * added to `TelemetryEnforcedScopeMap` now fails to compile here until it is
 * handled explicitly.
 */
function rejectProhibitedScope(scope: TelemetryProhibitedScopeKey): never {
  const message = `Your organization prohibits sharing ${scope}`;
  throw new TelemetryServiceError(403, message, {
    error: message,
    code: TELEMETRY_SCOPE_PROHIBITED_CODE,
    scope,
  });
}

/**
 * Server-side half of the two-way data-sharing enforcement: reject an ingest
 * carrying a scope one of the uploader's orgs PROHIBITS.
 *
 * Applies at EVERY share scope, `private` included — a prohibition means the
 * data never leaves the member's machine, not merely that the org does not
 * receive it. That is also what covers the run-share upload, which writes
 * USER-owned rows through this same endpoint.
 */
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
  // The workspace/worktree/turn envelope IS metadata, so nothing in a request
  // can survive a metadata prohibition.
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
        // `TelemetryTurnPayload.summary` is the per-turn plaintext search
        // abstract. The shipping client never populates it, but this gate exists
        // precisely so enforcement does not depend on client behavior.
        (worktree.turns ?? []).some(
          (turn) => typeof turn.summary === 'string' && turn.summary.length > 0,
        ))
    ) {
      rejectProhibitedScope('summaries');
    }
  }
  if (
    prohibited.transcripts &&
    (request.attention ?? []).some(
      (attention) =>
        typeof attention.detail === 'string' && attention.detail.length > 0,
    )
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

/**
 * Whether an upload carries activity rather than only its worktree envelope:
 * turns, plans, pull requests, pipeline runs, AI recaps, or attention.
 */
function carriesWorktreeActivity(request: TelemetryIngestRequest): boolean {
  if ((request.attention ?? []).length > 0) return true;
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

/**
 * Personal work counts only as Personal (CAN-3515). An upload with no tracked
 * source is Personal work: an organization or team may hold its worktree
 * envelope, which a shared container uses as its anchor, but never its
 * activity. The refusal reuses the tracked-source code, which shipped desktops
 * already treat as terminal for that target, so older builds stop retrying.
 */
function assertPersonalWorkEnvelopeOnly(request: TelemetryIngestRequest): void {
  if (!carriesWorktreeActivity(request)) return;
  const message = 'Personal activity can only be uploaded to private scope';
  throw new TelemetryServiceError(403, message, {
    error: message,
    code: TELEMETRY_TRACKED_SOURCE_ORGANIZATION_TARGET_CODE,
  });
}

/**
 * Activity counts only for the scope that owns the work (CAN-3296, CAN-3515).
 * Tracked-source telemetry may reach private or owner-organization targets; a
 * stored binding enforces provenance even when omitted. Work with no tracked
 * source is Personal, so an organization or team target may receive only its
 * envelope. Returns whether the workspace is tracked.
 *
 * The server cannot tell a Personal member's own private upload of org-owned
 * work (their "Just me" preference) from a misfiled one, so private uploads are
 * not refused here; desktop owner resolution is the authority for that.
 */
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
  // Unbound Personal and legacy payloads make no organization-project claim.
  // A stored binding supplies the source even when provenance is omitted.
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
    // An empty update preserves the winner of concurrent first-bind requests.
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
    // Match deleteSharedRun's hard delete; dependent rows cascade and feed
    // cards disappear on the next query. It performs no realtime retraction.
    await tx.sharedRun.deleteMany({
      where: { ownerType: { not: 'USER' }, worktree: { workspaceId } },
    });
  }
  return true;
}

/** Ingest transaction attempts, counting the first. */
const INGEST_MAX_ATTEMPTS = 3;

/** 50–100 ms after the first abort, 100–150 ms after the second. */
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

  // Authoritative PR enrichment runs strictly outside the transaction: it may
  // call GitHub over the network, and a slow/failed call must never hold the
  // ingest transaction open. Failures fall back to client-supplied data.
  const prOverrides = await enrichPullRequestsFromGitHub(
    user,
    request.workspace.clientLocalId,
    request.workspace.worktrees ?? [],
    ownerData,
  );

  // Internal ids of every worktree upserted in this ingest, collected so the
  // post-commit realtime publish can re-derive their feed items. Populated
  // inside the transaction but only read after it commits.
  // The whole ingest runs in one interactive transaction. A concurrent ingest
  // can win a `worktree_pull_requests` unique between `upsertPullRequest`'s
  // lookups and its write (CAN-2755): the identity index on create, or the
  // storage key between the holder probe and the identity repair. Postgres
  // then aborts THIS transaction, so the only recovery is to run it again
  // from a fresh boundary, where the lookups observe the winner. One retry:
  // the second attempt cannot lose the same race to a row that now exists,
  // and any other failure surfaces unchanged.
  //
  // A deadlock or serialization abort is replayed too, up to
  // INGEST_MAX_ATTEMPTS in all with a short jittered wait. The Statistics
  // rollup triggers (docs/telemetry-rollups.md) make concurrent ingests by one
  // author share rollup rows, and each turn is its own statement, so two
  // ingests can lock them in opposite orders. Postgres aborts one and rolls it
  // back whole, so it replays like the conflict retry above.
  const runIngestTransaction = async (): Promise<{
    result: TelemetryIngestResponse;
    touchedWorktreeIds: number[];
    memoryEpisodeCandidates: MemoryEpisodeCandidate[];
    productActivityCandidates: ProductActivityEventRow[];
    hasTrackedBinding: boolean;
    attentionTransitions: AttentionTransition[];
  }> => {
    const touchedWorktreeIds: number[] = [];
    const memoryEpisodeCandidates: MemoryEpisodeCandidate[] = [];
    const productActivityCandidates: ProductActivityEventRow[] = [];
    let hasTrackedBinding = false;
    const attentionTransitions: AttentionTransition[] = [];

    const result = await prisma.$transaction(
      async (tx) => {
        const workspace = await upsertWorkspace(
          tx,
          request.workspace,
          user,
          ownerData,
        );

        // The workspace write holds its row lock through this transaction,
        // serializing first binds with amendments that omit source fields.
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

        // Presence of Personal work never counts for an organization or team
        // (CAN-3515); its envelope is stored without it.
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
            // A URL match may live on another worktree (CAN-2755); the post-commit
            // feed publish and provenance writer filter by these ids, so include
            // the worktree the row actually sits on.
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
  } = ingest;

  // Attention is the urgent part of this ingest. Its state has committed, but
  // the desktop keeps the request queued until it receives a successful
  // response. Propagate transient delivery failures so the same idempotent
  // ingest retries rows whose notifiedAt is still null.
  await notifyAttentionTransitions(attentionTransitions);

  // Post-commit, best-effort realtime publish: re-derive and emit `feed.item`
  // events for the touched worktrees so team/org feed clients update live.
  // Runs only after the transaction commits (rollbacks emit nothing) and never
  // throws — `publishFeedItemsForWorktrees` swallows its own errors and skips
  // USER-private scope, so it can never affect the ingest result.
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

  // D25: tracked activity cannot enter organization-wide memory or content-bearing
  // PR provenance until both source authorization and object audiences are enforced.
  if (hasTrackedBinding === false) {
    // Post-commit, best-effort on-PR provenance write (CAN-383). Observes the
    // committed authoritative PR state, annotates each org-connected PR with a
    // single idempotent provenance comment, and can never throw into ingest
    // (`writePrProvenance` swallows its own errors and no-ops without a
    // connection). The ingest `result` is returned unchanged regardless.
    await writePrProvenance({
      user,
      ownerData,
      worktreeIds: touchedWorktreeIds,
    });

    // Post-commit and best-effort by design: queue *failures* are isolated —
    // errors are swallowed below so they can never affect telemetry durability or
    // the ingest result. It runs one atomic upsert per distinct eligible episode
    // and is awaited, so it adds bounded bookkeeping latency to the response but
    // cannot corrupt or block it.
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

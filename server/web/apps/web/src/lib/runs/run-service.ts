import { createHash, randomUUID } from 'node:crypto';
import {
  MAX_SHARED_RUN_CLIENT_ID_LENGTH,
  MAX_SHARED_RUN_DIFF_BYTES,
  MAX_SHARED_RUN_SUMMARY_BYTES,
  MAX_SHARED_RUN_TITLE_LENGTH,
  RUN_SHARE_SCOPES,
  type RunShareScope,
  type SharedRunAuthor,
  type SharedRunCreateRequest,
  type SharedRunDetail,
  type SharedRunPlan,
  type SharedRunRef,
  type SharedRunRollup,
  type SharedRunSummary,
  type SharedRunTranscriptTurn,
  type SharedRunUnshareResult,
} from '@canopy/protocol/runs';
import {
  TELEMETRY_TRACKED_SOURCE_ACCESS_DENIED_CODE,
  TELEMETRY_TRACKED_SOURCE_ORGANIZATION_TARGET_CODE,
} from '@canopy/protocol/telemetry';
import { resolveTrackedWorkspaceAccess } from '@/lib/tracked-workspaces/tracked-workspace-authorizer';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import {
  hasAdminResourceAccess,
  type CurrentCanopyApiUser,
  type ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import {
  canMutateSharedResource,
  canReadSharedResource,
  existingSharedResourceOwnerOrg,
  resolveSharedResourceOwnerForCreate,
  type SharedResourceOwnerData,
} from '@/lib/shared-resources/shared-resource-auth';
import {
  feedScopeFromOwner,
  publishFeedItemForSharedRun,
  revokeFeedItemsForSharedRun,
} from '@/lib/feed/feed-publish';
import {
  buildTelemetryAad,
  decryptTelemetryBody,
  encryptSecret,
  type TelemetryEnv,
} from '@/lib/telemetry/secret-encryption';
import { projectTranscriptTurns } from '@/lib/telemetry/transcript-projection';
import { loggerFor } from '@/lib/logger';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
} from '@/lib/pagination/keyset-cursor';
import { clampPageLimit } from '@/lib/pagination/page-limit';
import {
  requireMembership,
  resolveOrgMember,
  TeamServiceError,
} from '@/lib/teams/team-service';
import { Prisma } from '../../../generated/client';
import type { TelemetryOwnerType } from '../../../generated/client';
import {
  SHARED_RUN_COMMENT_INCLUDE,
  toSharedRunCommentThreads,
} from './run-api';
import {
  RunParseError,
  RunServiceError,
  serializeRunError as serializeBaseRunError,
} from './run-errors';

class TrackedSourceShareError extends RunServiceError {
  readonly body: { error: string; code: string };

  constructor(
    status: number,
    message: string,
    code: string = TELEMETRY_TRACKED_SOURCE_ORGANIZATION_TARGET_CODE,
  ) {
    super(status, message);
    this.body = { error: message, code };
  }
}

export function serializeRunError(error: unknown): Response | null {
  if (error instanceof TrackedSourceShareError) {
    return Response.json(error.body, { status: error.status });
  }
  return serializeBaseRunError(error);
}

const logger = loggerFor('run-service');

// ===========================================================================
// Request parsing / validation.
// ===========================================================================

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonBody(bodyText: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new RunParseError('Request body is not valid JSON');
  }
  if (!isRecord(parsed)) {
    throw new RunParseError('Request body must be a JSON object');
  }
  return parsed;
}

function parseString(
  body: Record<string, unknown>,
  field: string,
  options: { maxLength?: number; allowEmpty?: boolean } = {},
): string {
  const value = body[field];
  if (typeof value !== 'string') {
    throw new RunParseError(`${field} must be a string`);
  }
  if (!options.allowEmpty && value.trim().length === 0) {
    throw new RunParseError(`${field} must not be empty`);
  }
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    throw new RunParseError(
      `${field} must be ${options.maxLength} characters or fewer`,
    );
  }
  return value;
}

function parseOptionalString(
  body: Record<string, unknown>,
  field: string,
  maxLength: number,
): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new RunParseError(`${field} must be a string`);
  }
  if (value.length > maxLength) {
    throw new RunParseError(
      `${field} must be ${maxLength} characters or fewer`,
    );
  }
  return value;
}

function parseOptionalUuid(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string' || !isUuid(value)) {
    throw new RunParseError(`${field} must be a valid UUID`);
  }
  return value;
}

function parseOptionalBoolean(
  value: unknown,
  field: string,
): boolean | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new RunParseError(`${field} must be a boolean`);
  }
  return value;
}

function isRunShareScope(value: unknown): value is RunShareScope {
  return typeof value === 'string' && RUN_SHARE_SCOPES.some((s) => s === value);
}

function parseShareScope(value: unknown): RunShareScope {
  if (value === undefined) {
    return 'organization';
  }
  if (isRunShareScope(value)) {
    return value;
  }
  throw new RunParseError(
    'shareScope must be one of: private, team, organization',
  );
}

function parseNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RunParseError(`${field} must be a non-negative number`);
  }
  return value;
}

function parseOptionalNumber(
  value: unknown,
  field: string,
): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return parseNumber(value, field);
}

function parseRollup(value: unknown): SharedRunRollup {
  if (!isRecord(value)) {
    throw new RunParseError('rollup must be an object');
  }
  return {
    inputTokens: parseNumber(value.inputTokens, 'rollup.inputTokens'),
    outputTokens: parseNumber(value.outputTokens, 'rollup.outputTokens'),
    cacheReadInputTokens: parseNumber(
      value.cacheReadInputTokens,
      'rollup.cacheReadInputTokens',
    ),
    cacheCreationInputTokens: parseNumber(
      value.cacheCreationInputTokens,
      'rollup.cacheCreationInputTokens',
    ),
    totalCostUsd: parseNumber(value.totalCostUsd, 'rollup.totalCostUsd'),
    toolUseCount: parseNumber(value.toolUseCount, 'rollup.toolUseCount'),
    turnCount: parseNumber(value.turnCount, 'rollup.turnCount'),
    durationMs: parseOptionalNumber(value.durationMs, 'rollup.durationMs'),
    provider: parseString({ provider: value.provider }, 'provider', {
      maxLength: 64,
    }),
    model: parseOptionalString({ model: value.model }, 'model', 256),
    status: parseString({ status: value.status }, 'status', { maxLength: 32 }),
  };
}

interface ParsedCreateRunPayload {
  clientLocalRunId: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  clientChatId: string;
  shareScope: RunShareScope;
  teamId?: string;
  organizationId?: string;
  preserveExistingOwner: boolean;
  title: string;
  summary: string;
  rollup: SharedRunRollup;
  diff: string;
  turnRangeStartClientTurnId?: string;
  turnRangeEndClientTurnId?: string;
}

function parseCreateRequestBody(bodyText: string): ParsedCreateRunPayload {
  const body = parseJsonBody(bodyText);
  const diff = parseString(body, 'diff', { allowEmpty: true });
  if (Buffer.byteLength(diff, 'utf8') > MAX_SHARED_RUN_DIFF_BYTES) {
    throw new RunParseError('diff payload is too large');
  }
  const summary = parseString(body, 'summary', { allowEmpty: true });
  if (Buffer.byteLength(summary, 'utf8') > MAX_SHARED_RUN_SUMMARY_BYTES) {
    throw new RunParseError('summary payload is too large');
  }
  const shareScope = parseShareScope(body.shareScope);
  const teamId = parseOptionalUuid(body.teamId, 'teamId');
  const organizationId = parseOptionalUuid(
    body.organizationId,
    'organizationId',
  );
  return {
    clientLocalRunId: parseString(body, 'clientLocalRunId', {
      maxLength: MAX_SHARED_RUN_CLIENT_ID_LENGTH,
    }),
    workspaceLocalId: parseString(body, 'workspaceLocalId', {
      maxLength: MAX_SHARED_RUN_CLIENT_ID_LENGTH,
    }),
    worktreeLocalId: parseString(body, 'worktreeLocalId', {
      maxLength: MAX_SHARED_RUN_CLIENT_ID_LENGTH,
    }),
    clientChatId: parseString(body, 'clientChatId', {
      maxLength: MAX_SHARED_RUN_CLIENT_ID_LENGTH,
    }),
    shareScope,
    teamId: shareScope === 'team' ? teamId : undefined,
    organizationId: shareScope === 'organization' ? organizationId : undefined,
    preserveExistingOwner:
      parseOptionalBoolean(
        body.preserveExistingOwner,
        'preserveExistingOwner',
      ) ?? false,
    title: parseString(body, 'title', {
      maxLength: MAX_SHARED_RUN_TITLE_LENGTH,
    }),
    summary,
    rollup: parseRollup(body.rollup),
    diff,
    turnRangeStartClientTurnId: parseOptionalString(
      body,
      'turnRangeStartClientTurnId',
      MAX_SHARED_RUN_CLIENT_ID_LENGTH,
    ),
    turnRangeEndClientTurnId: parseOptionalString(
      body,
      'turnRangeEndClientTurnId',
      MAX_SHARED_RUN_CLIENT_ID_LENGTH,
    ),
  } satisfies SharedRunCreateRequest;
}

// ===========================================================================
// Encryption helpers (mirror telemetry `computeBodyWrite`).
// ===========================================================================

function aadFor(externalId: string, owner: SharedResourceOwnerData): string {
  return buildTelemetryAad({
    externalId,
    ownerType: owner.ownerType,
    ownerUserId: owner.ownerUserId,
    ownerOrganizationTeamId: owner.ownerOrganizationTeamId,
    ownerOrganizationId: owner.ownerOrganizationId,
  });
}

interface DiffWrite {
  encryptedDiff: string;
  keyVersion: string;
  contentHash: string;
}

function encryptDiff(
  diff: string,
  externalId: string,
  owner: SharedResourceOwnerData,
  env: TelemetryEnv,
): DiffWrite {
  const contentHash = createHash('sha256').update(diff).digest('hex');
  const { envelope, keyVersion } = encryptSecret(
    diff,
    aadFor(externalId, owner),
    env,
  );
  return { encryptedDiff: envelope, keyVersion, contentHash };
}

// ===========================================================================
// Serialization.
// ===========================================================================

interface SharedRunRefRow {
  externalId: string;
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION';
  title: string;
  createdAt: Date;
  updatedAt: Date;
}

function shareScopeFromOwnerType(
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION',
): RunShareScope {
  if (ownerType === 'TEAM') return 'team';
  return ownerType === 'ORGANIZATION' ? 'organization' : 'private';
}

function toSharedRunRef(row: SharedRunRefRow): SharedRunRef {
  return {
    externalId: row.externalId,
    shareScope: shareScopeFromOwnerType(row.ownerType),
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// ===========================================================================
// Create.
// ===========================================================================

// Shared select for the idempotency lookup — carries exactly the owner/id
// fields `refreshExistingSharedRun` needs to authorize and refresh a re-share.
const EXISTING_SHARED_RUN_SELECT = {
  id: true,
  externalId: true,
  ownerType: true,
  ownerUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
  title: true,
  createdAt: true,
  updatedAt: true,
  createdByUserId: true,
  // Extra fields beyond the owner ids: the preserve-owner refresh path below
  // fails closed when a team- or org-owned run's backing org row is missing.
  worktree: {
    select: {
      workspaceId: true,
    },
  },
  ownerOrganization: { select: { externalId: true } },
  ownerOrganizationTeam: {
    // `organizationId` also keeps this row assignable to the shared
    // `SharedResourceOwnerRecord` shape the authz helpers below take.
    select: {
      organizationId: true,
      organization: { select: { externalId: true } },
    },
  },
} satisfies Prisma.SharedRunSelect;

type ExistingSharedRun = Prisma.SharedRunGetPayload<{
  select: typeof EXISTING_SHARED_RUN_SELECT;
}>;

/** Structural P2002 detection (matches the repo's other race-recovery paths). */
function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

function isOptimisticConcurrencyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2025'
  );
}

const MAX_SHARED_RUN_REFRESH_ATTEMPTS = 3;

async function assertTrackedSourceShareOwner(
  trackedBinding: { trackedWorkspace: { externalId: string } } | null,
  owner: SharedResourceOwnerData,
  user: CurrentCanopyApiUser,
  tx: Prisma.TransactionClient,
): Promise<void> {
  if (trackedBinding) {
    const access = await resolveTrackedWorkspaceAccess(
      user,
      trackedBinding.trackedWorkspace.externalId,
      'USE',
      tx,
    );
    if (
      !access.ok ||
      access.workspace.ownerType !== 'ORGANIZATION' ||
      access.workspace.state !== 'ACTIVE' ||
      !access.capabilities.use
    ) {
      throw new TrackedSourceShareError(
        403,
        'Access to the tracked source project is denied',
        TELEMETRY_TRACKED_SOURCE_ACCESS_DENIED_CODE,
      );
    }
  }
  if (trackedBinding && owner.ownerType !== 'USER') {
    const message =
      'Organization project activity can only be uploaded to private scope';
    throw new TrackedSourceShareError(403, message);
  }
}

/**
 * Idempotent re-share of an existing run for the same `clientLocalRunId`.
 * Content and the selected team/organization owner are refreshed in place so
 * choosing a different audience in the share picker cannot leave the Cloud
 * grant and local "Shared to …" indicator disagreeing.

 */
async function refreshExistingSharedRun(
  user: CurrentCanopyApiUser,
  existing: ExistingSharedRun,
  request: SharedRunCreateRequest,
  env: TelemetryEnv,
): Promise<SharedRunRef> {
  if (!canMutateSharedResource(user, existing)) {
    throw new RunServiceError(404, 'Run not found');
  }
  const requestedOwner = request.preserveExistingOwner
    ? null
    : await resolveSharedResourceOwnerForCreate(user, {
        shareScope: request.shareScope,
        teamId: request.teamId,
        organizationId: request.organizationId,
      });
  let current = existing;

  for (
    let attempt = 0;
    attempt < MAX_SHARED_RUN_REFRESH_ATTEMPTS;
    attempt += 1
  ) {
    if (!canMutateSharedResource(user, current)) {
      throw new RunServiceError(404, 'Run not found');
    }

    // A `preserveExistingOwner` refresh reuses the owner it reloads on each
    // attempt. A team- or org-owned run whose backing org row is missing is
    // corrupt and fails closed with the uniform 404.
    if (
      requestedOwner === null &&
      existingSharedResourceOwnerOrg(current).kind === 'unresolvable'
    ) {
      throw new RunServiceError(404, 'Run not found');
    }

    const existingOwner: SharedResourceOwnerData = {
      ownerType: current.ownerType,
      ownerUserId: current.ownerUserId,
      ownerOrganizationTeamId: current.ownerOrganizationTeamId,
      ownerOrganizationId: current.ownerOrganizationId,
    };
    const ownerData = requestedOwner ?? existingOwner;
    const ownerChanged =
      ownerData.ownerType !== existingOwner.ownerType ||
      ownerData.ownerUserId !== existingOwner.ownerUserId ||
      ownerData.ownerOrganizationTeamId !==
        existingOwner.ownerOrganizationTeamId ||
      ownerData.ownerOrganizationId !== existingOwner.ownerOrganizationId;

    try {
      const updated = await prisma.$transaction(
        async (tx): Promise<SharedRunRefRow & { id: number }> => {
          const workspaceId = current.worktree.workspaceId;
          await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
          const binding = await tx.telemetryWorkspaceTrackedBinding.findUnique({
            where: { workspaceId },
            select: { trackedWorkspace: { select: { externalId: true } } },
          });
          await assertTrackedSourceShareOwner(binding, ownerData, user, tx);
          const diffWrite = encryptDiff(
            request.diff,
            current.externalId,
            ownerData,
            env,
          );
          return tx.sharedRun.update({
            // `updatedAt` is the optimistic revision. A concurrent content refresh
            // or audience change wins exactly once; the loser reloads the current
            // owner before re-encrypting and retrying.
            where: { id: current.id, updatedAt: current.updatedAt },
            data: {
              ...ownerData,
              title: request.title,
              summary: request.summary,
              ...rollupWriteData(request.rollup),
              ...diffWrite,
              turnRangeStartClientTurnId:
                request.turnRangeStartClientTurnId ?? null,
              turnRangeEndClientTurnId:
                request.turnRangeEndClientTurnId ?? null,
            },
            select: {
              id: true,
              externalId: true,
              ownerType: true,
              title: true,
              createdAt: true,
              updatedAt: true,
            },
          });
        },
      );
      if (ownerChanged) {
        await revokeFeedItemsForSharedRun(
          feedScopeFromOwner(existingOwner),
          updated.externalId,
        );
        await publishFeedItemForSharedRun(
          feedScopeFromOwner(ownerData),
          updated.id,
          { revision: updated.updatedAt },
        );
      }
      return toSharedRunRef(updated);
    } catch (error) {
      if (!isOptimisticConcurrencyError(error)) {
        throw error;
      }
      const latest = await prisma.sharedRun.findUnique({
        where: { id: current.id },
        select: EXISTING_SHARED_RUN_SELECT,
      });
      if (!latest) {
        throw new RunServiceError(404, 'Run not found');
      }
      current = latest;
    }
  }

  throw new RunServiceError(
    409,
    'Run changed while it was being refreshed; please retry',
  );
}

export async function createSharedRun(
  user: CurrentCanopyApiUser,
  bodyText: string,
  env: TelemetryEnv = process.env,
): Promise<SharedRunRef> {
  const request = parseCreateRequestBody(bodyText);

  const existing = await prisma.sharedRun.findUnique({
    where: {
      createdByUserId_clientLocalRunId: {
        createdByUserId: user.id,
        clientLocalRunId: request.clientLocalRunId,
      },
    },
    select: EXISTING_SHARED_RUN_SELECT,
  });

  if (existing) {
    return refreshExistingSharedRun(user, existing, request, env);
  }

  // A background refresh is allowed to update an existing grant only. If the
  // user unshared it while a debounced refresh was in flight, do not recreate
  // the grant from stale local metadata.
  if (request.preserveExistingOwner) {
    throw new RunServiceError(404, 'Run not found');
  }

  const ownerData = await resolveSharedResourceOwnerForCreate(user, {
    shareScope: request.shareScope,
    teamId: request.teamId,
    organizationId: request.organizationId,
  });

  const worktree = await prisma.worktree.findFirst({
    where: {
      createdByUserId: user.id,
      clientLocalId: request.worktreeLocalId,
      workspace: { clientLocalId: request.workspaceLocalId },
    },
    select: {
      id: true,
      workspaceId: true,
    },
  });
  if (!worktree) {
    throw new RunServiceError(
      404,
      'Session worktree not found; sync the session before sharing',
    );
  }

  // Generate the externalId up front so the diff AAD can be bound to it before
  // the row exists (mirrors the frozen-AAD contract used for turn/plan bodies).
  const externalId = randomUUID();

  let run: {
    id: number;
    externalId: string;
    ownerType: TelemetryOwnerType;
    title: string;
    createdAt: Date;
    updatedAt: Date;
  };
  try {
    run = await prisma.$transaction(async (tx): Promise<typeof run> => {
      const workspaceId = worktree.workspaceId;
      await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
      const binding = await tx.telemetryWorkspaceTrackedBinding.findUnique({
        where: { workspaceId },
        select: { trackedWorkspace: { select: { externalId: true } } },
      });
      await assertTrackedSourceShareOwner(binding, ownerData, user, tx);
      const diffWrite = encryptDiff(request.diff, externalId, ownerData, env);
      return tx.sharedRun.create({
        data: {
          externalId,
          clientLocalRunId: request.clientLocalRunId,
          workspaceLocalId: request.workspaceLocalId,
          worktreeLocalId: request.worktreeLocalId,
          clientChatId: request.clientChatId,
          title: request.title,
          summary: request.summary,
          ...rollupWriteData(request.rollup),
          ...diffWrite,
          turnRangeStartClientTurnId:
            request.turnRangeStartClientTurnId ?? null,
          turnRangeEndClientTurnId: request.turnRangeEndClientTurnId ?? null,
          worktreeId: worktree.id,
          createdByUserId: user.id,
          ...ownerData,
        },
        select: {
          id: true,
          externalId: true,
          ownerType: true,
          title: true,
          createdAt: true,
          updatedAt: true,
        },
      });
    });
  } catch (error) {
    // Concurrent create for the same `(createdByUserId, clientLocalRunId)`: the
    // loser of the unique-constraint race resolves to the winner and refreshes
    // its content, keeping the endpoint idempotent instead of returning a 500.
    if (isUniqueConstraintError(error)) {
      const winner = await prisma.sharedRun.findUnique({
        where: {
          createdByUserId_clientLocalRunId: {
            createdByUserId: user.id,
            clientLocalRunId: request.clientLocalRunId,
          },
        },
        select: EXISTING_SHARED_RUN_SELECT,
      });
      if (winner) {
        return refreshExistingSharedRun(user, winner, request, env);
      }
    }
    throw error;
  }

  // Post-commit, best-effort: a brand-new shared run emits `run_shared` to the
  // org feed. No-op for USER-private scope; never throws.
  await publishFeedItemForSharedRun(feedScopeFromOwner(ownerData), run.id);

  return toSharedRunRef(run);
}

// ===========================================================================
// Unshare (delete).
// ===========================================================================

/**
 * Unshare a run by the desktop's authoritative `clientLocalRunId` (CAN-395).
 * Resolves the row via the same `(createdByUserId, clientLocalRunId)` unique
 * used by create/re-share, so the client never depends on a locally-stored
 * `externalId` that may be stale. The row is resolved by the
 * `(createdByUserId, clientLocalRunId)` unique — scoped to the caller's own
 * grants — so only the creator can unshare; a uniform 404 covers both a missing
 * row and any `canMutateSharedResource` miss so run existence is never leaked.
 * The desktop client treats that 404 as an idempotent "already unshared"
 * success so local state can converge.
 */
export async function deleteSharedRun(
  user: CurrentCanopyApiUser,
  clientLocalRunId: string,
): Promise<SharedRunUnshareResult> {
  const existing = await prisma.sharedRun.findUnique({
    where: {
      createdByUserId_clientLocalRunId: {
        createdByUserId: user.id,
        clientLocalRunId,
      },
    },
    select: {
      id: true,
      ownerType: true,
      ownerUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
      createdByUserId: true,
    },
  });
  if (!existing || !canMutateSharedResource(user, existing)) {
    throw new RunServiceError(404, 'Run not found');
  }

  // Hard delete: `SharedRun` has no soft-delete column, and removing the row
  // frees the `(createdByUserId, clientLocalRunId)` idempotency key so a later
  // re-share mints a fresh grant. The durable `run_shared` feed card is derived
  // from the live row (see `feed-query.ts`), so it drops on the next feed query
  // automatically. Realtime retraction (a tombstone event) is intentionally not
  // implemented for CAN-395 — live subscribers keep seeing the card until they
  // re-query. Add retraction only if product requires it (deferred).
  await prisma.sharedRun.delete({ where: { id: existing.id } });
  return { unshared: true };
}

function rollupWriteData(rollup: SharedRunRollup): {
  inputTokens: bigint;
  outputTokens: bigint;
  cacheReadInputTokens: bigint;
  cacheCreationInputTokens: bigint;
  totalCostUsd: Prisma.Decimal;
  toolUseCount: number;
  turnCount: number;
  durationMs: number | null;
  provider: string;
  model: string | null;
  status: string;
} {
  return {
    inputTokens: BigInt(Math.round(rollup.inputTokens)),
    outputTokens: BigInt(Math.round(rollup.outputTokens)),
    cacheReadInputTokens: BigInt(Math.round(rollup.cacheReadInputTokens)),
    cacheCreationInputTokens: BigInt(
      Math.round(rollup.cacheCreationInputTokens),
    ),
    totalCostUsd: new Prisma.Decimal(rollup.totalCostUsd),
    toolUseCount: Math.round(rollup.toolUseCount),
    turnCount: Math.round(rollup.turnCount),
    durationMs:
      rollup.durationMs === undefined ? null : Math.round(rollup.durationMs),
    provider: rollup.provider,
    model: rollup.model ?? null,
    status: rollup.status,
  };
}

// ===========================================================================
// Viewer read.
// ===========================================================================

// Defensive upper bound on turns assembled for a single viewer read. The
// full-session run-share path (CAN-396) paginates every finished turn past the
// per-request `MAX_TELEMETRY_TURNS_PER_WORKTREE` (100) batch cap, so a shared
// session is no longer bounded by 100 turns; this cap is sized to cover
// realistic full-session shares while still bounding the read/decrypt cost of a
// pathological chat. If a session ever exceeds it, `computeRollupFromTurns`
// falls back to the run's stored (full-session) rollup snapshot so the headline
// totals never undercount from the truncated turn set.
const MAX_SHARED_RUN_TRANSCRIPT_TURNS = 5000;

// Defensive upper bound on plans assembled for a single viewer read. Well above
// the per-share ingest plan cap (`MAX_TELEMETRY_PLANS_PER_WORKTREE`).
const MAX_SHARED_RUN_PLANS = 200;

export async function getSharedRunForViewer(
  user: CurrentCanopyApiUser,
  runId: string,
  env: TelemetryEnv = process.env,
  accessMode: ResourceAccessMode = 'standard',
): Promise<SharedRunDetail> {
  if (!isUuid(runId)) {
    throw new RunServiceError(404, 'Run not found');
  }

  const run = await prisma.sharedRun.findUnique({
    where: { externalId: runId },
    select: {
      id: true,
      externalId: true,
      commentRevision: true,
      clientChatId: true,
      worktreeId: true,
      title: true,
      summary: true,
      provider: true,
      model: true,
      status: true,
      inputTokens: true,
      outputTokens: true,
      cacheReadInputTokens: true,
      cacheCreationInputTokens: true,
      totalCostUsd: true,
      toolUseCount: true,
      turnCount: true,
      durationMs: true,
      encryptedDiff: true,
      keyVersion: true,
      createdAt: true,
      updatedAt: true,
      createdByUserId: true,
      createdByUser: { select: { name: true, image: true, externalId: true } },
      ownerType: true,
      ownerUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
      ownerOrganization: { select: { externalId: true } },
      commentThreads: SHARED_RUN_COMMENT_INCLUDE,
    },
  });
  // Never leak existence: an unauthorized viewer gets the same 404 as a miss.
  if (!run || !canReadSharedResource(user, run, accessMode)) {
    throw new RunServiceError(404, 'Run not found');
  }

  // Snapshot bound: a viewer only ever sees the turns that existed as of the
  // last explicit share action (`updatedAt` is bumped only by create/re-share).
  // Without this bound, any turn later appended to the same
  // `(worktreeId, clientChatId)` chat — or ingested separately for the same
  // chat after the share — would become visible to every org member who can
  // read this grant, with no new consent. The click is the consent, and the
  // consent is for the run as it stood at share time.
  //
  // `startedAt` is client-supplied at ingestion, so this is a best-effort bound
  // rather than a server-assigned one; the trust boundary here is the sharer's
  // own account (not cross-tenant). `take` is a defensive cap well above the
  // per-share ingest cap (`MAX_TELEMETRY_TURNS_PER_WORKTREE`) so a pathological
  // chat cannot force an unbounded read/decrypt.
  const turns = await prisma.transcriptTurn.findMany({
    where: {
      worktreeId: run.worktreeId,
      clientChatId: run.clientChatId,
      startedAt: { lte: run.updatedAt },
    },
    orderBy: [{ startedAt: 'asc' }],
    take: MAX_SHARED_RUN_TRANSCRIPT_TURNS,
    select: {
      externalId: true,
      clientTurnId: true,
      encryptedBody: true,
      bodyArchiveKey: true,
      bodyArchivedAt: true,
      bodyPlaintextBytes: true,
      keyVersion: true,
      startedAt: true,
      status: true,
      provider: true,
      model: true,
      label: true,
      inputTokens: true,
      outputTokens: true,
      cacheReadInputTokens: true,
      cacheCreationInputTokens: true,
      totalCostUsd: true,
      toolUseCount: true,
      durationMs: true,
      ownerType: true,
      ownerUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
    },
  });

  // Exclude Canopy-internal helper turns (branch naming, chat summary, etc.)
  // from the conversation transcript. They share the chat's `clientChatId` for
  // observability but are not part of the conversation — the desktop chat never
  // shows them, and each one re-emits the session's opening user prompt as a
  // synthetic message, which surfaced as duplicate prompt bubbles in the
  // viewer. Their `clientTurnId` is `helper:<kind>:…`; real turns are `chat:…`.
  // The rollup still reflects every turn (helper cost is part of the run).
  const conversationTurns = turns.filter(
    (turn) => !turn.clientTurnId.startsWith('helper:'),
  );
  const projectedTurns = await projectTranscriptTurns(conversationTurns, {
    chatId: run.clientChatId,
    env,
    log: {
      logger,
      decryptFailed: 'Failed to decrypt transcript turn body',
      projectFailed: 'Failed to project shared run transcript turn',
    },
  });

  // Assemble the per-turn plaintext transcript (CAN-395 fallback + per-turn
  // cost breakdown) and the projected structured `messages` (CAN-396),
  // concatenated across turns in `startedAt` order. Per-turn parse failures
  // degrade to no messages for that turn and never throw.
  const transcript: SharedRunTranscriptTurn[] = [];
  const messages: RemoteControlChatMessage[] = [];
  for (const { turn, text, messages: turnMessages } of projectedTurns) {
    transcript.push({
      text,
      startedAt: turn.startedAt.toISOString(),
      rollup: {
        status: turn.status.toLowerCase(),
        provider: turn.provider.toLowerCase(),
        model: turn.model,
        label: turn.label,
        inputTokens: Number(turn.inputTokens),
        outputTokens: Number(turn.outputTokens),
        cacheReadInputTokens: Number(turn.cacheReadInputTokens),
        cacheCreationInputTokens: Number(turn.cacheCreationInputTokens),
        totalCostUsd:
          turn.totalCostUsd === null ? null : turn.totalCostUsd.toNumber(),
        toolUseCount: turn.toolUseCount,
        durationMs: turn.durationMs,
      },
    });
    messages.push(...turnMessages);
  }

  const plans = await loadSharedRunPlans(run, env);

  // When the turn read hit the defensive cap, the summed totals would
  // undercount the true session; prefer the stored full-session snapshot.
  const turnsTruncated = turns.length >= MAX_SHARED_RUN_TRANSCRIPT_TURNS;
  const rollup = computeRollupFromTurns(turns, run, turnsTruncated);

  const diff = decryptRowBody(
    run.encryptedDiff,
    run.keyVersion,
    {
      externalId: run.externalId,
      ownerType: run.ownerType,
      ownerUserId: run.ownerUserId,
      ownerOrganizationTeamId: run.ownerOrganizationTeamId,
      ownerOrganizationId: run.ownerOrganizationId,
    },
    env,
    'run diff',
    run.externalId,
  );

  const author: SharedRunAuthor = {
    name: run.createdByUser.name ?? '',
    image: run.createdByUser.image,
    userId: run.createdByUser.externalId,
  };

  return {
    externalId: run.externalId,
    shareScope: shareScopeFromOwnerType(run.ownerType),
    title: run.title,
    // Only org-scoped runs carry a profile-linkable org context.
    organizationId:
      run.ownerType === 'ORGANIZATION'
        ? (run.ownerOrganization?.externalId ?? null)
        : null,
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
    clientChatId: run.clientChatId,
    summary: run.summary ?? '',
    transcript,
    messages,
    diff,
    rollup,
    author,
    plans,
    // Anchor reconciliation is a read-time concern: a `message` anchor whose
    // id is not in the assembled set surfaces as `orphaned` and renders in the
    // run-level list rather than disappearing (CAN-397).
    commentThreads: toSharedRunCommentThreads(
      run.commentThreads,
      new Set(messages.map((message) => message.messageId)),
    ),
    commentRevision: run.commentRevision,
    viewerUserId: user.externalId,
  };
}

/** Canonical comment identities for a reader already authorized on the parent. */
export async function listSharedRunCommentIdentities(
  user: CurrentCanopyApiUser,
  runId: string,
): Promise<
  {
    externalId: string;
    clientThreadId: string;
    comments: { externalId: string; clientCommentId: string }[];
  }[]
> {
  await loadReadableSharedRunRecord(user, runId);
  return prisma.sharedRunCommentThread.findMany({
    where: { run: { externalId: runId } },
    select: {
      externalId: true,
      clientThreadId: true,
      comments: { select: { externalId: true, clientCommentId: true } },
    },
  });
}

/**
 * Load the minimal readable run record for a stream connection (CAN-397).
 * Mirrors the plan route's `loadReadableSharedPlanRecord`: an SSE connect only
 * needs the owner columns to build the realtime scope, so it must NOT assemble
 * and decrypt a whole transcript the way `getSharedRunForViewer` does. Same
 * uniform 404 for a bad id, a missing row, and a non-member.
 */
export async function loadReadableSharedRunRecord(
  user: CurrentCanopyApiUser,
  runId: string,
  accessMode: ResourceAccessMode = 'standard',
): Promise<{
  externalId: string;
  ownerType: TelemetryOwnerType;
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
  createdByUserId: number;
  ownerOrganizationExternalId: string | null;
}> {
  if (!isUuid(runId)) {
    throw new RunServiceError(404, 'Run not found');
  }
  const run = await prisma.sharedRun.findUnique({
    where: { externalId: runId },
    select: {
      externalId: true,
      ownerType: true,
      ownerUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
      createdByUserId: true,
      ownerOrganization: { select: { externalId: true } },
      ownerOrganizationTeam: {
        select: {
          organizationId: true,
          organization: { select: { externalId: true } },
        },
      },
    },
  });
  if (!run || !canReadSharedResource(user, run, accessMode)) {
    throw new RunServiceError(404, 'Run not found');
  }
  const { ownerOrganization, ownerOrganizationTeam, ...record } = run;
  return {
    ...record,
    ownerOrganizationExternalId:
      run.ownerType === 'TEAM'
        ? (ownerOrganizationTeam?.organization.externalId ?? null)
        : (ownerOrganization?.externalId ?? null),
  };
}

/**
 * Load the session plans captured with the run, decrypt their bodies, and map
 * to the wire shape. No new authz branch: after `canReadSharedResource(user,
 * run)`, plans are read by the same grant-on-run / read-children-by-FK shape as
 * turns — sibling `(worktreeId, clientChatId)` rows bounded by the
 * consent-snapshot `createdAt <= run.updatedAt`. AAD is derived from each
 * plan row's own owner columns.
 */
async function loadSharedRunPlans(
  run: { worktreeId: number; clientChatId: string; updatedAt: Date },
  env: TelemetryEnv,
): Promise<SharedRunPlan[]> {
  const planRows = await prisma.plan.findMany({
    where: {
      worktreeId: run.worktreeId,
      clientChatId: run.clientChatId,
      createdAt: { lte: run.updatedAt },
    },
    orderBy: [{ createdAt: 'asc' }],
    take: MAX_SHARED_RUN_PLANS,
    select: {
      externalId: true,
      clientPlanId: true,
      title: true,
      reviewStatus: true,
      planVersion: true,
      summary: true,
      createdAt: true,
      encryptedBody: true,
      keyVersion: true,
      ownerType: true,
      ownerUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
    },
  });

  return planRows.map((plan) => ({
    externalId: plan.externalId,
    clientPlanId: plan.clientPlanId,
    title: plan.title,
    content: decryptRowBody(
      plan.encryptedBody,
      plan.keyVersion,
      {
        externalId: plan.externalId,
        ownerType: plan.ownerType,
        ownerUserId: plan.ownerUserId,
        ownerOrganizationTeamId: plan.ownerOrganizationTeamId,
        ownerOrganizationId: plan.ownerOrganizationId,
      },
      env,
      'run plan',
      plan.externalId,
    ),
    reviewStatus: plan.reviewStatus,
    ...(plan.planVersion !== null ? { planVersion: plan.planVersion } : {}),
    ...(plan.summary !== null ? { summary: plan.summary } : {}),
    createdAt: plan.createdAt.toISOString(),
  }));
}

interface AadOwnerRow {
  externalId: string;
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION';
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
}

function decryptRowBody(
  encrypted: string | null,
  keyVersion: string | null,
  owner: AadOwnerRow,
  env: TelemetryEnv,
  kind: string,
  externalId: string,
): string {
  if (!encrypted || !keyVersion) {
    return '';
  }
  try {
    return decryptTelemetryBody(encrypted, keyVersion, owner, env);
  } catch (error) {
    logger.error(`Failed to decrypt ${kind} body`, { externalId, error });
    return '';
  }
}

interface TurnRollupRow {
  inputTokens: bigint;
  outputTokens: bigint;
  cacheReadInputTokens: bigint;
  cacheCreationInputTokens: bigint;
  totalCostUsd: Prisma.Decimal | null;
  toolUseCount: number;
  durationMs: number | null;
}

interface RunRollupRow {
  provider: string;
  model: string | null;
  status: string;
  durationMs: number | null;
  turnCount: number;
  inputTokens: bigint;
  outputTokens: bigint;
  cacheReadInputTokens: bigint;
  cacheCreationInputTokens: bigint;
  totalCostUsd: Prisma.Decimal | null;
  toolUseCount: number;
}

export function computeRollupFromTurns(
  turns: TurnRollupRow[],
  run: RunRollupRow,
  truncated = false,
): SharedRunRollup {
  // Prefer summing the turn columns server-side; fall back to the stored
  // snapshot when no referenced turns exist (e.g. corpus not yet ingested) or
  // when the turn read was truncated at the defensive cap (summing the partial
  // set would undercount — the stored snapshot reflects the full session).
  if (turns.length === 0 || truncated) {
    return {
      inputTokens: Number(run.inputTokens),
      outputTokens: Number(run.outputTokens),
      cacheReadInputTokens: Number(run.cacheReadInputTokens),
      cacheCreationInputTokens: Number(run.cacheCreationInputTokens),
      totalCostUsd: run.totalCostUsd === null ? 0 : run.totalCostUsd.toNumber(),
      toolUseCount: run.toolUseCount,
      turnCount: run.turnCount,
      durationMs: run.durationMs ?? undefined,
      provider: run.provider,
      model: run.model ?? undefined,
      status: run.status,
    };
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;
  let cacheCreationInputTokens = 0;
  let totalCostUsd = 0;
  let toolUseCount = 0;
  let durationMs = 0;
  let hasDuration = false;
  for (const turn of turns) {
    inputTokens += Number(turn.inputTokens);
    outputTokens += Number(turn.outputTokens);
    cacheReadInputTokens += Number(turn.cacheReadInputTokens);
    cacheCreationInputTokens += Number(turn.cacheCreationInputTokens);
    if (turn.totalCostUsd !== null) {
      totalCostUsd += turn.totalCostUsd.toNumber();
    }
    toolUseCount += turn.toolUseCount;
    if (turn.durationMs !== null) {
      durationMs += turn.durationMs;
      hasDuration = true;
    }
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    totalCostUsd,
    toolUseCount,
    turnCount: turns.length,
    durationMs: hasDuration ? durationMs : undefined,
    provider: run.provider,
    model: run.model ?? undefined,
    status: run.status,
  };
}

// ===========================================================================
// Visibility filter for listing (copy of the 3-branch OR shape).
// ===========================================================================

export function buildSharedRunVisibilityWhere(
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): Prisma.SharedRunWhereInput | undefined {
  if (hasAdminResourceAccess(user, accessMode)) {
    return undefined;
  }
  return {
    OR: [
      { ownerType: 'USER', ownerUserId: user.id },
      {
        ownerType: 'TEAM',
        ownerOrganizationTeamId: { in: user.organizationTeamIds },
      },
      {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: { in: user.organizationIds },
      },
    ],
  };
}

// ===========================================================================
// Member profile listing (CAN-395/396 discovery).
// ===========================================================================

/** Maximum number of a member's shared runs returned in one page. */
const MAX_MEMBER_SHARED_RUNS = 50;
/** Default page size for a member's shared runs. */
const DEFAULT_MEMBER_SHARED_RUNS = 10;

/** Row shape read for a shared-run summary list item. */
interface SharedRunSummaryRow {
  externalId: string;
  title: string;
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION';
  status: string;
  provider: string;
  model: string | null;
  turnCount: number;
  toolUseCount: number;
  totalCostUsd: Prisma.Decimal | null;
  durationMs: number | null;
  createdAt: Date;
  updatedAt: Date;
}

function toSharedRunSummary(row: SharedRunSummaryRow): SharedRunSummary {
  return {
    id: row.externalId,
    title: row.title,
    shareScope: shareScopeFromOwnerType(row.ownerType),
    status: row.status,
    provider: row.provider,
    model: row.model,
    turnCount: row.turnCount,
    toolUseCount: row.toolUseCount,
    totalCostUsd:
      row.totalCostUsd === null ? null : row.totalCostUsd.toNumber(),
    durationMs: row.durationMs,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** A single page of a member's shared runs plus the keyset cursor for the next. */
export interface MemberSharedRunsPage {
  items: SharedRunSummary[];
  nextCursor: string | null;
}

/**
 * List the ORGANIZATION-shared runs authored by `memberExternalId` and scoped to
 * the org identified by `orgExternalId`. The viewer (`user`) is authorized as an
 * org member first via `requireMembership`; non-members and the subject's
 * non-membership both resolve to a 404 `TeamServiceError`, so neither is leaked.
 * Runs are organization-scope-only (CAN-395), so — unlike shared plans — there
 * is no TEAM branch and USER-owned (private/corpus) runs are never returned.
 *
 * Paged via a keyset cursor on `(updatedAt desc, externalId desc)`. A
 * malformed/absent cursor yields the first page; `nextCursor` is non-null only
 * when more rows remain.
 */
export async function listSharedRunsByMember(
  user: CurrentCanopyApiUser,
  orgExternalId: string,
  memberExternalId: string,
  opts: { limit?: number; cursor?: string; externalCursor?: string } = {},
): Promise<MemberSharedRunsPage> {
  const membership = await requireMembership(user.id, orgExternalId);
  const member = await resolveOrgMember(membership.orgId, memberExternalId);

  const limit = clampPageLimit(
    opts.limit,
    DEFAULT_MEMBER_SHARED_RUNS,
    MAX_MEMBER_SHARED_RUNS,
  );
  if (opts.cursor !== undefined && opts.externalCursor !== undefined) {
    throw new TeamServiceError(400, 'Only one run cursor may be supplied');
  }
  let cursor = opts.cursor ? decodeKeysetCursor(opts.cursor) : null;
  if (opts.externalCursor !== undefined) {
    if (!isUuid(opts.externalCursor)) {
      throw new TeamServiceError(400, 'The member run cursor is invalid');
    }
    const anchor = await prisma.sharedRun.findFirst({
      where: {
        externalId: opts.externalCursor,
        createdByUserId: member.userId,
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: membership.orgId,
      },
      select: { externalId: true, updatedAt: true },
    });
    if (!anchor) {
      throw new TeamServiceError(400, 'The member run cursor is invalid');
    }
    cursor = { ts: anchor.updatedAt.toISOString(), id: anchor.externalId };
  }

  const runs = await prisma.sharedRun.findMany({
    where: {
      createdByUserId: member.userId,
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: membership.orgId,
      ...(cursor
        ? {
            OR: [
              { updatedAt: { lt: new Date(cursor.ts) } },
              {
                updatedAt: new Date(cursor.ts),
                externalId: { lt: cursor.id },
              },
            ],
          }
        : {}),
    },
    select: {
      externalId: true,
      title: true,
      ownerType: true,
      status: true,
      provider: true,
      model: true,
      turnCount: true,
      toolUseCount: true,
      totalCostUsd: true,
      durationMs: true,
      createdAt: true,
      updatedAt: true,
    },
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
  });

  const page = runs.slice(0, limit);
  const lastRun = page[page.length - 1];
  const nextCursor =
    runs.length > limit && lastRun
      ? encodeKeysetCursor({
          ts: lastRun.updatedAt.toISOString(),
          id: lastRun.externalId,
        })
      : null;
  return {
    items: page.map((run) => toSharedRunSummary(run)),
    nextCursor,
  };
}

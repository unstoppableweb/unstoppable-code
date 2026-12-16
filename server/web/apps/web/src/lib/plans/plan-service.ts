import {
  type ApprovedPlanAuthor,
  type ApprovedPlanDetail,
  type ApprovedPlanSummary,
  isPlanDiagramArtifacts,
  MAX_SHARED_PLAN_CONTENT_BYTES,
  MAX_SHARED_PLAN_DIAGRAMS_BYTES,
  MAX_SHARED_PLAN_REPOSITORIES,
  MAX_SHARED_PLAN_REPOSITORY_FIELD_BYTES,
  PLAN_SHARE_SCOPES,
  type PlanDiagramArtifacts,
  type PlanShareScope,
  type SharedPlanCreateRequest,
  type SharedPlanDetail,
  type SharedPlanRepositoryRef,
  type SharedPlanReviewStatus,
  type SharedPlanUnshareResult,
  type SharedPlanUpdateRequest,
  type WirePlanCommentThread,
} from '@canopy/protocol/plans';
import { prisma } from '@/lib/prisma';
import { isCanonicalUuid, isUuid } from '@/lib/uuid';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
} from '@/lib/pagination/keyset-cursor';
import { clampPageLimit } from '@/lib/pagination/page-limit';
import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import {
  canMutateSharedResource,
  canReadSharedResource,
  existingSharedResourceOwnerOrg,
  resolveSharedResourceOwnerWithOrganizationForCreate,
} from '@/lib/shared-resources/shared-resource-auth';
import {
  feedScopeFromOwner,
  publishFeedItemForSharedPlan,
} from '@/lib/feed/feed-publish';
import { publishPlanDetailEvent } from './plan-realtime-publish';
import { Prisma } from '../../../generated/client';
import {
  requireMembership,
  resolveOrgMember,
  TeamServiceError,
  resolveProhibitedTelemetryScopesForOrganization,
} from '@/lib/teams/team-service';
import {
  applyOrgNameOverridesByOwningOrg,
  applyProfileOverride,
  resolveOrgProfileOverrides,
  type EffectiveProfile,
} from '@/lib/teams/profile-overrides';
import type { SharedPlanSummary } from '@canopy/protocol/plans';
import {
  SHARED_PLAN_INCLUDE,
  toSharedPlanDetail,
  toSharedPlanSummary,
  type SharedPlanRecord,
} from './plan-api';
import { buildSharedPlanRevisionSnapshot } from './plan-revisions';
import { PlanParseError, PlanServiceError } from './plan-errors';
import {
  parseInboundCommentThreads,
  syncInboundCommentThreads,
} from './plan-comments';
import {
  decryptTelemetryBody,
  type TelemetryEnv,
} from '@/lib/telemetry/secret-encryption';
import { loggerFor } from '@/lib/logger';
import { TELEMETRY_SCOPE_PROHIBITED_CODE } from '@canopy/protocol/telemetry';

export { serializePlanError } from './plan-errors';

const logger = loggerFor('plan-service');

interface ParsedPlanPayload {
  clientLocalPlanId: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  title: string;
  content: string;
  source: string;
  reviewStatus: SharedPlanReviewStatus;
  localRevisionNumber: number;
  localCreatedAt: string;
  localUpdatedAt: string;
  diagrams?: PlanDiagramArtifacts;
  repositories: SharedPlanRepositoryRef[];
  snapshotHash: string;
  /** Local comment threads the owner's desktop is pushing up, if any. */
  commentThreads?: WirePlanCommentThread[];
}

interface ParsedCreatePlanPayload extends ParsedPlanPayload {
  shareScope: PlanShareScope;
  teamId?: string;
  organizationId?: string;
}

interface ParsedUpdatePlanPayload extends ParsedPlanPayload {
  expectedSnapshotHash: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonBody(bodyText: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (!isRecord(parsed)) {
      throw new PlanParseError('Request body must be a JSON object');
    }
    return parsed;
  } catch (error) {
    if (error instanceof PlanParseError) {
      throw error;
    }
    throw new PlanParseError('Request body is not valid JSON');
  }
}

function parseString(
  body: Record<string, unknown>,
  fieldName: string,
  options: { maxLength?: number; allowEmpty?: boolean } = {},
): string {
  const value = body[fieldName];
  if (typeof value !== 'string') {
    throw new PlanParseError(`${fieldName} must be a string`);
  }
  if (!options.allowEmpty && value.trim().length === 0) {
    throw new PlanParseError(`${fieldName} must not be empty`);
  }
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    throw new PlanParseError(
      `${fieldName} must be ${options.maxLength} characters or fewer`,
    );
  }
  return value;
}

function parseOptionalUuid(
  value: unknown,
  fieldName: 'teamId' | 'organizationId',
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0) {
    return undefined;
  }
  if (!isUuid(value)) {
    throw new PlanParseError(`${fieldName} must be a valid UUID`);
  }
  return value;
}

function isPlanShareScope(value: unknown): value is PlanShareScope {
  return (
    typeof value === 'string' &&
    PLAN_SHARE_SCOPES.some((scope) => scope === value)
  );
}

function parseShareScope(value: unknown): PlanShareScope {
  if (value === undefined) {
    return 'private';
  }
  if (isPlanShareScope(value)) {
    return value;
  }
  throw new PlanParseError(
    'shareScope must be one of: private, team, organization',
  );
}

function parseReviewStatus(value: unknown): SharedPlanReviewStatus {
  if (value === 'pending' || value === 'approved' || value === 'dismissed') {
    return value;
  }
  throw new PlanParseError(
    'reviewStatus must be one of: pending, approved, dismissed',
  );
}

function parsePositiveInteger(
  body: Record<string, unknown>,
  fieldName: string,
): number {
  const value = body[fieldName];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new PlanParseError(`${fieldName} must be a positive integer`);
  }
  return value;
}

function parseIsoString(
  body: Record<string, unknown>,
  fieldName: string,
): string {
  const value = parseString(body, fieldName);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new PlanParseError(`${fieldName} must be an ISO timestamp string`);
  }
  return value;
}

function parseDiagrams(value: unknown): PlanDiagramArtifacts | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlanDiagramArtifacts(value)) {
    throw new PlanParseError('diagrams must be valid plan diagram artifacts');
  }
  const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (bytes > MAX_SHARED_PLAN_DIAGRAMS_BYTES) {
    throw new PlanParseError('diagrams payload is too large');
  }
  return value;
}

function parseRepositoryRef(value: unknown): SharedPlanRepositoryRef {
  if (!isRecord(value)) {
    throw new PlanParseError('repositories entries must be objects');
  }
  if ('path' in value || 'repoPath' in value || 'cwd' in value) {
    throw new PlanParseError('repositories entries must not include paths');
  }

  const repoId = value.repoId;
  const repoName = value.repoName;
  if (
    typeof repoId !== 'string' ||
    repoId.trim().length === 0 ||
    Buffer.byteLength(repoId, 'utf8') > MAX_SHARED_PLAN_REPOSITORY_FIELD_BYTES
  ) {
    throw new PlanParseError('repositories[].repoId must be a string');
  }
  if (
    typeof repoName !== 'string' ||
    repoName.trim().length === 0 ||
    Buffer.byteLength(repoName, 'utf8') > MAX_SHARED_PLAN_REPOSITORY_FIELD_BYTES
  ) {
    throw new PlanParseError('repositories[].repoName must be a string');
  }

  const parseNullableString = (
    fieldName: 'remoteUrl' | 'branch' | 'commitSha' | 'defaultBranch',
  ): string | null => {
    const fieldValue = value[fieldName];
    if (fieldValue === null) {
      return null;
    }
    if (
      typeof fieldValue !== 'string' ||
      Buffer.byteLength(fieldValue, 'utf8') >
        MAX_SHARED_PLAN_REPOSITORY_FIELD_BYTES
    ) {
      throw new PlanParseError(
        `repositories[].${fieldName} must be string or null`,
      );
    }
    return fieldValue;
  };

  const parseRemoteUrl = (): string | null => {
    const remoteUrl = parseNullableString('remoteUrl');
    const trimmed = remoteUrl?.trim();
    if (!trimmed) {
      return null;
    }
    if (/^(?:\/|~\/|[a-zA-Z]:|\\\\)/.test(trimmed)) {
      throw new PlanParseError(
        'repositories[].remoteUrl must not be a local path',
      );
    }
    try {
      const url = new URL(trimmed);
      if (url.protocol === 'file:') {
        throw new PlanParseError(
          'repositories[].remoteUrl must not be a local file URL',
        );
      }
      if (!url.hostname) {
        throw new PlanParseError(
          'repositories[].remoteUrl must be an absolute URL or SCP-style remote',
        );
      }
      if (url.username || url.password) {
        throw new PlanParseError(
          'repositories[].remoteUrl must not include credentials',
        );
      }
      if (url.search || url.hash) {
        throw new PlanParseError(
          'repositories[].remoteUrl must not include query strings or fragments',
        );
      }
    } catch (error) {
      if (error instanceof PlanParseError) {
        throw error;
      }
      if (isScpStyleRemote(trimmed)) {
        return trimmed;
      }
      throw new PlanParseError(
        'repositories[].remoteUrl must be an absolute URL or SCP-style remote',
      );
    }
    return trimmed;
  };

  return {
    repoId,
    repoName,
    remoteUrl: parseRemoteUrl(),
    branch: parseNullableString('branch'),
    commitSha: parseNullableString('commitSha'),
    defaultBranch: parseNullableString('defaultBranch'),
  };
}

function isScpStyleRemote(value: string): boolean {
  return !value.includes('://') && /^git@[^:/\s]+:[^?#\s]+$/.test(value);
}

function parseRepositories(value: unknown): SharedPlanRepositoryRef[] {
  if (!Array.isArray(value)) {
    throw new PlanParseError('repositories must be an array');
  }
  if (value.length > MAX_SHARED_PLAN_REPOSITORIES) {
    throw new PlanParseError('repositories payload is too large');
  }
  return value.map(parseRepositoryRef);
}

function parseExpectedSnapshotHash(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new PlanParseError('expectedSnapshotHash must be a non-empty string');
  }
  return value;
}

function parsePlanPayload(bodyText: string): ParsedPlanPayload {
  const body = parseJsonBody(bodyText);
  const content = parseString(body, 'content', { allowEmpty: true });
  if (Buffer.byteLength(content, 'utf8') > MAX_SHARED_PLAN_CONTENT_BYTES) {
    throw new PlanParseError('content payload is too large');
  }

  return {
    clientLocalPlanId: parseString(body, 'clientLocalPlanId', {
      maxLength: 128,
    }),
    workspaceLocalId: parseString(body, 'workspaceLocalId', {
      maxLength: 128,
    }),
    worktreeLocalId: parseString(body, 'worktreeLocalId', {
      maxLength: 128,
    }),
    title: parseString(body, 'title', { maxLength: 256 }),
    content,
    source: parseString(body, 'source', { maxLength: 64 }),
    reviewStatus: parseReviewStatus(body.reviewStatus),
    localRevisionNumber: parsePositiveInteger(body, 'localRevisionNumber'),
    localCreatedAt: parseIsoString(body, 'localCreatedAt'),
    localUpdatedAt: parseIsoString(body, 'localUpdatedAt'),
    diagrams: parseDiagrams(body.diagrams),
    repositories: parseRepositories(body.repositories),
    snapshotHash: parseString(body, 'snapshotHash'),
    commentThreads: parseInboundCommentThreads(body.commentThreads),
  };
}

function parseCreateRequestBody(bodyText: string): ParsedCreatePlanPayload {
  const body = parseJsonBody(bodyText);
  const base = parsePlanPayload(bodyText);
  const shareScope = parseShareScope(body.shareScope);
  const teamId = parseOptionalUuid(body.teamId, 'teamId');
  const organizationId = parseOptionalUuid(
    body.organizationId,
    'organizationId',
  );
  return {
    ...base,
    shareScope,
    teamId: shareScope === 'team' ? teamId : undefined,
    organizationId: shareScope === 'organization' ? organizationId : undefined,
  };
}

function parseUpdateRequestBody(bodyText: string): ParsedUpdatePlanPayload {
  const body = parseJsonBody(bodyText);
  return {
    ...parsePlanPayload(bodyText),
    expectedSnapshotHash: parseExpectedSnapshotHash(body.expectedSnapshotHash),
  };
}

function buildRevisionCreateData(
  snapshot: ReturnType<typeof buildSharedPlanRevisionSnapshot>,
  args: {
    planId: number;
    savedByUserId: number;
    action: 'CREATE' | 'UPDATE';
    remoteRevisionNumber: number;
  },
): Prisma.SharedPlanRevisionCreateInput {
  return {
    action: args.action,
    remoteRevisionNumber: args.remoteRevisionNumber,
    localRevisionNumber: snapshot.localRevisionNumber,
    title: snapshot.title,
    content: snapshot.content,
    contentHash: snapshot.contentHash,
    diagrams: snapshot.diagramsJson ?? Prisma.DbNull,
    diagramsHash: snapshot.diagramsHash,
    snapshotHash: snapshot.snapshotHash,
    repositories: snapshot.repositoriesJson,
    plan: { connect: { id: args.planId } },
    savedByUser: { connect: { id: args.savedByUserId } },
  };
}

async function loadSharedPlan(
  planId: string,
): Promise<SharedPlanRecord | null> {
  if (!isUuid(planId)) {
    return null;
  }

  return prisma.sharedPlan.findUnique({
    where: { externalId: planId },
    include: SHARED_PLAN_INCLUDE,
  });
}

/**
 * The internal org id that owns a shared plan, or `null` for a USER-owned
 * (private) plan with no single org context. Team-owned plans resolve to the
 * team's owning org so an org override applies to a team-shared plan too.
 */
function sharedPlanOwningOrgId(plan: SharedPlanRecord): number | null {
  if (plan.ownerType === 'ORGANIZATION') {
    return plan.ownerOrganizationId ?? null;
  }
  if (plan.ownerType === 'TEAM') {
    return plan.ownerOrganizationTeam?.organizationId ?? null;
  }
  return null;
}

/**
 * Overlay each org/team-owned shared plan's creator name with that owning org's
 * per-member override (name only — the summary/detail creator has no avatar),
 * mutating `createdByUser.name` in place before mapping. Records are grouped by
 * their own org id and resolved with one query per distinct org; USER-owned
 * plans are left untouched.
 */
function applySharedPlanCreatorOverrides(
  plans: SharedPlanRecord[],
): Promise<void> {
  return applyOrgNameOverridesByOwningOrg(
    plans,
    sharedPlanOwningOrgId,
    (plan) => plan.createdByUserId,
    (plan, name) => {
      plan.createdByUser.name = name;
    },
  );
}

function planUpdateData(
  snapshot: ReturnType<typeof buildSharedPlanRevisionSnapshot>,
): Prisma.SharedPlanUncheckedUpdateInput {
  return {
    workspaceLocalId: snapshot.workspaceLocalId,
    worktreeLocalId: snapshot.worktreeLocalId,
    title: snapshot.title,
    content: snapshot.content,
    contentHash: snapshot.contentHash,
    diagrams: snapshot.diagramsJson ?? Prisma.DbNull,
    diagramsHash: snapshot.diagramsHash,
    repositories: snapshot.repositoriesJson,
    source: snapshot.source,
    reviewStatus: snapshot.reviewStatus,
    localRevisionNumber: snapshot.localRevisionNumber,
    snapshotHash: snapshot.snapshotHash,
  };
}

/**
 * Persist only the pushed comment threads (no plan-content change) and return
 * the refreshed detail. Used when a sync arrives with an unchanged snapshot but
 * new/updated comment threads (comments are excluded from `snapshotHash`).
 */
async function mergeCommentsOnly(
  user: CurrentCanopyApiUser,
  plan: SharedPlanRecord,
  threads: WirePlanCommentThread[],
  accessMode: ResourceAccessMode = 'standard',
): Promise<SharedPlanDetail> {
  await prisma.$transaction((tx) =>
    syncInboundCommentThreads(tx, plan.id, user.id, threads),
  );
  const refreshed = await prisma.sharedPlan.findUnique({
    where: { id: plan.id },
    include: SHARED_PLAN_INCLUDE,
  });
  if (!refreshed) {
    throw new PlanServiceError(404, 'Plan not found');
  }

  // Post-commit, best-effort: a comment-only push leaves plan content (and the
  // snapshot hash) unchanged, so it skips the content-update paths that emit the
  // live signal. The web review page still needs to refetch to show the new
  // comment, so emit `plan.detail` here — this is the single choke point for
  // both the create- and update-side comment-only short-circuits.
  await publishPlanDetailEvent(
    feedScopeFromOwner(plan),
    plan.externalId,
    refreshed.remoteRevisionNumber,
  );

  return toSharedPlanDetail(refreshed, user, accessMode);
}

/**
 * Fail closed on a write against an already-stored plan whose team- or
 * org-owner row cannot be resolved, with the uniform 404.
 */
async function requireResolvableStoredPlanOwner(
  plan: Parameters<typeof existingSharedResourceOwnerOrg>[0],
): Promise<void> {
  const ownerOrg = existingSharedResourceOwnerOrg(plan);
  if (ownerOrg.kind === 'unresolvable') {
    // Fail CLOSED on a row we cannot classify, and keep the uniform 404 so the
    // refusal is indistinguishable from an unreadable plan.
    throw new PlanServiceError(404, 'Plan not found');
  }
}

/**
 * Reject a plan share when its owning organization PROHIBITS the `plans`
 * scope. Private plans have no governing organization and are unaffected.
 *
 * Mirrors `assertIngestAllowedByOrgPolicy` in the telemetry service, including
 * its `telemetry_scope_prohibited` code, so the desktop client can recognize
 * the refusal through the same structured `serverCode` branch it already has
 * rather than needing a second, plan-specific one.
 */
async function assertPlanSharingAllowedByOrgPolicy(
  organizationId: number | null,
): Promise<void> {
  if (organizationId === null) {
    return;
  }
  const prohibited =
    await resolveProhibitedTelemetryScopesForOrganization(organizationId);
  if (prohibited.plans) {
    const message = 'Your organization prohibits sharing plans';
    throw new PlanServiceError(403, message, {
      error: message,
      code: TELEMETRY_SCOPE_PROHIBITED_CODE,
      scope: 'plans',
    });
  }
}

export async function createSharedPlan(
  user: CurrentCanopyApiUser,
  bodyText: string,
): Promise<SharedPlanDetail> {
  const request = parseCreateRequestBody(
    bodyText,
  ) satisfies SharedPlanCreateRequest;
  const snapshot = buildSharedPlanRevisionSnapshot(request);

  const existing = await prisma.sharedPlan.findUnique({
    where: {
      createdByUserId_clientLocalPlanId: {
        createdByUserId: user.id,
        clientLocalPlanId: request.clientLocalPlanId,
      },
    },
    include: SHARED_PLAN_INCLUDE,
  });

  if (existing) {
    if (!canReadSharedResource(user, existing)) {
      throw new PlanServiceError(404, 'Plan not found');
    }
    // `private` is a storage value, not an audience: a private-only plan is
    // hidden from everyone else, so the author's first real share (to a team
    // or organization) moves it to that owner instead of staying private.
    if (
      existing.ownerType === 'USER' &&
      (request.shareScope === 'team' || request.shareScope === 'organization')
    ) {
      return promotePrivateSharedPlan(user, existing, request, snapshot);
    }
    if (existing.snapshotHash === snapshot.snapshotHash) {
      // Plan content is unchanged, but comments (excluded from the snapshot
      // hash) may still need merging.
      if (request.commentThreads && request.commentThreads.length > 0) {
        if (!canMutateSharedResource(user, existing)) {
          throw new PlanServiceError(
            403,
            'You do not have permission to modify this plan',
          );
        }
        await requireResolvableStoredPlanOwner(existing);
        await assertPlanSharingAllowedByOrgPolicy(
          sharedPlanOwningOrgId(existing),
        );
        return mergeCommentsOnly(user, existing, request.commentThreads);
      }
      return toSharedPlanDetail(existing, user);
    }
    if (!canMutateSharedResource(user, existing)) {
      throw new PlanServiceError(
        403,
        'You do not have permission to modify this plan',
      );
    }
    await requireResolvableStoredPlanOwner(existing);
    await assertPlanSharingAllowedByOrgPolicy(sharedPlanOwningOrgId(existing));

    const updated = await prisma.$transaction(async (tx) => {
      const write = await tx.sharedPlan.updateMany({
        where: { id: existing.id, snapshotHash: existing.snapshotHash },
        data: {
          ...planUpdateData(snapshot),
          remoteRevisionNumber: { increment: 1 },
        },
      });
      if (write.count !== 1) {
        throw new PlanServiceError(409, 'Plan has changed since it was loaded');
      }
      const next = await tx.sharedPlan.findUnique({
        where: { id: existing.id },
        include: SHARED_PLAN_INCLUDE,
      });
      if (!next) {
        throw new PlanServiceError(404, 'Plan not found');
      }
      await tx.sharedPlanRevision.create({
        data: buildRevisionCreateData(snapshot, {
          planId: existing.id,
          savedByUserId: user.id,
          action: 'UPDATE',
          remoteRevisionNumber: next.remoteRevisionNumber,
        }),
      });
      if (request.commentThreads && request.commentThreads.length > 0) {
        await syncInboundCommentThreads(
          tx,
          existing.id,
          user.id,
          request.commentThreads,
        );
        const refreshed = await tx.sharedPlan.findUnique({
          where: { id: existing.id },
          include: SHARED_PLAN_INCLUDE,
        });
        if (!refreshed) {
          throw new PlanServiceError(404, 'Plan not found');
        }
        return refreshed;
      }
      return next;
    });

    // Post-commit, best-effort: re-pushing changed content for an
    // already-shared plan is a `plan_updated` for the feed (owner scope is fixed
    // at first share, so derive it from the existing row). No-op for USER scope.
    await publishFeedItemForSharedPlan(
      feedScopeFromOwner(existing),
      existing.id,
      'plan_updated',
    );
    // Live `plan.detail` signal so an open web review page (including a
    // private-plan owner) refetches when the owner's desktop pushes new content.
    await publishPlanDetailEvent(
      feedScopeFromOwner(existing),
      existing.externalId,
      updated.remoteRevisionNumber,
    );

    return toSharedPlanDetail(updated, user);
  }

  const { ownerData, targetOrganizationId } =
    await resolveSharedResourceOwnerWithOrganizationForCreate(user, request);
  await assertPlanSharingAllowedByOrgPolicy(targetOrganizationId);
  const plan = await prisma.$transaction(async (tx) => {
    const created = await tx.sharedPlan.create({
      data: {
        clientLocalPlanId: request.clientLocalPlanId,
        workspaceLocalId: request.workspaceLocalId,
        worktreeLocalId: request.worktreeLocalId,
        title: snapshot.title,
        content: snapshot.content,
        contentHash: snapshot.contentHash,
        diagrams: snapshot.diagramsJson ?? Prisma.DbNull,
        diagramsHash: snapshot.diagramsHash,
        repositories: snapshot.repositoriesJson,
        source: snapshot.source,
        reviewStatus: snapshot.reviewStatus,
        localRevisionNumber: snapshot.localRevisionNumber,
        remoteRevisionNumber: 1,
        snapshotHash: snapshot.snapshotHash,
        createdByUserId: user.id,
        ...ownerData,
      },
      include: SHARED_PLAN_INCLUDE,
    });

    await tx.sharedPlanRevision.create({
      data: buildRevisionCreateData(snapshot, {
        planId: created.id,
        savedByUserId: user.id,
        action: 'CREATE',
        remoteRevisionNumber: 1,
      }),
    });

    if (request.commentThreads && request.commentThreads.length > 0) {
      await syncInboundCommentThreads(
        tx,
        created.id,
        user.id,
        request.commentThreads,
      );
      const refreshed = await tx.sharedPlan.findUnique({
        where: { id: created.id },
        include: SHARED_PLAN_INCLUDE,
      });
      if (!refreshed) {
        throw new PlanServiceError(404, 'Plan not found');
      }
      return refreshed;
    }

    return created;
  });

  // Post-commit, best-effort: a brand-new shared plan emits `plan_shared` to the
  // team/org feed. No-op for USER-private scope; never throws.
  await publishFeedItemForSharedPlan(
    feedScopeFromOwner(ownerData),
    plan.id,
    'plan_shared',
  );
  await publishPlanDetailEvent(
    feedScopeFromOwner(ownerData),
    plan.externalId,
    plan.remoteRevisionNumber,
  );

  return toSharedPlanDetail(plan, user);
}

/**
 * Move a private-only plan to the team or organization the author just
 * shared it with. The owner goes through the same create chokepoint as a new
 * share (publish permission, target membership, org capability), and changed
 * content is saved as a new revision in the same write.
 */
async function promotePrivateSharedPlan(
  user: CurrentCanopyApiUser,
  existing: SharedPlanRecord,
  request: ReturnType<typeof parseCreateRequestBody>,
  snapshot: ReturnType<typeof buildSharedPlanRevisionSnapshot>,
): Promise<SharedPlanDetail> {
  if (!canMutateSharedResource(user, existing)) {
    throw new PlanServiceError(
      403,
      'You do not have permission to modify this plan',
    );
  }
  const { ownerData, targetOrganizationId } =
    await resolveSharedResourceOwnerWithOrganizationForCreate(user, request);
  await assertPlanSharingAllowedByOrgPolicy(targetOrganizationId);
  const contentChanged = existing.snapshotHash !== snapshot.snapshotHash;

  const promoted = await prisma.$transaction(async (tx) => {
    // `ownerType: 'USER'` also fences a concurrent promotion: only the first
    // move off the private owner wins, even when content is unchanged.
    const write = await tx.sharedPlan.updateMany({
      where: {
        id: existing.id,
        snapshotHash: existing.snapshotHash,
        ownerType: 'USER',
      },
      data: {
        ...ownerData,
        ...(contentChanged
          ? {
              ...planUpdateData(snapshot),
              remoteRevisionNumber: { increment: 1 },
            }
          : {}),
      },
    });
    if (write.count !== 1) {
      throw new PlanServiceError(409, 'Plan has changed since it was loaded');
    }
    const next = await tx.sharedPlan.findUnique({
      where: { id: existing.id },
      include: SHARED_PLAN_INCLUDE,
    });
    if (!next) {
      throw new PlanServiceError(404, 'Plan not found');
    }
    if (contentChanged) {
      await tx.sharedPlanRevision.create({
        data: buildRevisionCreateData(snapshot, {
          planId: existing.id,
          savedByUserId: user.id,
          action: 'UPDATE',
          remoteRevisionNumber: next.remoteRevisionNumber,
        }),
      });
    }
    if (request.commentThreads && request.commentThreads.length > 0) {
      await syncInboundCommentThreads(
        tx,
        existing.id,
        user.id,
        request.commentThreads,
      );
      const refreshed = await tx.sharedPlan.findUnique({
        where: { id: existing.id },
        include: SHARED_PLAN_INCLUDE,
      });
      if (!refreshed) {
        throw new PlanServiceError(404, 'Plan not found');
      }
      return refreshed;
    }
    return next;
  });

  // To everyone in the new audience this is a newly shared plan.
  await publishFeedItemForSharedPlan(
    feedScopeFromOwner(ownerData),
    promoted.id,
    'plan_shared',
  );
  await publishPlanDetailEvent(
    feedScopeFromOwner(ownerData),
    promoted.externalId,
    promoted.remoteRevisionNumber,
  );

  return toSharedPlanDetail(promoted, user);
}

/** Maximum number of a member's shared plans returned in one page. */
const MAX_MEMBER_SHARED_PLANS = 50;
/** Default page size for a member's shared plans. */
const DEFAULT_MEMBER_SHARED_PLANS = 10;

/** A single page of a member's shared plans plus the keyset cursor for the next. */
export interface MemberSharedPlansPage {
  items: SharedPlanSummary[];
  nextCursor: string | null;
}

/**
 * List the TEAM/ORGANIZATION-shared plans authored by `memberExternalId` and
 * scoped to the org identified by `orgExternalId`. The viewer (`user`) is
 * authorized as an org member first via `requireMembership`; non-members and the
 * subject's non-membership both resolve to a 404 `TeamServiceError`, so neither
 * is leaked. Private (USER-owned) plans are never returned, and team-owned plans
 * are constrained to teams belonging to both this org and the viewer to prevent
 * cross-org or cross-team leakage.
 *
 * Paged via a keyset cursor on `(updatedAt desc, externalId desc)`. A
 * malformed/absent cursor yields the first page; `nextCursor` is non-null only
 * when more rows remain.
 */
export async function listSharedPlansByMember(
  user: CurrentCanopyApiUser,
  orgExternalId: string,
  memberExternalId: string,
  opts: { limit?: number; cursor?: string; externalCursor?: string } = {},
): Promise<MemberSharedPlansPage> {
  const membership = await requireMembership(user.id, orgExternalId);
  const member = await resolveOrgMember(membership.orgId, memberExternalId);

  const teams = await prisma.organizationTeam.findMany({
    where: { organizationId: membership.orgId },
    select: { id: true },
  });
  const visibleTeamIds = teams
    .map((team) => team.id)
    .filter((teamId) => user.organizationTeamIds.includes(teamId));

  const limit = clampPageLimit(
    opts.limit,
    DEFAULT_MEMBER_SHARED_PLANS,
    MAX_MEMBER_SHARED_PLANS,
  );
  if (opts.cursor !== undefined && opts.externalCursor !== undefined) {
    throw new TeamServiceError(400, 'Only one plan cursor may be supplied');
  }
  let cursor = opts.cursor ? decodeKeysetCursor(opts.cursor) : null;
  if (opts.externalCursor !== undefined) {
    if (!isUuid(opts.externalCursor)) {
      throw new TeamServiceError(400, 'The member plan cursor is invalid');
    }
    const anchor = await prisma.sharedPlan.findFirst({
      where: {
        externalId: opts.externalCursor,
        createdByUserId: member.userId,
        AND: [
          {
            OR: [
              {
                ownerType: 'ORGANIZATION',
                ownerOrganizationId: membership.orgId,
              },
              {
                ownerType: 'TEAM',
                ownerOrganizationTeamId: { in: visibleTeamIds },
              },
            ],
          },
        ],
      },
      select: { externalId: true, updatedAt: true },
    });
    if (!anchor) {
      throw new TeamServiceError(400, 'The member plan cursor is invalid');
    }
    cursor = { ts: anchor.updatedAt.toISOString(), id: anchor.externalId };
  }

  const plans = await prisma.sharedPlan.findMany({
    where: {
      createdByUserId: member.userId,
      AND: [
        {
          OR: [
            {
              ownerType: 'ORGANIZATION',
              ownerOrganizationId: membership.orgId,
            },
            {
              ownerType: 'TEAM',
              ownerOrganizationTeamId: { in: visibleTeamIds },
            },
          ],
        },
        ...(cursor
          ? [
              {
                OR: [
                  { updatedAt: { lt: new Date(cursor.ts) } },
                  {
                    updatedAt: new Date(cursor.ts),
                    externalId: { lt: cursor.id },
                  },
                ],
              },
            ]
          : []),
      ],
    },
    include: SHARED_PLAN_INCLUDE,
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
  });

  const page = plans.slice(0, limit);
  const lastPlan = page[page.length - 1];
  const nextCursor =
    plans.length > limit && lastPlan
      ? encodeKeysetCursor({
          ts: lastPlan.updatedAt.toISOString(),
          id: lastPlan.externalId,
        })
      : null;

  await applySharedPlanCreatorOverrides(page);

  return {
    items: page.map((plan) => toSharedPlanSummary(plan, user)),
    nextCursor,
  };
}

const MAX_READABLE_SHARED_PLANS = 50;
const DEFAULT_READABLE_SHARED_PLANS = 10;

export interface ReadableSharedPlanSummary {
  id: string;
  title: string;
  shareScope: PlanShareScope;
  updatedAt: string;
}

export interface ReadableSharedPlansPage {
  items: ReadableSharedPlanSummary[];
  nextCursor: string | null;
}

/**
 * Lists plans owned by `organizationId` that `getSharedPlan` would allow this
 * user to read. Organization-owned plans require current organization
 * membership; team-owned plans require membership in a team belonging to the
 * requested organization.
 *
 * The same owner predicates used by `canReadSharedResource` are applied in the
 * database query before its stable `(updatedAt desc, externalId desc)` keyset
 * page. A final policy check keeps the list aligned with `getSharedPlan` even
 * if a legacy or malformed row violates the owner-scope predicates.
 */
export async function listReadableSharedPlans(
  user: CurrentCanopyApiUser,
  organizationId: number,
  opts: { limit?: number; cursor?: string } = {},
): Promise<ReadableSharedPlansPage> {
  const limit = clampPageLimit(
    opts.limit,
    DEFAULT_READABLE_SHARED_PLANS,
    MAX_READABLE_SHARED_PLANS,
  );
  const teams = await prisma.organizationTeam.findMany({
    where: { organizationId },
    select: { id: true },
  });
  const visibleTeamIds = teams
    .map((team) => team.id)
    .filter((teamId) => user.organizationTeamIds.includes(teamId));

  const readableOwnerScopes: Prisma.SharedPlanWhereInput[] = [];
  if (user.organizationIds.includes(organizationId)) {
    readableOwnerScopes.push({
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: organizationId,
    });
  }
  if (visibleTeamIds.length > 0) {
    readableOwnerScopes.push({
      ownerType: 'TEAM',
      ownerOrganizationTeamId: { in: visibleTeamIds },
    });
  }

  const visibilityWhere: Prisma.SharedPlanWhereInput = {
    OR: readableOwnerScopes,
  };
  let cursor: { ts: string; id: string } | null = null;
  if (opts.cursor !== undefined) {
    const decodedCursor = decodeKeysetCursor(opts.cursor);
    if (decodedCursor === null || !isCanonicalUuid(decodedCursor.id)) {
      throw new PlanServiceError(400, 'The plan cursor is invalid');
    }
    cursor = decodedCursor;
  }

  const where: Prisma.SharedPlanWhereInput = {
    AND: [
      visibilityWhere,
      ...(cursor === null
        ? []
        : [
            {
              OR: [
                { updatedAt: { lt: new Date(cursor.ts) } },
                {
                  updatedAt: new Date(cursor.ts),
                  externalId: { lt: cursor.id },
                },
              ],
            },
          ]),
    ],
  };

  const plans = await prisma.sharedPlan.findMany({
    where,
    select: {
      externalId: true,
      title: true,
      updatedAt: true,
      ownerType: true,
      ownerUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
      createdByUserId: true,
    },
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
  });

  const readablePlans = plans.filter((plan) => {
    if (!canReadSharedResource(user, plan)) return false;
    if (plan.ownerType === 'ORGANIZATION') {
      return (
        plan.ownerOrganizationId === organizationId &&
        user.organizationIds.includes(organizationId)
      );
    }
    if (plan.ownerType === 'TEAM') {
      return (
        plan.ownerOrganizationTeamId !== null &&
        visibleTeamIds.includes(plan.ownerOrganizationTeamId)
      );
    }
    return false;
  });
  const page = readablePlans.slice(0, limit);
  const lastPlan = page[page.length - 1];

  return {
    items: page.map((plan) => ({
      id: plan.externalId,
      title: plan.title,
      shareScope:
        plan.ownerType === 'ORGANIZATION'
          ? 'organization'
          : plan.ownerType === 'TEAM'
            ? 'team'
            : 'private',
      updatedAt: plan.updatedAt.toISOString(),
    })),
    nextCursor:
      readablePlans.length > limit && lastPlan !== undefined
        ? encodeKeysetCursor({
            ts: lastPlan.updatedAt.toISOString(),
            id: lastPlan.externalId,
          })
        : null,
  };
}

/**
 * Lightweight columns for implemented-plan summary rows.
 */
const APPROVED_PLAN_SUMMARY_SELECT = {
  externalId: true,
  title: true,
  reviewStatus: true,
  planVersion: true,
  implementationStartedAt: true,
  updatedAt: true,
} as const;

/**
 * Columns of a telemetry `Plan` needed to authorize a viewer, render the
 * read-only approved-plan view, and rebuild the AAD for body decryption. The
 * owner-scope columns are exactly the AAD inputs frozen at ingest time.
 */
const APPROVED_PLAN_DETAIL_SELECT = {
  ...APPROVED_PLAN_SUMMARY_SELECT,
  encryptedBody: true,
  keyVersion: true,
  createdByUserId: true,
  createdByUser: { select: { name: true, image: true } },
  ownerType: true,
  ownerUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
  // The team's owning org id, so a TEAM-owned approved plan keys its creator's
  // org-scoped profile override to the right org.
  ownerOrganizationTeam: { select: { organizationId: true } },
} as const;

type ApprovedPlanSummaryRecord = Prisma.PlanGetPayload<{
  select: typeof APPROVED_PLAN_SUMMARY_SELECT;
}>;

type ApprovedPlanDetailRecord = Prisma.PlanGetPayload<{
  select: typeof APPROVED_PLAN_DETAIL_SELECT;
}>;

function toApprovedPlanSummary(
  plan: ApprovedPlanSummaryRecord,
): ApprovedPlanSummary {
  if (!plan.implementationStartedAt) {
    throw new PlanServiceError(404, 'Plan not found');
  }

  return {
    id: plan.externalId,
    title: plan.title,
    reviewStatus: plan.reviewStatus,
    planVersion: plan.planVersion,
    implementationStartedAt: plan.implementationStartedAt.toISOString(),
    updatedAt: plan.updatedAt.toISOString(),
  };
}

/**
 * Decrypt an approved plan's stored body. Returns the empty string when no body
 * was synced or decryption fails (e.g. missing key version) — a non-decryptable
 * body must never surface as an error to the viewer, who simply sees a
 * "no content" state. Decrypt failures are logged for operators.
 */
function decryptApprovedPlanBody(
  plan: ApprovedPlanDetailRecord,
  env: TelemetryEnv,
): string {
  if (!plan.encryptedBody || !plan.keyVersion) {
    return '';
  }
  try {
    return decryptTelemetryBody(plan.encryptedBody, plan.keyVersion, plan, env);
  } catch (error) {
    logger.error('Failed to decrypt approved plan body', {
      planExternalId: plan.externalId,
      error,
    });
    return '';
  }
}

/**
 * Read a single approved (telemetry) `Plan` for `user`, decrypting its body.
 * The viewer is authorized against the plan's frozen owner scope exactly like
 * `getSharedPlan`: USER-private plans are owner-only, while TEAM/ORG plans are
 * readable by members (via `organizationTeamIds` / `organizationIds`). Unknown
 * or forbidden plans both resolve to a 404 `PlanServiceError`, so existence is
 * never leaked.
 */
export async function getApprovedPlanForViewer(
  user: CurrentCanopyApiUser,
  planExternalId: string,
  env: TelemetryEnv = process.env,
  accessMode: ResourceAccessMode = 'standard',
): Promise<ApprovedPlanDetail> {
  if (!isUuid(planExternalId)) {
    throw new PlanServiceError(404, 'Plan not found');
  }

  const plan = await prisma.plan.findFirst({
    where: {
      externalId: planExternalId,
      implementationStartedAt: { not: null },
    },
    select: APPROVED_PLAN_DETAIL_SELECT,
  });
  if (!plan || !canReadSharedResource(user, plan, accessMode)) {
    throw new PlanServiceError(404, 'Plan not found');
  }

  // Overlay the org-scoped profile override on the author name **and** avatar
  // when the plan is owned by a single org (ORG directly, or the team's owning
  // org). USER-owned approved plans keep the author's real global identity.
  const author = await applyApprovedPlanAuthorOverride(plan);

  return {
    ...toApprovedPlanSummary(plan),
    content: decryptApprovedPlanBody(plan, env),
    author,
  };
}

/**
 * Resolve the effective (override-applied) author identity for an approved plan
 * detail. Applies the owning org's per-member override to both name and image;
 * returns the author's global identity unchanged for USER-owned plans or when
 * the member has no override.
 */
async function applyApprovedPlanAuthorOverride(
  plan: ApprovedPlanDetailRecord,
): Promise<ApprovedPlanAuthor> {
  const globalName = plan.createdByUser.name;
  const current: EffectiveProfile = {
    name: globalName,
    image: plan.createdByUser.image,
  };
  let orgId: number | null = null;
  if (plan.ownerType === 'ORGANIZATION') {
    orgId = plan.ownerOrganizationId ?? null;
  } else if (plan.ownerType === 'TEAM') {
    orgId = plan.ownerOrganizationTeam?.organizationId ?? null;
  }
  if (orgId === null) {
    return { name: globalName, image: current.image };
  }
  const overrides = await resolveOrgProfileOverrides(orgId, [
    plan.createdByUserId,
  ]);
  const effective = applyProfileOverride(
    current,
    overrides.get(plan.createdByUserId),
  );
  // The byline name is contractually non-null; an override never clears a
  // member's name below their real global value, so fall back defensively.
  return { name: effective.name ?? globalName, image: effective.image };
}

/** Maximum number of a member's approved plans returned in one page. */
const MAX_MEMBER_APPROVED_PLANS = 50;
/** Default page size for a member's approved plans. */
const DEFAULT_MEMBER_APPROVED_PLANS = 10;

/** A single page of a member's approved plans plus the cursor for the next. */
export interface MemberApprovedPlansPage {
  items: ApprovedPlanSummary[];
  nextCursor: string | null;
}

/**
 * List the TEAM/ORGANIZATION-scoped approved (telemetry) plans authored by
 * `memberExternalId` within the org identified by `orgExternalId`, restricted to
 * plans whose implementation has started. Authorization mirrors
 * `listSharedPlansByMember`: the viewer is an org member (`requireMembership`),
 * team-owned plans are constrained to teams visible to the viewer, and
 * private (USER-owned) plans are never returned. Summaries only — bodies are
 * decrypted on demand via `getApprovedPlanForViewer`.
 *
 * Paged via a keyset cursor on `(implementationStartedAt desc, externalId desc)`.
 */
export async function listApprovedPlansByMember(
  user: CurrentCanopyApiUser,
  orgExternalId: string,
  memberExternalId: string,
  opts: { limit?: number; cursor?: string } = {},
): Promise<MemberApprovedPlansPage> {
  const membership = await requireMembership(user.id, orgExternalId);
  const member = await resolveOrgMember(membership.orgId, memberExternalId);

  const teams = await prisma.organizationTeam.findMany({
    where: { organizationId: membership.orgId },
    select: { id: true },
  });
  const visibleTeamIds = teams
    .map((team) => team.id)
    .filter((teamId) => user.organizationTeamIds.includes(teamId));

  const limit = clampPageLimit(
    opts.limit,
    DEFAULT_MEMBER_APPROVED_PLANS,
    MAX_MEMBER_APPROVED_PLANS,
  );
  const cursor = opts.cursor ? decodeKeysetCursor(opts.cursor) : null;

  const plans = await prisma.plan.findMany({
    where: {
      createdByUserId: member.userId,
      implementationStartedAt: { not: null },
      AND: [
        {
          OR: [
            {
              ownerType: 'ORGANIZATION',
              ownerOrganizationId: membership.orgId,
            },
            {
              ownerType: 'TEAM',
              ownerOrganizationTeamId: { in: visibleTeamIds },
            },
          ],
        },
        ...(cursor
          ? [
              {
                OR: [
                  { implementationStartedAt: { lt: new Date(cursor.ts) } },
                  {
                    implementationStartedAt: new Date(cursor.ts),
                    externalId: { lt: cursor.id },
                  },
                ],
              },
            ]
          : []),
      ],
    },
    select: APPROVED_PLAN_SUMMARY_SELECT,
    orderBy: [{ implementationStartedAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
  });

  const page = plans.slice(0, limit);
  const lastPlan = page[page.length - 1];
  const nextCursor =
    plans.length > limit && lastPlan?.implementationStartedAt
      ? encodeKeysetCursor({
          ts: lastPlan.implementationStartedAt.toISOString(),
          id: lastPlan.externalId,
        })
      : null;

  return {
    items: page.map(toApprovedPlanSummary),
    nextCursor,
  };
}

export async function getSharedPlan(
  user: CurrentCanopyApiUser,
  planId: string,
  accessMode: ResourceAccessMode = 'standard',
): Promise<SharedPlanDetail> {
  const plan = await loadSharedPlan(planId);
  if (!plan || !canReadSharedResource(user, plan, accessMode)) {
    throw new PlanServiceError(404, 'Plan not found');
  }
  await applySharedPlanCreatorOverrides([plan]);
  return toSharedPlanDetail(plan, user, accessMode);
}

/** Canonical comment identities for a reader already authorized on the parent. */
export async function listSharedPlanCommentIdentities(
  user: CurrentCanopyApiUser,
  planId: string,
): Promise<
  {
    externalId: string;
    clientThreadId: string;
    comments: { externalId: string; clientCommentId: string }[];
  }[]
> {
  await loadReadableSharedPlanRecord(user, planId);
  return prisma.sharedPlanCommentThread.findMany({
    where: { plan: { externalId: planId } },
    select: {
      externalId: true,
      clientThreadId: true,
      comments: { select: { externalId: true, clientCommentId: true } },
    },
  });
}

/**
 * Load the raw `SharedPlanRecord` (owner columns included) for a viewer with
 * read access, throwing `PlanServiceError(404)` for unknown/forbidden plans so
 * existence is never leaked. Used by the realtime stream routes, which need the
 * owner columns to derive the `TelemetryRollupScope` for `streamRealtime`.
 */
export async function loadReadableSharedPlanRecord(
  user: CurrentCanopyApiUser,
  planId: string,
  accessMode: ResourceAccessMode = 'standard',
): Promise<SharedPlanRecord> {
  const plan = await loadSharedPlan(planId);
  if (!plan || !canReadSharedResource(user, plan, accessMode)) {
    throw new PlanServiceError(404, 'Plan not found');
  }
  return plan;
}

const SHARED_PLAN_OWNER_SELECT = {
  ownerType: true,
  ownerUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
  createdByUserId: true,
} satisfies Prisma.SharedPlanSelect;

type SharedPlanOwner = Prisma.SharedPlanGetPayload<{
  select: typeof SHARED_PLAN_OWNER_SELECT;
}>;

/**
 * The owner columns of a plan the viewer can still read, for a plan stream's
 * recheck (CAN-9502): the access check without the plan content or comments.
 * Unknown and forbidden plans throw `PlanServiceError(404)`, as
 * {@link loadReadableSharedPlanRecord} does.
 */
export async function loadReadableSharedPlanOwner(
  user: CurrentCanopyApiUser,
  planId: string,
  accessMode: ResourceAccessMode = 'standard',
): Promise<SharedPlanOwner> {
  const plan = isUuid(planId)
    ? await prisma.sharedPlan.findUnique({
        where: { externalId: planId },
        select: SHARED_PLAN_OWNER_SELECT,
      })
    : null;
  if (!plan || !canReadSharedResource(user, plan, accessMode)) {
    throw new PlanServiceError(404, 'Plan not found');
  }
  return plan;
}

export async function updateSharedPlan(
  user: CurrentCanopyApiUser,
  planId: string,
  bodyText: string,
  accessMode: ResourceAccessMode = 'standard',
): Promise<SharedPlanDetail> {
  const plan = await loadSharedPlan(planId);
  if (!plan || !canReadSharedResource(user, plan, accessMode)) {
    throw new PlanServiceError(404, 'Plan not found');
  }
  if (!canMutateSharedResource(user, plan, accessMode)) {
    throw new PlanServiceError(
      403,
      'You do not have permission to modify this plan',
    );
  }

  // This write reuses the plan's stored owner; a corrupt owner row fails
  // closed with the uniform 404.
  const ownerOrg = existingSharedResourceOwnerOrg(plan);
  if (ownerOrg.kind === 'unresolvable') {
    throw new PlanServiceError(404, 'Plan not found');
  }
  await assertPlanSharingAllowedByOrgPolicy(sharedPlanOwningOrgId(plan));

  const request = parseUpdateRequestBody(
    bodyText,
  ) satisfies SharedPlanUpdateRequest;
  if (request.expectedSnapshotHash !== plan.snapshotHash) {
    throw new PlanServiceError(409, 'Plan has changed since it was loaded');
  }

  const snapshot = buildSharedPlanRevisionSnapshot(request);
  if (snapshot.snapshotHash === plan.snapshotHash) {
    // Plan content is unchanged, but comments (excluded from the snapshot
    // hash) may still need merging.
    if (request.commentThreads && request.commentThreads.length > 0) {
      return mergeCommentsOnly(user, plan, request.commentThreads, accessMode);
    }
    return toSharedPlanDetail(plan, user, accessMode);
  }

  const updated = await prisma.$transaction(async (tx) => {
    const write = await tx.sharedPlan.updateMany({
      where: {
        id: plan.id,
        snapshotHash: request.expectedSnapshotHash,
      },
      data: {
        ...planUpdateData(snapshot),
        remoteRevisionNumber: { increment: 1 },
      },
    });
    if (write.count !== 1) {
      throw new PlanServiceError(409, 'Plan has changed since it was loaded');
    }

    const next = await tx.sharedPlan.findUnique({
      where: { id: plan.id },
      include: SHARED_PLAN_INCLUDE,
    });
    if (!next) {
      throw new PlanServiceError(404, 'Plan not found');
    }

    await tx.sharedPlanRevision.create({
      data: buildRevisionCreateData(snapshot, {
        planId: plan.id,
        savedByUserId: user.id,
        action: 'UPDATE',
        remoteRevisionNumber: next.remoteRevisionNumber,
      }),
    });

    if (request.commentThreads && request.commentThreads.length > 0) {
      await syncInboundCommentThreads(
        tx,
        plan.id,
        user.id,
        request.commentThreads,
      );
      const refreshed = await tx.sharedPlan.findUnique({
        where: { id: plan.id },
        include: SHARED_PLAN_INCLUDE,
      });
      if (!refreshed) {
        throw new PlanServiceError(404, 'Plan not found');
      }
      return refreshed;
    }

    return next;
  });

  // Post-commit, best-effort: a content change to an already-shared plan emits
  // `plan_updated` (comment-only / no-op updates returned earlier and never
  // reach here). Owner scope is fixed at share time, so derive it from `plan`.
  await publishFeedItemForSharedPlan(
    feedScopeFromOwner(plan),
    plan.id,
    'plan_updated',
  );
  await publishPlanDetailEvent(
    feedScopeFromOwner(plan),
    plan.externalId,
    updated.remoteRevisionNumber,
  );

  return toSharedPlanDetail(updated, user, accessMode);
}

/** A shared plan as it was when `deleteSharedPlanRecord` removed it. */
export interface DeletedSharedPlan {
  externalId: string;
  clientLocalPlanId: string;
  localRevisionNumber: number;
  remoteRevisionNumber: number;
  snapshotHash: string;
  ownerType: SharedPlanRecord['ownerType'];
  /** The team or organization `externalId`; null for a private plan. */
  audienceExternalId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Stop sharing a plan (CAN-5904): hard-delete the `SharedPlan` row. Its
 * revisions, comment threads and any profile artifact that publishes it go
 * with it by cascade, and the `plan_shared` / `plan_updated` feed cards are
 * derived from the live row, so they drop on the next feed query. Sharing the
 * plan again creates a new row with a new `externalId`.
 *
 * Creator-only, as `deleteSharedRun` is: missing and someone else's plans
 * answer the same 404, so existence never leaks. Read access is not
 * required, so a creator who left the plan's team or organization can still
 * stop sharing it, and the owner's org is not rechecked.
 * `expectedRemoteRevisionNumber`, when given, must match the stored revision
 * (409 otherwise); the desktop REST path passes none, so a stale local
 * revision never blocks an unshare.
 */
export async function deleteSharedPlanRecord(
  user: CurrentCanopyApiUser,
  planId: string,
  options: { expectedRemoteRevisionNumber?: number } = {},
): Promise<DeletedSharedPlan> {
  const plan = await loadSharedPlan(planId);
  if (!plan || !canMutateSharedResource(user, plan)) {
    throw new PlanServiceError(404, 'Plan not found');
  }
  const expected = options.expectedRemoteRevisionNumber;
  if (expected !== undefined && expected !== plan.remoteRevisionNumber) {
    throw new PlanServiceError(409, 'Plan has changed since it was loaded');
  }

  const deleted = await prisma.sharedPlan.deleteMany({
    where: {
      id: plan.id,
      ...(expected === undefined ? {} : { remoteRevisionNumber: expected }),
    },
  });
  if (deleted.count !== 1) {
    // A concurrent delete removed it, or a concurrent update moved its revision.
    throw expected === undefined
      ? new PlanServiceError(404, 'Plan not found')
      : new PlanServiceError(409, 'Plan has changed since it was loaded');
  }

  // Post-commit, best-effort (the publisher swallows its own errors): open
  // viewers refetch, get 404 and lose access right away.
  await publishPlanDetailEvent(
    feedScopeFromOwner(plan),
    plan.externalId,
    plan.remoteRevisionNumber,
  );

  return {
    externalId: plan.externalId,
    clientLocalPlanId: plan.clientLocalPlanId,
    localRevisionNumber: plan.localRevisionNumber,
    remoteRevisionNumber: plan.remoteRevisionNumber,
    snapshotHash: plan.snapshotHash,
    ownerType: plan.ownerType,
    audienceExternalId:
      plan.ownerType === 'TEAM'
        ? (plan.ownerOrganizationTeam?.externalId ?? null)
        : plan.ownerType === 'ORGANIZATION'
          ? (plan.ownerOrganization?.externalId ?? null)
          : null,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}

/** `deleteSharedPlanRecord` for the REST route: answers `{ unshared: true }`. */
export async function deleteSharedPlan(
  user: CurrentCanopyApiUser,
  planId: string,
): Promise<SharedPlanUnshareResult> {
  await deleteSharedPlanRecord(user, planId);
  return { unshared: true };
}

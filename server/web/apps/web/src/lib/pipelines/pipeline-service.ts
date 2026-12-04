import {
  LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE,
  type LibraryCreateOptions,
  type LibraryDeleteOptions,
  type LibraryUpdateOptions,
} from '@/lib/shared-resources/library-create-receipt';
import {
  buildPipelineVisibilityWhere,
  canPublishSharedResource,
  canMutatePipeline,
  canReadPipeline,
  isEffectiveOrganizationTeamUser,
  isOrganizationMember,
  type CurrentCanopyApiUser,
  type ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import {
  type ApiPipelineTriggerType,
  type PipelineApiDetail,
  type PipelineApiItem,
  type PipelineApiListQuery,
  type PipelineApiListResponse,
  type PipelineSummaryRecord,
  type PipelineWithCreatorRecord,
  hasStoredPipelineDerivedFields,
  pipelineDerivedFieldsForSave,
  type PipelineShareScope,
  toPipelineOwnerApi,
  toPipelineApiDetail,
  toPipelineApiItem,
} from '@/lib/pipelines/pipeline-api';
import {
  TeamServiceError,
  requireMembership,
  resolveOrgMember,
} from '@/lib/teams/team-service';
import { applyOrgNameOverridesByOwningOrg } from '@/lib/teams/profile-overrides';
import {
  PipelineParseError,
  assertPipelineContentWritable,
  parsePipelineMetadata,
} from '@/lib/pipelines/pipeline-parser';
import {
  PIPELINE_INCLUDE,
  toPrismaTriggerType,
} from '@/lib/pipelines/pipeline-prisma';
import { buildPipelineRevisionCreateData } from '@/lib/pipelines/pipeline-revisions';
import { hashRawPipeline } from '@/lib/pipelines/pipeline-revisions';
import { isUuid } from '@/lib/uuid';
import {
  pipelineSharePath,
  type PipelineDistributionMode,
  type PipelinePackageSummary,
  type SharedPipelinePublicShareInfo,
} from '@canopy/protocol/pipelines';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
} from '@/lib/pagination/keyset-cursor';
import { clampPageLimit } from '@/lib/pagination/page-limit';
import { LIVE_OWNER_ORGANIZATION_FILTER } from '@/lib/shared-resources/owner-organization-visibility';
import {
  existingSharedResourceOwnerOrg,
  PUBLISHER_ROLE_REFUSAL,
  sharedByUserIdForCreate,
  sharedByUserIdUpdate,
  sharedResourceRefusalBody,
  type SharedResourceRefusalBody,
} from '@/lib/shared-resources/shared-resource-auth';
import { recordShareEvent } from '@/lib/share-analytics/share-analytics-service';
import {
  notifySharedItemUpdated,
  type SharedItemUpdateTrigger,
} from '@/lib/shared-item-updates/notify-service';
import type { Pipeline, Prisma } from '../../../generated/client';
import {
  applyPipelinePackageAttachment,
  pinPipelinePackageForPublicShare,
  summarizePipelinePackage,
  PipelinePackageMemberSecretError,
  PipelinePackageServiceError,
} from './pipeline-package-service';
import { toPipelinePackageSummary } from './pipeline-package-summary';

interface ParsedCreateRequest {
  rawPipeline: string;
  shareScope: PipelineShareScope;
  teamId?: string;
  organizationId?: string;
  distributionMode: PipelineDistributionMode;
  committedPackageUploadId?: string;
}

interface ParsedUpdateRequest {
  rawPipeline: string;
  expectedContentHash?: string;
  shareScope?: PipelineShareScope;
  teamId?: string;
  organizationId?: string;
  distributionMode: PipelineDistributionMode;
  committedPackageUploadId?: string;
  preservePackage?: boolean;
  revokePublicShare?: { externalId: string; updatedAt: Date };
}

interface ParsedListQuery extends PipelineApiListQuery {
  limit: number;
  q?: string;
}

interface DecodedCursor {
  updatedAt: Date;
  id: string;
}

interface PipelineOwnerCreateData {
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION';
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
}

interface PipelineOwnerIdentity {
  ownerType?: 'USER' | 'TEAM' | 'ORGANIZATION' | null;
  ownerUserId?: number | null;
  ownerOrganizationTeamId?: number | null;
  ownerOrganizationId?: number | null;
}

function pipelineShareAudience(
  owner: Pick<PipelineOwnerIdentity, 'ownerType'>,
): 'TEAM' | 'ORGANIZATION' | null {
  if (owner.ownerType === 'TEAM') return 'TEAM';
  if (owner.ownerType === 'ORGANIZATION') return 'ORGANIZATION';
  return null;
}

function recordPipelineScopedShareEvent(
  eventType: 'PUBLISHED' | 'REVOKED',
  resource: Pick<PipelineWithCreatorRecord, 'ownerType' | 'externalId'>,
  actorUserId: number,
): void {
  const audience = pipelineShareAudience(resource);
  if (!audience) return;
  void recordShareEvent({
    entityType: 'PIPELINE',
    eventType,
    surface: 'API',
    audience,
    entityExternalId: resource.externalId,
    actorUserId,
  });
}

function recordPipelineOwnerTransition(
  previous: PipelineOwnerIdentity,
  next: PipelineOwnerIdentity,
  updated: Pick<PipelineWithCreatorRecord, 'id' | 'externalId'>,
  actorUserId: number,
): void {
  const ownerChanged =
    previous.ownerType !== next.ownerType ||
    previous.ownerUserId !== next.ownerUserId ||
    previous.ownerOrganizationTeamId !== next.ownerOrganizationTeamId ||
    previous.ownerOrganizationId !== next.ownerOrganizationId;
  if (!ownerChanged) return;

  const nextAudience = pipelineShareAudience(next);
  const previousAudience = pipelineShareAudience(previous);
  if (nextAudience) {
    void recordShareEvent({
      entityType: 'PIPELINE',
      eventType: 'PUBLISHED',
      surface: 'API',
      audience: nextAudience,
      entityExternalId: updated.externalId,
      pipelineId: updated.id,
      actorUserId,
    });
  }
  if (previousAudience) {
    void recordShareEvent({
      entityType: 'PIPELINE',
      eventType: 'REVOKED',
      surface: 'API',
      audience: previousAudience,
      entityExternalId: updated.externalId,
      pipelineId: updated.id,
      actorUserId,
    });
  }
}

/**
 * Tell installers a pipeline they installed has new content. Runs after the
 * owner's write commits. Scheduling must never fail that save.
 */
function schedulePipelineUpdateNotification(
  pipelineId: number,
  contentHash: string,
  actorUserId: number,
  trigger: SharedItemUpdateTrigger,
): void {
  try {
    notifySharedItemUpdated({
      kind: 'pipeline',
      itemId: pipelineId,
      contentHash,
      actorUserId,
      trigger,
    });
  } catch {
    // The notify service already swallows its own failures.
  }
}

const VALID_SHARE_SCOPES: readonly PipelineShareScope[] = [
  'private',
  'team',
  'organization',
];
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const QUERY_MODE_INSENSITIVE = 'insensitive' as const;

export class PipelineServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** Route body when the refusal carries more than its message. */
    public readonly body?: SharedResourceRefusalBody,
  ) {
    super(message);
    this.name = 'PipelineServiceError';
  }
}

function translatePipelinePackageError(error: unknown): never {
  if (error instanceof PipelinePackageMemberSecretError)
    throw new PipelineServiceError(error.status, error.message, error.body);
  if (error instanceof PipelinePackageServiceError) {
    throw new PipelineServiceError(error.status, error.message);
  }
  throw error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isForeignKeyConstraintError(error: unknown): boolean {
  return isRecord(error) && error.code === 'P2003';
}

function hasOwn(object: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isPipelineShareScope(value: unknown): value is PipelineShareScope {
  switch (value) {
    case 'private':
    case 'team':
    case 'organization':
      return true;
    default:
      return false;
  }
}

function parseLimit(value: string | null): number {
  if (value == null || value === '') {
    return DEFAULT_LIMIT;
  }

  if (!/^\d+$/.test(value)) {
    throw new PipelineServiceError(
      400,
      `limit must be an integer between 1 and ${MAX_LIMIT}`,
    );
  }

  const limit = Number.parseInt(value, 10);

  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new PipelineServiceError(
      400,
      `limit must be an integer between 1 and ${MAX_LIMIT}`,
    );
  }

  return limit;
}

function parseTriggerType(
  value: string | null,
): ApiPipelineTriggerType | undefined {
  if (!value) {
    return undefined;
  }

  switch (value) {
    case 'dispatch':
    case 'plan_ready':
    case 'task_ready':
    case 'workflow':
      return value;
    default:
      throw new PipelineServiceError(
        400,
        'triggerType must be dispatch, plan_ready, task_ready, or workflow',
      );
  }
}

function parseListQuery(searchParams: URLSearchParams): ParsedListQuery {
  const createdBy = searchParams.get('createdBy');
  const q = searchParams.get('q')?.trim();
  const trimmedCreatedBy = createdBy?.trim();

  if (
    trimmedCreatedBy &&
    trimmedCreatedBy !== 'me' &&
    !isUuid(trimmedCreatedBy)
  ) {
    throw new PipelineServiceError(
      400,
      'createdBy must be "me" or a valid user UUID',
    );
  }

  return {
    limit: parseLimit(searchParams.get('limit')),
    cursor: searchParams.get('cursor') ?? undefined,
    q: q || undefined,
    triggerType: parseTriggerType(searchParams.get('triggerType')),
    createdBy: trimmedCreatedBy || undefined,
  };
}

function decodeCursor(cursor: string): DecodedCursor {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );

    if (!isRecord(parsed)) {
      throw new Error('Invalid cursor');
    }

    const updatedAtValue = parsed.updatedAt;
    const idValue = parsed.id;

    if (
      typeof updatedAtValue !== 'string' ||
      typeof idValue !== 'string' ||
      !isUuid(idValue)
    ) {
      throw new Error('Invalid cursor');
    }

    const updatedAt = new Date(updatedAtValue);

    if (Number.isNaN(updatedAt.getTime())) {
      throw new Error('Invalid cursor');
    }

    return { updatedAt, id: idValue };
  } catch {
    throw new PipelineServiceError(
      400,
      'cursor must be a valid pagination cursor',
    );
  }
}

function encodeCursor(updatedAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ updatedAt: updatedAt.toISOString(), id }),
    'utf8',
  ).toString('base64url');
}

function parseShareScope(value: unknown): PipelineShareScope {
  if (value === undefined) {
    return 'private';
  }

  if (isPipelineShareScope(value)) {
    return value;
  }

  throw new PipelineParseError(
    `shareScope must be one of: ${VALID_SHARE_SCOPES.join(', ')}`,
  );
}

function parseOptionalUuid(
  value: unknown,
  fieldName: 'teamId' | 'organizationId' | 'committedPackageUploadId',
): string | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    return undefined;
  }

  if (!isUuid(value)) {
    throw new PipelineParseError(`${fieldName} must be a valid UUID`);
  }

  return value;
}

function parseExpectedContentHash(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new PipelineParseError(
      'expectedContentHash must be a non-empty string',
    );
  }
  return value;
}

function parseRevokePublicShare(
  value: unknown,
): ParsedUpdateRequest['revokePublicShare'] {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    typeof value.externalId !== 'string' ||
    !isUuid(value.externalId) ||
    typeof value.updatedAt !== 'string'
  ) {
    throw new PipelineParseError(
      'revokePublicShare must carry a valid externalId and updatedAt',
    );
  }
  const updatedAt = new Date(value.updatedAt);
  if (Number.isNaN(updatedAt.getTime())) {
    throw new PipelineParseError(
      'revokePublicShare must carry a valid externalId and updatedAt',
    );
  }
  return { externalId: value.externalId, updatedAt };
}

function parseCreateRequestBody(bodyText: string): ParsedCreateRequest {
  if (!bodyText.trim()) {
    throw new PipelineParseError('Workflow content cannot be empty');
  }

  try {
    const parsedBody: unknown = JSON.parse(bodyText);

    if (isRecord(parsedBody) && hasOwn(parsedBody, 'rawPipeline')) {
      if (typeof parsedBody.rawPipeline !== 'string') {
        throw new PipelineParseError('rawPipeline must be a string');
      }

      const shareScope = parseShareScope(parsedBody.shareScope);
      const teamId = parseOptionalUuid(parsedBody.teamId, 'teamId');
      const organizationId = parseOptionalUuid(
        parsedBody.organizationId,
        'organizationId',
      );
      const distributionMode = parseDistributionMode(
        parsedBody.distributionMode,
      );
      const committedPackageUploadId = parseOptionalUuid(
        parsedBody.committedPackageUploadId,
        'committedPackageUploadId',
      );
      validatePackageWriteFields(distributionMode, committedPackageUploadId);

      if (shareScope === 'team' && !teamId) {
        throw new PipelineParseError(
          'teamId is required when shareScope is "team"',
        );
      }
      if (shareScope === 'organization' && !organizationId) {
        throw new PipelineParseError(
          'organizationId is required when shareScope is "organization"',
        );
      }

      return {
        rawPipeline: parsedBody.rawPipeline,
        shareScope,
        teamId: shareScope === 'team' ? teamId : undefined,
        organizationId:
          shareScope === 'organization' ? organizationId : undefined,
        distributionMode,
        committedPackageUploadId,
      };
    }
  } catch (error) {
    if (error instanceof PipelineParseError) {
      throw error;
    }
  }

  return {
    rawPipeline: bodyText,
    shareScope: 'private',
    distributionMode: 'definition_only',
  };
}

function parseDistributionMode(value: unknown): PipelineDistributionMode {
  if (value === undefined || value === 'definition_only')
    return 'definition_only';
  if (value === 'package') return 'package';
  throw new PipelineParseError(
    'distributionMode must be "package" or "definition_only"',
  );
}

function validatePackageWriteFields(
  distributionMode: PipelineDistributionMode,
  committedPackageUploadId: string | undefined,
): void {
  if (distributionMode === 'package' && !committedPackageUploadId) {
    throw new PipelineParseError(
      'committedPackageUploadId is required for package distribution',
    );
  }
  if (distributionMode === 'definition_only' && committedPackageUploadId) {
    throw new PipelineParseError(
      'definition_only pipelines cannot include committedPackageUploadId',
    );
  }
}

function parseUpdateRequestBody(bodyText: string): ParsedUpdateRequest {
  if (!bodyText.trim()) {
    throw new PipelineParseError('Workflow content cannot be empty');
  }

  try {
    const parsedBody: unknown = JSON.parse(bodyText);

    if (isRecord(parsedBody) && hasOwn(parsedBody, 'rawPipeline')) {
      if (typeof parsedBody.rawPipeline !== 'string') {
        throw new PipelineParseError('rawPipeline must be a string');
      }

      const distributionMode = parseDistributionMode(
        parsedBody.distributionMode,
      );
      const shareScope =
        parsedBody.shareScope === undefined
          ? undefined
          : parseShareScope(parsedBody.shareScope);
      const teamId = parseOptionalUuid(parsedBody.teamId, 'teamId');
      const organizationId = parseOptionalUuid(
        parsedBody.organizationId,
        'organizationId',
      );
      if (shareScope === 'team' && !teamId) {
        throw new PipelineParseError(
          'teamId is required when shareScope is "team"',
        );
      }
      if (shareScope === 'organization' && !organizationId) {
        throw new PipelineParseError(
          'organizationId is required when shareScope is "organization"',
        );
      }
      const committedPackageUploadId = parseOptionalUuid(
        parsedBody.committedPackageUploadId,
        'committedPackageUploadId',
      );
      validatePackageWriteFields(distributionMode, committedPackageUploadId);
      return {
        rawPipeline: parsedBody.rawPipeline,
        expectedContentHash: parseExpectedContentHash(
          parsedBody.expectedContentHash,
        ),
        shareScope,
        teamId: shareScope === 'team' ? teamId : undefined,
        organizationId:
          shareScope === 'organization' ? organizationId : undefined,
        distributionMode,
        committedPackageUploadId,
        ...(parsedBody.preservePackage === true
          ? { preservePackage: true }
          : {}),
        revokePublicShare: parseRevokePublicShare(parsedBody.revokePublicShare),
      };
    }
  } catch (error) {
    if (error instanceof PipelineParseError) {
      throw error;
    }
  }

  return { rawPipeline: bodyText, distributionMode: 'definition_only' };
}

async function resolvePipelineOwnerForCreate(
  user: CurrentCanopyApiUser,
  body: ParsedCreateRequest,
): Promise<PipelineOwnerCreateData> {
  switch (body.shareScope) {
    case 'private':
      return {
        ownerType: 'USER',
        ownerUserId: user.id,
        ownerOrganizationTeamId: null,
        ownerOrganizationId: null,
      };
    case 'team': {
      if (!canPublishSharedResource(user)) {
        throw new PipelineServiceError(
          403,
          'You do not have permission to publish shared workflows',
          sharedResourceRefusalBody(
            'You do not have permission to publish shared workflows',
            undefined,
            PUBLISHER_ROLE_REFUSAL,
          ),
        );
      }

      if (!body.teamId) {
        throw new PipelineServiceError(
          400,
          'teamId is required when shareScope is "team"',
        );
      }

      const team = await prisma.organizationTeam.findUnique({
        where: { externalId: body.teamId },
        select: {
          id: true,
          organizationId: true,
        },
      });

      if (!team) {
        throw new PipelineServiceError(400, 'Organization team not found');
      }

      if (!isEffectiveOrganizationTeamUser(user, team)) {
        throw new PipelineServiceError(
          400,
          'You do not have permission to share with this team',
        );
      }

      return {
        ownerType: 'TEAM',
        ownerUserId: null,
        ownerOrganizationTeamId: team.id,
        ownerOrganizationId: null,
      };
    }
    case 'organization': {
      if (!canPublishSharedResource(user)) {
        throw new PipelineServiceError(
          403,
          'You do not have permission to publish shared workflows',
          sharedResourceRefusalBody(
            'You do not have permission to publish shared workflows',
            undefined,
            PUBLISHER_ROLE_REFUSAL,
          ),
        );
      }

      if (!body.organizationId) {
        throw new PipelineServiceError(
          400,
          'organizationId is required when shareScope is "organization"',
        );
      }

      const organization = await prisma.organization.findUnique({
        where: { externalId: body.organizationId },
        select: { id: true },
      });

      if (!organization) {
        throw new PipelineServiceError(400, 'Organization not found');
      }

      if (!isOrganizationMember(user, organization.id)) {
        throw new PipelineServiceError(
          400,
          'You do not have permission to share with this organization',
        );
      }

      return {
        ownerType: 'ORGANIZATION',
        ownerUserId: null,
        ownerOrganizationTeamId: null,
        ownerOrganizationId: organization.id,
      };
    }
  }
}

/**
 * The internal org id that owns a pipeline, or `null` for a USER-owned
 * (private) pipeline that carries no single org context. Team-owned pipelines
 * resolve to the team's owning org so an override set on the org applies to a
 * team-shared pipeline's creator too.
 */
function pipelineOwningOrgId(pipeline: PipelineSummaryRecord): number | null {
  if (pipeline.ownerType === 'ORGANIZATION') {
    return pipeline.ownerOrganization?.id ?? null;
  }
  if (pipeline.ownerType === 'TEAM') {
    return pipeline.ownerOrganizationTeam?.organizationId ?? null;
  }
  return null;
}

/**
 * List reads leave out `rawPipeline`: at up to 10 MiB a row, a page of YAML
 * could exhaust a web pod's memory. Rows carry stored scopes and a content
 * hash instead.
 */
const PIPELINE_LIST_OMIT = { rawPipeline: true } as const;

/**
 * Loads `rawPipeline` only for rows last saved before scopes and the content
 * hash were stored. Those rows predate the 10 MiB limit, so each is at most
 * 1 MiB, the same cost list reads always had.
 */
async function withLegacyRawPipelines<T extends PipelineSummaryRecord>(
  rows: T[],
): Promise<T[]> {
  const legacyIds = rows
    .filter((row) => !hasStoredPipelineDerivedFields(row))
    .map((row) => row.id);
  if (legacyIds.length === 0) return rows;
  const legacyRows = await prisma.pipeline.findMany({
    where: { id: { in: legacyIds } },
    select: { id: true, rawPipeline: true },
  });
  const rawById = new Map(legacyRows.map((row) => [row.id, row.rawPipeline]));
  return rows.map((row) => {
    const rawPipeline = rawById.get(row.id);
    return rawPipeline === undefined ? row : { ...row, rawPipeline };
  });
}

/**
 * Overlay each org/team-owned pipeline's creator name with that owning org's
 * per-member override, mutating `createdByUser.name` in place before mapping.
 * The list is mixed-ownership / cross-org, so records are grouped by their own
 * org id and resolved with one query per distinct org (bounded by the viewer's
 * org count, not the row count). USER-owned pipelines are left untouched.
 */
function applyPipelineCreatorOverrides(
  pipelines: PipelineSummaryRecord[],
): Promise<void> {
  return applyOrgNameOverridesByOwningOrg(
    pipelines,
    pipelineOwningOrgId,
    (pipeline) => pipeline.createdByUserId,
    (pipeline, name) => {
      pipeline.createdByUser.name = name;
    },
  );
}

async function loadPipeline(
  pipelineId: string,
  client: Pick<Prisma.TransactionClient, 'pipeline'> = prisma,
): Promise<PipelineWithCreatorRecord | null> {
  if (!isUuid(pipelineId)) {
    return null;
  }

  return client.pipeline.findUnique({
    where: {
      externalId: pipelineId,
    },
    include: PIPELINE_INCLUDE,
  });
}

async function loadLockedPipeline(
  tx: Prisma.TransactionClient,
  externalId: string,
) {
  if (!isUuid(externalId)) return null;
  await tx.$executeRaw`SELECT id FROM pipelines WHERE external_id = ${externalId}::uuid FOR UPDATE`;
  return loadPipeline(externalId, tx);
}

async function validateLockedPipelineUpdate(
  tx: Prisma.TransactionClient,
  previous: PipelineWithCreatorRecord,
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode,
  scopedOwnerRequested: boolean,
  revokingPublicShare: boolean,
  expectedOwner: LibraryUpdateOptions['expectedOwner'],
  expectNoPackage: LibraryUpdateOptions['expectNoPackage'],
): Promise<void> {
  const current = await loadLockedPipeline(tx, previous.externalId);
  if (!current || !canReadPipeline(user, current, accessMode)) {
    throw new PipelineServiceError(404, 'Workflow not found');
  }
  if (expectedOwner !== undefined) {
    const owner = toPipelineOwnerApi(current);
    if (owner.type !== expectedOwner.type || owner.id !== expectedOwner.id) {
      throw new PipelineServiceError(404, 'Workflow not found');
    }
  }
  if (!canMutatePipeline(user, current, accessMode)) {
    throw new PipelineServiceError(
      403,
      'You do not have permission to modify this workflow',
    );
  }
  if (expectNoPackage && current.packageLink) {
    throw new PipelineServiceError(
      409,
      LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE,
    );
  }
  if (
    current.rawPipeline !== previous.rawPipeline ||
    current.ownerType !== previous.ownerType ||
    (current.ownerUserId ?? null) !== (previous.ownerUserId ?? null) ||
    (current.ownerOrganizationTeamId ?? null) !==
      (previous.ownerOrganizationTeamId ?? null) ||
    (current.ownerOrganizationId ?? null) !==
      (previous.ownerOrganizationId ?? null)
  ) {
    throw new PipelineServiceError(
      409,
      'Workflow has changed since it was loaded',
    );
  }
  if (scopedOwnerRequested && current.publicShare && !revokingPublicShare) {
    throw new PipelineServiceError(
      409,
      'Revoke the public link before changing the sharing audience.',
    );
  }
}

function requirePublicShareMutationAccess(
  user: CurrentCanopyApiUser,
  pipeline: PipelineWithCreatorRecord | null,
): PipelineWithCreatorRecord {
  if (!pipeline || !canReadPipeline(user, pipeline)) {
    throw new PipelineServiceError(404, 'Workflow not found');
  }
  if (pipeline.createdByUserId !== user.id) {
    throw new PipelineServiceError(
      403,
      'Only the workflow creator can manage its public share',
    );
  }
  return pipeline;
}

export async function publishPipelinePublicShare(
  user: CurrentCanopyApiUser,
  pipelineId: string,
): Promise<SharedPipelinePublicShareInfo> {
  const publication = await prisma.$transaction(async (tx) => {
    const pipeline = requirePublicShareMutationAccess(
      user,
      await loadLockedPipeline(tx, pipelineId),
    );
    if (pipeline.ownerType !== 'USER') {
      throw new PipelineServiceError(
        409,
        'Move this workflow to Private before publishing its public link.',
      );
    }
    const pinnedContentHash = hashRawPipeline(pipeline.rawPipeline);
    const share = await tx.pipelinePublicShare.upsert({
      where: { pipelineId: pipeline.id },
      create: {
        pipelineId: pipeline.id,
        pinnedRawPipeline: pipeline.rawPipeline,
        pinnedContentHash,
        pinnedName: pipeline.name,
        pinnedDescription: pipeline.description,
        publishedByUserId: user.id,
      },
      update: {
        pinnedRawPipeline: pipeline.rawPipeline,
        pinnedContentHash,
        pinnedName: pipeline.name,
        pinnedDescription: pipeline.description,
        publishedByUserId: user.id,
      },
    });
    await pinPipelinePackageForPublicShare(
      tx,
      share.id,
      pipeline.packageLink?.packageId ?? null,
    );
    return {
      pipeline,
      pinnedContentHash,
      previousPinnedContentHash:
        pipeline.publicShare?.pinnedContentHash ?? null,
      publicShare: {
        ...share,
        packageLink: pipeline.packageLink ?? null,
      },
    };
  });
  const {
    pipeline,
    pinnedContentHash,
    previousPinnedContentHash,
    publicShare,
  } = publication;

  void recordShareEvent({
    entityType: 'PIPELINE',
    eventType: 'PUBLISHED',
    surface: 'API',
    audience: 'PUBLIC',
    entityExternalId: pipeline.externalId,
    pipelineId: pipeline.id,
    actorUserId: user.id,
  });
  if (publicShare.pinnedContentHash !== previousPinnedContentHash) {
    schedulePipelineUpdateNotification(
      pipeline.id,
      publicShare.pinnedContentHash,
      user.id,
      'public-pin',
    );
  }

  return {
    externalId: publicShare.externalId,
    pinnedContentHash: publicShare.pinnedContentHash,
    upToDate: publicShare.pinnedContentHash === pinnedContentHash,
    sharePath: pipelineSharePath(pipeline.externalId),
    createdAt: publicShare.createdAt.toISOString(),
    updatedAt: publicShare.updatedAt.toISOString(),
    distributionMode: publicShare.packageLink ? 'package' : 'definition_only',
    ...(publicShare.packageLink
      ? {
          package: summarizePipelinePackage(
            publicShare.packageLink.package.digest,
            publicShare.packageLink.package
              .manifest as unknown as import('@canopy/protocol/pipelines').PipelinePackageManifestV1,
          ),
        }
      : {}),
  };
}

export async function revokePipelinePublicShare(
  user: CurrentCanopyApiUser,
  pipelineId: string,
): Promise<void> {
  const pipeline = requirePublicShareMutationAccess(
    user,
    await loadPipeline(pipelineId),
  );
  const deleted = await prisma.pipelinePublicShare.deleteMany({
    where: { pipelineId: pipeline.id },
  });
  if (deleted.count > 0) {
    void recordShareEvent({
      entityType: 'PIPELINE',
      eventType: 'REVOKED',
      surface: 'API',
      audience: 'PUBLIC',
      entityExternalId: pipeline.externalId,
      pipelineId: pipeline.id,
      actorUserId: user.id,
    });
  }
}

/** Save the public share's pinned version as a private, user-owned pipeline. */
export async function saveSharedPipelineCopy(
  userId: number,
  pipelineExternalId: string,
): Promise<Pipeline> {
  if (!isUuid(pipelineExternalId)) {
    throw new PipelineServiceError(404, 'Workflow not found');
  }

  const source = await prisma.pipeline.findFirst({
    where: {
      externalId: pipelineExternalId,
      ...LIVE_OWNER_ORGANIZATION_FILTER,
    },
    select: {
      id: true,
      publicShare: {
        select: {
          pinnedName: true,
          pinnedDescription: true,
          pinnedRawPipeline: true,
          pinnedContentHash: true,
          packageLink: {
            select: { packageId: true, package: { select: { digest: true } } },
          },
        },
      },
    },
  });
  if (!source?.publicShare) {
    throw new PipelineServiceError(404, 'Workflow not found');
  }
  const publicShare = source.publicShare;
  const savedFromPackageDigest = publicShare.packageLink?.package.digest ?? '';
  const findExistingCopy = () =>
    prisma.pipeline.findFirst({
      where: {
        ownerType: 'USER',
        ownerUserId: userId,
        savedFromPipelineId: source.id,
        savedFromContentHash: publicShare.pinnedContentHash,
        savedFromPackageDigest,
      },
    });
  const existing = await findExistingCopy();
  if (existing) return existing;
  const parsed = parsePipelineMetadata(publicShare.pinnedRawPipeline);

  try {
    const created = await prisma.$transaction(async (tx) => {
      const created = await tx.pipeline.create({
        data: {
          rawPipeline: publicShare.pinnedRawPipeline,
          name: publicShare.pinnedName,
          description: publicShare.pinnedDescription,
          icon: parsed.icon,
          version: parsed.version,
          triggerTypes: parsed.triggerTypes.map(toPrismaTriggerType),
          ...pipelineDerivedFieldsForSave(parsed),
          createdByUserId: userId,
          ownerType: 'USER',
          ownerUserId: userId,
          savedFromPipelineId: source.id,
          savedFromContentHash: publicShare.pinnedContentHash,
          savedFromPackageDigest,
        },
      });
      await tx.pipelineRevision.create({
        data: buildPipelineRevisionCreateData({
          pipelineId: created.id,
          savedByUser: { id: userId },
          action: 'CREATE',
          oldRawPipeline: '',
          newRawPipeline: publicShare.pinnedRawPipeline,
        }),
      });
      if (publicShare.packageLink) {
        await tx.pipelinePackagePipelineLink.create({
          data: {
            pipelineId: created.id,
            packageId: publicShare.packageLink.packageId,
          },
        });
      }
      return created;
    });
    void recordShareEvent({
      entityType: 'PIPELINE',
      eventType: 'SAVED',
      surface: 'WEB',
      audience: 'PUBLIC',
      entityExternalId: pipelineExternalId,
      pipelineId: source.id,
      actorUserId: userId,
    });
    return created;
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      const concurrent = await findExistingCopy();
      if (concurrent) return concurrent;
    }
    throw error;
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

export interface PublicPipelineShareView {
  pinnedName: string;
  pinnedDescription: string;
  pinnedRawPipeline: string;
  /** Version pin of the snapshot; desktop save idempotency keys on it. */
  pinnedContentHash: string;
  updatedAt: string;
  authorUsername: string | null;
  distributionMode: PipelineDistributionMode;
  package?: PipelinePackageSummary;
}

/** Anonymous read of only the pinned snapshot behind a capability URL. */
export async function getPublicPipelineShare(
  pipelineExternalId: string,
): Promise<PublicPipelineShareView | null> {
  if (!isUuid(pipelineExternalId)) return null;
  const pipeline = await prisma.pipeline.findFirst({
    where: {
      externalId: pipelineExternalId,
      ...LIVE_OWNER_ORGANIZATION_FILTER,
    },
    select: {
      createdByUser: {
        select: {
          publicProfile: { select: { username: true, enabled: true } },
        },
      },
      publicShare: {
        select: {
          pinnedName: true,
          pinnedDescription: true,
          pinnedRawPipeline: true,
          pinnedContentHash: true,
          updatedAt: true,
          packageLink: { include: { package: true } },
        },
      },
    },
  });
  if (!pipeline?.publicShare) return null;
  const profile = pipeline.createdByUser.publicProfile;
  const capabilityPackage = toPipelinePackageSummary(
    pipeline.publicShare.packageLink,
  );
  return {
    pinnedName: pipeline.publicShare.pinnedName,
    pinnedDescription: pipeline.publicShare.pinnedDescription,
    pinnedRawPipeline: pipeline.publicShare.pinnedRawPipeline,
    pinnedContentHash: pipeline.publicShare.pinnedContentHash,
    updatedAt: pipeline.publicShare.updatedAt.toISOString(),
    authorUsername: profile?.enabled ? profile.username : null,
    distributionMode: capabilityPackage ? 'package' : 'definition_only',
    ...(capabilityPackage ? { package: capabilityPackage } : {}),
  };
}

/**
 * Live-org-gated share source for the saved-copy provenance checks below —
 * the pipeline counterpart of the skills helper. Null for unknown/revoked/
 * tombstoned shares.
 */
async function findPipelineShareSourceForProvenance(
  pipelineExternalId: string,
): Promise<{
  id: number;
  pinnedContentHash: string;
  savedFromPackageDigest: string;
} | null> {
  if (!isUuid(pipelineExternalId)) return null;
  const source = await prisma.pipeline.findFirst({
    where: {
      externalId: pipelineExternalId,
      ...LIVE_OWNER_ORGANIZATION_FILTER,
    },
    select: {
      id: true,
      publicShare: {
        select: {
          pinnedContentHash: true,
          packageLink: { select: { package: { select: { digest: true } } } },
        },
      },
    },
  });
  if (!source?.publicShare) return null;
  return {
    id: source.id,
    pinnedContentHash: source.publicShare.pinnedContentHash,
    savedFromPackageDigest:
      source.publicShare.packageLink?.package.digest ?? '',
  };
}

/**
 * The caller's saved copies of `source` at its current pin that are still
 * unedited. Provenance is immutable, so a copy is unedited when its current
 * content equals the pin (the save path stores the pinned YAML verbatim): an
 * edited copy is neither reported installed nor deletable. Copies with a
 * stored hash compare it; older copies are hashed from their YAML (at most
 * 1 MiB, since they predate the 10 MiB limit), which is kept so a delete can
 * recheck it.
 */
async function findUneditedSavedPipelineCopies(
  userId: number,
  source: {
    id: number;
    pinnedContentHash: string;
    savedFromPackageDigest: string;
  },
): Promise<{
  hashedIds: number[];
  legacy: Array<{ id: number; rawPipeline: string }>;
}> {
  const candidates = await prisma.pipeline.findMany({
    where: {
      ownerType: 'USER',
      ownerUserId: userId,
      savedFromPipelineId: source.id,
      savedFromContentHash: source.pinnedContentHash,
      savedFromPackageDigest: source.savedFromPackageDigest,
      OR: [{ contentHash: source.pinnedContentHash }, { contentHash: null }],
    },
    select: { id: true, contentHash: true },
  });
  const hashedIds = candidates
    .filter((copy) => copy.contentHash === source.pinnedContentHash)
    .map((copy) => copy.id);
  const legacyIds = candidates
    .filter((copy) => copy.contentHash === null)
    .map((copy) => copy.id);
  const legacyRows =
    legacyIds.length === 0
      ? []
      : await prisma.pipeline.findMany({
          where: { id: { in: legacyIds } },
          select: { id: true, rawPipeline: true },
        });
  return {
    hashedIds,
    legacy: legacyRows.filter(
      (copy) => hashRawPipeline(copy.rawPipeline) === source.pinnedContentHash,
    ),
  };
}

/** CAN-2361 v2 State-B detection — see `hasSavedSharedSkillCopy`. */
export async function hasSavedSharedPipelineCopy(
  userId: number,
  pipelineExternalId: string,
): Promise<boolean> {
  const source = await findPipelineShareSourceForProvenance(pipelineExternalId);
  if (!source) return false;
  const copies = await findUneditedSavedPipelineCopies(userId, source);
  return copies.hashedIds.length + copies.legacy.length > 0;
}

/** CAN-2361 v2 kebab Uninstall — see `uninstallSavedSharedSkillCopy`. */
export async function uninstallSavedSharedPipelineCopy(
  userId: number,
  pipelineExternalId: string,
): Promise<boolean> {
  const source = await findPipelineShareSourceForProvenance(pipelineExternalId);
  if (!source) return false;
  const { hashedIds, legacy } = await findUneditedSavedPipelineCopies(
    userId,
    source,
  );
  if (hashedIds.length + legacy.length === 0) return false;
  const deleted = await prisma.pipeline.deleteMany({
    where: {
      ownerType: 'USER',
      ownerUserId: userId,
      savedFromPipelineId: source.id,
      savedFromContentHash: source.pinnedContentHash,
      savedFromPackageDigest: source.savedFromPackageDigest,
      // Recheck the content guard in the delete itself, so Uninstall only
      // removes exactly what State B claimed was installed, never a copy
      // edited in the meantime: a save sets a new hash, and an older copy
      // must still hold the YAML that was checked.
      OR: [
        { id: { in: hashedIds }, contentHash: source.pinnedContentHash },
        ...legacy.map((copy) => ({
          id: copy.id,
          contentHash: null,
          rawPipeline: copy.rawPipeline,
        })),
      ],
    },
  });
  return deleted.count > 0;
}

export async function listPipelines(
  user: CurrentCanopyApiUser,
  searchParams: URLSearchParams,
  accessMode: ResourceAccessMode = 'standard',
): Promise<PipelineApiListResponse> {
  const query = parseListQuery(searchParams);
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  // Shared lists hide private-only rows (USER-owned with no public link):
  // `private` is a storage value, not an audience. Admin inventory still
  // sees every row, including those left behind by Remove public link.
  const whereClauses: object[] =
    accessMode === 'admin'
      ? []
      : [
          {
            OR: [
              { ownerType: { not: 'USER' } },
              { publicShare: { isNot: null } },
            ],
          },
        ];
  // Scope is an additional predicate, never a replacement for visibility.
  const shareScope = searchParams.get('shareScope');
  if (shareScope === 'private') {
    whereClauses.push({ ownerType: 'USER', ownerUserId: user.id });
  } else if (shareScope === 'organization') {
    const organizationId = parseOptionalUuid(
      searchParams.get('organizationId'),
      'organizationId',
    );
    if (!organizationId)
      throw new PipelineServiceError(400, 'organizationId is required');
    whereClauses.push({
      OR: [
        {
          ownerType: 'ORGANIZATION',
          ownerOrganization: { externalId: organizationId },
        },
        {
          ownerType: 'TEAM',
          ownerOrganizationTeam: {
            organization: { externalId: organizationId },
          },
        },
      ],
    });
  } else if (shareScope !== null) {
    throw new PipelineServiceError(400, 'Invalid pipeline inventory scope');
  }

  if (query.q) {
    whereClauses.push({
      OR: [
        { name: { contains: query.q, mode: QUERY_MODE_INSENSITIVE } },
        {
          description: {
            contains: query.q,
            mode: QUERY_MODE_INSENSITIVE,
          },
        },
      ],
    });
  }

  if (query.triggerType) {
    whereClauses.push({
      triggerTypes: {
        has: toPrismaTriggerType(query.triggerType),
      },
    });
  }

  if (query.createdBy) {
    whereClauses.push(
      query.createdBy === 'me'
        ? { createdByUserId: user.id }
        : { createdByUser: { externalId: query.createdBy } },
    );
  }

  if (cursor) {
    whereClauses.push({
      OR: [
        { updatedAt: { lt: cursor.updatedAt } },
        {
          AND: [
            { updatedAt: cursor.updatedAt },
            { externalId: { lt: cursor.id } },
          ],
        },
      ],
    });
  }

  const visibilityWhere = buildPipelineVisibilityWhere(user, accessMode);
  if (visibilityWhere) {
    whereClauses.push(visibilityWhere);
  }

  const pipelines = await prisma.pipeline.findMany({
    where: whereClauses.length > 0 ? { AND: whereClauses } : undefined,
    include: PIPELINE_INCLUDE,
    omit: PIPELINE_LIST_OMIT,
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    take: query.limit + 1,
  });

  const page = await withLegacyRawPipelines(pipelines.slice(0, query.limit));
  const lastPipeline = page[page.length - 1];

  await applyPipelineCreatorOverrides(page);

  return {
    data: page.map((pipeline) => toPipelineApiItem(pipeline, user, accessMode)),
    nextCursor:
      pipelines.length > query.limit && lastPipeline
        ? encodeCursor(lastPipeline.updatedAt, lastPipeline.externalId)
        : null,
  };
}

/** Maximum number of a member's shared pipelines returned in one page. */
const MAX_MEMBER_SHARED_PIPELINES = 50;
/** Default page size for a member's shared pipelines. */
const DEFAULT_MEMBER_SHARED_PIPELINES = 10;

/** A single page of a member's shared pipelines plus the cursor for the next. */
export interface MemberSharedPipelinesPage {
  items: PipelineApiItem[];
  nextCursor: string | null;
}

/**
 * List the TEAM/ORGANIZATION-shared pipelines authored by `memberExternalId` and
 * scoped to the org identified by `orgExternalId`. The viewer (`user`) is
 * authorized as an org member first via `requireMembership`; non-members and the
 * subject's non-membership both resolve to a 404 `TeamServiceError`, so neither
 * is leaked. Private (USER-owned) pipelines are never returned, and team-owned
 * pipelines are constrained to teams belonging to both this org and the viewer
 * to prevent cross-org or cross-team leakage.
 *
 * Paged via a keyset cursor on `(updatedAt desc, externalId desc)`.
 */
export async function listSharedPipelinesByMember(
  user: CurrentCanopyApiUser,
  orgExternalId: string,
  memberExternalId: string,
  opts: { limit?: number; cursor?: string; externalCursor?: string } = {},
): Promise<MemberSharedPipelinesPage> {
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
    DEFAULT_MEMBER_SHARED_PIPELINES,
    MAX_MEMBER_SHARED_PIPELINES,
  );
  if (opts.cursor !== undefined && opts.externalCursor !== undefined) {
    throw new TeamServiceError(400, 'Only one pipeline cursor may be supplied');
  }
  let cursor = opts.cursor ? decodeKeysetCursor(opts.cursor) : null;
  if (opts.externalCursor !== undefined) {
    if (!isUuid(opts.externalCursor)) {
      throw new TeamServiceError(400, 'The member pipeline cursor is invalid');
    }
    const anchor = await prisma.pipeline.findFirst({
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
      throw new TeamServiceError(400, 'The member pipeline cursor is invalid');
    }
    cursor = { ts: anchor.updatedAt.toISOString(), id: anchor.externalId };
  }

  const pipelines = await prisma.pipeline.findMany({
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
    include: PIPELINE_INCLUDE,
    omit: PIPELINE_LIST_OMIT,
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
  });

  const page = await withLegacyRawPipelines(pipelines.slice(0, limit));
  const lastPipeline = page[page.length - 1];
  const nextCursor =
    pipelines.length > limit && lastPipeline
      ? encodeKeysetCursor({
          ts: lastPipeline.updatedAt.toISOString(),
          id: lastPipeline.externalId,
        })
      : null;
  await applyPipelineCreatorOverrides(page);

  return {
    items: page.map((pipeline) => toPipelineApiItem(pipeline, user)),
    nextCursor,
  };
}

export async function createPipeline(
  user: CurrentCanopyApiUser,
  bodyText: string,
  options: LibraryCreateOptions = {},
): Promise<PipelineApiDetail> {
  const createRequest = parseCreateRequestBody(bodyText);
  const parsedPipeline = parsePipelineMetadata(createRequest.rawPipeline);
  assertPipelineContentWritable(parsedPipeline.rawPipeline);
  const ownerData = await resolvePipelineOwnerForCreate(user, createRequest);

  const pipeline = await prisma.$transaction(async (tx) => {
    const createdPipeline = await tx.pipeline.create({
      data: {
        rawPipeline: parsedPipeline.rawPipeline,
        name: parsedPipeline.name,
        description: parsedPipeline.description,
        icon: parsedPipeline.icon,
        version: parsedPipeline.version,
        triggerTypes: parsedPipeline.triggerTypes.map(toPrismaTriggerType),
        ...pipelineDerivedFieldsForSave(parsedPipeline),
        createdByUserId: user.id,
        sharedByUserId: sharedByUserIdForCreate(ownerData, user.id),
        ...ownerData,
      },
      include: PIPELINE_INCLUDE,
    });

    await tx.pipelineRevision.create({
      data: buildPipelineRevisionCreateData({
        pipelineId: createdPipeline.id,
        savedByUser: user,
        action: 'CREATE',
        oldRawPipeline: '',
        newRawPipeline: parsedPipeline.rawPipeline,
      }),
    });

    // A pipeline row created moments ago in this same transaction cannot
    // already carry a package link, so the definition-only detach that
    // `applyPipelinePackageAttachment` performs is a guaranteed no-op here.
    // The mutually exclusive `distributionMode`/`committedPackageUploadId`
    // combinations are already rejected during request parsing.
    if (createRequest.distributionMode === 'definition_only') {
      await options.onCommit?.(tx, {
        kind: 'library_pipeline',
        externalId: createdPipeline.externalId,
      });
      return createdPipeline;
    }

    try {
      await applyPipelinePackageAttachment(tx, {
        pipelineId: createdPipeline.id,
        ownerUserId: user.id,
        rawPipeline: parsedPipeline.rawPipeline,
        distributionMode: createRequest.distributionMode,
        committedPackageUploadId: createRequest.committedPackageUploadId,
      });
    } catch (error) {
      translatePipelinePackageError(error);
    }

    const attachedPipeline = await tx.pipeline.findUniqueOrThrow({
      where: { id: createdPipeline.id },
      include: PIPELINE_INCLUDE,
    });
    await options.onCommit?.(tx, {
      kind: 'library_pipeline',
      externalId: attachedPipeline.externalId,
    });
    return attachedPipeline;
  });

  recordPipelineScopedShareEvent('PUBLISHED', pipeline, user.id);
  return toPipelineApiDetail(pipeline, user);
}

export async function getPipelineDetail(
  user: CurrentCanopyApiUser,
  pipelineId: string,
  accessMode: ResourceAccessMode = 'standard',
): Promise<PipelineApiDetail> {
  const pipeline = await loadPipeline(pipelineId);

  if (!pipeline) {
    throw new PipelineServiceError(404, 'Workflow not found');
  }

  if (!canReadPipeline(user, pipeline, accessMode)) {
    throw new PipelineServiceError(
      403,
      'You do not have permission to access this workflow',
    );
  }

  await applyPipelineCreatorOverrides([pipeline]);

  return toPipelineApiDetail(pipeline, user, accessMode);
}

export async function updatePipeline(
  user: CurrentCanopyApiUser,
  pipelineId: string,
  bodyText: string,
  accessMode: ResourceAccessMode = 'standard',
  options: LibraryUpdateOptions = {},
): Promise<PipelineApiDetail> {
  const pipeline = await loadPipeline(pipelineId);

  if (!pipeline) {
    throw new PipelineServiceError(404, 'Workflow not found');
  }

  if (!canMutatePipeline(user, pipeline, accessMode)) {
    throw new PipelineServiceError(
      403,
      'You do not have permission to modify this workflow',
    );
  }

  const updateRequest = parseUpdateRequestBody(bodyText);
  const currentContentHash = hashRawPipeline(pipeline.rawPipeline);
  if (
    updateRequest.expectedContentHash !== undefined &&
    updateRequest.expectedContentHash !== currentContentHash
  ) {
    throw new PipelineServiceError(
      409,
      'Workflow has changed since it was loaded',
    );
  }

  if (
    options.expectedOwner !== undefined ||
    updateRequest.shareScope === undefined
  ) {
    const ownerOrg = existingSharedResourceOwnerOrg(pipeline);
    if (ownerOrg.kind === 'unresolvable') {
      throw new PipelineServiceError(404, 'Workflow not found');
    }
  }

  const ownerData =
    options.expectedOwner !== undefined ||
    updateRequest.shareScope === undefined
      ? undefined
      : await resolvePipelineOwnerForCreate(user, {
          ...updateRequest,
          shareScope: updateRequest.shareScope,
        });
  const parsedPipeline = parsePipelineMetadata(updateRequest.rawPipeline);
  const contentChanged =
    hashRawPipeline(parsedPipeline.rawPipeline) !== currentContentHash;
  if (contentChanged) assertPipelineContentWritable(parsedPipeline.rawPipeline);
  if (updateRequest.preservePackage && contentChanged) {
    throw new PipelineServiceError(
      409,
      'Workflow has changed; review its supporting files before sharing',
    );
  }
  // Build the diff before the transaction: it is the slowest step of a save,
  // and the transaction holds a row lock and a connection while it runs.
  const revisionData = contentChanged
    ? buildPipelineRevisionCreateData({
        pipelineId: pipeline.id,
        savedByUser: user,
        action: 'UPDATE',
        oldRawPipeline: pipeline.rawPipeline,
        newRawPipeline: parsedPipeline.rawPipeline,
      })
    : null;
  const revisionWritten = await prisma.$transaction(async (tx) => {
    await validateLockedPipelineUpdate(
      tx,
      pipeline,
      user,
      accessMode,
      ownerData !== undefined && ownerData.ownerType !== 'USER',
      updateRequest.revokePublicShare !== undefined,
      options.expectedOwner,
      options.expectNoPackage,
    );

    const written = await tx.pipeline.updateMany({
      // Compare-and-swap on the content loaded above. The stored hash is
      // trustworthy (a trigger clears it when anything else rewrites the
      // YAML) and avoids sending up to 10 MiB back to Postgres; rows without
      // one compare the YAML itself.
      where: pipeline.contentHash
        ? { id: pipeline.id, contentHash: pipeline.contentHash }
        : { id: pipeline.id, rawPipeline: pipeline.rawPipeline },
      data: {
        ...(contentChanged
          ? {
              rawPipeline: parsedPipeline.rawPipeline,
              name: parsedPipeline.name,
              description: parsedPipeline.description,
              icon: parsedPipeline.icon,
              version: parsedPipeline.version,
              triggerTypes:
                parsedPipeline.triggerTypes.map(toPrismaTriggerType),
            }
          : {}),
        // Always written, so every save touches the row (and its
        // `updatedAt`); unchanged content also backfills rows saved before
        // these were stored.
        ...pipelineDerivedFieldsForSave(parsedPipeline),
        ...(ownerData ?? {}),
        ...sharedByUserIdUpdate(pipeline, ownerData, user.id),
      },
    });
    if (written.count === 0) {
      throw new PipelineServiceError(
        409,
        'Workflow has changed since it was loaded',
      );
    }

    if (updateRequest.revokePublicShare) {
      const revoked = await tx.pipelinePublicShare.deleteMany({
        where: {
          pipelineId: pipeline.id,
          externalId: updateRequest.revokePublicShare.externalId,
          updatedAt: updateRequest.revokePublicShare.updatedAt,
        },
      });
      if (revoked.count === 0) {
        throw new PipelineServiceError(
          409,
          'The public link changed before it could be revoked. Refresh and try again.',
        );
      }
    }

    if (revisionData) {
      await tx.pipelineRevision.create({ data: revisionData });
    }

    try {
      if (!updateRequest.preservePackage)
        await applyPipelinePackageAttachment(tx, {
          pipelineId: pipeline.id,
          ownerUserId: user.id,
          rawPipeline: parsedPipeline.rawPipeline,
          distributionMode: updateRequest.distributionMode,
          committedPackageUploadId: updateRequest.committedPackageUploadId,
        });
    } catch (error) {
      translatePipelinePackageError(error);
    }
    return revisionData !== null;
  });
  const updatedPipeline = await loadPipeline(pipeline.externalId);
  if (!updatedPipeline) {
    throw new PipelineServiceError(500, 'Updated Pipeline could not be loaded');
  }
  if (updateRequest.revokePublicShare) {
    void recordShareEvent({
      entityType: 'PIPELINE',
      eventType: 'REVOKED',
      surface: 'API',
      audience: 'PUBLIC',
      entityExternalId: updatedPipeline.externalId,
      pipelineId: updatedPipeline.id,
      actorUserId: user.id,
    });
  }
  if (ownerData !== undefined) {
    recordPipelineOwnerTransition(
      pipeline,
      ownerData,
      updatedPipeline,
      user.id,
    );
  }
  if (revisionWritten && pipelineShareAudience(ownerData ?? pipeline)) {
    schedulePipelineUpdateNotification(
      pipeline.id,
      hashRawPipeline(parsedPipeline.rawPipeline),
      user.id,
      'revision',
    );
  }
  return toPipelineApiDetail(updatedPipeline, user, accessMode);
}

export async function deletePipeline(
  user: CurrentCanopyApiUser,
  pipelineId: string,
  accessMode: ResourceAccessMode = 'standard',
  options: LibraryDeleteOptions = {},
): Promise<void> {
  let deletedPipeline: PipelineWithCreatorRecord;
  const expectedOwner = options.expectedOwner;
  try {
    if (expectedOwner !== undefined) {
      deletedPipeline = await prisma.$transaction(async (tx) => {
        const current = await loadLockedPipeline(tx, pipelineId);
        if (!current || !canReadPipeline(user, current, accessMode)) {
          throw new PipelineServiceError(404, 'Workflow not found');
        }
        const owner = toPipelineOwnerApi(current);
        if (
          owner.type !== expectedOwner.type ||
          owner.id !== expectedOwner.id
        ) {
          throw new PipelineServiceError(404, 'Workflow not found');
        }
        if (!canMutatePipeline(user, current, accessMode)) {
          throw new PipelineServiceError(
            403,
            'You do not have permission to modify this workflow',
          );
        }
        await tx.pipeline.delete({ where: { id: current.id } });
        return current;
      });
    } else {
      const pipeline = await loadPipeline(pipelineId);

      if (!pipeline) {
        throw new PipelineServiceError(404, 'Workflow not found');
      }

      if (!canMutatePipeline(user, pipeline, accessMode)) {
        throw new PipelineServiceError(
          403,
          'You do not have permission to modify this workflow',
        );
      }

      await prisma.pipeline.delete({ where: { id: pipeline.id } });
      deletedPipeline = pipeline;
    }
  } catch (error) {
    if (isForeignKeyConstraintError(error)) {
      throw new PipelineServiceError(
        409,
        'Workflow is in use and cannot be deleted',
      );
    }
    throw error;
  }
  recordPipelineScopedShareEvent('REVOKED', deletedPipeline, user.id);
}

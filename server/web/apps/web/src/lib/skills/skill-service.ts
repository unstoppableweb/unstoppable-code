import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import {
  buildCustomSkillVisibilityWhere,
  canManageSharedResource,
  canMutateSharedResource,
  canReadSharedResource,
  existingSharedResourceOwnerOrg,
  resolveSharedResourceOwnerForCreate,
  SharedResourceAuthError,
  sharedByUserIdForCreate,
  sharedByUserIdUpdate,
  sharedResourceAuthErrorResponse,
  type SharedResourceShareScope,
} from '@/lib/shared-resources/shared-resource-auth';
import { LIVE_OWNER_ORGANIZATION_FILTER } from '@/lib/shared-resources/owner-organization-visibility';
import {
  LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE,
  type LibraryCreateOptions,
  type LibraryDeleteOptions,
  type LibraryExpectedOwner,
  type LibraryUpdateOptions,
} from '@/lib/shared-resources/library-create-receipt';
import {
  CUSTOM_SKILL_INCLUDE,
  toSkillOwnerApi,
  toSkillShareScope,
  toSharedSkillDetail,
  toSharedSkillSummary,
  type CustomSkillRecord,
  type SharedSkillDetailOptions,
} from '@/lib/skills/skill-api';
import {
  extractSkillDependencies,
  parseStoredSkillDependencies,
  type SkillDependency,
} from '@/lib/skills/skill-dependency-extractor';
import {
  isRawSkillUserInvocable,
  parseSharedSkill,
  SkillParseError,
} from '@/lib/skills/skill-parser';
import { buildSkillRevisionCreateData } from '@/lib/skills/skill-revisions';
import { SKILL_COLLECTION_INCLUDE } from '@/lib/collections/collection-api';
import { applyOrgNameOverridesByOwningOrg } from '@/lib/teams/profile-overrides';
import {
  SHARED_SKILL_SECRET_DETECTED_CODE,
  scanSharedSkillForSecrets,
  sharedSkillSecretMessage,
  skillSharePath,
} from '@canopy/protocol/skills';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import type { SharedSkillPublicShareInfo } from '@canopy/protocol/skills';
import { isPipelinePackageDigest } from '@canopy/protocol/pipelines';
import type {
  PipelineDistributionMode,
  PipelinePackageSummary,
} from '@canopy/protocol/pipelines';
import {
  applyCapabilityPackageAttachment,
  pinCapabilityPackageForPublicShare,
} from '@/lib/pipelines/pipeline-package-service';
import { toPipelinePackageSummary } from '@/lib/pipelines/pipeline-package-summary';
import {
  requiredPipelinePackageClientVersion,
  type PipelinePackageClientVersion,
} from '@/lib/pipelines/pipeline-package-auth';
import type { CustomSkill, Prisma } from '../../../generated/client';
import { recordShareEvent } from '@/lib/share-analytics/share-analytics-service';
import {
  notifySharedItemUpdated,
  type SharedItemUpdateTrigger,
} from '@/lib/shared-item-updates/notify-service';

interface ParsedCapabilityPackageFields {
  expectedPackageDigest?: string;
  committedPackageUploadId?: string;
  preservePackage?: boolean;
}

interface ParsedCreateRequest extends ParsedCapabilityPackageFields {
  rawSkill: string;
  shareScope: SharedResourceShareScope;
  teamId?: string;
  organizationId?: string;
  expectedAudience?: SharedSkillAudience;
}

interface ParsedUpdateRequest extends ParsedCapabilityPackageFields {
  rawSkill: string;
  expectedContentHash?: string;
  shareScope?: SharedResourceShareScope;
  teamId?: string;
  organizationId?: string;
  revokePublicShare?: { externalId: string; updatedAt: Date };
  expectedAudience?: SharedSkillAudience;
  expectedCurrentPackageDigest?: string | null;
}

type SharedSkillAudience = 'private' | 'public_link' | 'team' | 'organization';

const SHARED_SKILL_AUDIENCES: ReadonlySet<string> =
  new Set<SharedSkillAudience>([
    'private',
    'public_link',
    'team',
    'organization',
  ]);

function parseExpectedAudience(
  value: unknown,
): SharedSkillAudience | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !SHARED_SKILL_AUDIENCES.has(value))
    throw new SkillParseError(
      'expectedAudience must be one of: private, public_link, team, organization',
    );
  return value as SharedSkillAudience;
}

function currentSkillAudience(
  skill: Pick<CustomSkillRecord, 'ownerType' | 'publicShare'>,
): SharedSkillAudience {
  const scope = toSkillShareScope(skill);
  if (scope === 'private') return skill.publicShare ? 'public_link' : 'private';
  return scope;
}

interface ParsedListQuery {
  limit: number;
  cursor?: string;
  query?: string;
  createdBy?: 'me' | 'anyone';
}

interface DecodedCursor {
  updatedAt: Date;
  id: string;
}

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const QUERY_MODE_INSENSITIVE = 'insensitive' as const;

export class SkillServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'SkillServiceError';
  }
}

interface SkillOwnerIdentity {
  ownerType?: 'USER' | 'TEAM' | 'ORGANIZATION' | null;
  ownerUserId?: number | null;
  ownerOrganizationTeamId?: number | null;
  ownerOrganizationId?: number | null;
}

function skillShareAudience(
  owner: SkillOwnerIdentity,
): 'TEAM' | 'ORGANIZATION' | null {
  if (owner.ownerType === 'TEAM') return 'TEAM';
  if (owner.ownerType === 'ORGANIZATION') return 'ORGANIZATION';
  return null;
}

function recordSkillScopedShareEvent(
  eventType: 'PUBLISHED' | 'REVOKED',
  resource: Pick<CustomSkillRecord, 'ownerType' | 'externalId'>,
  actorUserId: number,
): void {
  const audience = skillShareAudience(resource);
  if (!audience) return;
  void recordShareEvent({
    entityType: 'SKILL',
    eventType,
    surface: 'API',
    audience,
    entityExternalId: resource.externalId,
    actorUserId,
  });
}

function recordSkillOwnerTransition(
  previous: SkillOwnerIdentity,
  next: SkillOwnerIdentity,
  updated: Pick<CustomSkillRecord, 'id' | 'externalId'>,
  actorUserId: number,
): void {
  const ownerChanged =
    previous.ownerType !== next.ownerType ||
    previous.ownerUserId !== next.ownerUserId ||
    previous.ownerOrganizationTeamId !== next.ownerOrganizationTeamId ||
    previous.ownerOrganizationId !== next.ownerOrganizationId;
  if (!ownerChanged) return;

  const nextAudience = skillShareAudience(next);
  const previousAudience = skillShareAudience(previous);
  if (nextAudience) {
    void recordShareEvent({
      entityType: 'SKILL',
      eventType: 'PUBLISHED',
      surface: 'API',
      audience: nextAudience,
      entityExternalId: updated.externalId,
      skillId: updated.id,
      actorUserId,
    });
  }
  if (previousAudience) {
    void recordShareEvent({
      entityType: 'SKILL',
      eventType: 'REVOKED',
      surface: 'API',
      audience: previousAudience,
      entityExternalId: updated.externalId,
      skillId: updated.id,
      actorUserId,
    });
  }
}

export function scheduleSkillUpdateNotification(
  skillId: number,
  contentHash: string,
  actorUserId: number,
  trigger: SharedItemUpdateTrigger,
): void {
  try {
    notifySharedItemUpdated({
      kind: 'skill',
      itemId: skillId,
      contentHash,
      actorUserId,
      trigger,
    });
  } catch {}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isForeignKeyConstraintError(error: unknown): boolean {
  return isRecord(error) && error.code === 'P2003';
}

function parseLimit(value: string | null): number {
  if (value == null || value === '') {
    return DEFAULT_LIMIT;
  }

  if (!/^\d+$/.test(value)) {
    throw new SkillServiceError(
      400,
      `limit must be an integer between 1 and ${MAX_LIMIT}`,
    );
  }

  const limit = Number.parseInt(value, 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new SkillServiceError(
      400,
      `limit must be an integer between 1 and ${MAX_LIMIT}`,
    );
  }
  return limit;
}

function parseListQuery(searchParams: URLSearchParams): ParsedListQuery {
  const query = searchParams.get('q')?.trim() || undefined;
  const createdByValue = searchParams.get('createdBy')?.trim();
  const createdBy =
    createdByValue === 'me' || createdByValue === 'anyone'
      ? createdByValue
      : undefined;
  if (createdByValue && !createdBy) {
    throw new SkillServiceError(400, 'createdBy must be "me" or "anyone"');
  }
  return {
    limit: parseLimit(searchParams.get('limit')),
    cursor: searchParams.get('cursor') ?? undefined,
    query,
    createdBy,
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
    throw new SkillServiceError(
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

function parseShareScope(value: unknown): SharedResourceShareScope {
  if (value === undefined) {
    return 'private';
  }
  if (value === 'private' || value === 'team' || value === 'organization') {
    return value;
  }
  throw new SkillParseError(
    'shareScope must be one of: private, team, organization',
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
    throw new SkillParseError(`${fieldName} must be a valid UUID`);
  }
  return value;
}

function parseExpectedContentHash(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new SkillParseError('expectedContentHash must be a non-empty string');
  }
  return value;
}

function parseExpectedCurrentPackageDigest(
  value: unknown,
): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (!isPipelinePackageDigest(value)) {
    throw new SkillParseError(
      'expectedCurrentPackageDigest must be a package digest or null',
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
    throw new SkillParseError(
      'revokePublicShare must carry a valid externalId and updatedAt',
    );
  }
  const updatedAt = new Date(value.updatedAt);
  if (Number.isNaN(updatedAt.getTime())) {
    throw new SkillParseError(
      'revokePublicShare must carry a valid externalId and updatedAt',
    );
  }
  return { externalId: value.externalId, updatedAt };
}

function parseCapabilityPackageFields(
  body: Record<string, unknown>,
): ParsedCapabilityPackageFields {
  const committedPackageUploadId = parseOptionalUuid(
    body.committedPackageUploadId,
    'committedPackageUploadId',
  );
  const capabilityPackage = body.capabilityPackage;
  if (capabilityPackage === undefined || capabilityPackage === null) {
    return committedPackageUploadId === undefined
      ? {}
      : { committedPackageUploadId };
  }
  if (
    !isRecord(capabilityPackage) ||
    !isPipelinePackageDigest(capabilityPackage.digest)
  ) {
    throw new SkillParseError(
      'capabilityPackage.digest must be a package digest',
    );
  }
  return {
    expectedPackageDigest: capabilityPackage.digest,
    ...(committedPackageUploadId === undefined
      ? {}
      : { committedPackageUploadId }),
  };
}

function parseCreateRequestBody(bodyText: string): ParsedCreateRequest {
  if (!bodyText.trim()) {
    throw new SkillParseError('Skill content cannot be empty');
  }

  const looksLikeEnvelope = bodyText.trimStart().startsWith('{');
  try {
    const parsedBody: unknown = JSON.parse(bodyText);
    if (isRecord(parsedBody) && 'rawSkill' in parsedBody) {
      if (typeof parsedBody.rawSkill !== 'string') {
        throw new SkillParseError('rawSkill must be a string');
      }
      const shareScope = parseShareScope(parsedBody.shareScope);
      const teamId = parseOptionalUuid(parsedBody.teamId, 'teamId');
      const organizationId = parseOptionalUuid(
        parsedBody.organizationId,
        'organizationId',
      );
      if (shareScope === 'team' && !teamId) {
        throw new SkillParseError(
          'teamId is required when shareScope is "team"',
        );
      }
      if (shareScope === 'organization' && !organizationId) {
        throw new SkillParseError(
          'organizationId is required when shareScope is "organization"',
        );
      }
      const expectedAudience = parseExpectedAudience(
        parsedBody.expectedAudience,
      );
      return {
        rawSkill: parsedBody.rawSkill,
        shareScope,
        teamId: shareScope === 'team' ? teamId : undefined,
        organizationId:
          shareScope === 'organization' ? organizationId : undefined,
        ...(expectedAudience === undefined ? {} : { expectedAudience }),
        ...parseCapabilityPackageFields(parsedBody),
      };
    }
  } catch (error) {
    if (error instanceof SkillParseError) {
      throw error;
    }
    if (looksLikeEnvelope) {
      throw new SkillParseError('Request body is not valid JSON');
    }
  }

  return { rawSkill: bodyText, shareScope: 'private' };
}

function parseUpdateRequestBody(bodyText: string): ParsedUpdateRequest {
  if (!bodyText.trim()) {
    throw new SkillParseError('Skill content cannot be empty');
  }

  const looksLikeEnvelope = bodyText.trimStart().startsWith('{');
  try {
    const parsedBody: unknown = JSON.parse(bodyText);
    if (isRecord(parsedBody) && 'rawSkill' in parsedBody) {
      if (typeof parsedBody.rawSkill !== 'string') {
        throw new SkillParseError('rawSkill must be a string');
      }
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
        throw new SkillParseError(
          'teamId is required when shareScope is "team"',
        );
      }
      if (shareScope === 'organization' && !organizationId) {
        throw new SkillParseError(
          'organizationId is required when shareScope is "organization"',
        );
      }
      return {
        rawSkill: parsedBody.rawSkill,
        expectedContentHash: parseExpectedContentHash(
          parsedBody.expectedContentHash,
        ),
        shareScope,
        teamId: shareScope === 'team' ? teamId : undefined,
        organizationId:
          shareScope === 'organization' ? organizationId : undefined,
        revokePublicShare: parseRevokePublicShare(parsedBody.revokePublicShare),
        expectedAudience: parseExpectedAudience(parsedBody.expectedAudience),
        expectedCurrentPackageDigest: parseExpectedCurrentPackageDigest(
          parsedBody.expectedCurrentPackageDigest,
        ),
        ...(parsedBody.preservePackage === true
          ? { preservePackage: true }
          : {}),
        ...parseCapabilityPackageFields(parsedBody),
      };
    }
  } catch (error) {
    if (error instanceof SkillParseError) {
      throw error;
    }
    if (looksLikeEnvelope) {
      throw new SkillParseError('Request body is not valid JSON');
    }
  }

  return { rawSkill: bodyText };
}

async function loadSkill(
  skillId: string,
  client: Pick<Prisma.TransactionClient, 'customSkill'> = prisma,
): Promise<CustomSkillRecord | null> {
  if (!isUuid(skillId)) {
    return null;
  }

  return client.customSkill.findUnique({
    where: { externalId: skillId },
    include: CUSTOM_SKILL_INCLUDE,
  });
}

async function loadLockedSkill(
  tx: Prisma.TransactionClient,
  externalId: string,
) {
  if (!isUuid(externalId)) return null;
  await tx.$executeRaw`SELECT id FROM custom_skills WHERE external_id = ${externalId}::uuid FOR UPDATE`;
  return loadSkill(externalId, tx);
}

async function validateLockedSkillUpdate(
  tx: Prisma.TransactionClient,
  previous: CustomSkillRecord,
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode,
  scopedOwnerRequested: boolean,
  revokingPublicShare: boolean,
  expectedOwner?: LibraryExpectedOwner,
  expectNoPackage?: boolean,
  expectedAudience?: SharedSkillAudience,
  expectedCurrentPackageDigest?: string | null,
): Promise<void> {
  const current = await loadLockedSkill(tx, previous.externalId);
  if (!current || !canReadSharedResource(user, current, accessMode)) {
    throw new SkillServiceError(404, 'Skill not found');
  }
  if (expectedOwner) {
    const owner = toSkillOwnerApi(current);
    if (owner.type !== expectedOwner.type || owner.id !== expectedOwner.id) {
      throw new SkillServiceError(404, 'Skill not found');
    }
  }
  if (!canManageSharedResource(user, current, accessMode)) {
    throw new SkillServiceError(
      403,
      'You do not have permission to modify this skill',
    );
  }
  if (expectNoPackage && current.packageLink) {
    throw new SkillServiceError(409, LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE);
  }
  if (
    current.contentHash !== previous.contentHash ||
    (expectedCurrentPackageDigest !== undefined &&
      (current.packageLink?.package.digest ?? null) !==
        expectedCurrentPackageDigest) ||
    current.ownerType !== previous.ownerType ||
    (current.ownerUserId ?? null) !== (previous.ownerUserId ?? null) ||
    (current.ownerOrganizationTeamId ?? null) !==
      (previous.ownerOrganizationTeamId ?? null) ||
    (current.ownerOrganizationId ?? null) !==
      (previous.ownerOrganizationId ?? null)
  ) {
    throw new SkillServiceError(409, 'Skill has changed since it was loaded');
  }
  if (scopedOwnerRequested && current.publicShare && !revokingPublicShare) {
    throw new SkillServiceError(
      409,
      'Revoke the public link before changing the sharing audience.',
    );
  }
  assertSkillAudience(
    current,
    expectedAudience,
    'Who can see this skill changed since it was checked',
  );
}

function assertSkillAudience(
  skill: Pick<CustomSkillRecord, 'ownerType' | 'publicShare'>,
  expectedAudience: SharedSkillAudience | undefined,
  message: string,
): void {
  if (
    expectedAudience !== undefined &&
    currentSkillAudience(skill) !== expectedAudience
  )
    throw new SkillServiceError(409, message, {
      error: message,
      code: 'audience_changed',
    });
}

const CREATE_AUDIENCE_MESSAGE =
  'This skill is already in your cloud account, shared with more people than this copy would be.';

function skillOwningOrgId(skill: CustomSkillRecord): number | null {
  if (skill.ownerType === 'ORGANIZATION') {
    return skill.ownerOrganizationId ?? null;
  }
  if (skill.ownerType === 'TEAM') {
    return skill.ownerOrganizationTeam?.organizationId ?? null;
  }
  return null;
}

function applySkillCreatorNameOverrides(
  skills: CustomSkillRecord[],
): Promise<void> {
  return applyOrgNameOverridesByOwningOrg(
    skills,
    skillOwningOrgId,
    (skill) => skill.createdByUserId,
    (skill, name) => {
      skill.createdByUser.name = name;
    },
  );
}

export async function listSharedSkills(
  user: CurrentCanopyApiUser,
  searchParams: URLSearchParams,
  accessMode: ResourceAccessMode = 'standard',
) {
  const query = parseListQuery(searchParams);
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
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
  const shareScope = searchParams.get('shareScope');
  if (shareScope === 'private') {
    whereClauses.push({ ownerType: 'USER', ownerUserId: user.id });
  } else if (shareScope === 'organization') {
    const organizationId = parseOptionalUuid(
      searchParams.get('organizationId'),
      'organizationId',
    );
    if (!organizationId)
      throw new SkillServiceError(400, 'organizationId is required');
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
    throw new SkillServiceError(400, 'Invalid skill inventory scope');
  }

  if (query.query) {
    whereClauses.push({
      OR: [
        { name: { contains: query.query, mode: QUERY_MODE_INSENSITIVE } },
        {
          description: {
            contains: query.query,
            mode: QUERY_MODE_INSENSITIVE,
          },
        },
      ],
    });
  }

  if (query.createdBy === 'me') {
    whereClauses.push({ createdByUserId: user.id });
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

  const visibilityWhere = buildCustomSkillVisibilityWhere(user, accessMode);
  if (visibilityWhere) {
    whereClauses.push(visibilityWhere);
  }

  const skills = await prisma.customSkill.findMany({
    where: whereClauses.length > 0 ? { AND: whereClauses } : undefined,
    include: CUSTOM_SKILL_INCLUDE,
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    take: query.limit + 1,
  });

  const page = skills.slice(0, query.limit);
  await applySkillCreatorNameOverrides(page);
  const last = page[page.length - 1];
  return {
    skills: page.map((skill) => toSharedSkillSummary(skill, user, accessMode)),
    nextCursor:
      skills.length > query.limit && last
        ? encodeCursor(last.updatedAt, last.externalId)
        : undefined,
  };
}

async function runSkillCreateReceipt(
  options: LibraryCreateOptions,
  externalId: string,
): Promise<void> {
  const onCommit = options.onCommit;
  if (onCommit === undefined) return;

  await prisma.$transaction(async (tx) => {
    await onCommit(tx, { kind: 'library_skill', externalId });
  });
}

function assertSkillHoldsNoSecret(skillName: string, rawSkill: string): void {
  const finding = scanSharedSkillForSecrets({
    skillName,
    files: [{ path: 'SKILL.md', text: rawSkill }],
  });
  if (finding === null) return;
  const message = sharedSkillSecretMessage(finding);
  throw new SkillServiceError(422, message, {
    error: message,
    code: SHARED_SKILL_SECRET_DETECTED_CODE,
    skillName: finding.skillName,
    file: finding.file,
    rule: finding.rule,
  });
}

export async function createSharedSkill(
  user: CurrentCanopyApiUser,
  bodyText: string,
  options: SharedSkillDetailOptions &
    LibraryCreateOptions & { keepExistingPackage?: boolean } = {},
) {
  const createRequest = parseCreateRequestBody(bodyText);
  const parsedSkill = parseSharedSkill(createRequest.rawSkill);
  assertSkillHoldsNoSecret(parsedSkill.name, createRequest.rawSkill);
  const ownerData = await resolveSharedResourceOwnerForCreate(
    user,
    createRequest,
  );

  const existing = await prisma.customSkill.findFirst({
    where: {
      contentHash: parsedSkill.contentHash,
      ...ownerData,
    },
    include: CUSTOM_SKILL_INCLUDE,
  });
  if (existing) {
    assertSkillAudience(
      existing,
      createRequest.expectedAudience,
      CREATE_AUDIENCE_MESSAGE,
    );
    const requestedDigest = createRequest.expectedPackageDigest;
    if (requestedDigest === existing.packageLink?.package.digest) {
      if (options.onCommit !== undefined) {
        await runSkillCreateReceipt(options, existing.externalId);
      }
      return toSharedSkillDetail(existing, user, 'standard', options);
    }
    const canMutate = canManageSharedResource(user, existing);
    if (
      requestedDigest === undefined &&
      (!canMutate || options.keepExistingPackage === true)
    ) {
      if (options.onCommit !== undefined) {
        await runSkillCreateReceipt(options, existing.externalId);
      }
      return toSharedSkillDetail(existing, user, 'standard', options);
    }
    if (!canMutate) {
      throw new SkillServiceError(
        403,
        'A teammate already shared this skill with different files. Ask them to update it.',
      );
    }
    const ownerOrg = existingSharedResourceOwnerOrg(existing);
    if (ownerOrg.kind === 'unresolvable') {
      throw new SkillServiceError(404, 'Skill not found');
    }
    const relinked = await prisma.$transaction(async (tx) => {
      if (createRequest.expectedAudience !== undefined) {
        const locked = await loadLockedSkill(tx, existing.externalId);
        if (!locked) throw new SkillServiceError(404, 'Skill not found');
        assertSkillAudience(
          locked,
          createRequest.expectedAudience,
          CREATE_AUDIENCE_MESSAGE,
        );
      }
      await attachSkillCapabilityPackage(
        tx,
        existing.id,
        user.id,
        createRequest,
        parsedSkill.contentHash,
      );
      if (options.onCommit !== undefined) {
        await options.onCommit(tx, {
          kind: 'library_skill',
          externalId: existing.externalId,
        });
      }
      return tx.customSkill.findUniqueOrThrow({
        where: { id: existing.id },
        include: CUSTOM_SKILL_INCLUDE,
      });
    });
    return toSharedSkillDetail(relinked, user, 'standard', options);
  }

  const skill = await prisma.$transaction(async (tx) => {
    const created = await tx.customSkill.create({
      data: {
        name: parsedSkill.name,
        description: parsedSkill.description,
        rawSkill: parsedSkill.rawSkill,
        contentHash: parsedSkill.contentHash,
        userInvocable: parsedSkill.userInvocable,
        createdByUserId: user.id,
        sharedByUserId: sharedByUserIdForCreate(ownerData, user.id),
        ...ownerData,
      },
      include: CUSTOM_SKILL_INCLUDE,
    });

    await tx.customSkillRevision.create({
      data: buildSkillRevisionCreateData({
        skillId: created.id,
        savedByUser: user,
        action: 'CREATE',
        oldRawSkill: null,
        newRawSkill: parsedSkill.rawSkill,
      }),
    });

    const attachedPackage = await attachSkillCapabilityPackage(
      tx,
      created.id,
      user.id,
      createRequest,
      parsedSkill.contentHash,
    );
    const skill = attachedPackage
      ? await tx.customSkill.findUniqueOrThrow({
          where: { id: created.id },
          include: CUSTOM_SKILL_INCLUDE,
        })
      : created;
    if (options.onCommit !== undefined) {
      await options.onCommit(tx, {
        kind: 'library_skill',
        externalId: created.externalId,
      });
    }
    return skill;
  });

  recordSkillScopedShareEvent('PUBLISHED', skill, user.id);
  return toSharedSkillDetail(skill, user, 'standard', options);
}

async function attachSkillCapabilityPackage(
  tx: Prisma.TransactionClient,
  skillId: number,
  ownerUserId: number,
  request: ParsedCapabilityPackageFields,
  contentHash: string,
): Promise<boolean> {
  if (
    request.preservePackage === true &&
    request.expectedPackageDigest === undefined &&
    request.committedPackageUploadId === undefined
  ) {
    return true;
  }
  if (request.expectedPackageDigest === undefined) {
    await applyCapabilityPackageAttachment(tx, {
      owner: { kind: 'skill', subjectId: skillId },
      ownerUserId,
      distributionMode: 'definition_only',
    });
    return false;
  }
  await applyCapabilityPackageAttachment(tx, {
    owner: { kind: 'skill', subjectId: skillId },
    ownerUserId,
    expectedDigest: request.expectedPackageDigest,
    contentHash,
    distributionMode: 'package',
    ...(request.committedPackageUploadId === undefined
      ? {}
      : { committedPackageUploadId: request.committedPackageUploadId }),
  });
  return true;
}

export async function getSharedSkill(
  user: CurrentCanopyApiUser,
  skillId: string,
  accessMode: ResourceAccessMode = 'standard',
  options: SharedSkillDetailOptions = {},
) {
  const skill = await loadSkill(skillId);
  if (!skill || !canReadSharedResource(user, skill, accessMode)) {
    throw new SkillServiceError(404, 'Skill not found');
  }

  await applySkillCreatorNameOverrides([skill]);
  return toSharedSkillDetail(skill, user, accessMode, options);
}

export async function updateSharedSkill(
  user: CurrentCanopyApiUser,
  skillId: string,
  bodyText: string,
  accessMode: ResourceAccessMode = 'standard',
  detailOptions: SharedSkillDetailOptions = {},
  options: LibraryUpdateOptions = {},
) {
  const skill = await loadSkill(skillId);
  if (!skill || !canReadSharedResource(user, skill, accessMode)) {
    throw new SkillServiceError(404, 'Skill not found');
  }
  if (!canManageSharedResource(user, skill, accessMode)) {
    throw new SkillServiceError(
      403,
      'You do not have permission to modify this skill',
    );
  }

  const updateRequest = parseUpdateRequestBody(bodyText);
  if (
    updateRequest.expectedContentHash !== undefined &&
    updateRequest.expectedContentHash !== skill.contentHash
  ) {
    throw new SkillServiceError(409, 'Skill has changed since it was loaded');
  }
  if (updateRequest.shareScope === undefined) {
    const ownerOrg = existingSharedResourceOwnerOrg(skill);
    if (ownerOrg.kind === 'unresolvable') {
      throw new SkillServiceError(404, 'Skill not found');
    }
  }
  const ownerData =
    options.expectedOwner || updateRequest.shareScope === undefined
      ? undefined
      : await resolveSharedResourceOwnerForCreate(
          user,
          {
            shareScope: updateRequest.shareScope,
            teamId: updateRequest.teamId,
            organizationId: updateRequest.organizationId,
          },
          accessMode,
        );
  const parsedSkill = parseSharedSkill(updateRequest.rawSkill);
  const contentChanged = parsedSkill.contentHash !== skill.contentHash;
  const reachesNewAudience =
    ownerData !== undefined &&
    ownerData.ownerType !== 'USER' &&
    (ownerData.ownerType !== (skill.ownerType ?? 'USER') ||
      ownerData.ownerOrganizationTeamId !== skill.ownerOrganizationTeamId ||
      ownerData.ownerOrganizationId !== skill.ownerOrganizationId);
  if (contentChanged || reachesNewAudience) {
    assertSkillHoldsNoSecret(parsedSkill.name, updateRequest.rawSkill);
  }
  if (updateRequest.preservePackage && contentChanged) {
    throw new SkillServiceError(
      409,
      'Skill has changed; review its supporting files before sharing',
    );
  }
  if (
    !contentChanged &&
    ownerData === undefined &&
    updateRequest.revokePublicShare === undefined
  ) {
    await prisma.$transaction(async (tx) => {
      await validateLockedSkillUpdate(
        tx,
        skill,
        user,
        accessMode,
        false,
        false,
        options.expectedOwner,
        options.expectNoPackage,
        updateRequest.expectedAudience,
        updateRequest.expectedCurrentPackageDigest,
      );

      const written = await tx.customSkill.updateMany({
        where: { id: skill.id, contentHash: skill.contentHash },
        data: { contentHash: skill.contentHash },
      });
      if (written.count === 0) {
        throw new SkillServiceError(
          409,
          'Skill has changed since it was loaded',
        );
      }
      await attachSkillCapabilityPackage(
        tx,
        skill.id,
        user.id,
        updateRequest,
        parsedSkill.contentHash,
      );
    });
    const relinked = await loadSkill(skillId);
    if (relinked)
      return toSharedSkillDetail(relinked, user, accessMode, detailOptions);
    return toSharedSkillDetail(skill, user, accessMode, detailOptions);
  }

  await prisma.$transaction(async (tx) => {
    await validateLockedSkillUpdate(
      tx,
      skill,
      user,
      accessMode,
      ownerData !== undefined && ownerData.ownerType !== 'USER',
      updateRequest.revokePublicShare !== undefined,
      options.expectedOwner,
      options.expectNoPackage,
      updateRequest.expectedAudience,
      updateRequest.expectedCurrentPackageDigest,
    );

    await attachSkillCapabilityPackage(
      tx,
      skill.id,
      user.id,
      updateRequest,
      parsedSkill.contentHash,
    );
    const written = await tx.customSkill.updateMany({
      where: { id: skill.id, contentHash: skill.contentHash },
      data: {
        ...(contentChanged
          ? {
              name: parsedSkill.name,
              description: parsedSkill.description,
              rawSkill: parsedSkill.rawSkill,
              contentHash: parsedSkill.contentHash,
              userInvocable: parsedSkill.userInvocable,
            }
          : {}),
        ...(ownerData ?? {}),
        ...sharedByUserIdUpdate(skill, ownerData, user.id),
      },
    });
    if (written.count === 0) {
      throw new SkillServiceError(409, 'Skill has changed since it was loaded');
    }

    if (updateRequest.revokePublicShare) {
      const revoked = await tx.customSkillPublicShare.deleteMany({
        where: {
          skillId: skill.id,
          externalId: updateRequest.revokePublicShare.externalId,
          updatedAt: updateRequest.revokePublicShare.updatedAt,
        },
      });
      if (revoked.count === 0) {
        throw new SkillServiceError(
          409,
          'The public link changed before it could be revoked. Refresh and try again.',
        );
      }
    }

    if (contentChanged) {
      await tx.customSkillRevision.create({
        data: buildSkillRevisionCreateData({
          skillId: skill.id,
          savedByUser: user,
          action: 'UPDATE',
          oldRawSkill: skill.rawSkill,
          newRawSkill: parsedSkill.rawSkill,
        }),
      });
    }
  });
  const updated = await loadSkill(skill.externalId);
  if (!updated) {
    throw new SkillServiceError(500, 'Updated Skill could not be loaded');
  }
  if (updateRequest.revokePublicShare) {
    void recordShareEvent({
      entityType: 'SKILL',
      eventType: 'REVOKED',
      surface: 'API',
      audience: 'PUBLIC',
      entityExternalId: updated.externalId,
      skillId: updated.id,
      actorUserId: user.id,
    });
  }
  if (ownerData !== undefined) {
    recordSkillOwnerTransition(skill, ownerData, updated, user.id);
  }
  if (contentChanged && skillShareAudience(ownerData ?? skill)) {
    scheduleSkillUpdateNotification(
      skill.id,
      parsedSkill.contentHash,
      user.id,
      'revision',
    );
  }
  return toSharedSkillDetail(updated, user, accessMode, detailOptions);
}

export async function deleteSharedSkill(
  user: CurrentCanopyApiUser,
  skillId: string,
  accessMode: ResourceAccessMode = 'standard',
  options: LibraryDeleteOptions = {},
): Promise<void> {
  let deletedSkill: CustomSkillRecord;
  const expectedOwner = options.expectedOwner;
  try {
    if (expectedOwner !== undefined) {
      deletedSkill = await prisma.$transaction(async (tx) => {
        const current = await loadLockedSkill(tx, skillId);
        if (!current || !canReadSharedResource(user, current, accessMode)) {
          throw new SkillServiceError(404, 'Skill not found');
        }
        const owner = toSkillOwnerApi(current);
        if (
          owner.type !== expectedOwner.type ||
          owner.id !== expectedOwner.id
        ) {
          throw new SkillServiceError(404, 'Skill not found');
        }
        if (!canManageSharedResource(user, current, accessMode)) {
          throw new SkillServiceError(
            403,
            'You do not have permission to modify this skill',
          );
        }

        const links = await tx.skillCollectionCustomSkill.findMany({
          where: { customSkillId: current.id },
          include: {
            collection: {
              include: SKILL_COLLECTION_INCLUDE,
            },
          },
        });
        if (links.length > 0) {
          const readableLinks = links.filter((link) =>
            canReadSharedResource(user, link.collection, accessMode),
          );
          throw new SkillServiceError(
            409,
            'Skill is referenced by Collections',
            {
              error: 'Skill is referenced by collections',
              count: readableLinks.length,
              collectionIds: readableLinks.map(
                (link) => link.collection.externalId,
              ),
              collections: readableLinks.map((link) => ({
                id: link.collection.externalId,
                name: link.collection.name,
              })),
            },
          );
        }

        await tx.customSkill.delete({ where: { id: current.id } });
        return current;
      });
    } else {
      const skill = await loadSkill(skillId);
      if (!skill || !canReadSharedResource(user, skill, accessMode)) {
        throw new SkillServiceError(404, 'Skill not found');
      }
      if (!canManageSharedResource(user, skill, accessMode)) {
        throw new SkillServiceError(
          403,
          'You do not have permission to modify this skill',
        );
      }

      const links = await prisma.skillCollectionCustomSkill.findMany({
        where: { customSkillId: skill.id },
        include: {
          collection: {
            include: SKILL_COLLECTION_INCLUDE,
          },
        },
      });
      if (links.length > 0) {
        const readableLinks = links.filter((link) =>
          canReadSharedResource(user, link.collection, accessMode),
        );
        throw new SkillServiceError(409, 'Skill is referenced by Collections', {
          error: 'Skill is referenced by collections',
          count: readableLinks.length,
          collectionIds: readableLinks.map(
            (link) => link.collection.externalId,
          ),
          collections: readableLinks.map((link) => ({
            id: link.collection.externalId,
            name: link.collection.name,
          })),
        });
      }

      await prisma.customSkill.delete({ where: { id: skill.id } });
      deletedSkill = skill;
    }
  } catch (error) {
    if (isForeignKeyConstraintError(error)) {
      throw new SkillServiceError(409, 'Skill is in use and cannot be deleted');
    }
    throw error;
  }

  recordSkillScopedShareEvent('REVOKED', deletedSkill, user.id);
}

export function buildSkillSharePinData(skill: {
  rawSkill: string;
  contentHash: string;
  name: string;
  description: string;
}): {
  pinnedRawSkill: string;
  pinnedContentHash: string;
  pinnedName: string;
  pinnedDescription: string;
  pinnedDependencies: SkillDependency[];
} {
  return {
    pinnedRawSkill: skill.rawSkill,
    pinnedContentHash: skill.contentHash,
    pinnedName: skill.name,
    pinnedDescription: skill.description,
    pinnedDependencies: extractSkillDependencies(skill.rawSkill),
  };
}

function requirePublicShareMutationAccess(
  user: CurrentCanopyApiUser,
  skill: CustomSkillRecord | null,
): CustomSkillRecord {
  if (!skill || !canReadSharedResource(user, skill)) {
    throw new SkillServiceError(404, 'Skill not found');
  }
  if (!canMutateSharedResource(user, skill)) {
    throw new SkillServiceError(
      403,
      'You do not have permission to modify this skill',
    );
  }
  return skill;
}

export async function publishSkillPublicShare(
  user: CurrentCanopyApiUser,
  skillId: string,
): Promise<SharedSkillPublicShareInfo> {
  const publication = await prisma.$transaction(async (tx) => {
    const skill = requirePublicShareMutationAccess(
      user,
      await loadLockedSkill(tx, skillId),
    );
    if (skill.ownerType !== 'USER') {
      throw new SkillServiceError(
        409,
        'Move this skill to Private before publishing its public link.',
      );
    }
    assertSkillHoldsNoSecret(skill.name, skill.rawSkill);
    const pinData = buildSkillSharePinData(skill);
    const row = await tx.customSkillPublicShare.upsert({
      where: { skillId: skill.id },
      create: {
        skillId: skill.id,
        ...pinData,
        publishedByUserId: user.id,
      },
      update: {
        ...pinData,
        publishedByUserId: user.id,
      },
    });
    await pinCapabilityPackageForPublicShare(
      tx,
      { kind: 'skill', publicShareId: row.id },
      skill.packageLink?.packageId ?? null,
    );
    return {
      skill,
      publicShare: row,
      previousPinnedContentHash: skill.publicShare?.pinnedContentHash ?? null,
    };
  });
  const { skill, publicShare, previousPinnedContentHash } = publication;

  void recordShareEvent({
    entityType: 'SKILL',
    eventType: 'PUBLISHED',
    surface: 'API',
    audience: 'PUBLIC',
    entityExternalId: skill.externalId,
    skillId: skill.id,
    actorUserId: user.id,
  });
  if (publicShare.pinnedContentHash !== previousPinnedContentHash) {
    scheduleSkillUpdateNotification(
      skill.id,
      publicShare.pinnedContentHash,
      user.id,
      'public-pin',
    );
  }

  return {
    externalId: publicShare.externalId,
    pinnedContentHash: publicShare.pinnedContentHash,
    upToDate: publicShare.pinnedContentHash === skill.contentHash,
    sharePath: skillSharePath(skill.externalId),
    createdAt: publicShare.createdAt.toISOString(),
    updatedAt: publicShare.updatedAt.toISOString(),
  };
}

export async function revokeSkillPublicShare(
  user: CurrentCanopyApiUser,
  skillId: string,
): Promise<void> {
  const skill = requirePublicShareMutationAccess(
    user,
    await loadSkill(skillId),
  );
  const deleted = await prisma.customSkillPublicShare.deleteMany({
    where: { skillId: skill.id },
  });
  if (deleted.count > 0) {
    void recordShareEvent({
      entityType: 'SKILL',
      eventType: 'REVOKED',
      surface: 'API',
      audience: 'PUBLIC',
      entityExternalId: skill.externalId,
      skillId: skill.id,
      actorUserId: user.id,
    });
  }
}

export interface SaveSharedSkillCopyResult {
  skill: CustomSkill;
  pinnedDependencies: SkillDependency[];
}

export async function saveSharedSkillCopy(
  userId: number,
  skillExternalId: string,
): Promise<SaveSharedSkillCopyResult> {
  if (!isUuid(skillExternalId)) {
    throw new SkillServiceError(404, 'Skill not found');
  }

  const source = await prisma.customSkill.findFirst({
    where: { externalId: skillExternalId, ...LIVE_OWNER_ORGANIZATION_FILTER },
    select: {
      id: true,
      publicShare: {
        select: {
          pinnedName: true,
          pinnedDescription: true,
          pinnedRawSkill: true,
          pinnedContentHash: true,
          pinnedDependencies: true,
        },
      },
    },
  });
  if (!source?.publicShare) {
    throw new SkillServiceError(404, 'Skill not found');
  }
  const publicShare = source.publicShare;
  const pinnedDependencies =
    parseStoredSkillDependencies(publicShare.pinnedDependencies) ??
    extractSkillDependencies(publicShare.pinnedRawSkill);

  const findExistingCopy = (): Promise<CustomSkill | null> =>
    prisma.customSkill.findFirst({
      where: {
        ownerType: 'USER',
        ownerUserId: userId,
        savedFromSkillId: source.id,
        savedFromContentHash: publicShare.pinnedContentHash,
      },
    });

  const existing = await findExistingCopy();
  if (existing) {
    return { skill: existing, pinnedDependencies };
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      const created = await tx.customSkill.create({
        data: {
          name: publicShare.pinnedName,
          description: publicShare.pinnedDescription,
          rawSkill: publicShare.pinnedRawSkill,
          contentHash: publicShare.pinnedContentHash,
          userInvocable: isRawSkillUserInvocable(publicShare.pinnedRawSkill),
          createdByUserId: userId,
          ownerType: 'USER',
          ownerUserId: userId,
          savedFromSkillId: source.id,
          savedFromContentHash: publicShare.pinnedContentHash,
        },
      });

      await tx.customSkillRevision.create({
        data: buildSkillRevisionCreateData({
          skillId: created.id,
          savedByUser: { id: userId },
          action: 'CREATE',
          oldRawSkill: null,
          newRawSkill: publicShare.pinnedRawSkill,
        }),
      });

      return created;
    });
    void recordShareEvent({
      entityType: 'SKILL',
      eventType: 'SAVED',
      surface: 'WEB',
      audience: 'PUBLIC',
      entityExternalId: skillExternalId,
      skillId: source.id,
      actorUserId: userId,
    });
    return { skill: created, pinnedDependencies };
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      const concurrent = await findExistingCopy();
      if (concurrent) {
        return { skill: concurrent, pinnedDependencies };
      }
    }
    throw error;
  }
}

async function findShareSourceForProvenance(
  skillExternalId: string,
): Promise<{ id: number; pinnedContentHash: string } | null> {
  if (!isUuid(skillExternalId)) return null;
  const source = await prisma.customSkill.findFirst({
    where: { externalId: skillExternalId, ...LIVE_OWNER_ORGANIZATION_FILTER },
    select: {
      id: true,
      publicShare: { select: { pinnedContentHash: true } },
    },
  });
  if (!source?.publicShare) return null;
  return {
    id: source.id,
    pinnedContentHash: source.publicShare.pinnedContentHash,
  };
}

export async function hasSavedSharedSkillCopy(
  userId: number,
  skillExternalId: string,
): Promise<boolean> {
  const source = await findShareSourceForProvenance(skillExternalId);
  if (!source) return false;
  const copy = await prisma.customSkill.findFirst({
    where: {
      ownerType: 'USER',
      ownerUserId: userId,
      savedFromSkillId: source.id,
      savedFromContentHash: source.pinnedContentHash,
      contentHash: source.pinnedContentHash,
    },
    select: { id: true },
  });
  return copy !== null;
}

export async function uninstallSavedSharedSkillCopy(
  userId: number,
  skillExternalId: string,
): Promise<boolean> {
  const source = await findShareSourceForProvenance(skillExternalId);
  if (!source) return false;
  const deleted = await prisma.customSkill.deleteMany({
    where: {
      ownerType: 'USER',
      ownerUserId: userId,
      savedFromSkillId: source.id,
      savedFromContentHash: source.pinnedContentHash,
      contentHash: source.pinnedContentHash,
    },
  });
  return deleted.count > 0;
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

export interface PublicSkillShareView {
  pinnedName: string;
  pinnedDescription: string;
  pinnedRawSkill: string;
  pinnedContentHash: string;
  updatedAt: string;
  authorUsername: string | null;
  pinnedDependencies: SkillDependency[];
  distributionMode?: PipelineDistributionMode;
  package?: PipelinePackageSummary;
  packageClientVersion?: PipelinePackageClientVersion;
}

export async function getPublicSkillShare(
  skillExternalId: string,
): Promise<PublicSkillShareView | null> {
  if (!isUuid(skillExternalId)) {
    return null;
  }
  const skill = await prisma.customSkill.findFirst({
    where: { externalId: skillExternalId, ...LIVE_OWNER_ORGANIZATION_FILTER },
    select: {
      createdByUser: {
        select: {
          publicProfile: { select: { username: true, enabled: true } },
        },
      },
      publicShare: {
        select: {
          id: true,
          pinnedName: true,
          pinnedDescription: true,
          pinnedRawSkill: true,
          pinnedContentHash: true,
          pinnedDependencies: true,
          updatedAt: true,
          packageLink: {
            select: {
              package: { select: { digest: true, manifest: true } },
            },
          },
        },
      },
    },
  });
  if (!skill?.publicShare) {
    return null;
  }
  const profile = skill.createdByUser.publicProfile;
  const packageSummary = toPipelinePackageSummary(
    skill.publicShare.packageLink,
  );
  return {
    pinnedName: skill.publicShare.pinnedName,
    pinnedDescription: skill.publicShare.pinnedDescription,
    pinnedRawSkill: skill.publicShare.pinnedRawSkill,
    pinnedContentHash: skill.publicShare.pinnedContentHash,
    updatedAt: skill.publicShare.updatedAt.toISOString(),
    authorUsername: profile && profile.enabled ? profile.username : null,
    pinnedDependencies:
      parseStoredSkillDependencies(skill.publicShare.pinnedDependencies) ??
      extractSkillDependencies(skill.publicShare.pinnedRawSkill),
    ...(packageSummary
      ? {
          distributionMode: 'package' as const,
          package: packageSummary,
          packageClientVersion: requiredPipelinePackageClientVersion(
            skill.publicShare.packageLink?.package.manifest,
          ),
        }
      : {}),
  };
}

export function serializeSkillError(error: unknown): Response | null {
  if (error instanceof SkillServiceError) {
    return Response.json(error.body ?? { error: error.message }, {
      status: error.status,
    });
  }
  if (error instanceof SkillParseError) {
    return Response.json({ error: error.message }, { status: 400 });
  }
  if (error instanceof SharedResourceAuthError) {
    return sharedResourceAuthErrorResponse(error);
  }
  const packageError = pipelinePackageRouteError(error);
  if (packageError) return packageError;
  return null;
}

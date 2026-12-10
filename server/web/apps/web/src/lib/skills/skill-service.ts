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
  /**
   * Digest the publisher says the upload holds.
   *
   * Checked alongside the skill's content hash, not instead of it: the
   * package manifest's `pipelineContentHash` and the skill's `contentHash`
   * are both a bare sha256 over the same raw SKILL.md bytes, so the two do
   * share a preimage. (An automation genuinely has none, which is why
   * `applyAutomationPackageAttachment` binds by digest alone — that
   * reasoning does not carry over to skills.)
   */
  expectedPackageDigest?: string;
  committedPackageUploadId?: string;
  preservePackage?: boolean;
}

interface ParsedCreateRequest extends ParsedCapabilityPackageFields {
  rawSkill: string;
  shareScope: SharedResourceShareScope;
  teamId?: string;
  organizationId?: string;
  /**
   * Who the caller consented would see this copy (CAN-7037). An identical
   * skill the owner already has that reaches anyone else is refused, never
   * returned or relinked, since the copy wouldn't stay with that audience.
   */
  expectedAudience?: SharedSkillAudience;
}

interface ParsedUpdateRequest extends ParsedCapabilityPackageFields {
  rawSkill: string;
  expectedContentHash?: string;
  shareScope?: SharedResourceShareScope;
  teamId?: string;
  organizationId?: string;
  revokePublicShare?: { externalId: string; updatedAt: Date };
  /**
   * Who the caller was told sees this copy (CAN-6176): checked against the
   * row under its lock, so the update reaches no wider audience than that.
   */
  expectedAudience?: SharedSkillAudience;
  /**
   * The package digest the caller read on the copy, or null for none
   * (CAN-7733): checked under the row lock, so a package another publish
   * attached since is never replaced.
   */
  expectedCurrentPackageDigest?: string | null;
}

/** Who sees a shared skill: its owner scope, or a private one's public link. */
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

/**
 * Tell installers a skill they installed has new content. Runs after the
 * owner's write commits. Scheduling must never fail that save.
 */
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
  } catch {
    // The notify service already swallows its own failures.
  }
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

/**
 * Read the capability-package fields off a request envelope.
 *
 * A malformed digest or upload id is an error rather than a silent drop: the
 * publisher believes their supporting files travelled, and a share that
 * quietly degrades to definition-only is the worst outcome available here.
 */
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
  // Read under the row lock that publishing or revoking a public link and
  // moving the skill also take, so the audience can't change before the write.
  assertSkillAudience(
    current,
    expectedAudience,
    'Who can see this skill changed since it was checked',
  );
}

/** Refuses a skill whose audience isn't the one the caller was told. */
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

/**
 * The internal org id that owns a shared skill, or `null` for a USER-owned
 * (private) skill that carries no single org context. Team-owned skills resolve
 * to the team's owning org so an org override applies to a team-shared skill's
 * creator too.
 */
function skillOwningOrgId(skill: CustomSkillRecord): number | null {
  if (skill.ownerType === 'ORGANIZATION') {
    return skill.ownerOrganizationId ?? null;
  }
  if (skill.ownerType === 'TEAM') {
    return skill.ownerOrganizationTeam?.organizationId ?? null;
  }
  return null;
}

/**
 * Overlay each org/team-owned skill's `createdBy` name with that owning org's
 * per-member override, mutating `createdByUser.name` in place before mapping.
 * This mirrors the treatment collections give embedded custom skills so a
 * member's overridden display name is consistent whether a skill is viewed
 * standalone (this list/detail path) or nested inside a shared collection.
 * USER-owned (private) skills are left untouched.
 */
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

/**
 * Refuses a skill whose text looks like it holds a secret, before anything is
 * written (CAN-7226). The 422 names the skill, file and rule, never the
 * matched text.
 */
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
  // `keepExistingPackage`: a request without package fields leaves an
  // existing identical skill's package alone instead of removing it.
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
    // The identical row the caller would get back, or relink, must reach the
    // audience they consented to and no one else (CAN-7037).
    assertSkillAudience(
      existing,
      createRequest.expectedAudience,
      CREATE_AUDIENCE_MESSAGE,
    );
    // Same content, but possibly a NEW package: adding a supporting file
    // beside SKILL.md leaves the content hash untouched, so the ordinary
    // re-share lands here. `ShareSkillModal` only ever calls `createShared`,
    // so returning early would make this the one path that silently drops
    // the publisher's package while reporting success.
    const requestedDigest = createRequest.expectedPackageDigest;
    // A request that names the package the row already links changes nothing
    // (including "no package" against "no link"). Answering with the existing
    // share keeps an ordinary re-share — by anyone on the team — a plain read,
    // which is what every re-share was before skills carried packages.
    if (requestedDigest === existing.packageLink?.package.digest) {
      if (options.onCommit !== undefined) {
        await runSkillCreateReceipt(options, existing.externalId);
      }
      return toSharedSkillDetail(existing, user, 'standard', options);
    }
    // Relinking mutates a row this caller may not own. `ownerData` for a
    // team/organization scope is derived from the REQUESTING user's
    // membership and carries no creator, so the dedupe above matches any
    // member's row — without these checks, member B re-sharing member A's
    // skill would replace the supporting files every recipient downloads
    // while the attribution stayed A's. Same chain `updateSharedSkill` uses.
    const canMutate = canManageSharedResource(user, existing);
    // A package-free re-share against a linked row is a removal: the publisher
    // deleted their supporting files, and the link has to go, or the share
    // keeps advertising `distributionMode: 'package'` beside content that no
    // longer has one. Only the owner can remove them. For anyone else the share
    // they asked for already exists, so they get it back rather than a
    // permission error for a change they never meant to make.
    if (
      requestedDigest === undefined &&
      (!canMutate || options.keepExistingPackage === true)
    ) {
      if (options.onCommit !== undefined) {
        await runSkillCreateReceipt(options, existing.externalId);
      }
      return toSharedSkillDetail(existing, user, 'standard', options);
    }
    // What remains is a genuine change: a different package than the row
    // links. For a non-owner that is refused outright rather than quietly
    // answered with someone else's share, so the publisher learns their files
    // did not travel. From the caller's side this was a Share click, not an
    // edit, so the message says what actually happened and who can change it.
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
      // Again under the row lock a public link takes, so one published
      // since the read above can't receive this package.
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

    // The row was created before the link existed, so its `include` shows no
    // package. Re-read only when one was attached, leaving the far more
    // common package-free create on its original single-write path.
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
  // The negotiated `options` travel here too, like the dedupe and update paths:
  // without them a fresh share answers with the default projection rather than
  // the one the caller's declared package version can read.
  return toSharedSkillDetail(skill, user, 'standard', options);
}

/**
 * Link the publisher's committed package to the skill row, inside the same
 * transaction that created or updated it.
 *
 * A request with no package leaves the skill definition-only, which is the
 * original shape and stays permanently supported. That case still calls
 * through rather than returning early, because this is the only writer of
 * `CustomSkillPackageLink`: returning early made the detach unreachable, so a
 * publisher who removed their supporting files kept a stale link and went on
 * advertising `distributionMode: 'package'` beside freshly pinned content. The
 * pipeline sibling always calls through for the same reason.
 *
 * Returns whether a package was *attached*, which is the only outcome that
 * leaves a caller's already-fetched `include` stale. A detach needs no re-read:
 * a fresh row never had a link, and the update paths read the row after this
 * runs.
 */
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
    // Skills and their packages share one preimage — both are a bare
    // sha256 over the raw SKILL.md bytes — so the server can confirm the
    // package was analyzed from the body being saved. Without this a caller
    // owning any committed upload could attach it to unrelated content.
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
  // New text, or the same text reaching a team or organization that doesn't
  // own it now, is a share. Making it private, revoking a public link or
  // relinking a package narrows or keeps its audience and isn't refused, so a
  // skill stored before this check can always be taken down (CAN-7226).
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
    // The content is unchanged, but the package attached to it may not be: the
    // publisher may be re-sharing with a freshly analyzed package (they added a
    // supporting file, or reviewed a dependency they had previously excluded),
    // or with no package at all (they removed the files). Relink
    // unconditionally rather than returning early and silently keeping a stale
    // package — gating this on a digest being present made the removal case
    // keep the very link it was supposed to drop.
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
  // A revision row is written exactly when the content changed.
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

/**
 * The pinned-snapshot payload every CustomSkillPublicShare writer must use.
 * Centralized so all publish paths (skills API here, profile publishing in
 * `profile-artifact-service.ts`) pin the SAME fields — in particular
 * `pinnedDependencies`, which must never lag behind a re-pinned
 * `pinnedRawSkill`. Names only — MCP/plugin config never enters the share row.
 */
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
    // Publishing makes the stored text public, and it may predate the secret
    // check, so every publish checks it, re-pins included (CAN-7325).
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
    // The public share pins its own copy of the package, in the same
    // transaction that pins the content. Re-publishing a skill that has since
    // become definition-only must clear the stale pin rather than leave the
    // previous package served from a link whose content no longer matches it.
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
  /**
   * Dependencies of the SHARE's pinned snapshot (stored list, or read-time
   * extraction from the pinned content for legacy rows). Deliberately not
   * derived from the returned copy — an idempotent save can return a
   * previously saved copy the user has since edited, whose content no longer
   * matches the share.
   */
  pinnedDependencies: SkillDependency[];
}

/**
 * Save the currently pinned public snapshot as a private, user-owned skill.
 * The public-share row is the authorization boundary: revoked or missing
 * shares are deliberately indistinguishable from missing skills.
 */
export async function saveSharedSkillCopy(
  userId: number,
  skillExternalId: string,
): Promise<SaveSharedSkillCopyResult> {
  if (!isUuid(skillExternalId)) {
    throw new SkillServiceError(404, 'Skill not found');
  }

  // Gated exactly like `getPublicSkillShare`: the share PAGE going dark for a
  // tombstoned org is not enough on its own, because this copy action reads the
  // same pinned content straight out of the share row (CAN-2220). `findFirst`
  // rather than `findUnique` because the live-org predicate is an `OR`, which
  // is not a unique selector.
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
          // The pinned copy stores the share's raw document verbatim, so the
          // flag is re-derived from that same content rather than a re-parse
          // of name/description (which stay pinned).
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
    // A concurrent save of the same pinned version hit the saved-copy unique
    // key first; that row is the copy this request wanted.
    if (isUniqueConstraintError(error)) {
      const concurrent = await findExistingCopy();
      if (concurrent) {
        return { skill: concurrent, pinnedDependencies };
      }
    }
    throw error;
  }
}

/**
 * Resolves the live-org-gated share source for the saved-copy provenance
 * checks below. Null when the skill/share is unknown, revoked, or tombstoned
 * — the same blunt surface as `getPublicSkillShare`.
 */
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

/**
 * CAN-2361 v2 State-B detection: whether the user already saved THIS pinned
 * version of the shared skill, by the same provenance key
 * `saveSharedSkillCopy` writes.
 */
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
      // Provenance alone is immutable — a copy the user has since edited or
      // renamed keeps its savedFrom* stamp. Requiring the copy's CURRENT
      // hash to still equal the pin makes a diverged copy fall back to
      // State A instead of exposing an Uninstall over the user's edits.
      contentHash: source.pinnedContentHash,
    },
    select: { id: true },
  });
  return copy !== null;
}

/**
 * CAN-2361 v2 kebab Uninstall: removes the user's saved copy of the current
 * pinned version (revisions cascade with the row). Returns whether a copy
 * was actually removed; unknown/revoked shares and absent copies are a quiet
 * false, never an error surface.
 */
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
      // Never delete a copy the user has edited/renamed since saving — the
      // same current-content guard as hasSavedSharedSkillCopy, so Uninstall
      // can only remove exactly what State B claimed was installed.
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

/** The pinned snapshot served by the anonymous `/s/skills/<externalId>` page. */
export interface PublicSkillShareView {
  pinnedName: string;
  pinnedDescription: string;
  pinnedRawSkill: string;
  /** Version pin of the snapshot; desktop save idempotency keys on it. */
  pinnedContentHash: string;
  updatedAt: string;
  /** The share author's public username, only when their profile is enabled. */
  authorUsername: string | null;
  /**
   * MCP/plugin names the pinned content references. Stored rows serve their
   * pinned list; legacy rows without stored data fall back to extracting from
   * the pinned content, which is equivalent because extraction is a pure
   * function of the pinned snapshot.
   */
  pinnedDependencies: SkillDependency[];
  /**
   * How much of the pinned snapshot travels. Absent means definition-only,
   * which is every share published before skills carried packages.
   */
  distributionMode?: PipelineDistributionMode;
  package?: PipelinePackageSummary;
  /**
   * The lowest desktop package version that can read `package`, computed from
   * the pinned manifest. The route projects the package away for a client
   * below it rather than refusing: an older desktop can still install the
   * SKILL.md on its own, which a 426 would prevent.
   */
  packageClientVersion?: PipelinePackageClientVersion;
}

/**
 * Anonymous read of a public skill share by the SKILL's externalId (the id the
 * `sharePath` returned by {@link publishSkillPublicShare} points at). No auth,
 * no live-skill access — serves only the pinned snapshot the share row stores.
 * Returns null when there is no share for that skill. Author attribution is
 * surfaced only when the author has an enabled public profile (link-sharing
 * predates profiles, so a share must not leak an unpublished profile handle).
 */
export async function getPublicSkillShare(
  skillExternalId: string,
): Promise<PublicSkillShareView | null> {
  if (!isUuid(skillExternalId)) {
    return null;
  }
  // `findFirst` + the owner-org gate rather than `findUnique`: a share owned by
  // a tombstoned org goes dark on this public surface, without deleting the row
  // (CAN-2220).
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
          // The share's OWN pin, not the skill's current link: a public
          // recipient must receive the package that matches the pinned
          // content, even after the owner has moved on.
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

import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { LIVE_OWNER_ORGANIZATION_FILTER } from '@/lib/shared-resources/owner-organization-visibility';
import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import {
  buildSkillCollectionVisibilityWhere,
  canManageSharedResource,
  canMutateSharedResource,
  canReadSharedResource,
  existingSharedResourceOwnerOrg,
  resolveSharedResourceOwnerForCreate,
  sharedResourceVisibilityAtLeastAsBroad,
  SharedResourceAuthError,
  sharedResourceAuthErrorResponse,
  type SharedResourceOwnerData,
  type SharedResourceOwnerRecord,
  sharedByUserIdForCreate,
  type SharedResourceOwnerType,
  type SharedResourceShareScope,
} from '@/lib/shared-resources/shared-resource-auth';
import {
  LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE,
  type LibraryCreateOptions,
  type LibraryDeleteOptions,
  type LibraryUpdateOptions,
} from '@/lib/shared-resources/library-create-receipt';
import {
  CUSTOM_SKILL_INCLUDE,
  type CustomSkillRecord,
} from '@/lib/skills/skill-api';
import { parseSharedSkill } from '@/lib/skills/skill-parser';
import { buildSkillRevisionCreateData } from '@/lib/skills/skill-revisions';
import {
  SKILL_COLLECTION_DETAIL_INCLUDE,
  SKILL_COLLECTION_INCLUDE,
  toCollectionOwnerApi,
  toSharedCollectionDetail,
  toSharedCollectionSummary,
  type SkillCollectionDetailRecord,
  type SkillCollectionRecord,
  type SkillCollectionSummaryRecord,
} from '@/lib/collections/collection-api';
import {
  CollectionParseError,
  collectionPluginPins,
  hashRawCollection,
  storedCollectionPluginPins,
  withCollectionPluginPins,
  isDraftCustomSkillItem,
  isStoredCustomSkillItem,
  parseCollectionPluginPins,
  parseSharedCollection,
  rawCollectionWithCurrentSkills,
  serializeCanonicalCollection,
} from '@/lib/collections/collection-parser';
import { buildCollectionRevisionCreateData } from '@/lib/collections/collection-revisions';
import { applyOrgNameOverridesByOwningOrg } from '@/lib/teams/profile-overrides';
import {
  MAX_SHARED_SKILL_BYTES,
  SHARED_SKILL_SECRET_DETECTED_CODE,
  collectionSkillSecretMessage,
  scanSharedSkillForSecrets,
} from '@canopy/protocol/skills';
import type {
  SharedCollectionCustomSkillPayload,
  SharedCollectionDocument,
  SharedCollectionItem,
} from '@canopy/protocol/collections';
import { collectionSharePath } from '@canopy/protocol/collections';
import { validateSharedCollectionDocument } from '@canopy/protocol/collections';
import type { PublicCollectionShareSnapshot } from '@canopy/protocol/share-deep-link';
import type { PinnedShareablePluginRef } from '@canopy/protocol/plugins';
import { Prisma } from '../../../generated/client';
import { isPipelinePackageDigest } from '@canopy/protocol/pipelines';
import {
  applyCapabilityPackageAttachment,
  pinCapabilityPackageForPublicShare,
} from '@/lib/pipelines/pipeline-package-service';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { toPipelinePackageSummary } from '@/lib/pipelines/pipeline-package-summary';
import { requiredPipelinePackageClientVersion } from '@canopy/protocol/pipelines';
import { recordShareEvent } from '@/lib/share-analytics/share-analytics-service';
import {
  notifySharedItemUpdated,
  type SharedItemUpdateTrigger,
} from '@/lib/shared-item-updates/notify-service';

interface ParsedCreateRequest {
  rawCollection: string;
  customSkills: SharedCollectionCustomSkillPayload[];
  shareScope: SharedResourceShareScope;
  teamId?: string;
  organizationId?: string;
  expectedPackageDigest?: string;
  committedPackageUploadId?: string;
  detachPackage?: boolean;
  /** CAN-10044 rule C3: unparsed; only a REST write reads it. */
  pluginPins?: unknown;
}

interface ParsedUpdateRequest {
  rawCollection: string;
  customSkills: SharedCollectionCustomSkillPayload[];
  expectedContentHash?: string;
  shareScope?: SharedResourceShareScope;
  teamId?: string;
  organizationId?: string;
  expectedPackageDigest?: string;
  committedPackageUploadId?: string;
  detachPackage?: boolean;
  /** CAN-10044 rule C3: unparsed; only a REST write reads it. */
  pluginPins?: unknown;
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
const MAX_CUSTOM_SKILLS_PER_COLLECTION = 25;
const QUERY_MODE_INSENSITIVE = 'insensitive' as const;

export class CollectionServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'CollectionServiceError';
  }
}

function collectionShareAudience(
  owner: Pick<SharedResourceOwnerRecord, 'ownerType'>,
): 'TEAM' | 'ORGANIZATION' | null {
  if (owner.ownerType === 'TEAM') return 'TEAM';
  if (owner.ownerType === 'ORGANIZATION') return 'ORGANIZATION';
  return null;
}

/**
 * Tell installers a collection they installed has new content. Runs after the
 * owner's write commits. Scheduling must never fail that save.
 */
function scheduleCollectionUpdateNotification(
  collectionId: number,
  contentHash: string,
  actorUserId: number,
  trigger: SharedItemUpdateTrigger,
): void {
  try {
    notifySharedItemUpdated({
      kind: 'collection',
      itemId: collectionId,
      contentHash,
      actorUserId,
      trigger,
    });
  } catch {
    // The notify service already swallows its own failures.
  }
}

function recordCollectionScopedShareEvent(
  eventType: 'PUBLISHED' | 'REVOKED',
  resource: Pick<SkillCollectionRecord, 'ownerType' | 'externalId'>,
  actorUserId: number,
): void {
  const audience = collectionShareAudience(resource);
  if (!audience) return;
  void recordShareEvent({
    entityType: 'COLLECTION',
    eventType,
    surface: 'API',
    audience,
    entityExternalId: resource.externalId,
    actorUserId,
  });
}

function recordCollectionOwnerTransition(
  previous: SharedResourceOwnerRecord,
  next: SharedResourceOwnerData,
  updated: Pick<SkillCollectionRecord, 'externalId'>,
  actorUserId: number,
): void {
  const ownerChanged =
    previous.ownerType !== next.ownerType ||
    previous.ownerUserId !== next.ownerUserId ||
    previous.ownerOrganizationTeamId !== next.ownerOrganizationTeamId ||
    previous.ownerOrganizationId !== next.ownerOrganizationId;
  if (!ownerChanged) return;

  const nextAudience = collectionShareAudience(next);
  const previousAudience = collectionShareAudience(previous);
  if (nextAudience) {
    void recordShareEvent({
      entityType: 'COLLECTION',
      eventType: 'PUBLISHED',
      surface: 'API',
      audience: nextAudience,
      entityExternalId: updated.externalId,
      actorUserId,
    });
  }
  if (previousAudience) {
    void recordShareEvent({
      entityType: 'COLLECTION',
      eventType: 'REVOKED',
      surface: 'API',
      audience: previousAudience,
      entityExternalId: updated.externalId,
      actorUserId,
    });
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
    throw new CollectionServiceError(
      400,
      `limit must be an integer between 1 and ${MAX_LIMIT}`,
    );
  }
  const limit = Number.parseInt(value, 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new CollectionServiceError(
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
    throw new CollectionServiceError(400, 'createdBy must be "me" or "anyone"');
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
    if (!isRecord(parsed)) throw new Error('Invalid cursor');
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
    if (Number.isNaN(updatedAt.getTime())) throw new Error('Invalid cursor');
    return { updatedAt, id: idValue };
  } catch {
    throw new CollectionServiceError(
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
  if (value === undefined) return 'private';
  if (value === 'private' || value === 'team' || value === 'organization') {
    return value;
  }
  throw new CollectionParseError(
    'shareScope must be one of: private, team, organization',
  );
}

function parseOptionalUuid(
  value: unknown,
  fieldName: 'teamId' | 'organizationId' | 'committedPackageUploadId',
): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (!isUuid(value)) {
    throw new CollectionParseError(`${fieldName} must be a valid UUID`);
  }
  return value;
}

function parseCustomSkillPayloads(
  value: unknown,
): SharedCollectionCustomSkillPayload[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new CollectionParseError('customSkills must be an array');
  }
  if (value.length > MAX_CUSTOM_SKILLS_PER_COLLECTION) {
    throw new CollectionParseError(
      `customSkills must include at most ${MAX_CUSTOM_SKILLS_PER_COLLECTION} items`,
    );
  }
  const payloads = value.map((payload, index) => {
    if (!isRecord(payload)) {
      throw new CollectionParseError(
        `customSkills[${index}] must be an object`,
      );
    }
    if (typeof payload.clientKey !== 'string' || !payload.clientKey.trim()) {
      throw new CollectionParseError(
        `customSkills[${index}].clientKey is required`,
      );
    }
    if (typeof payload.name !== 'string') {
      throw new CollectionParseError(`customSkills[${index}].name is required`);
    }
    if (typeof payload.rawSkill !== 'string') {
      throw new CollectionParseError(
        `customSkills[${index}].rawSkill is required`,
      );
    }
    return {
      clientKey: payload.clientKey.trim(),
      name: payload.name,
      rawSkill: payload.rawSkill,
    };
  });
  const totalBytes = payloads.reduce(
    (sum, payload) => sum + Buffer.byteLength(payload.rawSkill, 'utf8'),
    0,
  );
  if (totalBytes > MAX_CUSTOM_SKILLS_PER_COLLECTION * MAX_SHARED_SKILL_BYTES) {
    throw new CollectionParseError('customSkills payload is too large');
  }
  return payloads;
}

function parseExpectedContentHash(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new CollectionParseError(
      'expectedContentHash must be a non-empty string',
    );
  }
  return value;
}

function parseCapabilityPackageFields(body: Record<string, unknown>): {
  expectedPackageDigest?: string;
  committedPackageUploadId?: string;
  detachPackage?: boolean;
} {
  const committedPackageUploadId = parseOptionalUuid(
    body.committedPackageUploadId,
    'committedPackageUploadId',
  );
  if (body.capabilityPackage === undefined) {
    return committedPackageUploadId === undefined
      ? {}
      : { committedPackageUploadId };
  }
  if (body.capabilityPackage === null) return { detachPackage: true };
  if (
    !isRecord(body.capabilityPackage) ||
    !isPipelinePackageDigest(body.capabilityPackage.digest)
  ) {
    throw new CollectionParseError(
      'capabilityPackage.digest must be a package digest',
    );
  }
  return {
    expectedPackageDigest: body.capabilityPackage.digest,
    ...(committedPackageUploadId === undefined
      ? {}
      : { committedPackageUploadId }),
  };
}

function parseCreateRequestBody(bodyText: string): ParsedCreateRequest {
  if (!bodyText.trim()) {
    throw new CollectionParseError('Collection content cannot be empty');
  }

  const parsedBody: unknown = JSON.parse(bodyText);
  if (!isRecord(parsedBody) || typeof parsedBody.rawCollection !== 'string') {
    throw new CollectionParseError('rawCollection must be a string');
  }
  const shareScope = parseShareScope(parsedBody.shareScope);
  const teamId = parseOptionalUuid(parsedBody.teamId, 'teamId');
  const organizationId = parseOptionalUuid(
    parsedBody.organizationId,
    'organizationId',
  );
  if (shareScope === 'team' && !teamId) {
    throw new CollectionParseError(
      'teamId is required when shareScope is "team"',
    );
  }
  if (shareScope === 'organization' && !organizationId) {
    throw new CollectionParseError(
      'organizationId is required when shareScope is "organization"',
    );
  }
  return {
    rawCollection: parsedBody.rawCollection,
    customSkills: parseCustomSkillPayloads(parsedBody.customSkills),
    shareScope,
    teamId: shareScope === 'team' ? teamId : undefined,
    organizationId: shareScope === 'organization' ? organizationId : undefined,
    ...parseCapabilityPackageFields(parsedBody),
    pluginPins: parsedBody.pluginPins,
  };
}

function parseUpdateRequestBody(bodyText: string): ParsedUpdateRequest {
  if (!bodyText.trim()) {
    throw new CollectionParseError('Collection content cannot be empty');
  }
  const parsedBody: unknown = JSON.parse(bodyText);
  if (!isRecord(parsedBody) || typeof parsedBody.rawCollection !== 'string') {
    throw new CollectionParseError('rawCollection must be a string');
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
    throw new CollectionParseError(
      'teamId is required when shareScope is "team"',
    );
  }
  if (shareScope === 'organization' && !organizationId) {
    throw new CollectionParseError(
      'organizationId is required when shareScope is "organization"',
    );
  }
  return {
    rawCollection: parsedBody.rawCollection,
    customSkills: parseCustomSkillPayloads(parsedBody.customSkills),
    expectedContentHash: parseExpectedContentHash(
      parsedBody.expectedContentHash,
    ),
    shareScope,
    teamId: shareScope === 'team' ? teamId : undefined,
    organizationId: shareScope === 'organization' ? organizationId : undefined,
    ...parseCapabilityPackageFields(parsedBody),
    pluginPins: parsedBody.pluginPins,
  };
}

/**
 * CAN-10044 rules C3/C5: the stored pins, `{ contentHash, pins }`, with the
 * hash of the raw they were reviewed for; none → undefined.
 */
function reviewedPinsJson(
  pins: Iterable<PinnedShareablePluginRef>,
  contentHash: string,
): Prisma.InputJsonValue | undefined {
  const json: Prisma.InputJsonValue[] = [];
  for (const pin of pins)
    json.push(
      pin.type === 'skill'
        ? { ...pin, source: { ...pin.source } }
        : { ...pin, marketplace: { ...pin.marketplace } },
    );
  return json.length === 0 ? undefined : { contentHash, pins: json };
}

function attachCollectionCapabilityPackage(
  tx: Prisma.TransactionClient,
  collectionId: number,
  ownerUserId: number,
  request: {
    expectedPackageDigest?: string;
    committedPackageUploadId?: string;
    detachPackage?: boolean;
  },
  submittedContentHash: string,
): Promise<void> {
  if (
    request.expectedPackageDigest === undefined &&
    request.committedPackageUploadId === undefined &&
    !request.detachPackage
  ) {
    return Promise.resolve();
  }
  return applyCapabilityPackageAttachment(tx, {
    owner: { kind: 'collection', subjectId: collectionId },
    ownerUserId,
    ...(request.expectedPackageDigest === undefined
      ? { distributionMode: 'definition_only' as const }
      : {
          distributionMode: 'package' as const,
          expectedDigest: request.expectedPackageDigest,
          contentHash: submittedContentHash,
        }),
    ...(request.committedPackageUploadId === undefined
      ? {}
      : { committedPackageUploadId: request.committedPackageUploadId }),
  });
}

async function loadCollection(
  collectionId: string,
  detail: true,
): Promise<SkillCollectionDetailRecord | null>;
async function loadCollection(
  collectionId: string,
  detail?: false,
): Promise<SkillCollectionSummaryRecord | null>;
async function loadCollection(
  collectionId: string,
  detail = false,
): Promise<SkillCollectionRecord | null> {
  if (!isUuid(collectionId)) return null;
  if (detail) {
    return prisma.skillCollection.findUnique({
      where: { externalId: collectionId },
      include: SKILL_COLLECTION_DETAIL_INCLUDE,
    });
  }
  return prisma.skillCollection.findUnique({
    where: { externalId: collectionId },
    include: SKILL_COLLECTION_INCLUDE,
  });
}

async function loadCustomSkillByExternalId(
  skillId: string,
): Promise<CustomSkillRecord | null> {
  if (!isUuid(skillId)) return null;
  return prisma.customSkill.findUnique({
    where: { externalId: skillId },
    include: CUSTOM_SKILL_INCLUDE,
  });
}

function validateDraftPayloadSymmetry(
  items: ReturnType<typeof parseSharedCollection>['document']['items'],
  payloads: SharedCollectionCustomSkillPayload[],
): void {
  const draftCounts = new Map<string, number>();
  for (const item of items) {
    if (isDraftCustomSkillItem(item)) {
      draftCounts.set(
        item.clientKey,
        (draftCounts.get(item.clientKey) ?? 0) + 1,
      );
    }
  }
  for (const [clientKey, count] of draftCounts) {
    if (count !== 1) {
      throw new CollectionServiceError(
        400,
        `custom skill draft "${clientKey}" must be referenced exactly once`,
      );
    }
  }
  const payloadKeys = new Set<string>();
  for (const payload of payloads) {
    if (payloadKeys.has(payload.clientKey)) {
      throw new CollectionServiceError(
        400,
        `customSkills payload "${payload.clientKey}" is duplicated`,
      );
    }
    payloadKeys.add(payload.clientKey);
    if (!draftCounts.has(payload.clientKey)) {
      throw new CollectionServiceError(
        400,
        `customSkills payload "${payload.clientKey}" is not referenced by the Collection`,
      );
    }
  }
  for (const clientKey of draftCounts.keys()) {
    if (!payloadKeys.has(clientKey)) {
      throw new CollectionServiceError(
        400,
        `custom skill draft "${clientKey}" is missing a customSkills payload`,
      );
    }
  }
}

async function enrichOwnerForVisibility(
  ownerData: SharedResourceOwnerData,
): Promise<SharedResourceOwnerRecord> {
  if (
    ownerData.ownerType !== 'TEAM' ||
    ownerData.ownerOrganizationTeamId == null
  ) {
    return ownerData;
  }
  const team = await prisma.organizationTeam.findUnique({
    where: { id: ownerData.ownerOrganizationTeamId },
    select: { organizationId: true },
  });
  return {
    ...ownerData,
    ownerOrganizationTeam: team,
  };
}

async function canonicalizeCollectionDocument(args: {
  user: CurrentCanopyApiUser;
  accessMode?: ResourceAccessMode;
  parsed: ReturnType<typeof parseSharedCollection>;
  payloads: SharedCollectionCustomSkillPayload[];
  ownerRecord: SharedResourceOwnerRecord;
  tx: Prisma.TransactionClient;
}): Promise<{
  document: SharedCollectionDocument;
  rawCollection: string;
  customSkillIds: number[];
  skillCount: number;
  pluginCount: number;
  customSkillCount: number;
}> {
  validateDraftPayloadSymmetry(args.parsed.document.items, args.payloads);
  const payloadByClientKey = new Map(
    args.payloads.map((payload) => [payload.clientKey, payload]),
  );
  const items: SharedCollectionItem[] = [];
  const customSkillIds = new Set<number>();

  for (const item of args.parsed.document.items) {
    if (item.type !== 'custom_skill') {
      items.push(item);
      continue;
    }

    if (isDraftCustomSkillItem(item)) {
      const payload = payloadByClientKey.get(item.clientKey);
      if (!payload) {
        throw new CollectionServiceError(
          400,
          `custom skill draft "${item.clientKey}" is missing a customSkills payload`,
        );
      }
      const parsedSkill = parseSharedSkill(payload.rawSkill);
      const createdSkill = await args.tx.customSkill.create({
        data: {
          name: parsedSkill.name,
          description: parsedSkill.description,
          rawSkill: parsedSkill.rawSkill,
          contentHash: parsedSkill.contentHash,
          userInvocable: parsedSkill.userInvocable,
          createdByUserId: args.user.id,
          sharedByUserId: sharedByUserIdForCreate(
            args.ownerRecord,
            args.user.id,
          ),
          ownerType: args.ownerRecord.ownerType ?? 'USER',
          ownerUserId: args.ownerRecord.ownerUserId ?? null,
          ownerOrganizationTeamId:
            args.ownerRecord.ownerOrganizationTeamId ?? null,
          ownerOrganizationId: args.ownerRecord.ownerOrganizationId ?? null,
        },
        include: CUSTOM_SKILL_INCLUDE,
      });
      await args.tx.customSkillRevision.create({
        data: buildSkillRevisionCreateData({
          skillId: createdSkill.id,
          savedByUser: args.user,
          action: 'CREATE',
          oldRawSkill: null,
          newRawSkill: parsedSkill.rawSkill,
        }),
      });
      customSkillIds.add(createdSkill.id);
      items.push({
        type: 'custom_skill',
        skillId: createdSkill.externalId,
        skill_name: createdSkill.name,
        contentHash: createdSkill.contentHash,
        ...(item.required !== undefined ? { required: item.required } : {}),
      });
      continue;
    }

    if (!isStoredCustomSkillItem(item)) {
      continue;
    }
    const skill = await loadCustomSkillByExternalId(item.skillId);
    if (!skill || !canReadSharedResource(args.user, skill, args.accessMode)) {
      throw new CollectionServiceError(
        400,
        `Custom skill not found: ${item.skillId}`,
      );
    }
    if (!sharedResourceVisibilityAtLeastAsBroad(args.ownerRecord, skill)) {
      throw new CollectionServiceError(
        400,
        `Custom skill "${skill.name}" is not shareable with this Collection`,
      );
    }
    customSkillIds.add(skill.id);
    items.push({
      type: 'custom_skill',
      skillId: skill.externalId,
      skill_name: skill.name,
      contentHash: skill.contentHash,
      ...(item.required !== undefined ? { required: item.required } : {}),
    });
  }

  const document: SharedCollectionDocument = {
    version: 1,
    name: args.parsed.name,
    description: args.parsed.description,
    items,
  };
  const rawCollection = serializeCanonicalCollection(document);
  return {
    document,
    rawCollection,
    customSkillIds: [...customSkillIds],
    skillCount: items.filter((item) => item.type === 'skill').length,
    pluginCount: items.filter(
      (item) => item.type === 'claude_plugin' || item.type === 'codex_plugin',
    ).length,
    customSkillCount: customSkillIds.size,
  };
}

/**
 * A shared-resource row whose displayed creator name can carry an org-scoped
 * override: any Collection or embedded custom skill. The override is keyed by
 * the row's own owning org, so a collection and the skills shown beside it can
 * resolve against different orgs in the same detail view.
 */
interface CreatorOverrideRecord {
  createdByUserId: number;
  ownerType: SharedResourceOwnerType;
  ownerOrganizationId: number | null;
  ownerOrganizationTeam: { organizationId: number } | null;
  createdByUser: { name: string };
}

/** The internal owning-org id for a creator row, or `null` for USER-owned. */
function creatorRecordOwningOrgId(
  record: CreatorOverrideRecord,
): number | null {
  if (record.ownerType === 'ORGANIZATION') {
    return record.ownerOrganizationId;
  }
  if (record.ownerType === 'TEAM') {
    return record.ownerOrganizationTeam?.organizationId ?? null;
  }
  return null;
}

/**
 * Overlay each org/team-owned row's creator name with that row's owning-org
 * per-member override, mutating `createdByUser.name` in place. Rows are grouped
 * by their own owning org id so a batch spanning multiple orgs (a mixed list, or
 * a detail whose embedded skills belong to different orgs) still issues one
 * query per distinct org. USER-owned rows are left untouched.
 */
function applyCreatorNameOverridesByOwningOrg(
  records: CreatorOverrideRecord[],
): Promise<void> {
  return applyOrgNameOverridesByOwningOrg(
    records,
    creatorRecordOwningOrgId,
    (record) => record.createdByUserId,
    (record, name) => {
      record.createdByUser.name = name;
    },
  );
}

export async function listSharedCollections(
  user: CurrentCanopyApiUser,
  searchParams: URLSearchParams,
  accessMode: ResourceAccessMode = 'standard',
) {
  const query = parseListQuery(searchParams);
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  const whereClauses: object[] = [];
  // Scope supplements the authorization predicate, including personal copies.
  const shareScope = searchParams.get('shareScope');
  if (shareScope === 'private') {
    whereClauses.push({ ownerType: 'USER', ownerUserId: user.id });
  } else if (shareScope === 'organization') {
    const organizationId = searchParams.get('organizationId');
    if (!organizationId || !isUuid(organizationId))
      throw new CollectionServiceError(400, 'organizationId is required');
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
    throw new CollectionServiceError(
      400,
      'Invalid shared resource inventory scope',
    );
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
  const visibilityWhere = buildSkillCollectionVisibilityWhere(user, accessMode);
  if (visibilityWhere) {
    whereClauses.push(visibilityWhere);
  }

  const collections = await prisma.skillCollection.findMany({
    where: whereClauses.length > 0 ? { AND: whereClauses } : undefined,
    include: SKILL_COLLECTION_INCLUDE,
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    take: query.limit + 1,
  });

  const page = collections.slice(0, query.limit);
  const last = page[page.length - 1];

  await applyCreatorNameOverridesByOwningOrg(page);

  return {
    collections: page.map((collection) =>
      toSharedCollectionSummary(collection, user, accessMode),
    ),
    nextCursor:
      collections.length > query.limit && last
        ? encodeCursor(last.updatedAt, last.externalId)
        : undefined,
  };
}

/**
 * Refuses a share whose inline custom skill text looks like it holds a
 * secret, before anything is written (CAN-7226). The body names the skill,
 * file and rule only, never the matched text.
 */
function assertCustomSkillsHoldNoSecrets(
  payloads: readonly Pick<
    SharedCollectionCustomSkillPayload,
    'name' | 'rawSkill'
  >[],
): void {
  for (const payload of payloads) {
    const finding = scanSharedSkillForSecrets({
      skillName: payload.name,
      files: [{ path: 'SKILL.md', text: payload.rawSkill }],
    });
    if (finding === null) continue;
    const message = collectionSkillSecretMessage(finding);
    throw new CollectionServiceError(422, message, {
      error: message,
      code: SHARED_SKILL_SECRET_DETECTED_CODE,
      skillName: finding.skillName,
      file: finding.file,
      rule: finding.rule,
    });
  }
}

export async function createSharedCollection(
  user: CurrentCanopyApiUser,
  bodyText: string,
  options: {
    clientPackageVersion?: number | null;
    /** CAN-10044 rule C3: only the REST POST stores the request's pins. */
    keepPluginPins?: boolean;
  } & LibraryCreateOptions = {},
) {
  const createRequest = parseCreateRequestBody(bodyText);
  assertCustomSkillsHoldNoSecrets(createRequest.customSkills);
  const parsed = parseSharedCollection(createRequest.rawCollection);
  const pluginPins = options.keepPluginPins
    ? parseCollectionPluginPins(createRequest.pluginPins, parsed.document.items)
    : [];
  const ownerData = await resolveSharedResourceOwnerForCreate(
    user,
    createRequest,
  );
  const ownerRecord = await enrichOwnerForVisibility(ownerData);

  const createdCollection = await prisma.$transaction(async (tx) => {
    const canonical = await canonicalizeCollectionDocument({
      user,
      parsed,
      payloads: createRequest.customSkills,
      ownerRecord,
      tx,
    });
    const reviewedPins = reviewedPinsJson(
      pluginPins,
      hashRawCollection(canonical.rawCollection),
    );
    const created = await tx.skillCollection.create({
      data: {
        name: parsed.name,
        description: parsed.description,
        rawCollection: canonical.rawCollection,
        ...(reviewedPins ? { reviewedPins } : {}),
        skillCount: canonical.skillCount,
        pluginCount: canonical.pluginCount,
        customSkillCount: canonical.customSkillCount,
        createdByUserId: user.id,
        ...ownerData,
        customSkillLinks: {
          create: canonical.customSkillIds.map((customSkillId) => ({
            customSkillId,
          })),
        },
      },
      include: SKILL_COLLECTION_DETAIL_INCLUDE,
    });
    await tx.skillCollectionRevision.create({
      data: buildCollectionRevisionCreateData({
        collectionId: created.id,
        savedByUser: user,
        action: 'CREATE',
        oldRawCollection: null,
        newRawCollection: canonical.rawCollection,
      }),
    });
    await attachCollectionCapabilityPackage(
      tx,
      created.id,
      user.id,
      createRequest,
      hashRawCollection(createRequest.rawCollection),
    );
    if (options.onCommit !== undefined) {
      await options.onCommit(tx, {
        kind: 'library_collection',
        externalId: created.externalId,
      });
    }
    return created;
  });
  recordCollectionScopedShareEvent('PUBLISHED', createdCollection, user.id);
  if (
    createRequest.expectedPackageDigest === undefined &&
    createRequest.committedPackageUploadId === undefined &&
    !createRequest.detachPackage
  ) {
    return toSharedCollectionDetail(
      createdCollection,
      user,
      'standard',
      options,
    );
  }
  const collection = await loadCollection(createdCollection.externalId, true);
  if (!collection) {
    throw new CollectionServiceError(
      500,
      'Created Collection could not be loaded',
    );
  }
  return toSharedCollectionDetail(collection, user, 'standard', options);
}

export async function getSharedCollection(
  user: CurrentCanopyApiUser,
  collectionId: string,
  accessMode: ResourceAccessMode = 'standard',
  options: { clientPackageVersion?: number | null } = {},
) {
  const collection = await loadCollection(collectionId, true);
  if (!collection || !canReadSharedResource(user, collection, accessMode)) {
    throw new CollectionServiceError(404, 'Collection not found');
  }
  // Override the collection creator and each embedded custom-skill creator,
  // each keyed by that row's own owning org so the byline shown for the
  // collection and the skills beside it stay consistent within their orgs.
  await applyCreatorNameOverridesByOwningOrg([
    collection,
    ...(collection.customSkillLinks ?? []).map((link) => link.customSkill),
  ]);
  return toSharedCollectionDetail(collection, user, accessMode, options);
}

export async function updateSharedCollection(
  user: CurrentCanopyApiUser,
  collectionId: string,
  bodyText: string,
  accessMode: ResourceAccessMode = 'standard',
  detailOptions: {
    clientPackageVersion?: number | null;
    /** CAN-10044 rule C3: only the REST PUT writes (or clears) pins. */
    keepPluginPins?: boolean;
  } = {},
  options: LibraryUpdateOptions = {},
) {
  const collection = await loadCollection(collectionId, true);
  if (!collection || !canReadSharedResource(user, collection, accessMode)) {
    throw new CollectionServiceError(404, 'Collection not found');
  }
  if (!canManageSharedResource(user, collection, accessMode)) {
    throw new CollectionServiceError(
      403,
      'You do not have permission to modify this Collection',
    );
  }

  const updateRequest = parseUpdateRequestBody(bodyText);
  assertCustomSkillsHoldNoSecrets(updateRequest.customSkills);
  if (
    updateRequest.expectedContentHash !== undefined &&
    updateRequest.expectedContentHash !==
      hashRawCollection(collection.rawCollection)
  ) {
    throw new CollectionServiceError(
      409,
      'Collection has changed since it was loaded',
    );
  }
  if (updateRequest.shareScope === undefined) {
    const ownerOrg = existingSharedResourceOwnerOrg(collection);
    if (ownerOrg.kind === 'unresolvable') {
      throw new CollectionServiceError(404, 'Collection not found');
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
  const ownerRecord =
    ownerData === undefined
      ? collection
      : await enrichOwnerForVisibility(ownerData);
  const parsed = parseSharedCollection(updateRequest.rawCollection);
  const pluginPins = detailOptions.keepPluginPins
    ? parseCollectionPluginPins(updateRequest.pluginPins, parsed.document.items)
    : undefined;

  const saved = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT id FROM skill_collections
      WHERE external_id = ${collectionId}::uuid
      FOR UPDATE
    `;
    const current = await tx.skillCollection.findUnique({
      where: { externalId: collectionId },
      include: SKILL_COLLECTION_DETAIL_INCLUDE,
    });
    if (!current || !canReadSharedResource(user, current, accessMode)) {
      throw new CollectionServiceError(404, 'Collection not found');
    }
    if (options.expectedOwner) {
      const owner = toCollectionOwnerApi(current);
      if (
        owner.type !== options.expectedOwner.type ||
        owner.id !== options.expectedOwner.id
      ) {
        throw new CollectionServiceError(404, 'Collection not found');
      }
    }
    if (!canManageSharedResource(user, current, accessMode)) {
      throw new CollectionServiceError(
        403,
        'You do not have permission to modify this Collection',
      );
    }
    if (options.expectNoPackage && current.packageLink) {
      throw new CollectionServiceError(
        409,
        LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE,
      );
    }
    if (current.rawCollection !== collection.rawCollection) {
      throw new CollectionServiceError(
        409,
        'Collection has changed since it was loaded',
      );
    }
    if (ownerData && ownerData.ownerType !== 'USER' && current.publicShare) {
      throw new CollectionServiceError(
        409,
        'Remove the public link before changing the sharing audience.',
      );
    }
    if (updateRequest.shareScope === undefined) {
      const ownerOrg = existingSharedResourceOwnerOrg(current);
      if (ownerOrg.kind === 'unresolvable')
        throw new CollectionServiceError(404, 'Collection not found');
    }
    const canonical = await canonicalizeCollectionDocument({
      user,
      accessMode,
      parsed,
      payloads: updateRequest.customSkills,
      ownerRecord: ownerData === undefined ? current : ownerRecord,
      tx,
    });
    const contentChanged = canonical.rawCollection !== current.rawCollection;
    // CAN-10044 rule C3: a REST write replaces the pins, keyed to the raw it
    // stores; other writers leave them, and rule C4 then reads none.
    const pinsWrite =
      pluginPins === undefined
        ? {}
        : {
            reviewedPins:
              reviewedPinsJson(
                pluginPins,
                hashRawCollection(canonical.rawCollection),
              ) ?? Prisma.DbNull,
          };
    // An unchanged legacy package remains attached unless explicitly replaced or detached.
    if (
      ownerData !== undefined &&
      ownerData.ownerType !== 'USER' &&
      !contentChanged &&
      !updateRequest.detachPackage &&
      updateRequest.expectedPackageDigest === undefined &&
      updateRequest.committedPackageUploadId === undefined &&
      toPipelinePackageSummary(
        current.packageLink,
      )?.environmentRequirements.some(
        (requirement) => requirement.kind === 'mcp',
      )
    ) {
      throw new CollectionServiceError(
        400,
        'Collections containing MCP servers cannot be shared.',
      );
    }
    if (!contentChanged && ownerData === undefined) {
      const written = await tx.skillCollection.updateMany({
        where: { id: current.id, rawCollection: current.rawCollection },
        data: { rawCollection: current.rawCollection, ...pinsWrite },
      });
      if (written.count === 0) {
        throw new CollectionServiceError(
          409,
          'Collection has changed since it was loaded',
        );
      }
      await attachCollectionCapabilityPackage(
        tx,
        current.id,
        user.id,
        updateRequest,
        hashRawCollection(updateRequest.rawCollection),
      );
      return { previous: current, revisionContentHash: null };
    }
    const written = await tx.skillCollection.updateMany({
      where: { id: current.id, rawCollection: current.rawCollection },
      data: {
        ...(contentChanged
          ? {
              name: parsed.name,
              description: parsed.description,
              rawCollection: canonical.rawCollection,
              skillCount: canonical.skillCount,
              pluginCount: canonical.pluginCount,
              customSkillCount: canonical.customSkillCount,
            }
          : {}),
        ...(ownerData ?? {}),
        ...pinsWrite,
      },
    });
    if (written.count === 0) {
      throw new CollectionServiceError(
        409,
        'Collection has changed since it was loaded',
      );
    }
    if (contentChanged) {
      await tx.skillCollectionCustomSkill.deleteMany({
        where: { collectionId: current.id },
      });
      if (canonical.customSkillIds.length > 0) {
        await tx.skillCollectionCustomSkill.createMany({
          data: canonical.customSkillIds.map((customSkillId) => ({
            collectionId: current.id,
            customSkillId,
          })),
        });
      }
      await tx.skillCollectionRevision.create({
        data: buildCollectionRevisionCreateData({
          collectionId: current.id,
          savedByUser: user,
          action: 'UPDATE',
          oldRawCollection: current.rawCollection,
          newRawCollection: canonical.rawCollection,
        }),
      });
    }
    await attachCollectionCapabilityPackage(
      tx,
      current.id,
      user.id,
      contentChanged &&
        updateRequest.expectedPackageDigest === undefined &&
        updateRequest.committedPackageUploadId === undefined &&
        !updateRequest.detachPackage
        ? { ...updateRequest, detachPackage: true }
        : updateRequest,
      hashRawCollection(updateRequest.rawCollection),
    );
    return {
      previous: current,
      // Set exactly when a revision row was written above.
      revisionContentHash: contentChanged
        ? hashRawCollection(canonical.rawCollection)
        : null,
    };
  });
  const { previous, revisionContentHash } = saved;
  const updated = await loadCollection(collectionId, true);
  if (!updated) {
    throw new CollectionServiceError(
      500,
      'Updated Collection could not be loaded',
    );
  }
  if (ownerData !== undefined) {
    recordCollectionOwnerTransition(previous, ownerData, updated, user.id);
  }
  if (
    revisionContentHash !== null &&
    collectionShareAudience(ownerData ?? previous)
  ) {
    scheduleCollectionUpdateNotification(
      previous.id,
      revisionContentHash,
      user.id,
      'revision',
    );
  }
  return toSharedCollectionDetail(updated, user, accessMode, detailOptions);
}

export async function deleteSharedCollection(
  user: CurrentCanopyApiUser,
  collectionId: string,
  accessMode: ResourceAccessMode = 'standard',
  options: LibraryDeleteOptions = {},
): Promise<void> {
  let deletedCollection: SkillCollectionRecord;
  const expectedOwner = options.expectedOwner;
  try {
    if (expectedOwner !== undefined) {
      deletedCollection = await prisma.$transaction(async (tx) => {
        if (!isUuid(collectionId)) {
          throw new CollectionServiceError(404, 'Collection not found');
        }
        await tx.$queryRaw`
          SELECT id FROM skill_collections
          WHERE external_id = ${collectionId}::uuid
          FOR UPDATE
        `;
        const current = await tx.skillCollection.findUnique({
          where: { externalId: collectionId },
          include: SKILL_COLLECTION_DETAIL_INCLUDE,
        });
        if (!current || !canReadSharedResource(user, current, accessMode)) {
          throw new CollectionServiceError(404, 'Collection not found');
        }
        const owner = toCollectionOwnerApi(current);
        if (
          owner.type !== expectedOwner.type ||
          owner.id !== expectedOwner.id
        ) {
          throw new CollectionServiceError(404, 'Collection not found');
        }
        if (!canManageSharedResource(user, current, accessMode)) {
          throw new CollectionServiceError(
            403,
            'You do not have permission to modify this Collection',
          );
        }
        await tx.skillCollection.delete({ where: { id: current.id } });
        return current;
      });
    } else {
      const collection = await loadCollection(collectionId);
      if (!collection || !canReadSharedResource(user, collection, accessMode)) {
        throw new CollectionServiceError(404, 'Collection not found');
      }
      if (!canManageSharedResource(user, collection, accessMode)) {
        throw new CollectionServiceError(
          403,
          'You do not have permission to modify this Collection',
        );
      }
      await prisma.skillCollection.delete({ where: { id: collection.id } });
      deletedCollection = collection;
    }
  } catch (error) {
    if (isForeignKeyConstraintError(error)) {
      throw new CollectionServiceError(
        409,
        'Collection is in use and cannot be deleted',
      );
    }
    throw error;
  }
  recordCollectionScopedShareEvent('REVOKED', deletedCollection, user.id);
}

export async function publishSharedCollectionPublicShare(
  user: CurrentCanopyApiUser,
  collectionId: string,
) {
  if (!isUuid(collectionId))
    throw new CollectionServiceError(404, 'Collection not found');
  const publication = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT id FROM skill_collections
      WHERE external_id = ${collectionId}::uuid
      FOR UPDATE
    `;
    const collection = await tx.skillCollection.findUnique({
      where: { externalId: collectionId },
      include: SKILL_COLLECTION_DETAIL_INCLUDE,
    });
    if (
      !collection ||
      !canReadSharedResource(user, collection) ||
      !canMutateSharedResource(user, collection)
    ) {
      throw new CollectionServiceError(404, 'Collection not found');
    }
    if (collection.ownerType !== 'USER') {
      throw new CollectionServiceError(
        409,
        'The sharing audience changed. Reload this collection before publishing a public link.',
      );
    }
    if (
      toPipelinePackageSummary(
        collection.packageLink,
      )?.environmentRequirements.some(
        (requirement) => requirement.kind === 'mcp',
      )
    ) {
      throw new CollectionServiceError(
        400,
        'Collections containing MCP servers cannot be shared.',
      );
    }
    const customSkills: Array<{
      id: string;
      name: string;
      rawSkill: string;
      contentHash: string;
    }> = [];
    const links = [...collection.customSkillLinks].sort(
      (left, right) => left.customSkill.id - right.customSkill.id,
    );
    for (const { customSkill: linked } of links) {
      await tx.$queryRaw`
        SELECT id FROM custom_skills WHERE id = ${linked.id} FOR UPDATE
      `;
      const skill = await tx.customSkill.findUnique({
        where: { id: linked.id },
        select: {
          externalId: true,
          name: true,
          rawSkill: true,
          contentHash: true,
          ownerType: true,
          ownerUserId: true,
        },
      });
      if (
        !skill ||
        skill.ownerType !== 'USER' ||
        skill.ownerUserId !== user.id
      ) {
        throw new CollectionServiceError(
          409,
          'Only skills you own can be included in a public collection.',
        );
      }
      customSkills.push({
        id: skill.externalId,
        name: skill.name,
        rawSkill: skill.rawSkill,
        contentHash: skill.contentHash,
      });
    }
    // The locked skill text becomes public here, and it may predate the
    // secret check, so every publish checks it (CAN-7325).
    assertCustomSkillsHoldNoSecrets(customSkills);
    // The hash a recipient's review pins has to cover the skill bytes locked
    // above, not the hashes the document recorded at its last save.
    const pinnedRawCollection = rawCollectionWithCurrentSkills(
      collection.rawCollection,
      customSkills.map((skill) => ({
        externalId: skill.id,
        name: skill.name,
        contentHash: skill.contentHash,
      })),
    );
    // An attached package was analyzed against the collection as it was
    // saved, so it cannot be pinned beside skill bytes that changed since.
    if (
      collection.packageLink &&
      pinnedRawCollection !== collection.rawCollection
    ) {
      throw new CollectionServiceError(
        409,
        'A skill in this collection changed. Update the collection before publishing a public link.',
      );
    }
    const pinnedContentHash = hashRawCollection(pinnedRawCollection);
    // CAN-10044 rule C5: the row's valid pins (C4), keyed to the link's hash.
    const pinnedReviewedPins =
      reviewedPinsJson(
        storedCollectionPluginPins(
          collection.reviewedPins,
          collection.rawCollection,
        ).values(),
        pinnedContentHash,
      ) ?? Prisma.DbNull;
    const pinned = {
      pinnedRawCollection,
      pinnedContentHash,
      pinnedReviewedPins,
      pinnedName: collection.name,
      pinnedDescription: collection.description,
      pinnedSkillCount: collection.skillCount,
      pinnedPluginCount: collection.pluginCount,
      pinnedCustomSkillCount: collection.customSkillCount,
      pinnedCustomSkills: customSkills,
      publishedByUserId: user.id,
    };
    const publicShare = await tx.skillCollectionPublicShare.upsert({
      where: { collectionId: collection.id },
      create: { collectionId: collection.id, ...pinned },
      update: pinned,
    });
    await pinCapabilityPackageForPublicShare(
      tx,
      { kind: 'collection', publicShareId: publicShare.id },
      collection.packageLink?.packageId ?? null,
    );
    return {
      collection,
      share: publicShare,
      priorPinnedHash: collection.publicShare?.pinnedContentHash ?? null,
    };
  });
  const { collection, share, priorPinnedHash } = publication;
  void recordShareEvent({
    entityType: 'COLLECTION',
    eventType: 'PUBLISHED',
    surface: 'API',
    audience: 'PUBLIC',
    entityExternalId: collection.externalId,
    actorUserId: user.id,
  });
  if (share.pinnedContentHash !== priorPinnedHash) {
    scheduleCollectionUpdateNotification(
      collection.id,
      share.pinnedContentHash,
      user.id,
      'public-pin',
    );
  }
  return {
    externalId: share.externalId,
    pinnedContentHash: share.pinnedContentHash,
    upToDate: true,
    sharePath: collectionSharePath(collection.externalId),
    createdAt: share.createdAt.toISOString(),
    updatedAt: share.updatedAt.toISOString(),
  };
}

export async function revokeSharedCollectionPublicShare(
  user: CurrentCanopyApiUser,
  collectionId: string,
): Promise<void> {
  const collection = await loadCollection(collectionId);
  if (
    !collection ||
    !canReadSharedResource(user, collection) ||
    !canMutateSharedResource(user, collection)
  ) {
    throw new CollectionServiceError(404, 'Collection not found');
  }
  const deleted = await prisma.skillCollectionPublicShare.deleteMany({
    where: { collectionId: collection.id },
  });
  if (deleted.count > 0) {
    void recordShareEvent({
      entityType: 'COLLECTION',
      eventType: 'REVOKED',
      surface: 'API',
      audience: 'PUBLIC',
      entityExternalId: collection.externalId,
      actorUserId: user.id,
    });
  }
}

/** Save a public Collection snapshot as a private, user-owned copy. */
export async function saveSharedCollectionCopy(
  user: CurrentCanopyApiUser,
  collectionExternalId: string,
  expected?: { contentHash: string; packageDigest: string },
) {
  if (!isUuid(collectionExternalId)) {
    throw new CollectionServiceError(404, 'Collection not found');
  }
  const saved = await prisma.$transaction(async (tx) => {
    // Serialize saves with source edits and public-share republish/revocation.
    // Lock the collection even when its public share has just been removed.
    await tx.$queryRaw`
      SELECT id FROM skill_collections
      WHERE external_id = ${collectionExternalId}::uuid
      FOR UPDATE
    `;
    await tx.$queryRaw`
      SELECT share.id FROM skill_collection_public_shares AS share
      JOIN skill_collections AS collection ON collection.id = share.collection_id
      WHERE collection.external_id = ${collectionExternalId}::uuid
      FOR UPDATE OF share
    `;
    const source = await tx.skillCollection.findFirst({
      where: {
        externalId: collectionExternalId,
        ...LIVE_OWNER_ORGANIZATION_FILTER,
      },
      select: {
        id: true,
        publicShare: {
          select: {
            pinnedRawCollection: true,
            pinnedContentHash: true,
            pinnedCustomSkills: true,
            packageLink: {
              select: {
                packageId: true,
                package: { select: { digest: true } },
              },
            },
          },
        },
      },
    });
    if (!source?.publicShare) {
      throw new CollectionServiceError(404, 'Collection not found');
    }
    const share = source.publicShare;
    const packageDigest = share.packageLink?.package.digest ?? '';
    if (
      expected &&
      (expected.contentHash !== share.pinnedContentHash ||
        expected.packageDigest !== packageDigest)
    ) {
      throw new CollectionServiceError(
        409,
        'This collection changed. Refresh the page before saving a copy.',
      );
    }
    const findExistingCopy = () =>
      tx.skillCollection.findFirst({
        where: {
          ownerType: 'USER',
          ownerUserId: user.id,
          savedFromCollectionId: source.id,
          savedFromContentHash: share.pinnedContentHash,
          savedFromPackageDigest: packageDigest,
        },
        include: SKILL_COLLECTION_DETAIL_INCLUDE,
      });
    const existing = await findExistingCopy();
    if (existing) return { row: existing, created: false };

    let pinnedDocument: SharedCollectionDocument;
    try {
      pinnedDocument = validateSharedCollectionDocument(
        JSON.parse(share.pinnedRawCollection),
      );
    } catch {
      throw new CollectionServiceError(404, 'Collection not found');
    }
    const pinnedSkills = readPinnedCollectionSkills(share.pinnedCustomSkills);
    if (!pinnedSkills) {
      throw new CollectionServiceError(404, 'Collection not found');
    }
    const pinnedSkillById = new Map(
      pinnedSkills.map((skill) => [skill.id, skill]),
    );
    const customSkills: SharedCollectionCustomSkillPayload[] = [];
    const draftDocument = {
      ...pinnedDocument,
      items: pinnedDocument.items.map((item, index) => {
        if (item.type !== 'custom_skill') return item;
        const pinnedSkill = pinnedSkillById.get(item.skillId);
        if (!pinnedSkill || pinnedSkill.contentHash !== item.contentHash) {
          throw new CollectionServiceError(404, 'Collection not found');
        }
        const clientKey = `saved-copy-${index}`;
        customSkills.push({
          clientKey,
          name: pinnedSkill.name,
          rawSkill: pinnedSkill.rawSkill,
        });
        return {
          type: 'custom_skill' as const,
          clientKey,
          skill_name: item.skill_name,
          ...(item.required === undefined ? {} : { required: item.required }),
        };
      }),
    };
    const rawDraft = JSON.stringify(draftDocument);
    const parsed = parseSharedCollection(rawDraft);
    const canonical = await canonicalizeCollectionDocument({
      user,
      parsed,
      payloads: customSkills,
      ownerRecord: { ownerType: 'USER', ownerUserId: user.id },
      tx,
    });
    const row = await tx.skillCollection.create({
      data: {
        name: parsed.name,
        description: parsed.description,
        rawCollection: canonical.rawCollection,
        skillCount: canonical.skillCount,
        pluginCount: canonical.pluginCount,
        customSkillCount: canonical.customSkillCount,
        createdByUserId: user.id,
        ownerType: 'USER',
        ownerUserId: user.id,
        savedFromCollectionId: source.id,
        savedFromContentHash: share.pinnedContentHash,
        savedFromPackageDigest: packageDigest,
        customSkillLinks: {
          create: canonical.customSkillIds.map((customSkillId) => ({
            customSkillId,
          })),
        },
      },
      include: SKILL_COLLECTION_DETAIL_INCLUDE,
    });
    await tx.skillCollectionRevision.create({
      data: buildCollectionRevisionCreateData({
        collectionId: row.id,
        savedByUser: user,
        action: 'CREATE',
        oldRawCollection: null,
        newRawCollection: canonical.rawCollection,
      }),
    });
    if (share.packageLink) {
      await tx.skillCollectionPackageLink.create({
        data: {
          collectionId: row.id,
          packageId: share.packageLink.packageId,
        },
      });
    }
    return { row, created: true };
  });
  if (saved.created) {
    void recordShareEvent({
      entityType: 'COLLECTION',
      eventType: 'SAVED',
      surface: 'WEB',
      audience: 'PUBLIC',
      entityExternalId: collectionExternalId,
      actorUserId: user.id,
    });
  }
  return toSharedCollectionDetail(saved.row, user);
}

function readPinnedCollectionSkills(value: Prisma.JsonValue): Array<{
  id: string;
  name: string;
  rawSkill: string;
  contentHash: string;
}> | null {
  if (!Array.isArray(value)) return null;
  const skills: Array<{
    id: string;
    name: string;
    rawSkill: string;
    contentHash: string;
  }> = [];
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.name !== 'string' ||
      typeof item.rawSkill !== 'string' ||
      typeof item.contentHash !== 'string'
    ) {
      return null;
    }
    skills.push({
      id: item.id,
      name: item.name,
      rawSkill: item.rawSkill,
      contentHash: item.contentHash,
    });
  }
  return skills;
}

export async function getPublicCollectionShare(
  externalId: string,
  options: {
    clientPackageVersion?: number | null;
    /** CAN-10044 rule C6: plugin reader 2 gets the members' pins. */
    pluginReaderVersion?: number;
  } = {},
): Promise<PublicCollectionShareSnapshot | null> {
  if (!isUuid(externalId)) return null;
  const row = await prisma.skillCollection.findFirst({
    where: { externalId, ...LIVE_OWNER_ORGANIZATION_FILTER },
    select: {
      externalId: true,
      publicShare: {
        select: {
          pinnedRawCollection: true,
          pinnedContentHash: true,
          pinnedSkillCount: true,
          pinnedPluginCount: true,
          pinnedCustomSkillCount: true,
          pinnedCustomSkills: true,
          pinnedReviewedPins: true,
          updatedAt: true,
          packageLink: {
            select: {
              package: { select: { digest: true, manifest: true } },
            },
          },
          publishedByUser: {
            select: {
              publicProfile: { select: { username: true, enabled: true } },
            },
          },
        },
      },
    },
  });
  const share = row?.publicShare;
  if (!row || !share) return null;
  let collectionDocument: SharedCollectionDocument;
  try {
    collectionDocument = validateSharedCollectionDocument(
      JSON.parse(share.pinnedRawCollection),
    );
  } catch {
    return null;
  }
  const customSkills = readPinnedCollectionSkills(share.pinnedCustomSkills);
  if (!customSkills) return null;
  const packageSummary = toPipelinePackageSummary(share.packageLink);
  const packageReadable =
    packageSummary !== undefined &&
    options.clientPackageVersion !== null &&
    (options.clientPackageVersion === undefined ||
      options.clientPackageVersion >=
        requiredPipelinePackageClientVersion(
          share.packageLink?.package.manifest,
        ));
  const profile = share.publishedByUser?.publicProfile;
  return {
    entity: 'collection',
    externalId: row.externalId,
    collection:
      (options.pluginReaderVersion ?? 1) >= 2
        ? withCollectionPluginPins(
            collectionDocument,
            collectionPluginPins(
              share.pinnedReviewedPins,
              share.pinnedContentHash,
              collectionDocument.items,
            ),
          )
        : collectionDocument,
    contentHash: share.pinnedContentHash,
    itemCounts: {
      skills: share.pinnedSkillCount,
      plugins: share.pinnedPluginCount,
      customSkills: share.pinnedCustomSkillCount,
    },
    customSkills,
    ...(packageSummary
      ? {
          distributionMode: packageReadable
            ? ('package' as const)
            : ('definition_only' as const),
          ...(packageReadable ? { package: packageSummary } : {}),
        }
      : {}),
    authorUsername: profile?.enabled ? profile.username : null,
    updatedAt: share.updatedAt.toISOString(),
  };
}

export function serializeCollectionError(error: unknown): Response | null {
  if (error instanceof CollectionServiceError) {
    return Response.json(error.body ?? { error: error.message }, {
      status: error.status,
    });
  }
  if (error instanceof CollectionParseError) {
    return Response.json({ error: error.message }, { status: 400 });
  }
  if (error instanceof SharedResourceAuthError) {
    return sharedResourceAuthErrorResponse(error);
  }
  if (error instanceof SyntaxError) {
    return Response.json(
      { error: 'Request body must be valid JSON' },
      { status: 400 },
    );
  }
  const packageError = pipelinePackageRouteError(error);
  if (packageError) return packageError;
  return null;
}

import { createHash, randomUUID } from 'crypto';
import { checkSharedBotDocumentInstallable } from '@canopy/pipeline-interop/shared-bot-installable';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import {
  buildCustomBotVisibilityWhere,
  canManageSharedResource,
  canMutateSharedResource,
  canReadSharedResource,
  existingSharedResourceOwnerOrg,
  resolveSharedResourceOwnerForCreate,
  SharedResourceAuthError,
  sharedByUserIdForCreate,
  sharedByUserIdUpdate,
  sharedResourceAuthErrorResponse,
  withCurrentMemberships,
  type SharedResourceOwnerRecord,
  type SharedResourceShareScope,
} from '@/lib/shared-resources/shared-resource-auth';
import { LIVE_OWNER_ORGANIZATION_FILTER } from '@/lib/shared-resources/owner-organization-visibility';
import { recordShareEvent } from '@/lib/share-analytics/share-analytics-service';
import { RequestBodyTooLargeError } from '@/lib/read-bounded-request-text';
import type { PublicBotShareSnapshot } from '@canopy/protocol';
import {
  botSharePath,
  hasPinnedPlugin,
  readSharedBotDocumentFor,
  screenSharedBotContent,
  serializeSharedBotForHash,
  sharedBotIdForCreateKey,
  sharedBotSecretMessage,
  SHARED_BOT_MAX_BYTES,
  SHARED_BOT_CREATE_STOPPED_CODE,
  SHARED_BOT_READER_VERSION,
  SHARED_BOT_SECRET_DETECTED_CODE,
  type BotShareOwner,
  type BotShareScope,
  type ListSharedBotsResponse,
  type SharedBotDetail,
  type SharedBotDocument,
  type PublishSharedBotPublicShareResponse,
  type SharedBotPublicShareInfo,
  type SharedBotSummary,
} from '@canopy/protocol/bots';
import type { Prisma } from '../../../generated/client';

export const MAX_SHARED_BOT_REQUEST_BYTES =
  2 * SHARED_BOT_MAX_BYTES + 1024 * 1024;

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const NOT_FOUND = 'Bot not found';
const NO_PERMISSION = 'You do not have permission to modify this Bot';
const CHANGED = 'Bot has changed since it was loaded';

const CUSTOM_BOT_SUMMARY_SELECT = {
  id: true,
  externalId: true,
  name: true,
  description: true,
  contentHash: true,
  createdAt: true,
  updatedAt: true,
  createdByUserId: true,
  ownerType: true,
  ownerUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
  sharedByUserId: true,
  createdByUser: { select: { externalId: true, name: true, email: true } },
  ownerUser: { select: { externalId: true, name: true } },
  ownerOrganizationTeam: {
    select: {
      externalId: true,
      name: true,
      organizationId: true,
      organization: { select: { externalId: true, name: true } },
    },
  },
  ownerOrganization: { select: { externalId: true, name: true } },
  publicShare: {
    select: {
      externalId: true,
      pinnedContentHash: true,
      createdAt: true,
      updatedAt: true,
    },
  },
} as const;

const CUSTOM_BOT_DETAIL_SELECT = {
  ...CUSTOM_BOT_SUMMARY_SELECT,
  rawBot: true,
} as const;

type CustomBotSummaryRecord = Prisma.CustomBotGetPayload<{
  select: typeof CUSTOM_BOT_SUMMARY_SELECT;
}> &
  SharedResourceOwnerRecord;

type CustomBotRecord = Prisma.CustomBotGetPayload<{
  select: typeof CUSTOM_BOT_DETAIL_SELECT;
}> &
  SharedResourceOwnerRecord;

export class BotServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'BotServiceError';
  }
}

interface ParsedBot {
  bot: SharedBotDocument;
  contentHash: string;
}

interface ParsedWriteRequest {
  bot: ParsedBot;
  shareScope?: SharedResourceShareScope;
  teamId?: string;
  organizationId?: string;
  expected: ExpectedVersion;
  revokePublicShare?: { externalId: string; updatedAt: Date };
}

interface ExpectedVersion {
  contentHash?: string;
  updatedAt?: Date;
  publicShareId?: string | null;
}

export type ReviewedVersionRule = 'optional' | 'required';

function requireReviewedVersion(
  expected: ExpectedVersion,
  rule: ReviewedVersionRule,
): ExpectedVersion {
  if (
    rule === 'required' &&
    (expected.contentHash === undefined ||
      expected.updatedAt === undefined ||
      expected.publicShareId === undefined)
  ) {
    throw new BotServiceError(
      400,
      'expectedContentHash, expectedUpdatedAt and expectedPublicShareId are required',
    );
  }
  return expected;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPrismaInputJsonValue(
  value: unknown,
): value is Prisma.InputJsonValue {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every((item) => item === null || isPrismaInputJsonValue(item));
  }
  if (isRecord(value)) {
    return Object.values(value).every(
      (item) => item === null || isPrismaInputJsonValue(item),
    );
  }
  return false;
}

function toJsonInput(value: unknown): Prisma.InputJsonValue {
  if (!isPrismaInputJsonValue(value)) {
    throw new BotServiceError(500, 'Bot document is not valid JSON');
  }
  return value;
}

async function acceptSharedBot(value: unknown): Promise<SharedBotDocument> {
  const result = await checkSharedBotDocumentInstallable(value);
  if (!result.ok) throw new BotServiceError(400, result.error);
  const { blocked } = screenSharedBotContent(result.document);
  const first = blocked[0];
  if (first === undefined) return result.document;
  const message = sharedBotSecretMessage(first);
  throw new BotServiceError(422, message, {
    error: message,
    code: SHARED_BOT_SECRET_DETECTED_CODE,
    findings: blocked,
  });
}

function servedBot(
  raw: unknown,
  storedHash: string,
  readerVersion: number,
): { bot: SharedBotDocument; contentHash: string } | null {
  const result = readSharedBotDocumentFor(raw, readerVersion);
  if (!result.ok) return null;
  const contentHash = result.projected
    ? createHash('sha256')
        .update(serializeSharedBotForHash(result.document))
        .digest('hex')
    : storedHash;
  return { bot: result.document, contentHash };
}

function parseShareScope(value: unknown): SharedResourceShareScope {
  if (value === 'private' || value === 'team' || value === 'organization') {
    return value;
  }
  throw new BotServiceError(
    400,
    'shareScope must be one of: private, team, organization',
  );
}

function parseOptionalUuid(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (!isUuid(value)) {
    throw new BotServiceError(400, `${fieldName} must be a valid UUID`);
  }
  return value;
}

function parseRevokePublicShare(
  value: unknown,
): ParsedWriteRequest['revokePublicShare'] {
  if (value === undefined) return undefined;
  const invalid = new BotServiceError(
    400,
    'revokePublicShare must carry a valid externalId and updatedAt',
  );
  if (
    !isRecord(value) ||
    typeof value.externalId !== 'string' ||
    !isUuid(value.externalId) ||
    typeof value.updatedAt !== 'string'
  ) {
    throw invalid;
  }
  const updatedAt = new Date(value.updatedAt);
  if (Number.isNaN(updatedAt.getTime())) throw invalid;
  return { externalId: value.externalId, updatedAt };
}

function parseExpectedVersion(
  parsed: Record<string, unknown>,
): ExpectedVersion {
  const hash = parsed.expectedContentHash;
  let contentHash: string | undefined;
  if (hash !== undefined) {
    if (typeof hash !== 'string' || hash.length === 0) {
      throw new BotServiceError(
        400,
        'expectedContentHash must be a non-empty string',
      );
    }
    contentHash = hash;
  }
  const revision = parsed.expectedUpdatedAt;
  let updatedAt: Date | undefined;
  if (revision !== undefined) {
    updatedAt = typeof revision === 'string' ? new Date(revision) : undefined;
    if (updatedAt === undefined || Number.isNaN(updatedAt.getTime())) {
      throw new BotServiceError(
        400,
        'expectedUpdatedAt must be a valid timestamp',
      );
    }
  }
  const link = parsed.expectedPublicShareId;
  let publicShareId: string | null | undefined;
  if (link !== undefined) {
    if (link !== null && (typeof link !== 'string' || !isUuid(link))) {
      throw new BotServiceError(
        400,
        'expectedPublicShareId must be a valid UUID or null',
      );
    }
    publicShareId = link === null ? null : link.toLowerCase();
  }
  return { contentHash, updatedAt, publicShareId };
}

function isServedContentHash(
  current: { contentHash: string; rawBot: unknown },
  hash: string,
  orServed: boolean,
): boolean {
  if (hash === current.contentHash) return true;
  const raw = current.rawBot;
  if (
    !orServed ||
    !isRecord(raw) ||
    !(
      (isRecord(raw.glyph) && raw.glyph.kind === 'image') ||
      hasPinnedPlugin(raw)
    )
  ) {
    return false;
  }
  for (let reader = 1; reader <= SHARED_BOT_READER_VERSION; reader += 1) {
    const served = servedBot(current.rawBot, current.contentHash, reader);
    if (served?.contentHash === hash) return true;
  }
  return false;
}

function assertExpectedVersion(
  current: {
    contentHash: string;
    rawBot: unknown;
    updatedAt: Date;
    publicShare: { externalId: string } | null;
  },
  expected: ExpectedVersion,
): void {
  if (
    (expected.contentHash !== undefined &&
      !isServedContentHash(
        current,
        expected.contentHash,
        expected.updatedAt !== undefined,
      )) ||
    (expected.updatedAt !== undefined &&
      expected.updatedAt.getTime() !== current.updatedAt.getTime()) ||
    (expected.publicShareId !== undefined &&
      expected.publicShareId !==
        (current.publicShare?.externalId.toLowerCase() ?? null))
  ) {
    throw new BotServiceError(409, CHANGED);
  }
}

function isReplayedContentUpdate(
  current: { contentHash: string; rawBot: unknown },
  request: ParsedWriteRequest,
): boolean {
  const { contentHash: reviewedHash, updatedAt } = request.expected;
  return (
    request.shareScope === undefined &&
    request.revokePublicShare === undefined &&
    request.bot.contentHash === current.contentHash &&
    (reviewedHash === undefined ||
      !isServedContentHash(current, reviewedHash, updatedAt === undefined))
  );
}

function nextRevision(locked: { updatedAt: Date }): Date {
  return new Date(Math.max(Date.now(), locked.updatedAt.getTime() + 1));
}

async function advanceRevision(
  tx: Prisma.TransactionClient,
  locked: { id: number; updatedAt: Date },
): Promise<Date> {
  const updatedAt = nextRevision(locked);
  await tx.customBot.update({
    where: { id: locked.id },
    data: { updatedAt },
  });
  return updatedAt;
}

async function revokePublicLink(
  tx: Prisma.TransactionClient,
  bot: { id: number; updatedAt: Date },
  where: { externalId: string; updatedAt: Date } | null = null,
): Promise<number> {
  const revoked = await tx.customBotPublicShare.deleteMany({
    where: { botId: bot.id, ...(where ?? {}) },
  });
  if (revoked.count > 0) await advanceRevision(tx, bot);
  return revoked.count;
}

async function parseWriteRequest(
  bodyText: string,
  mode: 'create' | 'update',
  reviewed: ReviewedVersionRule = 'optional',
): Promise<ParsedWriteRequest> {
  if (!bodyText.trim()) throw new BotServiceError(400, 'bot is required');
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new BotServiceError(400, 'Request body is not valid JSON');
  }
  if (!isRecord(parsed) || !('bot' in parsed)) {
    throw new BotServiceError(400, 'bot is required');
  }
  const shareScope =
    parsed.shareScope === undefined
      ? mode === 'create'
        ? 'private'
        : undefined
      : parseShareScope(parsed.shareScope);
  const teamId = parseOptionalUuid(parsed.teamId, 'teamId');
  const organizationId = parseOptionalUuid(
    parsed.organizationId,
    'organizationId',
  );
  if (shareScope === 'team' && !teamId) {
    throw new BotServiceError(
      400,
      'teamId is required when shareScope is "team"',
    );
  }
  if (shareScope === 'organization' && !organizationId) {
    throw new BotServiceError(
      400,
      'organizationId is required when shareScope is "organization"',
    );
  }
  const expected: ExpectedVersion =
    mode === 'update'
      ? requireReviewedVersion(parseExpectedVersion(parsed), reviewed)
      : {};
  const bot = await acceptSharedBot(parsed.bot);
  const contentHash = createHash('sha256')
    .update(serializeSharedBotForHash(bot))
    .digest('hex');
  return {
    bot: { bot, contentHash },
    shareScope,
    teamId: shareScope === 'team' ? teamId : undefined,
    organizationId: shareScope === 'organization' ? organizationId : undefined,
    expected,
    revokePublicShare:
      mode === 'update'
        ? parseRevokePublicShare(parsed.revokePublicShare)
        : undefined,
  };
}

function parseLimit(value: string | null): number {
  if (value == null || value === '') return DEFAULT_LIMIT;
  const limit = /^\d+$/.test(value) ? Number.parseInt(value, 10) : NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new BotServiceError(
      400,
      `limit must be an integer between 1 and ${MAX_LIMIT}`,
    );
  }
  return limit;
}

function decodeCursor(cursor: string): { updatedAt: Date; id: string } {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    if (
      isRecord(parsed) &&
      typeof parsed.updatedAt === 'string' &&
      typeof parsed.id === 'string' &&
      isUuid(parsed.id)
    ) {
      const updatedAt = new Date(parsed.updatedAt);
      if (!Number.isNaN(updatedAt.getTime()))
        return { updatedAt, id: parsed.id };
    }
  } catch {}
  throw new BotServiceError(400, 'cursor must be a valid pagination cursor');
}

function encodeCursor(updatedAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ updatedAt: updatedAt.toISOString(), id }),
    'utf8',
  ).toString('base64url');
}

function toShareScope(
  bot: Pick<CustomBotSummaryRecord, 'ownerType'>,
): BotShareScope {
  switch (bot.ownerType) {
    case 'USER':
      return 'private';
    case 'TEAM':
      return 'team';
    case 'ORGANIZATION':
      return 'organization';
  }
}

function toOwnerApi(bot: CustomBotSummaryRecord): BotShareOwner {
  switch (bot.ownerType) {
    case 'USER': {
      const owner = bot.ownerUser ?? bot.createdByUser;
      return { type: 'user', id: owner.externalId, name: owner.name };
    }
    case 'TEAM': {
      const team = bot.ownerOrganizationTeam;
      if (!team?.organization) {
        throw new BotServiceError(500, 'Team-owned Bot is missing its team');
      }
      return {
        type: 'team',
        id: team.externalId,
        name: team.name,
        organization: {
          id: team.organization.externalId,
          name: team.organization.name,
        },
      };
    }
    case 'ORGANIZATION': {
      const organization = bot.ownerOrganization;
      if (!organization) {
        throw new BotServiceError(
          500,
          'Organization-owned Bot is missing its organization',
        );
      }
      return {
        type: 'organization',
        id: organization.externalId,
        name: organization.name,
      };
    }
  }
}

function toPublicShareInfo(
  bot: CustomBotSummaryRecord,
): SharedBotPublicShareInfo | null {
  if (!bot.publicShare) return null;
  return {
    externalId: bot.publicShare.externalId,
    pinnedContentHash: bot.publicShare.pinnedContentHash,
    upToDate: bot.publicShare.pinnedContentHash === bot.contentHash,
    sharePath: botSharePath(bot.publicShare.externalId),
    createdAt: bot.publicShare.createdAt.toISOString(),
    updatedAt: bot.publicShare.updatedAt.toISOString(),
  };
}

function toSummary(
  bot: CustomBotSummaryRecord,
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode,
): SharedBotSummary {
  const canManage = canManageSharedResource(user, bot, accessMode);
  return {
    id: bot.externalId,
    name: bot.name,
    description: bot.description,
    contentHash: bot.contentHash,
    shareScope: toShareScope(bot),
    owner: toOwnerApi(bot),
    createdBy: {
      id: bot.createdByUser.externalId,
      name: bot.createdByUser.name,
      email: bot.createdByUser.email ?? null,
    },
    createdAt: bot.createdAt.toISOString(),
    updatedAt: bot.updatedAt.toISOString(),
    canUpdate: canManage,
    canDelete: canManage,
    publicShare: toPublicShareInfo(bot),
  };
}

function toDetail(
  bot: CustomBotRecord,
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode,
  readerVersion: number,
): SharedBotDetail {
  const served = servedBot(bot.rawBot, bot.contentHash, readerVersion);
  if (!served) throw new BotServiceError(500, 'Stored Bot document is invalid');
  return {
    ...toSummary(bot, user, accessMode),
    contentHash: served.contentHash,
    bot: served.bot,
  };
}

function recordBotShareEvent(
  eventType: 'PUBLISHED' | 'REVOKED',
  botExternalId: string,
  actorUserId: number,
  audience: 'PUBLIC' | 'TEAM' | 'ORGANIZATION' = 'PUBLIC',
): void {
  void recordShareEvent({
    entityType: 'BOT',
    eventType,
    surface: 'API',
    audience,
    entityExternalId: botExternalId,
    actorUserId,
  });
}

function recordScopedShareEvent(
  eventType: 'PUBLISHED' | 'REVOKED',
  bot: Pick<CustomBotSummaryRecord, 'ownerType' | 'externalId'>,
  actorUserId: number,
): void {
  if (bot.ownerType !== 'TEAM' && bot.ownerType !== 'ORGANIZATION') return;
  recordBotShareEvent(eventType, bot.externalId, actorUserId, bot.ownerType);
}

function ownerChanged(previous: CustomBotRecord, next: CustomBotRecord) {
  return (
    previous.ownerType !== next.ownerType ||
    previous.ownerUserId !== next.ownerUserId ||
    previous.ownerOrganizationTeamId !== next.ownerOrganizationTeamId ||
    previous.ownerOrganizationId !== next.ownerOrganizationId
  );
}

async function loadBot(
  botId: string,
  client: Pick<Prisma.TransactionClient, 'customBot'> = prisma,
): Promise<CustomBotRecord | null> {
  if (!isUuid(botId)) return null;
  return client.customBot.findUnique({
    where: { externalId: botId },
    select: CUSTOM_BOT_DETAIL_SELECT,
  });
}

async function loadLockedBot(
  tx: Prisma.TransactionClient,
  botId: string,
): Promise<CustomBotRecord | null> {
  if (!isUuid(botId)) return null;
  await tx.$executeRaw`SELECT id FROM custom_bots WHERE external_id = ${botId}::uuid FOR UPDATE`;
  return loadBot(botId, tx);
}

function requireReadable(
  user: CurrentCanopyApiUser,
  bot: CustomBotRecord | null,
  accessMode: ResourceAccessMode,
): CustomBotRecord {
  if (!bot || !canReadSharedResource(user, bot, accessMode)) {
    throw new BotServiceError(404, NOT_FOUND);
  }
  return bot;
}

function requireManageable(
  user: CurrentCanopyApiUser,
  bot: CustomBotRecord | null,
  accessMode: ResourceAccessMode,
): CustomBotRecord {
  const readable = requireReadable(user, bot, accessMode);
  if (!canManageSharedResource(user, readable, accessMode)) {
    throw new BotServiceError(403, NO_PERMISSION);
  }
  return readable;
}

export async function listSharedBots(
  user: CurrentCanopyApiUser,
  searchParams: URLSearchParams,
  accessMode: ResourceAccessMode = 'standard',
): Promise<ListSharedBotsResponse> {
  const limit = parseLimit(searchParams.get('limit'));
  const query = searchParams.get('q')?.trim() || undefined;
  const createdBy = searchParams.get('createdBy')?.trim();
  if (createdBy && createdBy !== 'me' && createdBy !== 'anyone') {
    throw new BotServiceError(400, 'createdBy must be "me" or "anyone"');
  }
  const cursorParam = searchParams.get('cursor');
  const cursor = cursorParam ? decodeCursor(cursorParam) : null;
  const where: Prisma.CustomBotWhereInput[] =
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
    where.push({ ownerType: 'USER', ownerUserId: user.id });
  } else if (shareScope === 'organization') {
    const organizationId = parseOptionalUuid(
      searchParams.get('organizationId'),
      'organizationId',
    );
    if (!organizationId) {
      throw new BotServiceError(400, 'organizationId is required');
    }
    where.push({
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
    throw new BotServiceError(400, 'Invalid Bot inventory scope');
  }
  if (query) where.push({ name: { contains: query, mode: 'insensitive' } });
  if (createdBy === 'me') where.push({ createdByUserId: user.id });
  if (cursor) {
    where.push({
      OR: [
        { updatedAt: { lt: cursor.updatedAt } },
        { updatedAt: cursor.updatedAt, externalId: { lt: cursor.id } },
      ],
    });
  }
  const visibility = buildCustomBotVisibilityWhere(user, accessMode);
  if (visibility) where.push(visibility);
  const bots = await prisma.customBot.findMany({
    where: where.length > 0 ? { AND: where } : undefined,
    select: CUSTOM_BOT_SUMMARY_SELECT,
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
  });
  const page = bots.slice(0, limit);
  const last = page[page.length - 1];
  return {
    bots: page.map((bot) => toSummary(bot, user, accessMode)),
    ...(bots.length > limit && last
      ? { nextCursor: encodeCursor(last.updatedAt, last.externalId) }
      : {}),
  };
}

export async function createSharedBot(
  user: CurrentCanopyApiUser,
  bodyText: string,
  readerVersion: number,
): Promise<SharedBotDetail> {
  const request = await parseWriteRequest(bodyText, 'create');
  const created = await insertSharedBot(user, request);
  recordScopedShareEvent('PUBLISHED', created, user.id);
  return toDetail(created, user, 'standard', readerVersion);
}

function parseCreateKey(bodyText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new BotServiceError(400, 'Request body is not valid JSON');
  }
  const createKey = isRecord(parsed)
    ? parseOptionalUuid(parsed.createKey, 'createKey')
    : undefined;
  if (createKey === undefined)
    throw new BotServiceError(400, 'createKey is required');
  return createKey.toLowerCase();
}

function keyedBotId(user: CurrentCanopyApiUser, createKey: string): string {
  return sharedBotIdForCreateKey(user.externalId, createKey, (data) =>
    createHash('sha1').update(data).digest(),
  );
}

async function claimCreateKey(
  tx: Prisma.TransactionClient,
  user: CurrentCanopyApiUser,
  createKey: string,
): Promise<boolean> {
  const inserted = await tx.$executeRaw`
    INSERT INTO custom_bot_create_keys (created_by_user_id, create_key)
    VALUES (${user.id}, ${createKey}::uuid)
    ON CONFLICT (created_by_user_id, create_key) DO NOTHING`;
  return inserted > 0;
}

function existingKeyedBot(
  user: CurrentCanopyApiUser,
  bot: CustomBotRecord,
  readerVersion: number,
): SharedBotDetail {
  if (bot.createdByUserId !== user.id)
    throw new BotServiceError(409, 'This create key is already in use');
  return toDetail(
    requireReadable(user, bot, 'standard'),
    user,
    'standard',
    readerVersion,
  );
}

const SHARE_STOPPED_MESSAGE = 'This share was stopped.';

export async function createKeyedSharedBot(
  user: CurrentCanopyApiUser,
  bodyText: string,
  readerVersion: number,
): Promise<{ readonly bot: SharedBotDetail; readonly created: boolean }> {
  const createKey = parseCreateKey(bodyText);
  const externalId = keyedBotId(user, createKey);
  const request = await parseWriteRequest(bodyText, 'create').then(
    (parsed) => ({ ok: true as const, parsed }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const result = await prisma.$transaction(async (tx) => {
    if (!(await claimCreateKey(tx, user, createKey))) {
      const existing = await loadBot(externalId, tx);
      if (!existing)
        throw new BotServiceError(409, SHARE_STOPPED_MESSAGE, {
          error: SHARE_STOPPED_MESSAGE,
          code: SHARED_BOT_CREATE_STOPPED_CODE,
        });
      const actor = await withCurrentMemberships(user, tx);
      return {
        bot: existingKeyedBot(actor, existing, readerVersion),
        created: null,
      };
    }
    if (!request.ok) throw request.error;
    return {
      bot: null,
      created: await insertSharedBotIn(tx, user, request.parsed, externalId),
    };
  });
  if (result.created === null) return { bot: result.bot, created: false };
  recordScopedShareEvent('PUBLISHED', result.created, user.id);
  return {
    bot: toDetail(result.created, user, 'standard', readerVersion),
    created: true,
  };
}

export async function fenceKeyedSharedBot(
  user: CurrentCanopyApiUser,
  createKeyParam: string,
): Promise<void> {
  if (!isUuid(createKeyParam))
    throw new BotServiceError(400, 'createKey must be a UUID');
  const createKey = createKeyParam.toLowerCase();
  const externalId = keyedBotId(user, createKey);
  const outcome = await prisma.$transaction(
    async (
      tx,
    ): Promise<
      | { readonly deleted: CustomBotRecord | null }
      | { readonly refused: unknown }
    > => {
      await claimCreateKey(tx, user, createKey);
      const locked = await loadLockedBot(tx, externalId);
      if (!locked) return { deleted: null };
      if (locked.createdByUserId !== user.id)
        return { refused: new BotServiceError(404, NOT_FOUND) };
      const actor = await withCurrentMemberships(user, tx);
      let current: CustomBotRecord;
      try {
        current = requireManageable(actor, locked, 'standard');
      } catch (error) {
        return { refused: error };
      }
      await tx.customBot.delete({ where: { id: current.id } });
      return { deleted: current };
    },
  );
  if ('refused' in outcome) throw outcome.refused;
  const deleted = outcome.deleted;
  if (deleted === null) return;
  recordScopedShareEvent('REVOKED', deleted, user.id);
  if (deleted.publicShare) {
    recordBotShareEvent('REVOKED', deleted.externalId, user.id);
  }
}

async function insertSharedBot(
  user: CurrentCanopyApiUser,
  request: ParsedWriteRequest,
): Promise<CustomBotRecord> {
  return prisma.$transaction((tx) => insertSharedBotIn(tx, user, request));
}

async function insertSharedBotIn(
  tx: Prisma.TransactionClient,
  user: CurrentCanopyApiUser,
  request: ParsedWriteRequest,
  externalId?: string,
): Promise<CustomBotRecord> {
  const actor = await withCurrentMemberships(user, tx);
  const ownerData = await resolveSharedResourceOwnerForCreate(
    actor,
    {
      shareScope: request.shareScope ?? 'private',
      teamId: request.teamId,
      organizationId: request.organizationId,
    },
    'standard',
    tx,
  );
  return tx.customBot.create({
    data: {
      name: request.bot.bot.name,
      description: request.bot.bot.description,
      rawBot: toJsonInput(request.bot.bot),
      contentHash: request.bot.contentHash,
      createdByUserId: user.id,
      sharedByUserId: sharedByUserIdForCreate(ownerData, user.id),
      ...ownerData,
      ...(externalId === undefined ? {} : { externalId }),
    },
    select: CUSTOM_BOT_DETAIL_SELECT,
  });
}

export async function getSharedBot(
  user: CurrentCanopyApiUser,
  botId: string,
  readerVersion: number,
  accessMode: ResourceAccessMode = 'standard',
): Promise<SharedBotDetail> {
  const bot = requireReadable(user, await loadBot(botId), accessMode);
  return toDetail(bot, user, accessMode, readerVersion);
}

async function writeUpdate(
  tx: Prisma.TransactionClient,
  actor: CurrentCanopyApiUser,
  current: CustomBotRecord,
  request: ParsedWriteRequest,
  accessMode: ResourceAccessMode,
): Promise<{ updated: CustomBotRecord; contentChanged: boolean }> {
  if (!isReplayedContentUpdate(current, request)) {
    assertExpectedVersion(current, request.expected);
  }
  if (
    request.shareScope === undefined &&
    existingSharedResourceOwnerOrg(current).kind === 'unresolvable'
  ) {
    throw new BotServiceError(404, NOT_FOUND);
  }
  const ownerData =
    request.shareScope === undefined
      ? undefined
      : await resolveSharedResourceOwnerForCreate(
          actor,
          {
            shareScope: request.shareScope,
            teamId: request.teamId,
            organizationId: request.organizationId,
          },
          accessMode,
          tx,
        );
  const contentChanged = request.bot.contentHash !== current.contentHash;
  if (
    ownerData !== undefined &&
    ownerData.ownerType !== 'USER' &&
    current.publicShare &&
    !request.revokePublicShare
  ) {
    throw new BotServiceError(
      409,
      'Revoke the public link before changing the sharing audience.',
    );
  }
  if (
    !contentChanged &&
    ownerData === undefined &&
    !request.revokePublicShare
  ) {
    return { updated: current, contentChanged };
  }
  const written = await tx.customBot.updateMany({
    where: { id: current.id, contentHash: current.contentHash },
    data: {
      ...(contentChanged
        ? {
            name: request.bot.bot.name,
            description: request.bot.bot.description,
            rawBot: toJsonInput(request.bot.bot),
            contentHash: request.bot.contentHash,
          }
        : {}),
      ...(ownerData ?? {}),
      ...sharedByUserIdUpdate(current, ownerData, actor.id),
      updatedAt: nextRevision(current),
    },
  });
  if (written.count === 0) throw new BotServiceError(409, CHANGED);
  if (request.revokePublicShare) {
    const revoked = await revokePublicLink(
      tx,
      current,
      request.revokePublicShare,
    );
    if (revoked === 0) {
      throw new BotServiceError(
        409,
        'The public link changed before it could be revoked. Refresh and try again.',
      );
    }
  } else if (
    contentChanged &&
    current.publicShare &&
    (ownerData?.ownerType ?? current.ownerType) === 'USER'
  ) {
    await tx.customBotPublicShare.updateMany({
      where: { botId: current.id },
      data: {
        pinnedBot: toJsonInput(request.bot.bot),
        pinnedContentHash: request.bot.contentHash,
        pinnedName: request.bot.bot.name,
        publishedByUserId: actor.id,
      },
    });
  }
  const reloaded = await loadBot(current.externalId, tx);
  if (!reloaded)
    throw new BotServiceError(500, 'Updated Bot could not be loaded');
  return { updated: reloaded, contentChanged };
}

export async function updateSharedBot(
  user: CurrentCanopyApiUser,
  botId: string,
  bodyText: string,
  readerVersion: number,
  accessMode: ResourceAccessMode = 'standard',
  reviewed: ReviewedVersionRule = 'optional',
): Promise<SharedBotDetail> {
  const request = await parseWriteRequest(bodyText, 'update', reviewed);
  const { loaded, updated, contentChanged } = await prisma.$transaction(
    async (tx) => {
      const locked = await loadLockedBot(tx, botId);
      const actor = await withCurrentMemberships(user, tx);
      const current = requireManageable(actor, locked, accessMode);
      const result = await writeUpdate(tx, actor, current, request, accessMode);
      return { loaded: current, ...result };
    },
  );
  if (request.revokePublicShare) {
    recordBotShareEvent('REVOKED', loaded.externalId, user.id);
  } else if (contentChanged && updated.publicShare) {
    recordBotShareEvent('PUBLISHED', updated.externalId, user.id);
  }
  if (ownerChanged(loaded, updated)) {
    recordScopedShareEvent('REVOKED', loaded, user.id);
    recordScopedShareEvent('PUBLISHED', updated, user.id);
  }
  return toDetail(updated, user, accessMode, readerVersion);
}

export async function deleteSharedBot(
  user: CurrentCanopyApiUser,
  botId: string,
  accessMode: ResourceAccessMode = 'standard',
): Promise<void> {
  const bot = await prisma.$transaction(async (tx) => {
    const locked = await loadLockedBot(tx, botId);
    const actor = await withCurrentMemberships(user, tx);
    const current = requireManageable(actor, locked, accessMode);
    await tx.customBot.delete({ where: { id: current.id } });
    return current;
  });
  recordScopedShareEvent('REVOKED', bot, user.id);
  if (bot.publicShare) {
    recordBotShareEvent('REVOKED', bot.externalId, user.id);
  }
}

export function parsePublishPublicShareBody(
  bodyText: string,
  reviewed: ReviewedVersionRule = 'optional',
): ExpectedVersion {
  if (!bodyText.trim()) return requireReviewedVersion({}, reviewed);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new BotServiceError(400, 'Request body is not valid JSON');
  }
  if (!isRecord(parsed)) throw new BotServiceError(400, 'Invalid request body');
  return requireReviewedVersion(parseExpectedVersion(parsed), reviewed);
}

export async function publishBotPublicShare(
  user: CurrentCanopyApiUser,
  botId: string,
  accessMode: ResourceAccessMode = 'standard',
  expected: ExpectedVersion = {},
): Promise<PublishSharedBotPublicShareResponse> {
  const published = await prisma.$transaction(async (tx) => {
    const locked = await loadLockedBot(tx, botId);
    const actor = await withCurrentMemberships(user, tx);
    const bot = requireReadable(actor, locked, accessMode);
    if (!canMutateSharedResource(actor, bot, accessMode)) {
      throw new BotServiceError(403, NO_PERMISSION);
    }
    if (bot.ownerType !== 'USER') {
      throw new BotServiceError(
        409,
        'Move this Bot to Private before publishing its public link.',
      );
    }
    assertExpectedVersion(bot, expected);
    const document = await acceptSharedBot(bot.rawBot);
    const pinned = {
      pinnedBot: toJsonInput(document),
      pinnedContentHash: bot.contentHash,
      pinnedName: bot.name,
      publishedByUserId: user.id,
    };
    const row = await tx.customBotPublicShare.upsert({
      where: { botId: bot.id },
      create: { externalId: randomUUID(), botId: bot.id, ...pinned },
      update: pinned,
    });
    const botUpdatedAt = await advanceRevision(tx, bot);
    return { share: row, itemExternalId: bot.externalId, botUpdatedAt };
  });
  const { share, itemExternalId, botUpdatedAt } = published;
  recordBotShareEvent('PUBLISHED', itemExternalId, user.id);
  return {
    publicShare: {
      externalId: share.externalId,
      pinnedContentHash: share.pinnedContentHash,
      upToDate: true,
      sharePath: botSharePath(share.externalId),
      createdAt: share.createdAt.toISOString(),
      updatedAt: share.updatedAt.toISOString(),
    },
    botUpdatedAt: botUpdatedAt.toISOString(),
  };
}

export async function revokeBotPublicShare(
  user: CurrentCanopyApiUser,
  botId: string,
  accessMode: ResourceAccessMode = 'standard',
): Promise<void> {
  const { bot, deleted } = await prisma.$transaction(async (tx) => {
    const locked = await loadLockedBot(tx, botId);
    const actor = await withCurrentMemberships(user, tx);
    const current = requireReadable(actor, locked, accessMode);
    if (!canMutateSharedResource(actor, current, accessMode)) {
      throw new BotServiceError(403, NO_PERMISSION);
    }
    const deleted = await revokePublicLink(tx, current);
    return { bot: current, deleted };
  });
  if (deleted > 0 && bot.publicShare) {
    recordBotShareEvent('REVOKED', bot.externalId, user.id);
  }
}

export async function getPublicBotShare(
  linkId: string,
  readerVersion: number,
): Promise<PublicBotShareSnapshot | null> {
  if (!isUuid(linkId)) return null;
  const share = await prisma.customBotPublicShare.findFirst({
    where: {
      externalId: linkId.toLowerCase(),
      bot: LIVE_OWNER_ORGANIZATION_FILTER,
    },
    select: {
      bot: { select: { externalId: true } },
      pinnedBot: true,
      pinnedContentHash: true,
      updatedAt: true,
      publishedByUser: {
        select: {
          publicProfile: { select: { username: true, enabled: true } },
        },
      },
    },
  });
  if (!share) return null;
  const served = servedBot(
    share.pinnedBot,
    share.pinnedContentHash,
    readerVersion,
  );
  if (!served) return null;
  const profile = share.publishedByUser?.publicProfile;
  return {
    entity: 'bot',
    externalId: share.bot.externalId,
    bot: served.bot,
    contentHash: served.contentHash,
    authorUsername: profile?.enabled ? profile.username : null,
    updatedAt: share.updatedAt.toISOString(),
  };
}

export async function isBotSharedWithMembers(botId: string): Promise<boolean> {
  if (!isUuid(botId)) return false;
  const bot = await prisma.customBot.findFirst({
    where: {
      ...LIVE_OWNER_ORGANIZATION_FILTER,
      externalId: botId.toLowerCase(),
      ownerType: { in: ['TEAM', 'ORGANIZATION'] },
    },
    select: { id: true },
  });
  return bot !== null;
}

export function serializeBotError(error: unknown): Response | null {
  if (error instanceof BotServiceError) {
    return Response.json(error.body ?? { error: error.message }, {
      status: error.status,
    });
  }
  if (error instanceof SharedResourceAuthError) {
    return sharedResourceAuthErrorResponse(error);
  }
  if (error instanceof RequestBodyTooLargeError) {
    return Response.json({ error: error.message }, { status: 413 });
  }
  return null;
}

/**
 * Shared Bots (CAN-9524): stores a Bot shared as a copy with a Team, an
 * Organization or anyone with the link, and serves its public snapshot.
 * Mirrors the shared Agent service (`agent-service.ts`) without packages,
 * revisions or installer notifications; a copy detects updates itself.
 *
 * Every write accepts the document only through the shared Bot install gate
 * (`checkSharedBotDocumentInstallable`) and refuses one whose content looks
 * like it holds a secret (`screenSharedBotContent`), so neither a Bot a
 * recipient couldn't install nor a secret reaches the database or a public
 * link.
 */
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

/**
 * The most a create or update route reads. JSON escaping at most doubles
 * the document; the extra MiB covers the envelope's other fields.
 */
export const MAX_SHARED_BOT_REQUEST_BYTES =
  2 * SHARED_BOT_MAX_BYTES + 1024 * 1024;

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const NOT_FOUND = 'Bot not found';
const NO_PERMISSION = 'You do not have permission to modify this Bot';
const CHANGED = 'Bot has changed since it was loaded';

/**
 * A row without its document: lists read only these columns, so a page of
 * summaries never loads up to 101 whole Bots.
 */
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

/**
 * CAN-9525 rule V: the version of a shared Bot a client reviewed, its
 * content hash, its revision (`updatedAt`, which every change to what a
 * share means moves, rule R1) and its public link (the public-share row's
 * id, or null for none). The link is compared on its own because a revoke
 * by a server before rule R1 deletes the link without moving the revision.
 * An omitted part isn’t compared (earlier clients).
 */
interface ExpectedVersion {
  contentHash?: string;
  updatedAt?: Date;
  publicShareId?: string | null;
}

/**
 * CAN-9525 rule R4: the reviewed routes (`…/reviewed`) require the whole
 * reviewed version; the original routes keep it optional for their other
 * callers. A desktop sends its guarded writes only to the reviewed routes,
 * which a server before them doesn't have, so it can't write unchecked.
 */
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

/**
 * The server's accept check, run where a Bot is stored (create, update) and
 * where it goes public (publish), before any write. The install gate comes
 * first: the shape (chat routines only, schedules that can fire; CAN-9523
 * Rule A); its refusal is 400 with the gate's error. Then the content must
 * hold no secret (422). Local paths and email addresses are warnings the
 * desktop shows; they never block here.
 */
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

/**
 * A stored document as its reader may read it, with the hash of exactly what
 * is served (CAN-9947): the stored hash, unless the reader's version
 * replaced an image glyph, when a client's own hash of the served document
 * would no longer match it. Null when the stored document is invalid.
 */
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

/**
 * Whether `expected` names the current row's content (CAN-9947): its stored
 * hash, or, with the revision pinned too, the hash a reader version's read
 * of this row serves (`servedBot`), which a client sends back as the version
 * it reviewed. Without the revision a served hash could equal an older
 * version's (an image changed to the default mark), so it isn't accepted.
 * `orServed` says whether the served hashes count.
 */
function isServedContentHash(
  current: { contentHash: string; rawBot: unknown },
  hash: string,
  orServed: boolean,
): boolean {
  if (hash === current.contentHash) return true;
  const raw = current.rawBot;
  // Only an image glyph or a pinned plugin (CAN-9546) is ever served
  // differently.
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

/**
 * Rule V, the one compare for an update and a public-link publish: called
 * under the row lock, it refuses a write whose reviewed version (content,
 * revision or public link) is no longer the stored one. An update that only
 * repeats a saved one isn't compared (`isReplayedContentUpdate`).
 */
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

/**
 * CAN-9583: whether an update only repeats a content change the locked row
 * already holds, for example a retry after the first reply was lost. It then
 * writes nothing and is answered with the stored Bot instead of a 409.
 *
 * A request that names an audience or revokes a link is never one. Neither
 * is one whose reviewed content is the stored content: it changed no
 * content, so a revision or link that differs is someone else's change. The
 * hash a reader was served only counts as the stored content when no
 * revision came with it, since it is also the hash of an older version that
 * the saved update may have changed (the default mark, then an image). A
 * request without a reviewed hash is judged by its content alone.
 */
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

/**
 * CAN-9525 rule R1: every committed write that changes what a shared Bot
 * means (its content, its audience, publishing or revoking its public link)
 * is a new revision. Under the caller's row lock the Bot row's `updatedAt`
 * moves strictly past the locked one, even within one millisecond or with a
 * clock behind it, so a request built on an earlier version fails
 * `assertExpectedVersion` with 409. Prisma's `@updatedAt` alone is the
 * clock, which can repeat the locked value.
 */
function nextRevision(locked: { updatedAt: Date }): Date {
  return new Date(Math.max(Date.now(), locked.updatedAt.getTime() + 1));
}

/** Rule R1 for a write that doesn't update the Bot row itself. */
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

/**
 * The one place every revoke goes through. Under the caller's row lock it
 * deletes the link (only the one `where` names, when given) and, when one
 * was deleted, makes it a new revision (rule R1). Returns how many links
 * were deleted.
 */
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
  } catch {
    // Reported below.
  }
  throw new BotServiceError(400, 'cursor must be a valid pagination cursor');
}

function encodeCursor(updatedAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ updatedAt: updatedAt.toISOString(), id }),
    'utf8',
  ).toString('base64url');
}

// --- Projection -------------------------------------------------------------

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
    // Rule T (CAN-9780): the link is the share row's id, never the Bot's.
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

/** `readerVersion`: the version the caller reads (CAN-9947). */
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

// --- Share events -----------------------------------------------------------

/**
 * Every Bot share event names the Bot by its own id: the id a Bot link
 * carries and the public counters key on, never the share row's id.
 */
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

// --- Loading ----------------------------------------------------------------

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

// --- Operations -------------------------------------------------------------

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
  // Shared lists hide private-only rows (USER-owned with no public link);
  // admin inventory still sees every row.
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

/** The create key of a keyed create's body; 400 when absent or not a UUID. */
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

/** The id a keyed create gives its shared Bot (rule Q). */
function keyedBotId(user: CurrentCanopyApiUser, createKey: string): string {
  return sharedBotIdForCreateKey(user.externalId, createKey, (data) =>
    createHash('sha1').update(data).digest(),
  );
}

/**
 * Rule Q′: claims `(user, createKey)` inside `tx`. True when this call made
 * the claim. A claim another transaction holds and hasn't committed yet
 * waits for it (the unique index), so exactly one caller wins a key.
 */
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

/**
 * The shared Bot a keyed create already made, as the caller may read it
 * today; 404 when this account can't read it anymore. A row with this id
 * created by another account is never returned (the id names this account's
 * key, so that would be a hash collision).
 */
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

/**
 * CAN-9525 rules Q and Q′: `POST /api/v1/bots/keyed`, a create that is
 * idempotent on the caller and its `createKey`. The new Bot's id is
 * `sharedBotIdForCreateKey(user.externalId, createKey)`, so the client knows
 * it before sending. One transaction claims the key (a durable row that
 * outlives the Bot) and inserts the Bot only when this call won the claim.
 * A key claimed before answers without the body being checked: the Bot it
 * made (`created: false`, reads authorized exactly as for `GET /bots/<id>`,
 * with the caller's memberships read after the claim resolved),
 * or, when that Bot is gone (stopped, or fenced by
 * {@link fenceKeyedSharedBot}), a typed 409 `share_stopped`; nothing is
 * ever created under a key twice. A refusal of the body (400, 403, 422)
 * rolls the claim back with the insert, so no Bot exists under that key.
 */
export async function createKeyedSharedBot(
  user: CurrentCanopyApiUser,
  bodyText: string,
  readerVersion: number,
): Promise<{ readonly bot: SharedBotDetail; readonly created: boolean }> {
  const createKey = parseCreateKey(bodyText);
  const externalId = keyedBotId(user, createKey);
  // The body is checked outside the transaction; its refusal only counts
  // when this call wins the claim.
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
      // The replay is authorized, and answered, with the caller's
      // memberships read now, after the claim resolved (a concurrent
      // repeat may have waited on it), as the fence does.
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

/**
 * CAN-9525 rule Q′: `DELETE /api/v1/bots/keyed/<createKey>`, Stop sharing
 * for a create whose outcome the caller doesn't know. One transaction
 * claims the key as stopped when it is unclaimed, and deletes the Bot it
 * made when there is one (as `DELETE /bots/<id>` would: 404 when the caller
 * can't read it, 403 when it can't manage it). Idempotent; a keyed create
 * with this key after it always answers `share_stopped`. A Bot this
 * account can't manage stays, but its key is claimed all the same, so a
 * 404 or 403 here still means no later create lands.
 */
export async function fenceKeyedSharedBot(
  user: CurrentCanopyApiUser,
  createKeyParam: string,
): Promise<void> {
  if (!isUuid(createKeyParam))
    throw new BotServiceError(400, 'createKey must be a UUID');
  const createKey = createKeyParam.toLowerCase();
  const externalId = keyedBotId(user, createKey);
  // A refusal is returned, not thrown, so the claim commits with it.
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
      // The public share row cascades with the Bot.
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
  // The audience is checked against membership read at the write.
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

/** `readerVersion`: the version the caller reads (CAN-9947). */
export async function getSharedBot(
  user: CurrentCanopyApiUser,
  botId: string,
  readerVersion: number,
  accessMode: ResourceAccessMode = 'standard',
): Promise<SharedBotDetail> {
  const bot = requireReadable(user, await loadBot(botId), accessMode);
  return toDetail(bot, user, accessMode, readerVersion);
}

/**
 * An update's write, inside its transaction: `current` is the locked row and
 * `actor` the caller with membership read after the lock.
 */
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
  // A body without `shareScope` keeps the stored owner; a team- or
  // org-owned row whose organization is gone fails closed.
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
  // A Team or Organization share can't also be public.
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
      // Rule R1: a content or audience change is a new revision.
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
    // An update is the creator's new shared version, public copy included:
    // the link serves it at once, so installs see "Update available".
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
  // Every decision reads the locked row and the caller's membership at the
  // write, so a concurrent change or a membership removed mid-request can't
  // be written past.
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
    // The public share row cascades with the Bot.
    await tx.customBot.delete({ where: { id: current.id } });
    return current;
  });
  recordScopedShareEvent('REVOKED', bot, user.id);
  if (bot.publicShare) {
    recordBotShareEvent('REVOKED', bot.externalId, user.id);
  }
}

/**
 * The body of a public-link publish (CAN-9525): the version the person
 * reviewed. The original route also takes an empty body (earlier clients);
 * the reviewed route requires the whole version (rule R4).
 */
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
    // CAN-9525: pin only the version the person reviewed, compared under
    // the row lock that pins it.
    assertExpectedVersion(bot, expected);
    // Stored content was checked when it was saved; run the whole accept
    // check again so a newer gate also guards what goes public, and its
    // refusal is the same 400 as on save.
    const document = await acceptSharedBot(bot.rawBot);
    const pinned = {
      pinnedBot: toJsonInput(document),
      pinnedContentHash: bot.contentHash,
      pinnedName: bot.name,
      publishedByUserId: user.id,
    };
    // Rule T (CAN-9780), the one place a link id is made: a new link gets a
    // fresh random id, an update of a live link keeps its id, and a revoke
    // deletes the row, so a revoked link never serves again.
    const row = await tx.customBotPublicShare.upsert({
      where: { botId: bot.id },
      create: { externalId: randomUUID(), botId: bot.id, ...pinned },
      update: pinned,
    });
    // Rule R1: a public link is a new revision, so a request reviewed
    // before it (an audience change that would revoke it) is refused.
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

/**
 * The pinned public snapshot, found only by its link id (the public share
 * row's id), or null. Rule T (CAN-9780): the Bot's own id never opens it, and
 * a revoked link's id is gone with its row. Owners whose organization is
 * deleted go dark.
 *
 * Its `externalId` is the Bot's id: the page's view count and the share
 * counters key on the Bot's id, the same id Team and Organization links carry.
 */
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

/**
 * Whether a live Bot with this id is owned by a team or an organization, so
 * its link needs a member's sign-in. A guest's link to anything else (no
 * public share, a revoked one, or a private Bot) is simply not found.
 */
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

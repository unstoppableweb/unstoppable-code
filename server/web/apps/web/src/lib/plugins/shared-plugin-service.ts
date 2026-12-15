import type {
  LibraryCreateOptions,
  LibraryDeleteOptions,
  LibraryUpdateOptions,
} from '@/lib/shared-resources/library-create-receipt';
import { LIVE_OWNER_ORGANIZATION_FILTER } from '@/lib/shared-resources/owner-organization-visibility';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import { recordShareEvent } from '@/lib/share-analytics/share-analytics-service';
import { isUuid } from '@/lib/uuid';
import {
  canMutateSharedResource,
  canReadSharedResource,
  resolveSharedResourceOwnerForCreate,
  SharedResourceAuthError,
  sharedResourceRefusalBody,
  type SharedResourceRefusalBody,
  sharedByUserIdForCreate,
  sharedByUserIdUpdate,
  type SharedResourceOwnerData,
  type SharedResourceShareScope,
} from '@/lib/shared-resources/shared-resource-auth';
import {
  getShareablePluginRefKey,
  MAX_SHARED_PLUGIN_DESCRIPTION_LENGTH,
  MAX_SHARED_PLUGIN_NAME_LENGTH,
  normalizePinnedShareablePluginRef,
  normalizeShareablePluginRef,
  pluginSharePath,
  serializeCodexPluginSource,
  serializeShareableSource,
  SHARED_PLUGIN_READER_VERSION,
  SHARED_PLUGIN_READER_VERSION_HEADER,
  type PinnedShareablePluginRef,
  type PublicPluginShareSnapshot,
  type ShareablePluginRef,
  type SharedPluginDetail,
  type SharedPluginPublicShareInfo,
  type SharedPluginSummary,
  type ResourceOwner,
} from '@canopy/protocol';
import { Prisma } from '../../../generated/client';

export class SharedPluginServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** Route body when the refusal carries more than its message. */
    public readonly body?: SharedResourceRefusalBody,
  ) {
    super(message);
    this.name = 'SharedPluginServiceError';
  }
}

export function serializeSharedPluginError(error: unknown): Response | null {
  return error instanceof SharedPluginServiceError
    ? Response.json(error.body ?? { error: error.message }, {
        status: error.status,
      })
    : null;
}

type PluginRow = Awaited<ReturnType<typeof loadPlugin>>;
type PresentPluginRow = NonNullable<PluginRow>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUniqueConstraintError(error: unknown): boolean {
  return isRecord(error) && error.code === 'P2002';
}

function isForeignKeyConstraintError(error: unknown): boolean {
  return isRecord(error) && error.code === 'P2003';
}

/**
 * CAN-10044 rule L2: only the REST create and update keep the commit a
 * GitHub plugin was reviewed at (the library tools store none). It is stored
 * beside the ref, never in it, so the ref, its key and every older reader are
 * unchanged.
 */
interface SharedPluginWriteOptions {
  keepPluginPins?: boolean;
}

function parseBody(
  bodyText: string,
  options: SharedPluginWriteOptions = {},
): {
  ref: ShareablePluginRef;
  /** The ref with its reviewed commit; null when none was kept. */
  reviewedRef: PinnedShareablePluginRef | null;
  refKey: string;
  marketplaceOrigin: string;
  name: string;
  description: string | null;
  shareScope: SharedResourceShareScope;
  teamId?: string;
  organizationId?: string;
} {
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    throw new SharedPluginServiceError(400, 'Request body must be valid JSON');
  }
  if (!isRecord(body)) {
    throw new SharedPluginServiceError(400, 'Request body must be an object');
  }

  let ref: ShareablePluginRef;
  let reviewedRef: PinnedShareablePluginRef | null = null;
  try {
    ref = normalizeShareablePluginRef(body.ref);
    if (options.keepPluginPins === true) {
      // Refuses an invalid pin, which the unpinned read above drops.
      const pinned = normalizePinnedShareablePluginRef(body.ref);
      if ('revision' in pinned && pinned.revision !== undefined)
        reviewedRef = pinned;
    }
  } catch {
    throw new SharedPluginServiceError(
      400,
      'plugin ref is not portable/shareable',
    );
  }

  if (typeof body.name !== 'string' || body.name.trim().length === 0) {
    throw new SharedPluginServiceError(400, 'name must be a non-empty string');
  }
  const name = body.name.trim();
  if (name.length > MAX_SHARED_PLUGIN_NAME_LENGTH) {
    throw new SharedPluginServiceError(
      400,
      `name must be at most ${MAX_SHARED_PLUGIN_NAME_LENGTH} characters`,
    );
  }
  if (
    body.description !== undefined &&
    body.description !== null &&
    typeof body.description !== 'string'
  ) {
    throw new SharedPluginServiceError(
      400,
      'description must be a string or null',
    );
  }
  const description =
    typeof body.description === 'string' ? body.description : null;
  if (
    description !== null &&
    description.length > MAX_SHARED_PLUGIN_DESCRIPTION_LENGTH
  ) {
    throw new SharedPluginServiceError(
      400,
      `description must be at most ${MAX_SHARED_PLUGIN_DESCRIPTION_LENGTH} characters`,
    );
  }

  const source = ref.type === 'skill' ? ref.source : ref.marketplace;
  const marketplaceOrigin =
    source.type === 'codex-builtin'
      ? serializeCodexPluginSource(source)
      : serializeShareableSource(source);

  const shareScope = body.shareScope ?? 'private';
  if (
    shareScope !== 'private' &&
    shareScope !== 'team' &&
    shareScope !== 'organization'
  ) {
    throw new SharedPluginServiceError(400, 'Invalid plugin share scope');
  }
  const teamId = typeof body.teamId === 'string' ? body.teamId : undefined;
  const organizationId =
    typeof body.organizationId === 'string' ? body.organizationId : undefined;
  if (shareScope === 'team' && (!teamId || !isUuid(teamId))) {
    throw new SharedPluginServiceError(400, 'A valid teamId is required');
  }
  if (
    shareScope === 'organization' &&
    (!organizationId || !isUuid(organizationId))
  ) {
    throw new SharedPluginServiceError(
      400,
      'A valid organizationId is required',
    );
  }

  // Portable v1 refs cannot carry URLs. If a future ref shape can carry one,
  // it must be validated as HTTPS on a public host before it is publishable.
  return {
    ref,
    reviewedRef,
    refKey: getShareablePluginRefKey(ref),
    marketplaceOrigin,
    name,
    description,
    shareScope,
    ...(teamId ? { teamId } : {}),
    ...(organizationId ? { organizationId } : {}),
  };
}

const PLUGIN_INCLUDE = {
  publicShare: true,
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
  createdByUser: { select: { externalId: true, name: true } },
} satisfies Prisma.SharedPluginInclude;

async function loadPlugin(
  externalId: string,
  client: Pick<Prisma.TransactionClient, 'sharedPlugin'> = prisma,
) {
  if (!isUuid(externalId)) return null;
  return client.sharedPlugin.findUnique({
    where: { externalId },
    include: PLUGIN_INCLUDE,
  });
}

async function loadLockedPlugin(
  tx: Prisma.TransactionClient,
  externalId: string,
) {
  if (!isUuid(externalId)) return null;
  await tx.$queryRaw`
    SELECT id FROM shared_plugins
    WHERE external_id = ${externalId}::uuid
    FOR UPDATE
  `;
  return loadPlugin(externalId, tx);
}

function pluginRefJson(ref: PinnedShareablePluginRef): Prisma.InputJsonValue {
  return ref.type === 'skill'
    ? { ...ref, source: { ...ref.source } }
    : { ...ref, marketplace: { ...ref.marketplace } };
}

function reviewedRefJson(
  ref: PinnedShareablePluginRef | null,
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return ref === null ? Prisma.DbNull : pluginRefJson(ref);
}

/**
 * CAN-10044 rule L3, checked as it is read: a stored reviewed ref gives its
 * commit only when it is valid, pins one, and names the plugin `key` names.
 * So a ref changed by a writer that doesn't know the column (an older
 * server) is never paired with another plugin's commit.
 */
function reviewedRevision(
  stored: Prisma.JsonValue | null,
  key: string,
): string | undefined {
  if (stored === null) return undefined;
  let pinned: PinnedShareablePluginRef;
  try {
    pinned = normalizePinnedShareablePluginRef(stored);
  } catch {
    return undefined;
  }
  if (pinned.type !== 'plugin' && pinned.type !== 'claude_plugin')
    return undefined;
  const { revision, ...ref } = pinned;
  return revision !== undefined && getShareablePluginRefKey(ref) === key
    ? revision
    : undefined;
}

/** `ref` pinning `revision`; only a plugin of a marketplace can pin one. */
function withPinnedRevision(
  ref: ShareablePluginRef,
  revision: string | undefined,
): PinnedShareablePluginRef {
  return revision !== undefined &&
    (ref.type === 'plugin' || ref.type === 'claude_plugin')
    ? { ...ref, revision }
    : ref;
}

/** CAN-10044 rule L5: the reader version a public link request asks for. */
export function pluginReaderVersion(request: Request): number {
  const value = request.headers.get(SHARED_PLUGIN_READER_VERSION_HEADER);
  if (value === null || !/^[1-9][0-9]{0,8}$/.test(value)) return 1;
  return Math.min(Number(value), SHARED_PLUGIN_READER_VERSION);
}

function pluginOwner(row: PresentPluginRow): ResourceOwner {
  if (row.ownerType === 'TEAM' && row.ownerOrganizationTeam) {
    return {
      type: 'team',
      id: row.ownerOrganizationTeam.externalId,
      name: row.ownerOrganizationTeam.name,
      organization: {
        id: row.ownerOrganizationTeam.organization.externalId,
        name: row.ownerOrganizationTeam.organization.name,
      },
    };
  }
  if (row.ownerType === 'ORGANIZATION' && row.ownerOrganization) {
    return {
      type: 'organization',
      id: row.ownerOrganization.externalId,
      name: row.ownerOrganization.name,
    };
  }
  const owner = row.ownerUser ?? row.createdByUser;
  return { type: 'user', id: owner.externalId, name: owner.name };
}

function pluginShareScope(row: PresentPluginRow): SharedResourceShareScope {
  if (row.ownerType === 'TEAM') return 'team';
  if (row.ownerType === 'ORGANIZATION') return 'organization';
  return 'private';
}

async function resolvePluginOwner(
  user: CurrentCanopyApiUser,
  request: Parameters<typeof resolveSharedResourceOwnerForCreate>[1],
): Promise<SharedResourceOwnerData> {
  try {
    return await resolveSharedResourceOwnerForCreate(user, request);
  } catch (error) {
    if (error instanceof SharedResourceAuthError) {
      throw new SharedPluginServiceError(
        error.status,
        error.message,
        sharedResourceRefusalBody(error.message, error.code, error.refusal),
      );
    }
    throw error;
  }
}

function publicShareInfo(
  row: PresentPluginRow,
): SharedPluginPublicShareInfo | null {
  if (!row.publicShare) return null;
  return {
    externalId: row.publicShare.externalId,
    pinnedRefKey: row.publicShare.pinnedRefKey,
    upToDate:
      row.publicShare.pinnedRefKey === row.refKey &&
      row.publicShare.pinnedName === row.name &&
      row.publicShare.pinnedDescription === row.description &&
      row.publicShare.pinnedMarketplaceOrigin === row.marketplaceOrigin &&
      // CAN-10044 rule L4: a refreshed pin makes the link out of date.
      reviewedRevision(row.publicShare.pinnedReviewedRef, row.refKey) ===
        reviewedRevision(row.reviewedRef, row.refKey),
    sharePath: pluginSharePath(row.externalId),
    createdAt: row.publicShare.createdAt.toISOString(),
    updatedAt: row.publicShare.updatedAt.toISOString(),
  };
}

function serializePlugin(
  row: PresentPluginRow,
  user: CurrentCanopyApiUser,
): SharedPluginSummary {
  return {
    canUpdate: canMutateSharedResource(user, row),
    canDelete:
      canReadSharedResource(user, row) && canMutateSharedResource(user, row),
    owner: pluginOwner(row),
    shareScope: pluginShareScope(row),
    createdBy: {
      id: row.createdByUser.externalId,
      name: row.createdByUser.name,
    },
    externalId: row.externalId,
    refKey: row.refKey,
    ref: row.ref as unknown as ShareablePluginRef,
    name: row.name,
    description: row.description,
    marketplaceOrigin: row.marketplaceOrigin,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    publicShare: publicShareInfo(row),
  };
}

function assertReusablePlugin(
  user: CurrentCanopyApiUser,
  row: PresentPluginRow,
): void {
  if (
    !canReadSharedResource(user, row) ||
    !canMutateSharedResource(user, row)
  ) {
    throw new SharedPluginServiceError(404, 'Plugin not found');
  }
}

function pluginAudience(
  owner: SharedResourceOwnerData,
): 'TEAM' | 'ORGANIZATION' | null {
  if (owner.ownerType === 'TEAM') return 'TEAM';
  if (owner.ownerType === 'ORGANIZATION') return 'ORGANIZATION';
  return null;
}

function recordPluginOwnerTransition(
  previous: SharedResourceOwnerData | null,
  next: SharedResourceOwnerData | null,
  row: Pick<PresentPluginRow, 'id' | 'externalId'>,
  actorUserId: number,
): void {
  if (
    previous &&
    next &&
    previous.ownerType === next.ownerType &&
    previous.ownerUserId === next.ownerUserId &&
    previous.ownerOrganizationTeamId === next.ownerOrganizationTeamId &&
    previous.ownerOrganizationId === next.ownerOrganizationId
  )
    return;
  const previousAudience = previous && pluginAudience(previous);
  const nextAudience = next && pluginAudience(next);
  if (previousAudience)
    void recordShareEvent({
      entityType: 'PLUGIN',
      eventType: 'REVOKED',
      surface: 'API',
      audience: previousAudience,
      entityExternalId: row.externalId,
      // Deleted rows cannot be retained as event foreign keys.
      ...(next ? { sharedPluginId: row.id } : {}),
      actorUserId,
    });
  if (nextAudience)
    void recordShareEvent({
      entityType: 'PLUGIN',
      eventType: 'PUBLISHED',
      surface: 'API',
      audience: nextAudience,
      entityExternalId: row.externalId,
      sharedPluginId: row.id,
      actorUserId,
    });
}

export async function createSharedPlugin(
  user: CurrentCanopyApiUser,
  bodyText: string,
  options: LibraryCreateOptions & SharedPluginWriteOptions = {},
): Promise<{ plugin: SharedPluginDetail; created: boolean }> {
  const parsed = parseBody(bodyText, options);
  const ownerData = await resolvePluginOwner(user, parsed);
  const existing = await prisma.sharedPlugin.findUnique({
    where: {
      createdByUserId_refKey: {
        createdByUserId: user.id,
        refKey: parsed.refKey,
      },
    },
    include: PLUGIN_INCLUDE,
  });
  // A reused plugin created nothing, so it never settles a create receipt.
  if (existing) {
    assertReusablePlugin(user, existing);
    return {
      plugin: serializePlugin(
        await refreshReviewedRef(existing, parsed.reviewedRef, options),
        user,
      ),
      created: false,
    };
  }

  try {
    const create = async (
      db: Pick<Prisma.TransactionClient, 'sharedPlugin'>,
    ): Promise<PresentPluginRow> =>
      db.sharedPlugin.create({
        data: {
          createdByUserId: user.id,
          sharedByUserId: sharedByUserIdForCreate(ownerData, user.id),
          ...ownerData,
          refKey: parsed.refKey,
          marketplaceOrigin: parsed.marketplaceOrigin,
          name: parsed.name,
          description: parsed.description,
          ref: pluginRefJson(parsed.ref),
          reviewedRef: reviewedRefJson(parsed.reviewedRef),
        },
        include: PLUGIN_INCLUDE,
      });
    const created = options.onCommit
      ? await prisma.$transaction(async (tx) => {
          const plugin = await create(tx);
          await options.onCommit?.(tx, {
            kind: 'library_plugin',
            externalId: plugin.externalId,
          });
          return plugin;
        })
      : await create(prisma);
    recordPluginOwnerTransition(null, created, created, user.id);
    return { plugin: serializePlugin(created, user), created: true };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    const raced = await prisma.sharedPlugin.findUnique({
      where: {
        createdByUserId_refKey: {
          createdByUserId: user.id,
          refKey: parsed.refKey,
        },
      },
      include: PLUGIN_INCLUDE,
    });
    if (!raced) throw error;
    assertReusablePlugin(user, raced);
    return {
      plugin: serializePlugin(
        await refreshReviewedRef(raced, parsed.reviewedRef, options),
        user,
      ),
      created: false,
    };
  }
}

/**
 * CAN-10044 rule L2: sharing a plugin again through REST refreshes the
 * commit its reused row pins (same creator, same key, mutate rights already
 * checked). Nothing is written when the commit is the same.
 */
async function refreshReviewedRef(
  row: PresentPluginRow,
  reviewedRef: PinnedShareablePluginRef | null,
  options: SharedPluginWriteOptions,
): Promise<PresentPluginRow> {
  if (options.keepPluginPins !== true) return row;
  const revision =
    reviewedRef !== null && 'revision' in reviewedRef
      ? reviewedRef.revision
      : undefined;
  if (revision === reviewedRevision(row.reviewedRef, row.refKey)) return row;
  return prisma.sharedPlugin.update({
    where: { id: row.id },
    data: { reviewedRef: reviewedRefJson(reviewedRef) },
    include: PLUGIN_INCLUDE,
  });
}

export async function listSharedPlugins(
  user: CurrentCanopyApiUser,
  searchParams: URLSearchParams = new URLSearchParams(),
): Promise<SharedPluginSummary[]> {
  const shareScope = searchParams.get('shareScope');
  const createdBy = searchParams.get('createdBy')?.trim();
  if (createdBy && createdBy !== 'me' && createdBy !== 'anyone') {
    throw new SharedPluginServiceError(
      400,
      'createdBy must be "me" or "anyone"',
    );
  }
  const whereClauses: Prisma.SharedPluginWhereInput[] = [];
  if (createdBy === 'me') whereClauses.push({ createdByUserId: user.id });
  const query = searchParams.get('q')?.trim();
  if (query) {
    whereClauses.push({
      OR: [
        { name: { contains: query, mode: 'insensitive' } },
        { description: { contains: query, mode: 'insensitive' } },
      ],
    });
  }
  if (shareScope === 'organization') {
    const organizationId = searchParams.get('organizationId');
    if (!organizationId || !isUuid(organizationId))
      throw new SharedPluginServiceError(
        400,
        'A valid organizationId is required',
      );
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
  } else if (shareScope === 'team') {
    const teamId = searchParams.get('teamId');
    if (!teamId || !isUuid(teamId))
      throw new SharedPluginServiceError(400, 'A valid teamId is required');
    whereClauses.push({
      ownerType: 'TEAM',
      ownerOrganizationTeam: { externalId: teamId },
    });
  } else if (shareScope === 'private') {
    whereClauses.push({ ownerType: 'USER', ownerUserId: user.id });
  } else if (shareScope !== null) {
    throw new SharedPluginServiceError(400, 'Invalid plugin inventory scope');
  }
  whereClauses.push({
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
  });
  const rows = await prisma.sharedPlugin.findMany({
    where: { AND: whereClauses },
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    include: PLUGIN_INCLUDE,
  });
  return rows.map((row) => serializePlugin(row, user));
}

export async function getSharedPluginDetail(
  user: CurrentCanopyApiUser,
  externalId: string,
  readerVersion = 1,
): Promise<SharedPluginDetail> {
  const row = await loadPlugin(externalId);
  if (!row || !canReadSharedResource(user, row))
    throw new SharedPluginServiceError(404, 'Plugin not found');
  const detail = serializePlugin(row, user);
  // CAN-10142 rule S1: a team or organization link is this read, so a reader
  // of version 2 gets the row's pin, checked as it is read (rule L3); any
  // other reader gets the detail exactly as before.
  return readerVersion >= SHARED_PLUGIN_READER_VERSION
    ? {
        ...detail,
        ref: withPinnedRevision(
          detail.ref,
          reviewedRevision(row.reviewedRef, row.refKey),
        ),
      }
    : detail;
}

export async function updateSharedPlugin(
  user: CurrentCanopyApiUser,
  externalId: string,
  bodyText: string,
  // Keep the locked row's owner, ignoring body owner fields; the update is
  // refused as not found unless that owner is still the expected one.
  options: LibraryUpdateOptions & SharedPluginWriteOptions = {},
): Promise<SharedPluginDetail> {
  const { row, updated } = await prisma
    .$transaction(async (tx) => {
      const row = await loadLockedPlugin(tx, externalId);
      if (!row || !canReadSharedResource(user, row))
        throw new SharedPluginServiceError(404, 'Plugin not found');
      if (options.expectedOwner) {
        const owner = pluginOwner(row);
        if (
          owner.type === 'system' ||
          owner.type !== options.expectedOwner.type ||
          owner.id !== options.expectedOwner.id
        ) {
          throw new SharedPluginServiceError(404, 'Plugin not found');
        }
      }
      if (!canMutateSharedResource(user, row))
        throw new SharedPluginServiceError(
          403,
          'You cannot modify this plugin',
        );
      const parsed = parseBody(bodyText, options);
      const ownerData = options.expectedOwner
        ? undefined
        : await resolvePluginOwner(user, parsed);
      if (
        ownerData !== undefined &&
        ownerData.ownerType !== 'USER' &&
        row.publicShare
      ) {
        throw new SharedPluginServiceError(
          409,
          'Remove the public link before changing the sharing audience.',
        );
      }
      const updated = await tx.sharedPlugin.update({
        where: { id: row.id },
        data: {
          ...(ownerData ?? {}),
          ...sharedByUserIdUpdate(row, ownerData, user.id),
          ref: pluginRefJson(parsed.ref),
          refKey: parsed.refKey,
          // CAN-10044 rule L2: a REST write replaces the pin with the one it
          // sent (none from an older client); the library tools leave it,
          // and rule L3 ignores it once the key changes.
          ...(options.keepPluginPins === true
            ? { reviewedRef: reviewedRefJson(parsed.reviewedRef) }
            : {}),
          marketplaceOrigin: parsed.marketplaceOrigin,
          name: parsed.name,
          description: parsed.description,
        },
        include: PLUGIN_INCLUDE,
      });
      return { row, updated };
    })
    .catch((error: unknown) => {
      // The creator already shares this reference in another entry, as an
      // update that renames an older share's plugin can find (CAN-10032).
      if (isUniqueConstraintError(error))
        throw new SharedPluginServiceError(
          409,
          'This plugin is already shared in another entry.',
        );
      throw error;
    });
  recordPluginOwnerTransition(row, updated, updated, user.id);
  return serializePlugin(updated, user);
}

export async function deleteSharedPlugin(
  user: CurrentCanopyApiUser,
  externalId: string,
  options: LibraryDeleteOptions = {},
): Promise<void> {
  let deletedPlugin: PresentPluginRow;
  const expectedOwner = options.expectedOwner;
  try {
    if (expectedOwner !== undefined) {
      deletedPlugin = await prisma.$transaction(async (tx) => {
        const current = await loadLockedPlugin(tx, externalId);
        if (
          !current ||
          !canReadSharedResource(user, current) ||
          !canMutateSharedResource(user, current)
        ) {
          throw new SharedPluginServiceError(404, 'Plugin not found');
        }
        const owner = pluginOwner(current);
        if (
          owner.type === 'system' ||
          owner.type !== expectedOwner.type ||
          owner.id !== expectedOwner.id
        ) {
          throw new SharedPluginServiceError(404, 'Plugin not found');
        }
        await tx.sharedPlugin.delete({ where: { id: current.id } });
        return current;
      });
    } else {
      const row = await loadPlugin(externalId);
      if (
        !row ||
        !canReadSharedResource(user, row) ||
        !canMutateSharedResource(user, row)
      ) {
        throw new SharedPluginServiceError(404, 'Plugin not found');
      }
      await prisma.sharedPlugin.delete({ where: { id: row.id } });
      deletedPlugin = row;
    }
  } catch (error) {
    if (isForeignKeyConstraintError(error)) {
      throw new SharedPluginServiceError(
        409,
        'Plugin is in use and cannot be deleted',
      );
    }
    throw error;
  }
  recordPluginOwnerTransition(deletedPlugin, null, deletedPlugin, user.id);
}

export async function publishSharedPluginPublicShare(
  user: CurrentCanopyApiUser,
  externalId: string,
): Promise<SharedPluginPublicShareInfo> {
  const { row, share } = await prisma.$transaction(async (tx) => {
    const row = await loadLockedPlugin(tx, externalId);
    if (
      !row ||
      !canReadSharedResource(user, row) ||
      !canMutateSharedResource(user, row)
    )
      throw new SharedPluginServiceError(404, 'Plugin not found');
    if (row.ownerType !== 'USER') {
      throw new SharedPluginServiceError(
        409,
        'The sharing audience changed. Reload this plugin before publishing a public link.',
      );
    }
    const ref = normalizeShareablePluginRef(row.ref);
    const revision = reviewedRevision(row.reviewedRef, row.refKey);
    const pinned = {
      pinnedRef: pluginRefJson(ref),
      pinnedRefKey: row.refKey,
      // CAN-10044 rule L4: the link takes the row's valid pin, or none.
      pinnedReviewedRef: reviewedRefJson(
        revision === undefined ? null : withPinnedRevision(ref, revision),
      ),
      pinnedName: row.name,
      pinnedDescription: row.description,
      pinnedMarketplaceOrigin: row.marketplaceOrigin,
      publishedByUserId: user.id,
    };
    const share = await tx.sharedPluginPublicShare.upsert({
      where: { sharedPluginId: row.id },
      create: { sharedPluginId: row.id, ...pinned },
      update: pinned,
    });
    return { row, share };
  });
  void recordShareEvent({
    entityType: 'PLUGIN',
    eventType: 'PUBLISHED',
    surface: 'API',
    audience: 'PUBLIC',
    entityExternalId: row.externalId,
    sharedPluginId: row.id,
    actorUserId: user.id,
  });
  return {
    externalId: share.externalId,
    pinnedRefKey: share.pinnedRefKey,
    upToDate: true,
    sharePath: pluginSharePath(row.externalId),
    createdAt: share.createdAt.toISOString(),
    updatedAt: share.updatedAt.toISOString(),
  };
}

export async function revokeSharedPluginPublicShare(
  user: CurrentCanopyApiUser,
  externalId: string,
): Promise<void> {
  const row = await loadPlugin(externalId);
  if (
    !row ||
    !canReadSharedResource(user, row) ||
    !canMutateSharedResource(user, row)
  )
    throw new SharedPluginServiceError(404, 'Plugin not found');
  const deleted = await prisma.sharedPluginPublicShare.deleteMany({
    where: { sharedPluginId: row.id },
  });
  if (deleted.count > 0) {
    void recordShareEvent({
      entityType: 'PLUGIN',
      eventType: 'REVOKED',
      surface: 'API',
      audience: 'PUBLIC',
      entityExternalId: row.externalId,
      sharedPluginId: row.id,
      actorUserId: user.id,
    });
  }
}

export async function getPublicPluginShare(
  externalId: string,
  readerVersion = 1,
): Promise<PublicPluginShareSnapshot | null> {
  if (!isUuid(externalId)) return null;
  const plugin = await prisma.sharedPlugin.findFirst({
    where: { externalId, ...LIVE_OWNER_ORGANIZATION_FILTER },
    select: {
      externalId: true,
      publicShare: {
        select: {
          pinnedRef: true,
          pinnedRefKey: true,
          pinnedReviewedRef: true,
          pinnedName: true,
          pinnedDescription: true,
          pinnedMarketplaceOrigin: true,
          updatedAt: true,
        },
      },
      createdByUser: {
        select: {
          publicProfile: { select: { username: true, enabled: true } },
        },
      },
    },
  });
  if (!plugin?.publicShare) return null;
  const share = plugin.publicShare;
  const profile = plugin.createdByUser.publicProfile;
  const ref = share.pinnedRef as unknown as ShareablePluginRef;
  return {
    entity: 'plugin',
    externalId: plugin.externalId,
    name: share.pinnedName,
    description: share.pinnedDescription,
    // CAN-10044 rule L5: only a reader of version 2 gets the pin; any other
    // reader gets the link exactly as before.
    ref:
      readerVersion >= SHARED_PLUGIN_READER_VERSION
        ? withPinnedRevision(
            ref,
            reviewedRevision(share.pinnedReviewedRef, share.pinnedRefKey),
          )
        : ref,
    refKey: share.pinnedRefKey,
    marketplaceOrigin: share.pinnedMarketplaceOrigin,
    authorUsername: profile?.enabled ? profile.username : null,
    updatedAt: share.updatedAt.toISOString(),
  };
}

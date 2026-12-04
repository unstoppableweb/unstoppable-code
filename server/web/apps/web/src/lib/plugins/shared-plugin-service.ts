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
  normalizeShareablePluginRef,
  pluginSharePath,
  serializeCodexPluginSource,
  serializeShareableSource,
  type PublicPluginShareSnapshot,
  type ShareablePluginRef,
  type SharedPluginDetail,
  type SharedPluginPublicShareInfo,
  type SharedPluginSummary,
  type ResourceOwner,
} from '@canopy/protocol';
import type { Prisma } from '../../../generated/client';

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

function parseBody(bodyText: string): {
  ref: ShareablePluginRef;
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
  try {
    ref = normalizeShareablePluginRef(body.ref);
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

function pluginRefJson(ref: ShareablePluginRef): Prisma.InputJsonValue {
  return ref.type === 'skill'
    ? { ...ref, source: { ...ref.source } }
    : { ...ref, marketplace: { ...ref.marketplace } };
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
      row.publicShare.pinnedMarketplaceOrigin === row.marketplaceOrigin,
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
  options: LibraryCreateOptions = {},
): Promise<{ plugin: SharedPluginDetail; created: boolean }> {
  const parsed = parseBody(bodyText);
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
    return { plugin: serializePlugin(existing, user), created: false };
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
    return { plugin: serializePlugin(raced, user), created: false };
  }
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
): Promise<SharedPluginDetail> {
  const row = await loadPlugin(externalId);
  if (!row || !canReadSharedResource(user, row))
    throw new SharedPluginServiceError(404, 'Plugin not found');
  return serializePlugin(row, user);
}

export async function updateSharedPlugin(
  user: CurrentCanopyApiUser,
  externalId: string,
  bodyText: string,
  // Keep the locked row's owner, ignoring body owner fields; the update is
  // refused as not found unless that owner is still the expected one.
  options: LibraryUpdateOptions = {},
): Promise<SharedPluginDetail> {
  const { row, updated } = await prisma.$transaction(async (tx) => {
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
      throw new SharedPluginServiceError(403, 'You cannot modify this plugin');
    const parsed = parseBody(bodyText);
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
        marketplaceOrigin: parsed.marketplaceOrigin,
        name: parsed.name,
        description: parsed.description,
      },
      include: PLUGIN_INCLUDE,
    });
    return { row, updated };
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
    const pinned = {
      pinnedRef: pluginRefJson(normalizeShareablePluginRef(row.ref)),
      pinnedRefKey: row.refKey,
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
  return {
    entity: 'plugin',
    externalId: plugin.externalId,
    name: share.pinnedName,
    description: share.pinnedDescription,
    ref: share.pinnedRef as unknown as ShareablePluginRef,
    refKey: share.pinnedRefKey,
    marketplaceOrigin: share.pinnedMarketplaceOrigin,
    authorUsername: profile?.enabled ? profile.username : null,
    updatedAt: share.updatedAt.toISOString(),
  };
}

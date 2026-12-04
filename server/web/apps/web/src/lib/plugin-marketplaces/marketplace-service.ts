import type { ResourceOwner } from '@canopy/protocol/resource-owner';
import {
  parseHarnessCompatibility,
  type HarnessCompatibility,
} from '@canopy/protocol/plugins';
import type { MarketplaceSourceActions } from '@canopy/app-core/client';
import { isUuid } from '@/lib/uuid';
import {
  isOrganizationMember,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import { canMutateSharedResource } from '@/lib/shared-resources/shared-resource-auth';
import type { Prisma } from '../../../generated/client';
import {
  marketplaceSourceKey,
  marketplaceSourceLabel,
  type MarketplaceSourceSpec,
} from './source-spec';
import {
  deletePluginMarketplaceInDb,
  syncPluginMarketplaceInDb,
  type MarketplaceSyncRequest,
  type MarketplaceSyncResult,
} from './sync-service';

const MARKETPLACE_VIEW_SELECT = {
  externalId: true,
  displayName: true,
  sourceSpec: true,
  pinnedRevision: true,
  syncStatus: true,
  lastSyncAt: true,
  lastSyncError: true,
  ownerType: true,
  ownerUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
  ownerUser: { select: { externalId: true, name: true } },
  ownerOrganization: { select: { externalId: true, name: true } },
  ownerOrganizationTeam: {
    select: {
      externalId: true,
      name: true,
      organization: { select: { externalId: true, name: true } },
    },
  },
  plugins: {
    select: {
      externalId: true,
      pluginKey: true,
      name: true,
      description: true,
      tryNowPrompt: true,
      version: true,
      author: true,
      categories: true,
      contentHash: true,
      harnessCompatibility: true,
      hasSkills: true,
      hasCommands: true,
      hasAgents: true,
      mcpOnly: true,
      hooksStripped: true,
      syncError: true,
      skillAudit: true,
      sourceUrl: true,
      license: true,
      updatedAt: true,
    },
    orderBy: { pluginKey: 'asc' },
  },
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.PluginMarketplaceSelect;

type MarketplaceViewRow = Prisma.PluginMarketplaceGetPayload<{
  select: typeof MARKETPLACE_VIEW_SELECT;
}>;

export interface PluginMarketplaceView {
  /** Marketplace-source controls; other management surfaces retain their own policy. */
  actions: MarketplaceSourceActions;
  owner: ResourceOwner;
  externalId: string;
  displayName: string;
  source: unknown;
  pinnedRevision: string | null;
  syncStatus: 'PENDING' | 'SYNCED' | 'ERROR';
  lastSyncAt: string | null;
  lastSyncError: string | null;
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION' | 'SYSTEM';
  plugins: Array<{
    owner: ResourceOwner;
    externalId: string;
    pluginKey: string;
    name: string;
    description: string;
    tryNowPrompt?: string | null;
    version: string | null;
    author: unknown;
    categories: string[];
    contentHash: string | null;
    harnessCompatibility?: HarnessCompatibility;
    hasSkills: boolean;
    hasCommands: boolean;
    hasAgents: boolean;
    mcpOnly: boolean;
    hooksStripped: boolean;
    syncError: string | null;
    skillAudit: unknown;
    /** GitHub tree URL of the plugin root at the promoted commit. */
    sourceUrl: string | null;
    /** Declared plugin manifest license; null when the manifest has none. */
    license: string | null;
    updatedAt: string;
  }>;
  createdAt: string;
  updatedAt: string;
}

export class PluginMarketplaceServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    // The generation the failed sync attempt claimed, when known. Serialized
    // into the error body so clients can keep their cleanup ownership token
    // current even when a sync fails without a result envelope.
    public readonly syncGeneration?: number,
    // A registration whose first sync failed after its claim: whether it
    // created the row, and the row unless the cleanup below removed it.
    public readonly registration?: {
      readonly created: boolean;
      readonly marketplace: PluginMarketplaceView | null;
    },
  ) {
    super(message);
    this.name = 'PluginMarketplaceServiceError';
  }
}

function toMarketplaceOwnerApi(row: MarketplaceViewRow): ResourceOwner {
  switch (row.ownerType) {
    case 'SYSTEM':
      return { type: 'system' };
    case 'USER':
      if (!row.ownerUser)
        throw new Error('User-owned marketplace is missing owner user');
      return {
        type: 'user',
        id: row.ownerUser.externalId,
        name: row.ownerUser.name,
      };
    case 'TEAM':
      if (!row.ownerOrganizationTeam)
        throw new Error('Team-owned marketplace is missing owner team');
      if (!row.ownerOrganizationTeam.organization)
        throw new Error('Team-owned marketplace is missing owner organization');
      return {
        type: 'team',
        id: row.ownerOrganizationTeam.externalId,
        name: row.ownerOrganizationTeam.name,
        organization: {
          id: row.ownerOrganizationTeam.organization.externalId,
          name: row.ownerOrganizationTeam.organization.name,
        },
      };
    case 'ORGANIZATION':
      if (!row.ownerOrganization)
        throw new Error(
          'Organization-owned marketplace is missing owner organization',
        );
      return {
        type: 'organization',
        id: row.ownerOrganization.externalId,
        name: row.ownerOrganization.name,
      };
  }
}

function view(
  row: MarketplaceViewRow,
  user: CurrentCanopyApiUser,
): PluginMarketplaceView {
  const owner = toMarketplaceOwnerApi(row);
  // This surface manages only the principal's own sources. Team/organization
  // creator permissions in the existing mutation endpoints remain unchanged.
  const canManageSource =
    row.ownerType === 'USER' && row.ownerUserId === user.id;
  return {
    actions: { update: canManageSource, remove: canManageSource },
    owner,
    externalId: row.externalId,
    displayName: row.displayName,
    source: row.sourceSpec,
    pinnedRevision: row.pinnedRevision,
    syncStatus: row.syncStatus,
    lastSyncAt: row.lastSyncAt?.toISOString() ?? null,
    lastSyncError: row.lastSyncError,
    ownerType: row.ownerType,
    plugins: row.plugins.map((plugin) => ({
      ...plugin,
      harnessCompatibility: parseHarnessCompatibility(
        plugin.harnessCompatibility,
      ),
      owner,
      updatedAt: plugin.updatedAt.toISOString(),
    })),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function systemMarketplaceLane(
  brandExternalId: string,
): Prisma.PluginMarketplaceWhereInput {
  return {
    ownerType: 'SYSTEM',
    brands: {
      some: {
        brand: { key: brandExternalId },
        OR: [{ active: true }, { active: null }],
      },
    },
  };
}

export function pluginMarketplaceVisibilityWhere(
  user: CurrentCanopyApiUser,
  brandExternalId: string,
): Prisma.PluginMarketplaceWhereInput {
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
      systemMarketplaceLane(brandExternalId),
    ],
  };
}

/**
 * Marketplace visibility for a cloud workspace's chats (CAN-3458): the
 * caller's own marketplaces, brand-scoped SYSTEM (global) marketplaces, and
 * ONLY the workspace owner's organization and its teams.
 *
 * `ownerOrganizationId` null (Personal) or an organization the caller is no
 * longer a member of (lapsed) fails closed to personal + global.
 */
export function cloudWorkspaceMarketplaceVisibilityWhere(
  user: CurrentCanopyApiUser,
  brandExternalId: string,
  ownerOrganizationId: number | null,
  workspaceOwnerUserId: number | null = null,
): Prisma.PluginMarketplaceWhereInput {
  if (ownerOrganizationId === null && workspaceOwnerUserId === user.id) {
    ownerOrganizationId = user.personalOrganizationId ?? null;
  }
  const lanes: Prisma.PluginMarketplaceWhereInput[] = [
    { ownerType: 'USER', ownerUserId: user.id },
  ];
  if (
    ownerOrganizationId !== null &&
    isOrganizationMember(user, ownerOrganizationId)
  ) {
    lanes.push(
      {
        ownerType: 'TEAM',
        ownerOrganizationTeamId: { in: user.organizationTeamIds },
        ownerOrganizationTeam: { organizationId: ownerOrganizationId },
      },
      {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId,
      },
    );
  }
  lanes.push(systemMarketplaceLane(brandExternalId));
  return { OR: lanes };
}

export function canMutatePluginMarketplace(
  user: CurrentCanopyApiUser,
  marketplace: {
    ownerType: 'USER' | 'TEAM' | 'ORGANIZATION' | 'SYSTEM';
    createdByUserId: number | null;
    ownerUserId: number | null;
    ownerOrganizationTeamId: number | null;
    ownerOrganizationId: number | null;
  },
): boolean {
  if (marketplace.ownerType === 'SYSTEM') return false;
  return canMutateSharedResource(user, {
    ownerType: marketplace.ownerType,
    createdByUserId: marketplace.createdByUserId ?? undefined,
    ownerUserId: marketplace.ownerUserId,
    ownerOrganizationTeamId: marketplace.ownerOrganizationTeamId,
    ownerOrganizationId: marketplace.ownerOrganizationId,
  });
}

export async function listPluginMarketplaces(
  user: CurrentCanopyApiUser,
  brandExternalId: string,
  searchParams: URLSearchParams = new URLSearchParams(),
): Promise<PluginMarketplaceView[]> {
  const visibility = pluginMarketplaceVisibilityWhere(user, brandExternalId);
  const shareScope = searchParams.get('shareScope');
  let scope: Prisma.PluginMarketplaceWhereInput | undefined;
  if (shareScope === 'private') {
    scope = { ownerType: { in: ['USER', 'SYSTEM'] } };
  } else if (shareScope === 'organization') {
    const organizationId = searchParams.get('organizationId');
    if (!organizationId || !isUuid(organizationId))
      throw new PluginMarketplaceServiceError(
        400,
        'A valid organizationId is required',
      );
    scope = {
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
    };
  } else if (shareScope !== null) {
    throw new PluginMarketplaceServiceError(
      400,
      'Invalid marketplace inventory scope',
    );
  }
  const rows = await prisma.pluginMarketplace.findMany({
    where: scope ? { AND: [visibility, scope] } : visibility,
    select: MARKETPLACE_VIEW_SELECT,
    orderBy: [
      { ownerType: 'asc' },
      { displayName: 'asc' },
      { externalId: 'asc' },
    ],
  });
  return rows.map((row) => view(row, user));
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

export async function addPluginMarketplace(
  user: CurrentCanopyApiUser,
  source: MarketplaceSourceSpec,
): Promise<{
  marketplace: PluginMarketplaceView;
  sync: MarketplaceSyncResult;
  // False when a uniqueness conflict adopted a concurrent registration
  // instead of inserting. The client must not arm cleanup deletion for a
  // row this request did not create.
  created: boolean;
}> {
  const sourceKey = marketplaceSourceKey(source);
  let rowId: number;
  let externalId: string;
  // The row this request created (and may clean up on failure) vs. an
  // existing registration adopted through the uniqueness conflict below.
  let createdRow = true;
  try {
    const row = await prisma.pluginMarketplace.create({
      data: {
        displayName: marketplaceSourceLabel(source).slice(0, 96),
        sourceSpec: JSON.parse(JSON.stringify(source)),
        sourceKey,
        createdByUserId: user.id,
        ownerType: 'USER',
        ownerUserId: user.id,
        syncStatus: 'PENDING',
      },
      select: { id: true, externalId: true },
    });
    rowId = row.id;
    externalId = row.externalId;
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    // Atomic find-or-create: the (ownerUserId, sourceKey) constraint means a
    // concurrent registration of the same canonical source already inserted.
    // Return that registration instead of failing or duplicating; the
    // client-side duplicate pre-check is only a UX optimization.
    const existing = await prisma.pluginMarketplace.findFirst({
      where: { ownerType: 'USER', ownerUserId: user.id, sourceKey },
      select: { id: true, externalId: true },
    });
    if (existing === null) {
      throw new PluginMarketplaceServiceError(
        409,
        'Marketplace registration conflicted with a concurrent request',
      );
    }
    rowId = existing.id;
    externalId = existing.externalId;
    createdRow = false;
  }
  let sync: MarketplaceSyncResult;
  // The generation OUR initial sync claimed, reported via onClaimed. Failed-
  // sync cleanup is conditioned on it so it can only ever remove the row in
  // the exact state our own attempt left it: a concurrent adopter's sync
  // claims a newer generation and is untouched, and if our claim never
  // succeeded (superseded by an adopter) no delete runs at all.
  let claimedGeneration: number | null = null;
  try {
    // Staged registration: the initial sync computes and returns a preview
    // but never promotes — a marketplace becomes active only through the
    // explicit confirm sync. Abandoning or cancelling the registration
    // therefore leaves at most an inert row, never installed plugins.
    sync = await syncPluginMarketplaceInDb(
      rowId,
      { confirm: false },
      {
        requireConfirmation: true,
        onClaimed: (generation) => {
          claimedGeneration = generation;
        },
      },
    );
  } catch (error) {
    // Only a row THIS request created is safe to remove; an adopted
    // concurrent registration belongs to its own in-flight flow. Staged-only
    // + generation-conditioned so neither a promoted marketplace nor a row a
    // concurrent adopter is actively syncing can be lost to this cleanup.
    // Best effort — if the delete itself fails the row is still inert and
    // user-deletable.
    let removed = false;
    if (createdRow && claimedGeneration !== null) {
      try {
        removed = await deletePluginMarketplaceInDb(rowId, {
          onlyIfStaged: true,
          expectedSyncGeneration: claimedGeneration,
        });
      } catch {
        // Surface the original sync failure below.
      }
    }
    const message = `Marketplace registration failed: ${error instanceof Error ? error.message : String(error)}`;
    if (claimedGeneration === null)
      throw new PluginMarketplaceServiceError(422, message);
    // After its claim the caller learns the generation, its cleanup token,
    // and the row still there (CAN-6924). A row that cannot be read is not
    // gone: that read's own failure is thrown, so the caller reconciles.
    const remaining = removed
      ? null
      : await prisma.pluginMarketplace.findUnique({
          where: { externalId },
          select: MARKETPLACE_VIEW_SELECT,
        });
    throw new PluginMarketplaceServiceError(422, message, claimedGeneration, {
      created: createdRow,
      marketplace: remaining === null ? null : view(remaining, user),
    });
  }
  const created = await prisma.pluginMarketplace.findUnique({
    where: { externalId },
    select: MARKETPLACE_VIEW_SELECT,
  });
  if (created === null) {
    throw new PluginMarketplaceServiceError(
      404,
      'Plugin marketplace not found',
    );
  }
  return { marketplace: view(created, user), sync, created: createdRow };
}

async function mutableMarketplace(
  user: CurrentCanopyApiUser,
  externalId: string,
): Promise<{ id: number }> {
  const row = await prisma.pluginMarketplace.findUnique({
    where: { externalId },
    select: {
      id: true,
      createdByUserId: true,
      ownerType: true,
      ownerUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
    },
  });
  if (row === null) {
    throw new PluginMarketplaceServiceError(
      404,
      'Plugin marketplace not found',
    );
  }
  if (!canMutatePluginMarketplace(user, row)) {
    throw new PluginMarketplaceServiceError(
      row.ownerType === 'SYSTEM' ? 403 : 404,
      row.ownerType === 'SYSTEM'
        ? 'SYSTEM plugin marketplaces cannot be modified by users'
        : 'Plugin marketplace not found',
    );
  }
  return { id: row.id };
}

export async function syncOwnedPluginMarketplace(
  user: CurrentCanopyApiUser,
  externalId: string,
  request: MarketplaceSyncRequest,
): Promise<MarketplaceSyncResult> {
  const row = await mutableMarketplace(user, externalId);
  // Even a failed sync claims (increments) the row's generation first, which
  // invalidates the client's cleanup ownership token. Capture it so the
  // error body can carry the fresh value.
  let claimedGeneration: number | undefined;
  try {
    // requireConfirmation keeps the two-phase contract for rows that have
    // never been promoted (pinnedRevision still null): a plain preview sync
    // must never auto-apply a marketplace the user has not confirmed.
    return await syncPluginMarketplaceInDb(row.id, request, {
      requireConfirmation: true,
      onClaimed: (generation) => {
        claimedGeneration = generation;
      },
    });
  } catch (error) {
    throw new PluginMarketplaceServiceError(
      422,
      `Marketplace sync failed: ${error instanceof Error ? error.message : String(error)}`,
      claimedGeneration,
    );
  }
}

/**
 * {@link syncOwnedPluginMarketplace} for a marketplace the user owns
 * personally. A desktop key reaches it (CAN-6176), and it must not reach the
 * team and organization marketplaces their creator or a platform admin may
 * also sync, so any other owner reads as not found.
 */
export async function syncUserOwnedPluginMarketplace(
  user: CurrentCanopyApiUser,
  externalId: string,
  request: MarketplaceSyncRequest,
): Promise<MarketplaceSyncResult> {
  const row = await prisma.pluginMarketplace.findUnique({
    where: { externalId },
    select: { ownerType: true, ownerUserId: true },
  });
  if (row?.ownerType !== 'USER' || row.ownerUserId !== user.id) {
    throw new PluginMarketplaceServiceError(
      404,
      'Plugin marketplace not found',
    );
  }
  return syncOwnedPluginMarketplace(user, externalId, request);
}

export async function deleteOwnedPluginMarketplace(
  user: CurrentCanopyApiUser,
  externalId: string,
  options: { onlyIfStaged?: boolean; expectedSyncGeneration?: number } = {},
): Promise<boolean> {
  const row = await mutableMarketplace(user, externalId);
  return deletePluginMarketplaceInDb(row.id, options);
}

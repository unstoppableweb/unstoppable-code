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
    sourceUrl: string | null;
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
    public readonly syncGeneration?: number,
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
  created: boolean;
}> {
  const sourceKey = marketplaceSourceKey(source);
  let rowId: number;
  let externalId: string;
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
  let claimedGeneration: number | null = null;
  try {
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
    let removed = false;
    if (createdRow && claimedGeneration !== null) {
      try {
        removed = await deletePluginMarketplaceInDb(rowId, {
          onlyIfStaged: true,
          expectedSyncGeneration: claimedGeneration,
        });
      } catch {}
    }
    const message = `Marketplace registration failed: ${error instanceof Error ? error.message : String(error)}`;
    if (claimedGeneration === null)
      throw new PluginMarketplaceServiceError(422, message);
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
  let claimedGeneration: number | undefined;
  try {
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

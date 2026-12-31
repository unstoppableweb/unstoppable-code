import type { LedgerGlobalOwner } from '@canopy/protocol/canopy-core';
import type {
  LedgerRequestedGlobalAudience,
  LedgerRequestedTaskAudience,
  LedgerTaskScopeKind,
} from '@canopy/protocol/ledger-sync';
import { prisma } from '@/lib/prisma';
import {
  VISIBLE_ORGANIZATION_WHERE,
  visibleMembershipWhere,
} from '@/lib/teams/personal-organization';
import { resolveProhibitedTelemetryScopesForOrganization } from '@/lib/teams/team-service';
import { resolveTrackedWorkspaceAccess } from '@/lib/tracked-workspaces/tracked-workspace-authorizer';
import { invalidLedgerRequest, ledgerAudienceForbidden } from './errors';

export type LedgerResolvedAudience =
  | { readonly kind: 'private' }
  | {
      readonly kind: 'organization';
      readonly organizationId: number;
      readonly organizationExternalId: string;
      readonly trackedWorkspaceId: number;
      readonly trackedWorkspaceExternalId: string;
    }
  | {
      readonly kind: 'organization_global';
      readonly organizationId: number;
      readonly organizationExternalId: string;
    };

const PRIVATE: LedgerResolvedAudience = { kind: 'private' };

export async function hasSummariesProhibition(
  userId: number,
): Promise<boolean> {
  const memberships = await prisma.organizationUser.findMany({
    where: visibleMembershipWhere(userId),
    select: { organizationId: true },
  });
  const prohibitions = await Promise.all(
    memberships.map(({ organizationId }) =>
      resolveProhibitedTelemetryScopesForOrganization(organizationId),
    ),
  );
  return prohibitions.some((prohibited) => prohibited.summaries);
}

export async function resolveRequestedAudience(
  user: { readonly id: number },
  requested: LedgerRequestedTaskAudience,
  scopeKind: LedgerTaskScopeKind,
): Promise<LedgerResolvedAudience> {
  if (requested.kind === 'private' || scopeKind === 'advisor_entry') {
    return PRIVATE;
  }
  const access = await resolveTrackedWorkspaceAccess(
    user,
    requested.trackedWorkspaceId,
    'USE',
  );
  if (!access.ok) throw ledgerAudienceForbidden();
  if (access.workspace.ownerType === 'USER' || access.membership === null) {
    return PRIVATE;
  }
  return {
    kind: 'organization',
    organizationId: access.membership.organizationId,
    organizationExternalId: access.membership.organizationExternalId,
    trackedWorkspaceId: access.workspace.id,
    trackedWorkspaceExternalId: access.workspace.externalId,
  };
}

interface OrganizationSharingConfig {
  readonly enforceMemberDataSharing: boolean;
  readonly enforceSyncSummaries: boolean | null;
}

function prohibitsSummaries(config: OrganizationSharingConfig | null): boolean {
  return (
    config?.enforceMemberDataSharing === true &&
    config.enforceSyncSummaries === false
  );
}

const SHARING_CONFIG_SELECT = {
  enforceMemberDataSharing: true,
  enforceSyncSummaries: true,
} as const;

export async function resolveRequestedGlobalAudience(
  user: { readonly id: number },
  requested: LedgerRequestedGlobalAudience,
  owner: LedgerGlobalOwner,
): Promise<LedgerResolvedAudience> {
  if (requested.kind === 'private') return PRIVATE;
  if (
    owner.kind !== 'organization' ||
    owner.organizationId.toLowerCase() !==
      requested.organizationId.toLowerCase()
  ) {
    throw invalidLedgerRequest(
      'A global scope is shared only with the organization that owns it.',
    );
  }
  const membership = await prisma.organizationUser.findFirst({
    where: {
      userId: user.id,
      organization: {
        ...VISIBLE_ORGANIZATION_WHERE,
        externalId: owner.organizationId.toLowerCase(),
      },
    },
    select: {
      organizationId: true,
      organization: {
        select: { externalId: true, config: { select: SHARING_CONFIG_SELECT } },
      },
    },
  });
  if (
    membership === null ||
    prohibitsSummaries(membership.organization.config)
  ) {
    return PRIVATE;
  }
  return {
    kind: 'organization_global',
    organizationId: membership.organizationId,
    organizationExternalId: membership.organization.externalId.toLowerCase(),
  };
}

export interface LedgerReadableAudience {
  readonly organizationId: number;
  readonly trackedWorkspaceId: number;
}

const ACCESS_CHECK_CONCURRENCY = 8;

export interface LedgerReadableGlobalOrganization {
  readonly organizationId: number;
  readonly organizationExternalId: string;
}

async function readableOrganizations(reader: {
  readonly id: number;
}): Promise<LedgerReadableGlobalOrganization[]> {
  const memberships = await prisma.organizationUser.findMany({
    where: visibleMembershipWhere(reader.id),
    select: {
      organizationId: true,
      organization: {
        select: {
          externalId: true,
          config: { select: SHARING_CONFIG_SELECT },
        },
      },
    },
  });
  const readable: LedgerReadableGlobalOrganization[] = [];
  for (const membership of memberships) {
    if (prohibitsSummaries(membership.organization.config)) continue;
    readable.push({
      organizationId: membership.organizationId,
      organizationExternalId: membership.organization.externalId.toLowerCase(),
    });
  }
  return readable;
}

export async function readableGlobalOrganizations(reader: {
  readonly id: number;
}): Promise<LedgerReadableGlobalOrganization[]> {
  return readableOrganizations(reader);
}

export async function readableOrganizationAudiences(
  reader: { readonly id: number },
  now: Date,
  organizations?: readonly LedgerReadableGlobalOrganization[],
): Promise<LedgerReadableAudience[]> {
  const organizationIds = (
    organizations ?? (await readableOrganizations(reader))
  ).map((organization) => organization.organizationId);
  if (organizationIds.length === 0) return [];

  const audiences = await prisma.ledgerScopeAudience.findMany({
    where: {
      organizationId: { in: organizationIds },
      expiresAt: { gt: now },
      scope: { userId: { not: reader.id }, kind: { not: 'GLOBAL' } },
    },
    distinct: ['trackedWorkspaceId'],
    select: {
      organizationId: true,
      trackedWorkspaceId: true,
      trackedWorkspace: { select: { externalId: true } },
    },
  });
  const readable: LedgerReadableAudience[] = [];
  for (
    let start = 0;
    start < audiences.length;
    start += ACCESS_CHECK_CONCURRENCY
  ) {
    const batch = audiences.slice(start, start + ACCESS_CHECK_CONCURRENCY);
    const checks = await Promise.all(
      batch.map((audience) =>
        resolveTrackedWorkspaceAccess(
          reader,
          audience.trackedWorkspace.externalId,
          'READ_ACTIVITY',
        ),
      ),
    );
    checks.forEach((access, index) => {
      const audience = batch[index];
      if (
        audience !== undefined &&
        access.ok &&
        access.membership?.organizationId === audience.organizationId
      ) {
        readable.push({
          organizationId: audience.organizationId,
          trackedWorkspaceId: audience.trackedWorkspaceId,
        });
      }
    });
  }
  return readable;
}

export async function canReadAudience(
  reader: { readonly id: number },
  audience: {
    readonly organizationId: number;
    readonly expiresAt: Date;
    readonly trackedWorkspaceExternalId: string;
  },
  ownerUserId: number,
  now: Date,
): Promise<boolean> {
  if (audience.expiresAt <= now || ownerUserId === reader.id) return false;
  const [readerMembership, ownerMembership] = await Promise.all([
    prisma.organizationUser.findFirst({
      where: {
        organizationId: audience.organizationId,
        userId: reader.id,
        organization: { deletedAt: null },
      },
      select: {
        organization: {
          select: {
            externalId: true,
            config: {
              select: {
                enforceMemberDataSharing: true,
                enforceSyncSummaries: true,
              },
            },
          },
        },
      },
    }),
    prisma.organizationUser.findFirst({
      where: { organizationId: audience.organizationId, userId: ownerUserId },
      select: { userId: true },
    }),
  ]);
  if (readerMembership === null || ownerMembership === null) return false;
  const config = readerMembership.organization.config;
  if (
    config?.enforceMemberDataSharing === true &&
    config.enforceSyncSummaries === false
  ) {
    return false;
  }
  const access = await resolveTrackedWorkspaceAccess(
    reader,
    audience.trackedWorkspaceExternalId,
    'READ_ACTIVITY',
  );
  return (
    access.ok && access.membership?.organizationId === audience.organizationId
  );
}

export async function canReadGlobalAudience(
  reader: { readonly id: number },
  audience: { readonly organizationId: number; readonly expiresAt: Date },
  scope: { readonly userId: number; readonly owner: LedgerGlobalOwner | null },
  now: Date,
): Promise<boolean> {
  const owner = scope.owner;
  if (
    audience.expiresAt <= now ||
    scope.userId === reader.id ||
    owner === null ||
    owner.kind !== 'organization'
  ) {
    return false;
  }
  const organization = {
    ...VISIBLE_ORGANIZATION_WHERE,
    externalId: owner.organizationId.toLowerCase(),
  };
  const [readerMembership, writerMembership] = await Promise.all([
    prisma.organizationUser.findFirst({
      where: {
        userId: reader.id,
        organizationId: audience.organizationId,
        organization,
      },
      select: {
        organization: {
          select: {
            externalId: true,
            config: { select: SHARING_CONFIG_SELECT },
          },
        },
      },
    }),
    prisma.organizationUser.findFirst({
      where: {
        userId: scope.userId,
        organizationId: audience.organizationId,
        organization,
      },
      select: { userId: true },
    }),
  ]);
  if (
    readerMembership === null ||
    writerMembership === null ||
    prohibitsSummaries(readerMembership.organization.config)
  ) {
    return false;
  }
  return true;
}

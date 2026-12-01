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

/*
 * Who besides its owner can read a mirrored scope (LD01, LD02). The owner
 * always can. An organization can only through an unexpired audience row that
 * the server derived itself: for a task scope, an organization project the
 * owner can use; for a global scope (CAN-4545), the organization that owns it,
 * while the owner belongs to it. Every organization read checks the same
 * conditions again, live. A project audience never admits a global scope, and
 * a global audience never admits a task scope.
 */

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

/**
 * Whether any of the user's organizations prohibits sharing summaries. The
 * mirror keeps this account-wide rule although telemetry ingest now applies
 * only the owning organization's rules (CAN-3459): a private scope's
 * registration does not name the organization that owns its work.
 */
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

/**
 * The audience a registration may apply. A Personal project or an Advisor
 * entry stays private whatever was requested. A project the caller cannot use
 * is refused:
 * the submitted ID alone grants nothing.
 */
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

/** An organization's member data policy, as audiences read it. */
interface OrganizationSharingConfig {
  readonly enforceMemberDataSharing: boolean;
  readonly enforceSyncSummaries: boolean | null;
}

/** Whether the organization's policy forbids sharing summaries. */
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

/**
 * The audience a global scope's registration may apply. Only the organization
 * the scope claims as its owner can be asked for; asking for another, or for
 * one on a Personal scope, is refused. The organization is granted only from
 * the server's records: it exists, is not deleted or Personal, the writer is
 * a member now, and its policy allows summaries. Otherwise the scope is private, and the registration still
 * succeeds, so its events never stall.
 */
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
    // `visibleMembershipWhere`, narrowed to the claimed organization.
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

/** An organization project whose teammates' scopes the reader may read. */
export interface LedgerReadableAudience {
  readonly organizationId: number;
  readonly trackedWorkspaceId: number;
}

/** Tracked workspaces checked for activity access at once. */
const ACCESS_CHECK_CONCURRENCY = 8;

/**
 * An organization whose current members' global scopes the reader may read:
 * the reader belongs to it now, it is live and not Personal, it allows
 * summaries.
 */
export interface LedgerReadableGlobalOrganization {
  readonly organizationId: number;
  /** Lowercase, as global scopes pin their owner. */
  readonly organizationExternalId: string;
}

/**
 * The organizations whose audiences the reader may read right now, by the
 * conditions every organization read shares. Recomputed for every request.
 */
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

/**
 * The organizations whose global scopes the reader may read right now. A
 * search still requires each scope's live global audience to name one of
 * them as its pinned owner, and its writer to belong to it.
 */
export async function readableGlobalOrganizations(reader: {
  readonly id: number;
}): Promise<LedgerReadableGlobalOrganization[]> {
  return readableOrganizations(reader);
}

/**
 * The organization audiences a reader may read right now: unexpired rows of
 * organizations the reader belongs to that do not prohibit summaries, on
 * projects the reader can read activity of. Recomputed for every
 * request; nothing is cached. A request that already resolved the reader's
 * readable organizations passes them, so one page reads them once.
 */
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
      // A project audience never admits a global scope.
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

/**
 * Whether a reader can read one scope's organization audience right now: the
 * same conditions `readableOrganizationAudiences` applies, for one scope, plus
 * the writer's own membership.
 */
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

/**
 * Whether a reader can read a teammate's global scope right now (CAN-4545):
 * its audience is unexpired and names the organization the scope is pinned
 * to, the reader and the writer both belong to it now, it is live and not
 * Personal, and its policy allows summaries. A Personal global scope is never read through an audience.
 */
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

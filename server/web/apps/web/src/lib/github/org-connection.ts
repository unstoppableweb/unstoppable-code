// ---------------------------------------------------------------------------
// Organization GitHub App connection resolver (CAN-405 / CAN-383).
//
// Shared helper resolving the active GitHub App installation for a resource's
// owner scope. Used by authoritative PR enrichment (read side) and the on-PR
// provenance writer (write side) so both agree on when an org connection is
// usable: the runtime must have App credentials, the owner must resolve to a
// single organization, and that org's connection row must be ACTIVE.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';
import type { SharedResourceOwnerData } from '@/lib/shared-resources/shared-resource-auth';
import { isGitHubAppConfigured } from './app-client';

/** A usable GitHub App installation for an org-owned resource. */
export interface ResolvedOrgGitHubConnection {
  installationId: number;
}

/**
 * Resolve the single organization id that owns a resource, or null when the
 * owner scope carries no single-org context (USER scope, or a TEAM with no
 * parent org).
 */
async function resolveConnectedOrganizationId(
  ownerData: SharedResourceOwnerData,
): Promise<number | null> {
  if (ownerData.ownerType === 'ORGANIZATION') {
    return ownerData.ownerOrganizationId;
  }
  if (
    ownerData.ownerType === 'TEAM' &&
    ownerData.ownerOrganizationTeamId != null
  ) {
    const team = await prisma.organizationTeam.findUnique({
      where: { id: ownerData.ownerOrganizationTeamId },
      select: { organizationId: true },
    });
    return team?.organizationId ?? null;
  }
  return null;
}

/**
 * Resolve the active GitHub App installation for an owner scope, or null when
 * the app is unconfigured, the owner is not a single org, or the org has no
 * ACTIVE connection. Callers treat null as "no GitHub integration": read paths
 * fall back to client data, the writer no-ops.
 */
export async function resolveOrganizationGitHubConnection(
  ownerData: SharedResourceOwnerData,
): Promise<ResolvedOrgGitHubConnection | null> {
  // No App credentials means every downstream GitHub call would throw; skip the
  // DB read entirely.
  if (!isGitHubAppConfigured()) {
    return null;
  }
  const organizationId = await resolveConnectedOrganizationId(ownerData);
  if (organizationId == null) {
    return null;
  }
  const connection = await prisma.organizationGitHubConnection.findUnique({
    where: { organizationId },
    select: { installationId: true, status: true },
  });
  if (!connection || connection.status !== 'ACTIVE') {
    return null;
  }
  return { installationId: connection.installationId };
}

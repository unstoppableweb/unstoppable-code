import { prisma } from '@/lib/prisma';
import type { SharedResourceOwnerData } from '@/lib/shared-resources/shared-resource-auth';
import { isGitHubAppConfigured } from './app-client';

export interface ResolvedOrgGitHubConnection {
  installationId: number;
}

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

export async function resolveOrganizationGitHubConnection(
  ownerData: SharedResourceOwnerData,
): Promise<ResolvedOrgGitHubConnection | null> {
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

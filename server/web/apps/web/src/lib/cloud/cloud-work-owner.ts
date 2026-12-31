import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import {
  verifyWorkOwner,
  WorkOwnerRefusedError,
  type WorkspaceOwnerOrganizationRef,
} from '@/lib/work-owner/verified-work-owner';

export async function assertCloudWorkOwner(
  user: number | Pick<BrowserFeatureFlagUser, 'organizationExternalIds'>,
  ownerOrganization: WorkspaceOwnerOrganizationRef | null,
): Promise<WorkspaceOwnerOrganizationRef | null> {
  if (ownerOrganization === null) return null;
  const isMember =
    typeof user === 'number'
      ? (await (
          await import('@/lib/prisma')
        ).prisma.organizationUser.findFirst({
          where: {
            userId: user,
            organizationId: ownerOrganization.id,
            organization: { deletedAt: null },
          },
          select: { organizationId: true },
        })) !== null
      : (user.organizationExternalIds ?? []).some(
          (id) =>
            id.toLowerCase() === ownerOrganization.externalId.toLowerCase(),
        );
  const resolution = verifyWorkOwner(
    { kind: 'cloud-workspace', ownerOrganization },
    isMember ? [ownerOrganization] : [],
  );
  if (resolution.status === 'refused') {
    throw new WorkOwnerRefusedError(resolution);
  }
  return ownerOrganization;
}

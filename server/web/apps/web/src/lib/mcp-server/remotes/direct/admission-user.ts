import 'server-only';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';
import type { HostedAdmissionUser } from '@/lib/device-relay/hosted-token';
import { prisma } from '@/lib/prisma';

/**
 * Reads the account fresh, with the same membership projection API
 * authentication uses, so flags target it identically and a disabled or
 * converted account is refused.
 */
export async function loadHostedAdmissionUser(
  userId: number,
): Promise<HostedAdmissionUser | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      // personal-org-memberships: authorization -- hosted Remote Control admission targets flags like API authentication.
      organizationUsers: {
        orderBy: { organizationId: 'asc' },
        include: {
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      },
      organizationTeamUsers: {
        include: {
          organizationTeam: {
            select: { id: true, organizationId: true, externalId: true },
          },
        },
      },
    },
  });
  if (!user) return null;
  return {
    id: user.id,
    externalId: user.externalId,
    email: user.email,
    name: user.name,
    role: user.role,
    status: user.status,
    isAnonymous: user.isAnonymous,
    isServiceAccount: user.isServiceAccount,
    ...projectUserOrganizationContext(user),
  };
}

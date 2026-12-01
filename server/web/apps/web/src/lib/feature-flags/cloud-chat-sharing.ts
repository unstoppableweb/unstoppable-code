import { VISIBLE_ORGANIZATION_WHERE } from '@/lib/teams/personal-organization';
import { prisma } from '@/lib/prisma';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';
import { normalizeFeatureFlagEmail } from './context';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.cloudChatSharingEnabled;

export async function isCloudChatSharingEnabledForUserId(
  userId: number,
): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      organizationUsers: {
        where: { organization: VISIBLE_ORGANIZATION_WHERE },
        include: { organization: { select: { externalId: true } } },
      },
      organizationTeamUsers: {
        include: {
          organizationTeam: {
            select: { organizationId: true, externalId: true },
          },
        },
      },
    },
  });
  if (!user) throw new Error('authenticated user not found');

  // Test/local-only open, mirroring the cloud-agents marker in ./cloud.ts: the
  // paired markers stand in for a LaunchDarkly rule; production ignores them.
  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1' &&
    process.env.CANOPY_PORTAL_E2E_CLOUD_CHAT_SHARING === '1'
  ) {
    return true;
  }

  const organizationContext = projectUserOrganizationContext(user);

  return serverOnlyVariation(FLAG.key, {
    kind: 'user',
    key: user.externalId,
    email: normalizeFeatureFlagEmail(user.email),
    name: user.name ?? undefined,
    role: user.role,
    organizationIds: [
      ...new Set(organizationContext.organizationExternalIds),
    ].sort(),
    teamIds: [
      ...new Set(organizationContext.organizationTeamExternalIds),
    ].sort(),
  });
}

import { ensurePersonalOrganization } from '@/lib/teams/personal-organization';

import { prisma } from '@/lib/prisma';
import {
  getFreshSessionUser,
  hasSatisfiedTwoFactorGate,
  type CurrentAccountUser,
  type CurrentSessionUser,
} from '@/lib/account/auth-gate-service';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';

export interface WebSessionApiUserOptions {
  disableCookieCache?: boolean;
  sessionUser?: CurrentAccountUser;
}

export async function getCanopyApiUserForWebSession(
  requestOrHeaders: Request | Headers,
  options?: WebSessionApiUserOptions,
): Promise<CurrentCanopyApiUser | null> {
  const sessionUser =
    options?.sessionUser ??
    (options
      ? await getFreshSessionUser(requestOrHeaders, options)
      : await getFreshSessionUser(requestOrHeaders));
  if (!sessionUser || sessionUser.status !== 'ACTIVE') {
    return null;
  }

  if (sessionUser.isAnonymous) {
    return null;
  }

  return getCanopyApiUserById(sessionUser.id);
}

export type GatedWebSessionViewer =
  | {
      readonly status: 'signed-out';
      readonly sessionUser: CurrentSessionUser | null;
    }
  | { readonly status: 'two-factor-required' }
  | {
      readonly status: 'ok';
      readonly user: CurrentCanopyApiUser;
      readonly sessionUser: CurrentSessionUser;
    };

export async function resolveGatedWebSessionViewer(
  requestOrHeaders: Request | Headers,
): Promise<GatedWebSessionViewer> {
  const sessionUser = await getFreshSessionUser(requestOrHeaders);
  if (!sessionUser) {
    return { status: 'signed-out', sessionUser: null };
  }
  const user = await getCanopyApiUserForWebSession(requestOrHeaders, {
    sessionUser,
  });
  if (!user) {
    return { status: 'signed-out', sessionUser };
  }
  if (!hasSatisfiedTwoFactorGate({ requestOrHeaders, user: sessionUser })) {
    return { status: 'two-factor-required' };
  }
  return { status: 'ok', user, sessionUser };
}

export async function getCanopyApiUserById(
  userId: number,
): Promise<CurrentCanopyApiUser | null> {
  const dbUser = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      // personal-org-memberships: authorization -- The session API bridge retains Personal for shared resource authorization.
      organizationUsers: {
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

  if (!dbUser || dbUser.status !== 'ACTIVE') {
    return null;
  }

  if (
    !dbUser.organizationUsers.some(
      (m) => m.organization.personalOwnerUserId === dbUser.id,
    )
  ) {
    const personal = await ensurePersonalOrganization(dbUser);
    if (personal)
      // personal-org-memberships: authorization -- The session API bridge retains Personal for shared resource authorization.
      dbUser.organizationUsers = await prisma.organizationUser.findMany({
        where: { userId: dbUser.id, organization: { deletedAt: null } },
        include: {
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      });
  }
  const organizationContext = projectUserOrganizationContext(dbUser);

  return {
    apiKeyId: 0,
    apiKeySource: 'MANUAL',
    id: dbUser.id,
    externalId: dbUser.externalId,
    name: dbUser.name,
    email: dbUser.email,
    image: dbUser.image,
    role: dbUser.role,
    status: dbUser.status,
    isAnonymous: dbUser.isAnonymous,
    isServiceAccount: false,
    ...organizationContext,
  };
}

import { ensurePersonalOrganization } from '@/lib/teams/personal-organization';
import { auth } from '@/lib/auth';
import { isAutoActivateSignupsEnabled } from '@/lib/feature-flags/auto-activate-signups';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  getBearerTokenFromHeaders,
  getSessionTokenFromRequest,
  getTwoFactorCookiesFromHeaders,
  getTwoFactorProofFromHeaders,
  verifyTwoFactorCookieValue,
} from '@/lib/two-factor-session';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';

export interface CurrentAccountUser {
  id: number;
  externalId: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  role: string;
  status: string;
  twoFactorEnabled: boolean;
  isAnonymous: boolean;
  inviteLimit: number;
  createdAt: Date;
  updatedAt: Date;
  personalOrganizationId: number | null;
  personalOrganizationExternalId: string | null;
  organizationExternalIds: string[];
  organizationTeamExternalIds: string[];
}

export interface CurrentSessionUser extends CurrentAccountUser {
  accountKey: string;
  authGeneration: string;
}

function getHeaders(requestOrHeaders: Request | Headers): Headers {
  return requestOrHeaders instanceof Headers
    ? requestOrHeaders
    : requestOrHeaders.headers;
}

function buildCurrentAccountUser(user: {
  id: number;
  externalId: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  role: string;
  status: string;
  twoFactorEnabled: boolean;
  isAnonymous: boolean;
  inviteLimit: number;
  createdAt: Date;
  updatedAt: Date;
  // personal-org-memberships: authorization -- Session authorization must retain Personal membership and owner identity.
  organizationUsers: {
    organizationId: number;
    organization: { externalId: string; personalOwnerUserId?: number | null };
  }[];
  organizationTeamUsers: {
    organizationTeamId: number;
    organizationTeam: { externalId: string; organizationId: number };
  }[];
}): CurrentAccountUser {
  const {
    organizationExternalIds,
    organizationTeamExternalIds,
    personalOrganizationId,
    personalOrganizationExternalId,
  } = projectUserOrganizationContext(user);

  return {
    id: user.id,
    externalId: user.externalId,
    name: user.name,
    email: user.email,
    emailVerified: user.emailVerified,
    image: user.image,
    role: user.role,
    status: user.status,
    twoFactorEnabled: user.twoFactorEnabled,
    isAnonymous: user.isAnonymous,
    inviteLimit: user.inviteLimit,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    personalOrganizationId,
    personalOrganizationExternalId,
    organizationExternalIds,
    organizationTeamExternalIds,
  };
}

export async function sessionBelongsToServiceAccount(session: {
  user: { email?: string | null };
}): Promise<boolean> {
  if (!session.user.email) {
    return false;
  }

  const user = await prisma.user.findUnique({
    where: { email: session.user.email },
    select: { isServiceAccount: true },
  });
  return user?.isServiceAccount === true;
}

export async function excludeServiceAccountSession<
  S extends { user: { email?: string | null } },
>(session: S | null): Promise<S | null> {
  if (session && (await sessionBelongsToServiceAccount(session))) {
    return null;
  }
  return session;
}

export async function getFreshSessionUser(
  requestOrHeaders: Request | Headers,
  options?: { disableCookieCache?: boolean; disableRefresh?: boolean },
): Promise<CurrentSessionUser | null> {
  const headers = getHeaders(requestOrHeaders);
  const query = {
    ...(options?.disableCookieCache ? { disableCookieCache: true } : {}),
    ...(options?.disableRefresh ? { disableRefresh: true } : {}),
  };
  const session = await auth.api.getSession({
    headers,
    ...(Object.keys(query).length > 0 ? { query } : {}),
  });

  if (!session?.user?.email) {
    return null;
  }

  const user = await prisma.user.findUnique({
    where: { email: session.user.email },
    include: {
      // personal-org-memberships: authorization -- Session authorization must retain Personal membership and owner identity.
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
            select: { externalId: true, organizationId: true },
          },
        },
      },
    },
  });

  if (!user) {
    return null;
  }

  if (user.isServiceAccount) {
    return null;
  }

  if (
    !user.organizationUsers.some(
      (m) => m.organization.personalOwnerUserId === user.id,
    )
  ) {
    const personal = await ensurePersonalOrganization(user);
    if (personal) {
      // personal-org-memberships: authorization -- Session authorization must retain Personal membership and owner identity.
      user.organizationUsers = await prisma.organizationUser.findMany({
        where: { userId: user.id, organization: { deletedAt: null } },
        include: {
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      });
    }
  }

  if (user.status === 'PENDING' && (await isAutoActivateSignupsEnabled())) {
    try {
      await prisma.user.updateMany({
        where: { id: user.id, status: 'PENDING' },
        data: { status: 'ACTIVE' },
      });
      user.status = 'ACTIVE';
    } catch (error) {
      loggerFor('auth-gate-service').error(
        'Failed to auto-activate PENDING user',
        { userId: user.id, error },
      );
    }
  }

  return {
    ...buildCurrentAccountUser(user),
    accountKey: session.user.id,
    authGeneration: session.session.id,
  };
}

export async function loadCurrentAccountUser(
  userId: number,
): Promise<CurrentAccountUser | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      // personal-org-memberships: authorization -- Session authorization must retain Personal membership and owner identity.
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
            select: { externalId: true, organizationId: true },
          },
        },
      },
    },
  });
  if (!user || user.isServiceAccount) return null;
  if (
    !user.organizationUsers.some(
      (m) => m.organization.personalOwnerUserId === user.id,
    )
  ) {
    const personal = await ensurePersonalOrganization(user);
    if (personal) {
      // personal-org-memberships: authorization -- Session authorization must retain Personal membership and owner identity.
      user.organizationUsers = await prisma.organizationUser.findMany({
        where: { userId: user.id, organization: { deletedAt: null } },
        include: {
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      });
    }
  }
  return buildCurrentAccountUser(user);
}

export function hasSatisfiedTwoFactorGate(input: {
  requestOrHeaders: Request | Headers;
  user: Pick<CurrentAccountUser, 'id' | 'twoFactorEnabled'>;
}): boolean {
  if (!input.user.twoFactorEnabled) {
    return true;
  }

  const headers = getHeaders(input.requestOrHeaders);

  const cookieSessionToken = getSessionTokenFromRequest(headers);
  if (
    cookieSessionToken &&
    getTwoFactorCookiesFromHeaders(headers).some((cookieValue) =>
      verifyTwoFactorCookieValue({
        cookieValue,
        userId: input.user.id,
        sessionToken: cookieSessionToken,
      }),
    )
  ) {
    return true;
  }

  const bearerToken = getBearerTokenFromHeaders(headers);
  if (
    bearerToken &&
    verifyTwoFactorCookieValue({
      cookieValue: getTwoFactorProofFromHeaders(headers),
      userId: input.user.id,
      sessionToken: bearerToken,
      disallowTrusted: true,
    })
  ) {
    return true;
  }

  return false;
}

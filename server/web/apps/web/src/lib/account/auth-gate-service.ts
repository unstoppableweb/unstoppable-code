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
  /**
   * `true` for a browser guest minted through the Better Auth `anonymous`
   * plugin. Exposed on the principal (rather than re-read per call site) so
   * every session gate can make the same decision: guests are scoped to the
   * cloud chat surface and its personal credit balance read/stream, and rejected
   * elsewhere — see the `allowAnonymous` option on `getCurrentSessionUser`.
   */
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
  /** Stable browser account partition used by conversation persistence. */
  accountKey: string;
  /** Better Auth session generation shared by every tab using this session. */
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

/**
 * Checks the authoritative user row behind a Better Auth session. This is
 * intentionally separate from the cookie-cached session payload: an account
 * that becomes a service account must immediately lose browser-session access,
 * even while an older cookie still says otherwise.
 */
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

/**
 * Nulls out a Better Auth session that belongs to a service account so pages
 * that read `auth.api.getSession` directly treat it as signed-out. Single
 * shared form of the check for every public page (home, pricing, checkout,
 * download, invite) so new direct `getSession` consumers have one helper to
 * reach for instead of re-implementing the guard.
 */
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

  // Lazily activate pre-existing PENDING accounts on their next authenticated
  // request when the auto-activate flag is on. The `updateMany` with the
  // `status: 'PENDING'` guard is idempotent and safe against the double
  // invocation the protected layout makes (cached then live) — the second call
  // matches 0 rows. ACTIVE users skip the flag eval and the write entirely, so
  // steady-state cost is unchanged.
  if (user.status === 'PENDING' && (await isAutoActivateSignupsEnabled())) {
    try {
      await prisma.user.updateMany({
        where: { id: user.id, status: 'PENDING' },
        data: { status: 'ACTIVE' },
      });
      user.status = 'ACTIVE';
    } catch (error) {
      // Degrade gracefully: a transient write failure leaves the user PENDING
      // for this request only. The next authenticated request retries the
      // idempotent activation, so we log and fall through rather than surfacing
      // a 500.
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

/**
 * The account behind a verified credential other than a browser session (a
 * desktop key opening a web core connection, CAN-5989), from the same
 * authoritative row and organization projection `getFreshSessionUser`
 * builds. Null for a missing user or a service account.
 */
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

  // Web path: session token and 2FA proof both ride in cookies.
  // Each proof is signed and bound to the user (and to the session unless
  // trusted), so accepting any valid copy grants nothing extra and stops a
  // stale or planted copy from shadowing the real one.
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

  // Bearer (mobile) path: no cookies. The proof issued at mobile OAuth token
  // exchange is presented via header and bound to the bearer session token.
  // disallowTrusted rejects a trusted (session-unbound) proof here: the mobile
  // flow only ever mints trusted:false proofs, and a trusted proof would
  // otherwise validate against any of the user's session tokens.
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

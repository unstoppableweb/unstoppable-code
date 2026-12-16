// ---------------------------------------------------------------------------
// Universal /api/admin authentication and authorization gate.
//
// Every route under /api/admin must reach this guard, either directly through
// requireAdminApi or through a domain wrapper such as requireBillingAdminApi.
// It supports the two established admin authentication paths:
//   - a csk Bearer key belonging to an active global ADMIN user;
//   - an active global ADMIN browser session with its 2FA gate satisfied.
// ---------------------------------------------------------------------------

import {
  getCurrentCanopyApiUser,
  isAdmin,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import {
  getFreshSessionUser,
  hasSatisfiedTwoFactorGate,
  type CurrentAccountUser,
} from '@/lib/account/auth-gate-service';

export interface AdminPrincipal {
  id: number;
  externalId: string;
  email: string;
  role: 'ADMIN';
  via: 'csk' | 'session';
  isServiceAccount: boolean;
  /** Full resource-auth shape used by administrative resource services. */
  resourceUser: CurrentCanopyApiUser;
}

export type RequireAdminResult =
  | { ok: true; principal: AdminPrincipal }
  | { ok: false; status: 401 | 403; error: string };

const ADMIN_REQUIRED = 'Admin role required';

function sessionUserToResourceUser(
  user: CurrentAccountUser,
): CurrentCanopyApiUser {
  return {
    // Cookie sessions have no API key. These inert sentinels match the existing
    // session bridge used by shared-plan authorization.
    apiKeyId: 0,
    personalOrganizationId: user.personalOrganizationId,
    personalOrganizationExternalId: user.personalOrganizationExternalId,
    apiKeySource: 'MANUAL',
    id: user.id,
    externalId: user.externalId,
    name: user.name,
    email: user.email,
    image: user.image,
    role: 'ADMIN',
    status: 'ACTIVE',
    // Threaded rather than hard-coded `false`, so this stays honest if the
    // ADMIN check above ever changes shape. A guest can never be ADMIN.
    isAnonymous: user.isAnonymous,
    isServiceAccount: false,
    // Admin resource mode bypasses internal membership checks. External ids are
    // retained for feature-flag targeting.
    organizationIds: [],
    organizationTeamIds: [],
    organizationExternalIds: user.organizationExternalIds,
    organizationTeamExternalIds: user.organizationTeamExternalIds,
  };
}

export async function requireAdmin(
  request: Request,
  // A stream's recheck: no per-request memo, cookie cache or session refresh.
  options: { readonly fresh?: boolean } = {},
): Promise<RequireAdminResult> {
  const apiUser = await getCurrentCanopyApiUser(
    request,
    options.fresh === true ? { fresh: true } : {},
  );
  if (apiUser.ok) {
    if (!isAdmin(apiUser.user)) {
      return { ok: false, status: 403, error: ADMIN_REQUIRED };
    }
    return {
      ok: true,
      principal: {
        id: apiUser.user.id,
        externalId: apiUser.user.externalId,
        email: apiUser.user.email,
        role: 'ADMIN',
        via: 'csk',
        isServiceAccount: apiUser.user.isServiceAccount,
        resourceUser: apiUser.user,
      },
    };
  }

  const sessionUser = await getFreshSessionUser(
    request,
    options.fresh === true
      ? { disableCookieCache: true, disableRefresh: true }
      : undefined,
  );
  if (!sessionUser) {
    return { ok: false, status: 401, error: 'Authentication required' };
  }
  if (sessionUser.status !== 'ACTIVE') {
    return { ok: false, status: 403, error: 'User account is not active' };
  }
  if (sessionUser.role !== 'ADMIN') {
    return { ok: false, status: 403, error: ADMIN_REQUIRED };
  }
  if (
    !hasSatisfiedTwoFactorGate({ requestOrHeaders: request, user: sessionUser })
  ) {
    return {
      ok: false,
      status: 403,
      error: 'Two-factor authentication required',
    };
  }

  return {
    ok: true,
    principal: {
      id: sessionUser.id,
      externalId: sessionUser.externalId,
      email: sessionUser.email,
      role: 'ADMIN',
      via: 'session',
      isServiceAccount: false,
      resourceUser: sessionUserToResourceUser(sessionUser),
    },
  };
}

import { getCurrentCanopyApiUser, isAdmin } from '@/lib/canopy-api-auth';
import {
  getFreshSessionUser,
  hasSatisfiedTwoFactorGate,
} from '@/lib/account/auth-gate-service';

export interface CatalogAdminPrincipal {
  id: number;
  externalId: string;
  email: string;
  role: 'ADMIN';
  via: 'csk' | 'session';
}

export type RequireCatalogAdminResult =
  | { ok: true; principal: CatalogAdminPrincipal }
  | { ok: false; status: 401 | 403; error: string };

const ADMIN_REQUIRED = 'Admin role required';

/** Authenticate a catalog administrator through csk first, then session+2FA. */
export async function requireCatalogAdmin(
  request: Request,
): Promise<RequireCatalogAdminResult> {
  const apiUser = await getCurrentCanopyApiUser(request);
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
      },
    };
  }

  const sessionUser = await getFreshSessionUser(request);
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
    },
  };
}

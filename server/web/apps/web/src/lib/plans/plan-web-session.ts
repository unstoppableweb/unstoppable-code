import { ensurePersonalOrganization } from '@/lib/teams/personal-organization';
// ---------------------------------------------------------------------------
// Session → CurrentCanopyApiUser bridge for the standalone shared-plan web
// surface (CAN-393).
//
// The shared-plan REST API is API-key (Bearer) authenticated for the desktop
// client. The standalone web plan page and its comment server actions are
// browser/session-cookie authenticated instead, but reuse the same
// `canReadSharedResource` / `canCommentOnSharedResource` authorization that
// operates on a `CurrentCanopyApiUser`. This bridge resolves the cookie session
// into that shape by loading the user's org/team memberships, mirroring the
// API-key path in `canopy-api-auth.ts`.
// ---------------------------------------------------------------------------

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
  /**
   * A session user the CALLER has already resolved for this same request.
   *
   * Optional, and omitting it keeps the original behavior byte for byte: the
   * bridge resolves the session itself. It exists for callers that gate on
   * `getCurrentSessionUser` (or another `getFreshSessionUser` consumer) one
   * line earlier and would otherwise pay for a second Better Auth session read
   * plus a second org-including user query on every request — the session-user
   * memo is request-scoped to `getCurrentSessionUser` and this bridge does not
   * pass through it.
   *
   * It also closes a correctness gap, not just a cost one: without it the
   * gate's verdict (2FA satisfied, ACTIVE, not a guest) is reached against a
   * SEPARATELY resolved principal from the one this function returns, so a
   * session mutated between the two reads could be admitted on one identity
   * and answered as another.
   *
   * The `status`/`isAnonymous` checks below still run against whatever is
   * supplied — this shortcut skips the LOOKUP, never the authorization.
   */
  sessionUser?: CurrentAccountUser;
}

/**
 * Resolve the current browser session into a `CurrentCanopyApiUser`, or `null`
 * when there is no active session. `apiKeyId` / `apiKeySource` are not
 * meaningful for a cookie session and are set to inert sentinels — shared
 * authorization only reads `id`, `role`, and the org/team membership arrays.
 */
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

  // Guests are always refused here, not left to callers: several
  // `'use server'` actions gate only on `if (!user)`, and `/share/*` is a
  // public lander no route-level session check guards (REG-2784).
  if (sessionUser.isAnonymous) {
    return null;
  }

  return getCanopyApiUserById(sessionUser.id);
}

/**
 * A server action's viewer, checked in the protected route's order (CAN-10454):
 * - `signed-out`: no session, or one `getCanopyApiUserForWebSession` refuses
 *   (not ACTIVE, a guest, or a row it can no longer load). `sessionUser` is the
 *   session that was read, if any, for callers that tell those apart.
 * - `two-factor-required`: an active account whose two-factor proof is still
 *   pending. The action reads and writes nothing, and the client reloads into
 *   the protected route's verify step.
 * - `ok`: the viewer, with the session it was resolved from.
 */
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

/**
 * {@link getCanopyApiUserForWebSession} plus the two-factor step-up, for
 * server actions: the session is read once, then the account (ACTIVE, not a
 * guest), then the two-factor proof, as `gateProtectedRoute` checks them. The
 * bridge itself stays without the step-up: it also serves API routes and pages
 * whose answers must not change (CAN-10454).
 */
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

/**
 * Resolve a stored user into a `CurrentCanopyApiUser` without a session, for
 * server-side work done on that user's behalf: a shared cloud chat's
 * capability bundle is rebuilt as its OWNER when a recipient sends the turn.
 * `null` unless the user exists and is ACTIVE. Guests are projected as guests;
 * callers that must refuse them do so.
 */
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
    // Read from the row, not hard-coded: a guest chat owner reaches this when
    // their bundle is rebuilt, and it is what makes the guest tier
    // (`isGuestPrincipal`) see them — no API key, so `apiKeySource` cannot.
    isAnonymous: dbUser.isAnonymous,
    isServiceAccount: false,
    ...organizationContext,
  };
}

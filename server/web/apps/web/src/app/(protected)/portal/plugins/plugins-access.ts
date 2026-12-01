import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import type { auth } from '@/lib/auth';
import { getRequestSession } from '@/lib/account/request-session';
import { sanitizeCallbackURL } from '@/lib/callback-url';
import { isRemoteControlEntitledForBrowserUser } from '@/lib/remote-control-entitlement';
import { isRemoteControlAvailable } from '@/lib/feature-flags/remote-control-availability';

/**
 * Shared server-side gate for every `/portal/plugins/*` route, so the
 * per-tab pages never copy-paste the auth/flag dance (PR 4 of
 * docs/planning/2026-08-27-portal-plugins-section/design.md).
 *
 * Anonymous visitors redirect to `/login`. Remote Control availability (a
 * configured direct relay) is resolved server-side; unavailable portal routes
 * 404.
 *
 * Remote Control entitlement is deliberately not a page gate: catalog access
 * remains available, and the page can offer desktop pairing or a plan prompt.
 * The browser commands and inventory APIs still enforce entitlement.
 */
type PortalPluginsSession = NonNullable<
  Awaited<ReturnType<typeof auth.api.getSession>>
>;

export type PortalPluginsSessionUser = PortalPluginsSession['user'] & {
  readonly authGeneration: PortalPluginsSession['session']['id'];
};

export interface PortalPluginsAccess {
  user: PortalPluginsSessionUser;
  /** Whether the account may pair a desktop; false renders the plan prompt. */
  remoteControlEntitled: boolean;
}

/** Server-only identity. Never serialize this object into client props. */
export type RemoteControlPluginsPrincipal =
  | { kind: 'guest' }
  | ({ kind: 'account' } & PortalPluginsAccess);

/**
 * Returns the gated session user plus the entitlement verdict. The layout
 * builds the chromeless rail's account identity from the user directly and
 * still performs one further read — `getFreshSessionUser` — because
 * `resolveBillingChrome` needs the DB-backed account row (numeric id +
 * external id) the better-auth session lacks, exactly as `/chat/page.tsx`
 * does.
 */
export async function resolvePortalPluginsPrincipal(): Promise<RemoteControlPluginsPrincipal> {
  const session = await getRequestSession();

  if (!session || session.user.isAnonymous === true) return { kind: 'guest' };

  if (!isRemoteControlAvailable()) {
    notFound();
  }
  const remoteControlEntitled = await isRemoteControlEntitledForBrowserUser(
    session.user,
  );
  return {
    kind: 'account',
    user: {
      ...session.user,
      authGeneration: session.session.id,
    },
    remoteControlEntitled,
  };
}

/** Account-only details retain their own gate after public integration. */
export async function requirePortalPluginsAccess(
  returnPath?: string,
): Promise<PortalPluginsAccess> {
  const principal = await resolvePortalPluginsPrincipal();
  if (principal.kind === 'guest') {
    const callback = returnPath ?? (await headers()).get('x-canopy-pathname');
    redirect(
      `/login?${new URLSearchParams({
        callbackURL: sanitizeCallbackURL(callback),
      })}`,
    );
  }
  return {
    user: principal.user,
    remoteControlEntitled: principal.remoteControlEntitled,
  };
}

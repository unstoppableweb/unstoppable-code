import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import type { auth } from '@/lib/auth';
import { getRequestSession } from '@/lib/account/request-session';
import { sanitizeCallbackURL } from '@/lib/callback-url';
import { isRemoteControlEntitledForBrowserUser } from '@/lib/remote-control-entitlement';
import { isRemoteControlAvailable } from '@/lib/feature-flags/remote-control-availability';

type PortalPluginsSession = NonNullable<
  Awaited<ReturnType<typeof auth.api.getSession>>
>;

export type PortalPluginsSessionUser = PortalPluginsSession['user'] & {
  readonly authGeneration: PortalPluginsSession['session']['id'];
};

export interface PortalPluginsAccess {
  user: PortalPluginsSessionUser;
  remoteControlEntitled: boolean;
}

export type RemoteControlPluginsPrincipal =
  | { kind: 'guest' }
  | ({ kind: 'account' } & PortalPluginsAccess);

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

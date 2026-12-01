import 'server-only';

import { notFound, redirect } from 'next/navigation';
import {
  requireProtectedRouteUser,
  protectedRouteLoginPath,
} from '@/lib/account/protected-route-gate';
import type { CurrentSessionUser } from '@/lib/account/auth-gate-service';
import {
  isMcpRemoteControlEnabledForBrowserUser,
  isMcpServerEnabledForBrowserUser,
} from '@/lib/feature-flags/mcp-server';
import {
  getSessionTokenFromRequest,
  hashSessionToken,
} from '@/lib/two-factor-session';
import { resolveEnabledOAuthServerForHeaders } from './route-gate';
import type { OAuthServerIdentity } from './issuer';

export type ConsentAccess = {
  user: CurrentSessionUser;
  identity: OAuthServerIdentity;
  remoteControlEnabled: boolean;
  sessionHash: string;
};

export async function requireConsentAccess(input: {
  requestHeaders: Headers;
  currentPath: string | null;
}): Promise<ConsentAccess> {
  const identity = await resolveEnabledOAuthServerForHeaders(
    input.requestHeaders,
  );
  if (identity === null) notFound();

  const user = await requireProtectedRouteUser(input);
  if (!(await isMcpServerEnabledForBrowserUser(user))) notFound();

  const sessionToken = getSessionTokenFromRequest(input.requestHeaders);
  if (sessionToken === null) {
    redirect(protectedRouteLoginPath(input.currentPath));
  }
  const sessionHash = hashSessionToken(sessionToken);
  const remoteControlEnabled =
    await isMcpRemoteControlEnabledForBrowserUser(user);

  return { user, identity, remoteControlEnabled, sessionHash };
}

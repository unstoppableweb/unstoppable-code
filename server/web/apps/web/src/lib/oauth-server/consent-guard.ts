import 'server-only';

import { notFound, redirect } from 'next/navigation';
import {
  requireProtectedRouteUser,
  protectedRouteLoginPath,
} from '@/lib/account/protected-route-gate';
import type { CurrentSessionUser } from '@/lib/account/auth-gate-service';
import {
  getSessionTokenFromRequest,
  hashSessionToken,
} from '@/lib/two-factor-session';
import { resolveEnabledOAuthServerForHeaders } from './route-gate';
import type { OAuthServerIdentity } from './issuer';

export type ConsentAccess = {
  user: CurrentSessionUser;
  identity: OAuthServerIdentity;
  remoteControlEnabled: true;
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

  const sessionToken = getSessionTokenFromRequest(input.requestHeaders);
  if (sessionToken === null) {
    redirect(protectedRouteLoginPath(input.currentPath));
  }
  const sessionHash = hashSessionToken(sessionToken);

  return { user, identity, remoteControlEnabled: true, sessionHash };
}

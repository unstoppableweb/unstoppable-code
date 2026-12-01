/** Better Auth `session.expiresIn` (its 7-day default), for the proxy's move. */
export const BETTER_AUTH_SESSION_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60;

/**
 * Whether Better Auth writes `__Secure-`-prefixed cookie names. auth.ts pins
 * `advanced.useSecureCookies` to this, so both instances, the proxy and the
 * 2FA gate agree on one cookie family per environment.
 */
export function betterAuthUsesSecureCookies(): boolean {
  return process.env.NODE_ENV === 'production';
}

interface ActiveBetterAuthCookieNames {
  sessionToken: string;
  sessionData: string;
  dontRemember: string;
}

/**
 * The Better Auth cookie names this environment actually writes. Session
 * readers use only these: a cookie in the other family was not written by
 * Better Auth here (for example one planted by a sibling subdomain under the
 * parent domain) and must not shadow the real session.
 */
export function activeBetterAuthCookieNames(): ActiveBetterAuthCookieNames {
  const prefix = betterAuthUsesSecureCookies()
    ? '__Secure-better-auth.'
    : 'better-auth.';
  return {
    sessionToken: `${prefix}session_token`,
    sessionData: `${prefix}session_data`,
    dontRemember: `${prefix}dont_remember`,
  };
}

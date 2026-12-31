export const BETTER_AUTH_SESSION_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60;

export function betterAuthUsesSecureCookies(): boolean {
  return process.env.NODE_ENV === 'production';
}

interface ActiveBetterAuthCookieNames {
  sessionToken: string;
  sessionData: string;
  dontRemember: string;
}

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

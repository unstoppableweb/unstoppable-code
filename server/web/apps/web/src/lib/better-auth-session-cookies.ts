// ---------------------------------------------------------------------------
// Better Auth session cookie names, with no imports.
//
// `next.config.ts` matches these in its `redirects()` `has` conditions, and it
// can only load modules that resolve without the `@/` alias or workspace
// packages. `BETTER_AUTH_COOKIES` in `account-api-contracts.ts` reads the same
// constants, so the proxy, the routes and the config redirects cannot drift.
// ---------------------------------------------------------------------------

/** Full session cookie. */
export const BETTER_AUTH_SESSION_COOKIE = 'better-auth.session_token';

/** Full session cookie (production `__Secure-` prefix). */
export const BETTER_AUTH_SECURE_SESSION_COOKIE =
  '__Secure-better-auth.session_token';

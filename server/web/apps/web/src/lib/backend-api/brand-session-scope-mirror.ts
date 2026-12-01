import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import {
  movedSessionCandidateDomain,
  movedSessionMirrorSetCookies,
} from './session-scope';

/**
 * Keeps the parent-domain copy of a moved session in step with the brand-host
 * instance, which only writes and expires host-only cookies.
 *
 * After the proxy moves a session, the parent-domain copy is the one browsers
 * send first, and Better Auth reads the first copy (better-call
 * `parseCookies`). If that session then ends without a sign-out in this
 * browser (revocation, guest merge, idle expiry) and the user signs in on the
 * brand host (for example after a flag rollback), Better Auth would read the
 * dead parent copy and expire the new host-only one: a sign-in loop for up to
 * the session lifetime, or, when the old session row still exists, the old
 * identity.
 *
 * So, on the brand-host instance only, when the session token copy Better
 * Auth reads carries a bound scope marker, the host-only `session_token` and
 * `dont_remember` Set-Cookie values in the endpoint's response, sets and
 * expiries alike, are mirrored to `Domain=<parent>`, and the marker is
 * re-bound to a newly set token (with a fixed 400-day lifetime) or expired
 * with it. `session_data` and its `.N` chunks are never copied, to keep the
 * request header small: any host-only write of them expires the parent copy
 * instead, so a stale parent cookie cache cannot shadow the fresh host-only
 * one. Names the response already writes at a domain (such as
 * `signOutCookieScopesPlugin`'s sign-out expiries, which cover both scopes)
 * are left alone. The cookies come from `movedSessionMirrorSetCookies`,
 * shared with the auth-link consume route. It runs after every other
 * plugin's cookie-producing after hook. The final email-verification guard
 * runs after this mirror to remove every session-cache scope/chunk.
 *
 * It sees only the endpoint's own response headers. Cookies written inside
 * `getSessionFromCtx` (`sessionMiddleware` endpoints, anonymous sign-in,
 * 2FA verification) are discarded by Better Auth itself (`returnHeaders:
 * false`), so repairing a dead parent copy relies on a direct `/get-session`
 * call, such as the client's session poll.
 */
export function brandSessionScopeMirrorPlugin() {
  return {
    id: 'canopy-brand-session-scope-mirror',
    hooks: {
      after: [
        {
          matcher: (context) =>
            // Shortcut only: the gateway instance writes every cookie with a
            // Domain, which the handler skips anyway.
            !context.context.options.advanced?.crossSubDomainCookies?.enabled &&
            movedSessionCandidateDomain(context.headers) !== undefined,
          handler: createAuthMiddleware(async (ctx) => {
            const responseHeaders = ctx.context.responseHeaders;
            if (!responseHeaders) return;
            const { sessionToken, sessionData, dontRememberToken } =
              ctx.context.authCookies;
            const mirrored = movedSessionMirrorSetCookies(
              ctx.headers,
              responseHeaders.getSetCookie(),
              {
                sessionToken: sessionToken.name,
                sessionData: sessionData.name,
                dontRememberToken: dontRememberToken.name,
              },
            );
            for (const value of mirrored) {
              responseHeaders.append('set-cookie', value);
            }
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

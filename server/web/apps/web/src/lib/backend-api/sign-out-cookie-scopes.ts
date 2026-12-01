import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { TWO_FACTOR_VERIFIED_COOKIE } from '@/lib/account-api-contracts';
import {
  backendApiGatewayHosts,
  configuredBackendApiCookieDomain,
} from './config';
import { BACKEND_API_AUTH_SCOPE_COOKIE } from './session-scope';

/**
 * While gateway hosts are configured, sign-out in either Better Auth instance
 * also expires the other scope's session cookies. The brand-host instance
 * writes host-only cookies and the gateway instance writes parent-domain ones
 * under the same names, and Better Auth only expires the scope its own
 * instance writes.
 *
 * Browsers apply a host-only expiry only to the host that served it, so this
 * fully clears both scopes when sign-out runs on the brand host (its
 * parent-domain expiry reaches the gateway cookie). A gateway-host sign-out
 * cannot reach the brand host's host-only cookie; the browser client also
 * signs out on the brand host for that case.
 *
 * The 2FA proof can live in either scope too (see `two-factor-session.ts`),
 * so it is expired in both. A sign-out served from the gateway host cannot
 * reach a brand host's host-only proof, the same limit as sessions; the
 * client's brand-host sign-out covers it. That matters for "trust this
 * device" proofs, which are not bound to a session and would otherwise stay
 * valid for later sessions until they expire.
 *
 * The proxy's scope marker goes too: a later brand-host sign-in writes a
 * host-only session, which the proxy must move again rather than trust.
 */
export function signOutCookieScopesPlugin() {
  return {
    id: 'canopy-sign-out-cookie-scopes',
    hooks: {
      after: [
        {
          matcher: (context) => context.path === '/sign-out',
          handler: createAuthMiddleware(async (ctx) => {
            const parentDomain = configuredBackendApiCookieDomain();
            if (!parentDomain || backendApiGatewayHosts().length === 0) return;
            const { sessionToken, sessionData, dontRememberToken } =
              ctx.context.authCookies;
            for (const cookie of [
              sessionToken,
              sessionData,
              dontRememberToken,
              ...[
                TWO_FACTOR_VERIFIED_COOKIE,
                BACKEND_API_AUTH_SCOPE_COOKIE,
              ].map((name) => ({ name, attributes: sessionToken.attributes })),
            ]) {
              for (const domain of [undefined, parentDomain]) {
                ctx.setCookie(cookie.name, '', {
                  ...cookie.attributes,
                  domain,
                  maxAge: 0,
                });
              }
            }
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

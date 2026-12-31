import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { TWO_FACTOR_VERIFIED_COOKIE } from '@/lib/account-api-contracts';
import {
  backendApiGatewayHosts,
  configuredBackendApiCookieDomain,
} from './config';
import { BACKEND_API_AUTH_SCOPE_COOKIE } from './session-scope';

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

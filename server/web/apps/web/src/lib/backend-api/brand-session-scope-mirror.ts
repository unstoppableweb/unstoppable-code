import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import {
  movedSessionCandidateDomain,
  movedSessionMirrorSetCookies,
} from './session-scope';

export function brandSessionScopeMirrorPlugin() {
  return {
    id: 'canopy-brand-session-scope-mirror',
    hooks: {
      after: [
        {
          matcher: (context) =>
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

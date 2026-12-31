import { createAuthMiddleware } from 'better-auth/api';
import type { WebSignInProviderConfig } from './config';
import {
  createGenericOAuthPlugin,
  type WebOAuthProvider,
} from './generic-oauth-plugin';

export function createOidcClientPlugin(
  provider: WebSignInProviderConfig,
): ReturnType<typeof createGenericOAuthPlugin> {
  const { issuer, ...config } = provider;
  return createGenericOAuthPlugin(
    [config],
    (registered: WebOAuthProvider): WebOAuthProvider => ({
      ...registered,
      issuer,
      requiresIdTokenNonce: true,
      createAuthorizationURL: ({
        state,
        codeVerifier,
        redirectURI,
        idTokenNonce,
      }) =>
        registered.createAuthorizationURL({
          state,
          codeVerifier,
          redirectURI,
          idTokenNonce,
        }),
    }),
    issuer
      ? [
          {
            matcher: (context) =>
              context.path === '/callback/:id' &&
              context.params?.id === provider.providerId,
            handler: createAuthMiddleware(async (context) => {
              const iss: unknown = context.query?.iss ?? context.body?.iss;
              if (typeof iss === 'string' && iss !== '') return;
              return {
                context: {
                  query: {
                    state: context.query?.state,
                    error: 'issuer_missing',
                  },
                },
              };
            }),
          },
        ]
      : [],
  );
}

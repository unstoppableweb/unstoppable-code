import { createAuthMiddleware } from 'better-auth/api';
import type { WebSignInProviderConfig } from './config';
import {
  createGenericOAuthPlugin,
  type WebOAuthProvider,
} from './generic-oauth-plugin';

/**
 * The single standard-OIDC provider, with Canopy's stricter request policy:
 * Better Auth binds a fresh nonce in state, the authorization request always
 * asks for exactly the configured OIDC scopes, and every callback must carry
 * the pinned RFC 9207 issuer.
 */
export function createOidcClientPlugin(
  provider: WebSignInProviderConfig,
): ReturnType<typeof createGenericOAuthPlugin> {
  const { issuer, ...config } = provider;
  return createGenericOAuthPlugin(
    [config],
    (registered: WebOAuthProvider): WebOAuthProvider => ({
      ...registered,
      issuer,
      // Core mints the nonce into state (after caller additionalData, so a
      // caller cannot choose it) and rejects a callback whose state lacks one.
      // `createOidcTokenExchange` verifies the ID token's nonce against it.
      requiresIdTokenNonce: true,
      createAuthorizationURL: ({
        state,
        codeVerifier,
        redirectURI,
        idTokenNonce,
      }) =>
        // Caller-supplied scopes, login hints and extra parameters are dropped.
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
              // Core then parses state and redirects to its error callback.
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

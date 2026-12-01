import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint } from 'better-auth/api';
import { genericOAuth, type GenericOAuthConfig } from 'better-auth/plugins';
import * as z from 'zod';

type GenericOAuthPlugin = ReturnType<typeof genericOAuth>;
type GenericOAuthInit = Awaited<ReturnType<GenericOAuthPlugin['init']>>;
export type WebOAuthProvider =
  GenericOAuthInit['context']['socialProviders'][number];

/**
 * Redirect URI registered with every generic-OAuth client before Better Auth
 * 1.7 moved provider callbacks to `/callback/:id`. Keeping it means no IdP
 * client registration changes during the upgrade.
 */
export function legacyGenericOAuthCallbackPath(providerId: string): string {
  return `/oauth2/callback/${providerId}`;
}

/**
 * Register generic OAuth providers as Better Auth 1.7 social providers while
 * preserving the pre-1.7 redirect URI. The legacy path forwards same-origin to
 * the core callback, which owns state, PKCE, nonce and account linking.
 */
export function createGenericOAuthPlugin(
  configs: GenericOAuthConfig[],
  customize: (provider: WebOAuthProvider) => WebOAuthProvider = (p) => p,
  hooks: NonNullable<BetterAuthPlugin['hooks']>['before'] = [],
) {
  const base = genericOAuth({ config: configs });
  const providerIds = new Set(configs.map((config) => config.providerId));
  return {
    ...base,
    init: async (ctx: Parameters<GenericOAuthPlugin['init']>[0]) => {
      const result = await base.init(ctx);
      return {
        ...result,
        context: {
          ...result.context,
          socialProviders: result.context.socialProviders.map((provider) =>
            providerIds.has(provider.id)
              ? customize({
                  ...provider,
                  callbackPath: legacyGenericOAuthCallbackPath(provider.id),
                })
              : provider,
          ),
        },
      };
    },
    hooks: { before: [...base.hooks.before, ...(hooks ?? [])] },
    endpoints: {
      legacyGenericOAuthCallback: createAuthEndpoint(
        '/oauth2/callback/:id',
        {
          method: 'GET',
          query: z.record(z.string(), z.string()).optional(),
          metadata: { scope: 'server' },
        },
        async (ctx) => {
          const providerId = ctx.params.id;
          if (!providerIds.has(providerId)) {
            throw APIError.fromStatus('NOT_FOUND');
          }
          const query = new URLSearchParams(ctx.query ?? {}).toString();
          throw ctx.redirect(
            `${ctx.context.baseURL}/callback/${encodeURIComponent(providerId)}${
              query ? `?${query}` : ''
            }`,
          );
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}

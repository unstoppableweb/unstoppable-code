import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { signup } from '@/hosted/registry';

/**
 * Adds the deployment's signup context to a social sign-in's OAuth state
 * (CAN-7961: `signup.captureOAuthStartContext`). Additional data is persisted
 * by the existing database OAuth-state strategy.
 */
export const signupAttributionPlugin = {
  id: 'canopy-signup-attribution',
  hooks: {
    before: [
      {
        matcher: (context) => context.path === '/sign-in/social',
        handler: createAuthMiddleware(async (context) => {
          return {
            context: {
              body: {
                ...context.body,
                additionalData: await signup.captureOAuthStartContext(
                  context.body?.additionalData,
                  context.headers,
                ),
              },
            },
          };
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;

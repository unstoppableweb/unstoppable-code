import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { safeErrorMeta } from '@canopy/backend-logging';
import { recordDesktopOAuthRequestDiagnostic } from '@/lib/desktop-oauth-diagnostics';
import { prisma } from '@/lib/prisma';
import { hashFlowSecret } from './flow-secrets';

export async function bindDesktopFlowSession(
  providerState: string,
  sessionId: string,
): Promise<void> {
  try {
    await prisma.desktopAuthFlow.updateMany({
      where: {
        providerStateHash: hashFlowSecret(providerState),
        sessionId: null,
        completedAt: null,
        cancelledAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { sessionId },
    });
  } catch (error) {
    recordDesktopOAuthRequestDiagnostic(
      'warn',
      'desktop_auth_flow.callback_binding_failed',
      safeErrorMeta(error),
    );
  }
}

export const desktopSignInCallbackBindingPlugin = {
  id: 'canopy-desktop-sign-in-callback-binding',
  hooks: {
    after: [
      {
        matcher: (context) =>
          typeof context.path === 'string' &&
          (context.path.startsWith('/callback/') ||
            context.path.startsWith('/oauth2/callback/')),
        handler: createAuthMiddleware(async (context) => {
          const session = context.context.newSession;
          if (!session) return;
          const query: unknown = context.query;
          const body: unknown = context.body;
          const state =
            (typeof query === 'object' &&
            query !== null &&
            'state' in query &&
            typeof query.state === 'string'
              ? query.state
              : null) ??
            (typeof body === 'object' &&
            body !== null &&
            'state' in body &&
            typeof body.state === 'string'
              ? body.state
              : null);
          if (!state) return;
          await bindDesktopFlowSession(state, String(session.session.id));
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;

import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { safeErrorMeta } from '@canopy/backend-logging';
import { recordDesktopOAuthRequestDiagnostic } from '@/lib/desktop-oauth-diagnostics';
import { prisma } from '@/lib/prisma';
import { hashFlowSecret } from './flow-secrets';

/**
 * Records the session a provider callback created on the unfinished flow that
 * started that provider round trip, if any. Never throws: a failed write
 * leaves the flow unbound, and completion then refuses it.
 */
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
    // Fails closed: completion refuses a flow with no bound session. Logged
    // so an infrastructure failure is told apart from a person's mistake.
    recordDesktopOAuthRequestDiagnostic(
      'warn',
      'desktop_auth_flow.callback_binding_failed',
      safeErrorMeta(error),
    );
  }
}

/**
 * Binds an in-app desktop sign-in to the exact session its provider callback
 * creates (CAN-10018). The flow's start stores the hash of the OAuth `state`
 * Better Auth put in the provider URL; when Better Auth's own callback for
 * that state succeeds, this records the session it created on the flow, and
 * completion accepts only that session. A session that appears in the same
 * browser any other way (another tab's sign-in, a one-time auth link) never
 * matches, so it can't be swapped into the desktop's sign-in.
 *
 * Best effort by design: if this write fails, completion finds no bound
 * session and refuses, so a failure here fails closed.
 */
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

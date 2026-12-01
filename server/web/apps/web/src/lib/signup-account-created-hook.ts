import { ensurePersonalOrganization } from '@/lib/teams/personal-organization';
import { headers } from 'next/headers';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { signup } from '@/hosted/registry';
import {
  isSharedBackendApiHostHeaders,
  resolveBrandForCurrentHeaders,
  resolveBrandFromOAuthCallbackURL,
} from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import { safeErrorMeta } from '@canopy/backend-logging';
import { prisma } from '@/lib/prisma';

const log = loggerFor('signup-account-created-hook');

/**
 * The sign-up's brand. A brand host names it through the raw Host. The shared
 * backend API host serves every brand, so there (`isSharedBackendApiHostHeaders`)
 * the brand comes from the page that started the sign-up: an OAuth callback is
 * a top-level navigation from the provider with no usable Origin, so it uses
 * the stored state's `callbackURL`; every other sign-up resolves like any
 * shared-host request (`resolveBrandForCurrentHeaders`), from the brand page's
 * exact Origin, then its Referer.
 *
 * Shared-host sign-ups that name no brand page are skipped, as every gateway
 * sign-up was before brand resolution covered it: the native iOS Apple
 * sign-in (`signInWithAppleNative` in `lib/mobile/oauth-service.ts`) sends no
 * Origin or Referer, and the legacy delegated mobile OAuth flow's
 * `callbackURL` is the API host's own `/mobile/oauth-complete`.
 */
function resolveSignupBrand(
  requestHeaders: Headers,
  oauthState: unknown,
  sharedHost: boolean,
): WebBrandRuntime | null {
  if (!sharedHost || oauthState === undefined) {
    return resolveBrandForCurrentHeaders(requestHeaders);
  }
  return resolveBrandFromOAuthCallbackURL(
    typeof oauthState === 'object' && oauthState !== null
      ? Reflect.get(oauthState, 'callbackURL')
      : undefined,
  );
}

/**
 * Authoritative `databaseHooks.account.create.after` handler.
 *
 * The first Account row is a signup; every later Account is provider linking.
 * All side effects are best effort because this hook runs inside the
 * authentication critical path; the deployment's own (attribution, the signup
 * feed, the conversion marker) run through `signup.onAccountCreated`.
 */
export async function handleSignupAccountCreated(
  account: {
    userId: unknown;
    providerId?: unknown;
  },
  oauthState?: unknown,
): Promise<void> {
  try {
    const userId = Number(account.userId);
    if (!Number.isInteger(userId)) return;

    const requestHeaders = await headers();
    const sharedHost = isSharedBackendApiHostHeaders(requestHeaders);
    const brand = resolveSignupBrand(requestHeaders, oauthState, sharedHost);
    if (!brand) return;

    const accountCount = await prisma.account.count({ where: { userId } });
    if (accountCount !== 1) return;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        externalId: true,
        name: true,
        email: true,
        emailVerified: true,
        isAnonymous: true,
        isServiceAccount: true,
        invitedByUser: { select: { email: true } },
      },
    });
    if (!user || user.isServiceAccount) return;
    if (account.providerId === 'credential' && !user.emailVerified) return;

    try {
      await ensurePersonalOrganization(user);
    } catch (error) {
      log.warn('Signup personal organization provisioning failed', {
        userId,
        ...safeErrorMeta(error),
      });
    }

    const providerId =
      typeof account.providerId === 'string' ? account.providerId : 'unknown';
    // The deployment's signup effects (attribution, feed, conversion marker),
    // CAN-7961. Best effort and never rejects; awaits its own persistence.
    await signup.onAccountCreated({
      brand,
      providerId,
      user: {
        id: user.id,
        externalId: user.externalId,
        name: user.name,
        email: user.email,
        isAnonymous: user.isAnonymous,
        invitedByEmail: user.invitedByUser?.email,
      },
      oauthState,
      requestHeaders,
      sharedHost,
    });
  } catch (error) {
    log.warn(
      'Signup account-created hook prerequisites failed',
      safeErrorMeta(error),
    );
  }
}

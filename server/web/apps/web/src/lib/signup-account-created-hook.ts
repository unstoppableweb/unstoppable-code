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

import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import type { BrowserFeatureFlagUser } from './feature-flags/context';
import {
  isCanopyBillingEnabledForApiUser,
  isCanopyBillingEnabledForBrowserUser,
} from './feature-flags/billing';
import { loggerFor } from './logger';

async function accountExists(externalId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { externalId },
    select: { id: true },
  });
  return user !== null;
}

export async function isRemoteControlEntitledForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  let billingEnabled: boolean;
  try {
    billingEnabled = await isCanopyBillingEnabledForApiUser(user);
  } catch (error) {
    loggerFor('feature-flags').warn(
      'Remote control billing availability check failed',
      { error },
    );
    billingEnabled = true;
  }
  if (!billingEnabled) {
    return true;
  }
  try {
    return await accountExists(user.externalId);
  } catch (error) {
    loggerFor('feature-flags').warn(
      'Remote control API entitlement resolution failed',
      { error },
    );
    return false;
  }
}

async function resolveBrowserUserExternalId(
  user: BrowserFeatureFlagUser,
): Promise<string | null> {
  if (user.externalId) {
    return user.externalId;
  }
  const dbUser = await prisma.user.findUnique({
    where: { email: user.email },
    select: { externalId: true },
  });
  return dbUser?.externalId ?? null;
}

export async function isRemoteControlEntitledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  try {
    if (!(await isCanopyBillingEnabledForBrowserUser(user))) return true;
    const externalId = await resolveBrowserUserExternalId(user);
    if (!externalId) {
      return false;
    }
    return await accountExists(externalId);
  } catch (error) {
    loggerFor('feature-flags').warn(
      'Remote control browser entitlement resolution failed',
      { error },
    );
    return false;
  }
}

export type RemoteControlEntitlementDecision =
  | 'allowed'
  | 'denied'
  | 'unavailable';

export async function checkRemoteControlAdmissionEntitlement(
  user: BrowserFeatureFlagUser,
): Promise<RemoteControlEntitlementDecision> {
  try {
    const { variationWithSource } = await import('./feature-flags/server');
    const { buildBrowserUserFeatureFlagContext } =
      await import('./feature-flags/context');
    const { CLIENT_FEATURE_FLAGS } =
      await import('@canopy/protocol/feature-flags');
    const billing = await variationWithSource(
      CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
    if (billing.source === 'unavailable' || billing.source === 'cached')
      return 'unavailable';
    if (!billing.value) return 'allowed';
    const externalId = await resolveBrowserUserExternalId(user);
    if (!externalId) return 'denied';
    return (await accountExists(externalId)) ? 'allowed' : 'denied';
  } catch {
    return 'unavailable';
  }
}

import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import type { BrowserFeatureFlagUser } from './feature-flags/context';
import {
  isCanopyBillingEnabledForApiUser,
  isCanopyBillingEnabledForBrowserUser,
} from './feature-flags/billing';
import { loggerFor } from './logger';

/**
 * Whether the account an externalId names exists. With no subscription tiers,
 * every existing account holds `remote_control`, so this identity check is all
 * that remains of the entitlement read. A lookup failure rejects, and every
 * caller below fails closed on it.
 */
async function accountExists(externalId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { externalId },
    select: { id: true },
  });
  return user !== null;
}

/**
 * Whether a csk-authed API user is entitled to Remote Control.
 *
 * FAIL OPEN when billing is disabled. When billing is on, every existing
 * account is entitled; a failed lookup fails closed.
 */
export async function isRemoteControlEntitledForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  let billingEnabled: boolean;
  try {
    billingEnabled = await isCanopyBillingEnabledForApiUser(user);
  } catch (error) {
    // Defensive: isCanopyBillingEnabledForApiUser handles LaunchDarkly
    // failures internally, so this only fires on an unexpected rejection —
    // route it to the entitlement path below (which fails closed) instead of
    // letting it escape as a desktop-facing 500 or fail-open on a paid gate.
    loggerFor('feature-flags').warn(
      'Remote control billing availability check failed',
      { error },
    );
    billingEnabled = true;
  }
  if (!billingEnabled) {
    return true; // FAIL OPEN
  }
  try {
    return await accountExists(user.externalId);
  } catch (error) {
    // Mirror isRemoteControlEntitledForBrowserUser: a transient entitlement
    // failure degrades to a clean deny instead of a desktop-facing 500
    // (CAN-2356).
    loggerFor('feature-flags').warn(
      'Remote control API entitlement resolution failed',
      { error },
    );
    return false; // FAIL CLOSED
  }
}

/**
 * Resolve a browser user's `externalId`, falling back to a DB lookup by email
 * when the caller did not preload it. The `/portal` page passes the raw
 * better-auth `session.user`, which never carries `externalId` (only the
 * configured additional fields), so without this fallback the entitlement gate
 * below would fail closed for EVERY signed-in web user once billing is on.
 * Mirrors the email-lookup fallback {@link buildBrowserUserFeatureFlagContext}
 * already uses for LaunchDarkly targeting.
 */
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

/**
 * Browser (Portal web surface) counterpart of
 * {@link isRemoteControlEntitledForApiUser}. Same fail-open-when-billing-off
 * contract. When billing is on, a missing `externalId` is resolved from the DB
 * by email ({@link resolveBrowserUserExternalId}); the entitlement FAILS CLOSED
 * (blocked) whenever no `externalId` can be resolved — no matching user for the
 * email or, defensively, a user row without one — and, mirroring the sibling
 * browser flag helpers, when resolution throws unexpectedly (a transient DB
 * error degrades to a clean deny instead of a render-path 500).
 */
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
    return false; // FAIL CLOSED
  }
}

/** Direct admissions distinguish an unavailable entitlement service from a plan denial. */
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

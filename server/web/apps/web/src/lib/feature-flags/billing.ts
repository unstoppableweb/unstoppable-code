import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  buildApiUserFeatureFlagContext,
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation } from './server';

const CANOPY_BILLING_FLAG = CLIENT_FEATURE_FLAGS.canopyBillingEnabled;

function warnFeatureFlagBillingContext(error: unknown): void {
  loggerFor('feature-flags').warn('Billing feature-flag context failed', {
    error,
  });
}

function warnApiFeatureFlagBillingContext(error: unknown): void {
  loggerFor('feature-flags').warn('API billing context failed', { error });
}

/**
 * Resolve the `canopy-billing-enabled` flag for a browser (web) user. Billing
 * surfaces resolve this server-side. The LaunchDarkly-disabled default is `true`
 * (local dev with no LaunchDarkly config exercises billing), but this catch is
 * a deployed-environment error path (e.g. context load / DB failure), so it
 * falls back to the configured-but-unavailable value (`false`) and keeps
 * billing surfaces hidden when something breaks.
 */
export async function isCanopyBillingEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  try {
    return await variation(
      CANOPY_BILLING_FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    warnFeatureFlagBillingContext(error);
    return CANOPY_BILLING_FLAG.launchDarklyEnabledUnavailableValue;
  }
}

/**
 * Resolve the `canopy-billing-enabled` flag for a csk-authed API user. Mirrors
 * {@link isCanopyBillingEnabledForBrowserUser}'s deployed fail-closed contract:
 * this catch is a deployed-environment error path, so any resolution failure
 * falls back to the configured-but-unavailable value (`false`). Callers (e.g.
 * `GET /api/v1/entitlements`) rely on this so a LaunchDarkly outage degrades to
 * the flag-off path instead of surfacing a 500.
 */
export async function isCanopyBillingEnabledForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  try {
    return await variation(
      CANOPY_BILLING_FLAG.key,
      buildApiUserFeatureFlagContext(user),
    );
  } catch (error) {
    warnApiFeatureFlagBillingContext(error);
    return CANOPY_BILLING_FLAG.launchDarklyEnabledUnavailableValue;
  }
}

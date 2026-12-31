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

import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { loggerFor } from '../logger';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { isLaunchDarklyConfigured, variation } from './server';

const LEDGER_FLAG = CLIENT_FEATURE_FLAGS.canopyLedgerEnabled;

export async function isLedgerEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  if (
    process.env.NODE_ENV === 'development' &&
    process.env.CANOPY_PORTAL_E2E === '1' &&
    !isLaunchDarklyConfigured() &&
    process.env.CANOPY_PORTAL_E2E_LEDGER === '0'
  ) {
    return false;
  }
  try {
    return await variation(
      LEDGER_FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Ledger flag failed', { error });
    return LEDGER_FLAG.launchDarklyEnabledUnavailableValue;
  }
}

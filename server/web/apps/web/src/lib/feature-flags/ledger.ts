import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { loggerFor } from '../logger';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { isLaunchDarklyConfigured, variation } from './server';

const LEDGER_FLAG = CLIENT_FEATURE_FLAGS.canopyLedgerEnabled;

/**
 * The web Feed's gate (LD09, CAN-4545): the Feed page, its sidebar row and the
 * browser-session mirror reads under `/api/account/ledger/*`. It reads the
 * shared `canopy-ledger-enabled` flag for the signed-in reader: on when the
 * flag service is not configured, off while it is configured but
 * unavailable, and off when an evaluation fails. The ingest kill switch
 * (`canopy-ledger-ingest-enabled`) is a separate flag that stops only writes;
 * it never affects reads.
 */
export async function isLedgerEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  // Local browser harness only, and only without a flag service: the flag is
  // on there by default, so a spec covering the off path asks for it.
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

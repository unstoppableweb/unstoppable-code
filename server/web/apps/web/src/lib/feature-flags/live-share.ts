import 'server-only';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopyLiveShare;

export async function isLiveShareEnabledForOwner(
  owner: BrowserFeatureFlagUser,
): Promise<boolean> {
  try {
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(owner),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Live share flag context failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}

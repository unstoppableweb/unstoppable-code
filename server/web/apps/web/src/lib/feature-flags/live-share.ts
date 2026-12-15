import 'server-only';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopyLiveShare;

/**
 * Live share for a share's owner (`canopy-live-share`, CAN-10118 D27): gates
 * the owner's `core.liveShare.*` operations and the live-share relay token
 * mint for their shares. Always evaluated for the owner, never the viewer. A
 * context that cannot be built falls back as the flag's own unavailable
 * value does (off).
 */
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

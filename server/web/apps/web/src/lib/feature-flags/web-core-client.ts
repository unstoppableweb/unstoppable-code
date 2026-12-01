import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { BrowserFeatureFlagUser } from './context';
import { loggerFor } from '../logger';
import { isRealtimeStreamEnabled } from '../realtime/route-support';

const FLAG_KEY = CLIENT_FEATURE_FLAGS.canopyWebCoreClient.key;

/**
 * Whether `/chat` and the Workflows page connect this signed-in user's
 * browser to the web core (CAN-6091). Off while the realtime streams are off
 * (`CANOPY_REALTIME_STREAM_ENABLED`); otherwise only a boolean `true` opens
 * it, and a context or provider that fails to load answers as LaunchDarkly
 * being unavailable.
 */
export async function isWebCoreClientEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  // The connection's replies arrive only on the realtime push stream.
  if (!isRealtimeStreamEnabled()) return false;
  try {
    // Loaded here, so a context or client that cannot load lands in the catch.
    const [{ buildBrowserUserFeatureFlagContext }, { variation }] =
      await Promise.all([import('./context'), import('./server')]);
    const context = await buildBrowserUserFeatureFlagContext(user);
    return (await variation(FLAG_KEY, context)) === true;
  } catch (error) {
    loggerFor('feature-flags').warn('Web core client flag failed', { error });
    return CLIENT_FEATURE_FLAGS.canopyWebCoreClient
      .launchDarklyEnabledUnavailableValue;
  }
}

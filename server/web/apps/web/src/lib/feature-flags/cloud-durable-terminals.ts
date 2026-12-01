import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { BrowserFeatureFlagUser } from './context';
import { loggerFor } from '../logger';

const FLAG_KEY = CLIENT_FEATURE_FLAGS.canopyCloudDurableTerminals.key;

/**
 * Rollout gate for cloud terminals on Core's durable sandbox terminals
 * (CAN-4160): the web core advertises `worker.terminal.*` only while it is
 * on. Only a boolean `true` opens it; an unconfigured or failing provider is
 * off.
 */
export async function isCloudDurableTerminalsEnabledFor(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  try {
    // Loaded here, so a context or client that cannot load fails closed too.
    const [{ buildBrowserUserFeatureFlagContext }, { variation }] =
      await Promise.all([import('./context'), import('./server')]);
    const context = await buildBrowserUserFeatureFlagContext(user);
    return (await variation(FLAG_KEY, context)) === true;
  } catch (error) {
    loggerFor('feature-flags').warn('Cloud durable terminals flag failed', {
      error,
    });
    return false;
  }
}

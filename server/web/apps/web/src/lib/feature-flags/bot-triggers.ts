import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers;

/**
 * Bot triggers for one account (`canopy-desktop-bot-triggers`, CAN-9823), the
 * one release switch the desktop's Triggers tab also reads. The web reads it
 * for the Linear app's install and link flows. Anonymous users never get it;
 * a context that cannot be built falls back to the flag's unavailable value
 * (`false`).
 */
export async function isBotTriggersEnabledFor(
  user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
): Promise<boolean> {
  if (user.isAnonymous) return false;
  try {
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Bot triggers flag context failed', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}

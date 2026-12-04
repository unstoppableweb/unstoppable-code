import 'server-only';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls;

/**
 * Phone voice calls for a signed-in person (`canopy-shared-phone-voice-calls`,
 * CAN-8781): whether the web core issues them TURN credentials
 * (`core.voice.turnCredentials.issue`). A context that cannot be built falls
 * back as the flag's own unavailable value does (off).
 */
export async function isPhoneVoiceCallsEnabledFor(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  try {
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Phone voice calls flag context failed', {
      error,
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}

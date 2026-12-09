import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { getFeatureFlagService } from '../feature-flags';

/**
 * Whether this computer serves voice calls to paired phones (CAN-8781) and
 * to web Remote Control's voice mode (CAN-8620), which share one call
 * protocol and this flag: the `canopy-shared-phone-voice-calls` flag, and not
 * on Linux, where voice mode's speech engine can't read the recognition model
 * yet (CAN-8627). Read on every call.
 */
export function phoneVoiceCallsEnabled(): boolean {
  return (
    hostPlatformOperatingSystem() !== 'linux' &&
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.key,
    )
  );
}

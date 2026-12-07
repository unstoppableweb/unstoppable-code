import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { getFeatureFlagService } from '../feature-flags';

/**
 * Whether desktop voice features are on (CAN-8466): read aloud, voice mode
 * in every chat composer, the Voice settings tab and the speech model
 * downloads they use. The
 * `canopy-voice-features` flag decides, read on every call so a value
 * LaunchDarkly sends later takes effect without a restart.
 */
export function voiceFeaturesEnabled(): boolean {
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopyVoiceFeatures.key,
  );
}

/**
 * Whether this computer serves voice calls to paired phones (CAN-8781) and
 * to web Remote Control's voice mode (CAN-8620), which share one call
 * protocol and these flags: the
 * `canopy-shared-phone-voice-calls` flag and the voice flag, and not on Linux,
 * where voice mode's speech engine can't read the recognition model yet
 * (CAN-8627). Read on every call, as the voice flag is.
 */
export function phoneVoiceCallsEnabled(): boolean {
  return (
    hostPlatformOperatingSystem() !== 'linux' &&
    voiceFeaturesEnabled() &&
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.key,
    )
  );
}

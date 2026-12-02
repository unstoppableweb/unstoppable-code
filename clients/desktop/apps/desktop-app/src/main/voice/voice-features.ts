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

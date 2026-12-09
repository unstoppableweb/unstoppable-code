import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { getFeatureFlagService } from '../feature-flags';

/**
 * Whether this computer serves calls to paired phones (CAN-8781) and web
 * Remote Control (CAN-8620). The phone-call flag is read on every call,
 * including Linux, which now shares the worker-readable model (CAN-8627).
 */
export function phoneVoiceCallsEnabled(): boolean {
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.key,
  );
}

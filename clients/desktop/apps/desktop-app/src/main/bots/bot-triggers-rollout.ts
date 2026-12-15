import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { getFeatureFlagService } from '../feature-flags';

/**
 * The one release switch for Bot triggers (CAN-9823), off by default. Main
 * refuses a triggers save while it is off (CAN-10216); the renderer reads
 * the same key for the Triggers tab. Read live, so a change applies to the
 * next save.
 */
export function isBotTriggersEnabled(): boolean {
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key,
  );
}

import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { getFeatureFlagService } from '../feature-flags';

/**
 * The kill switch for Bot work: the work record, check-ins and the
 * suggestion limit. On in every default state. Main gives Bots the work
 * tools only while it is on; the renderer and core-daemon read the same key.
 * Read live, so a change applies to the next turn.
 */
export function isBotWorkEnabled(): boolean {
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key,
  );
}

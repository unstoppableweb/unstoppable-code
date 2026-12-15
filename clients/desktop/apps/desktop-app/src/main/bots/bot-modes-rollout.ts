import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { getFeatureFlagService } from '../feature-flags';

/**
 * The one rollout switch for Bot modes (CAN-10150), off by default. Every
 * Bot modes slice in main (instructions CAN-10153, enforcement) reads it here;
 * the renderer reads the same flag key. Read live, so a change applies to
 * the next turn.
 */
export function isBotModesEnabled(): boolean {
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key,
  );
}

/**
 * Bot modes shell enforcement (CAN-10155): a Bot's shell and native tool
 * calls, scheduled commands and non-Claude turns follow its mode only while
 * both this switch and {@link isBotModesEnabled} are on. A separate release
 * gate from the app-action enforcement, which follows the main switch alone.
 */
export function isBotModesShellEnabled(): boolean {
  return (
    isBotModesEnabled() &&
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key,
    )
  );
}

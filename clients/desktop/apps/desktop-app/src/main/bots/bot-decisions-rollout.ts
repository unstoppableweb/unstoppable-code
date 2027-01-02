import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { getFeatureFlagService } from '../feature-flags';
import { isBotsExperimentEnabled } from './gate';

export function isPhoneBotDecisionsEnabled(): boolean {
  return (
    isBotDecisionsEnabled() &&
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopPhoneDecisions.key,
    )
  );
}

export function isBotDecisionsEnabled(): boolean {
  return (
    isBotsExperimentEnabled() &&
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key,
    )
  );
}

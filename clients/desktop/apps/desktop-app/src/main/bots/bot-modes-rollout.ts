import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { getFeatureFlagService } from '../feature-flags';

export function isBotModesEnabled(): boolean {
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key,
  );
}

export function onBotModesRolloutChanged(listener: () => void): () => void {
  let enabled = isBotModesEnabled();
  return getFeatureFlagService().onSnapshotChanged(() => {
    const next = isBotModesEnabled();
    if (next === enabled) return;
    enabled = next;
    listener();
  });
}

export function isBotModesShellEnabled(): boolean {
  return (
    isBotModesEnabled() &&
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key,
    )
  );
}

import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { isAgentDaemonHostingRequired } from '@canopy/core-runtime/node/agent/hosting';
import { getFeatureFlagService } from '../feature-flags';

export function isChatFormat4PromotionEnabled(
  daemonHostsChats: () => boolean = isAgentDaemonHostingRequired,
): boolean {
  return (
    daemonHostsChats() ||
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion.key,
    )
  );
}

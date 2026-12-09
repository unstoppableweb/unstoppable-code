import {
  MESSAGING_CHANNEL_FLAG_KEYS,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import { getFeatureFlagService } from '../feature-flags';
import { hostedMessagingChannelsAvailable } from '../local-only/hosted-features';

/**
 * Whether this computer serves a messaging channel's hosted requests: the
 * channel's own flag where it has one (Slack, the webhook), otherwise whether
 * the hosted Canopy service is available here (Telegram and Discord are off
 * in a local-only build). A synchronous in-memory read, so callers check it
 * on every send.
 */
export function messagingChannelEnabled(channel: MessagingChannelId): boolean {
  const flag = MESSAGING_CHANNEL_FLAG_KEYS[channel];
  return flag === undefined
    ? hostedMessagingChannelsAvailable()
    : getFeatureFlagService().isEnabled(flag);
}

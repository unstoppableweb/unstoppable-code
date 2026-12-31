import {
  MESSAGING_CHANNEL_FLAG_KEYS,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import { getFeatureFlagService } from '../feature-flags';
import { hostedMessagingChannelsAvailable } from '../local-only/hosted-features';

export function messagingChannelEnabled(channel: MessagingChannelId): boolean {
  const flag = MESSAGING_CHANNEL_FLAG_KEYS[channel];
  return flag === undefined
    ? hostedMessagingChannelsAvailable()
    : getFeatureFlagService().isEnabled(flag);
}

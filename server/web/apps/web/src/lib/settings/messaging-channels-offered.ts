import 'server-only';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';

export function messagingChannelsOffered(offered: {
  readonly slack: boolean;
  readonly telegram?: boolean;
  readonly webhook?: boolean;
  readonly discord?: boolean;
}): MessagingChannelId[] {
  const channels: MessagingChannelId[] = [];
  if (offered.slack) channels.push('slack');
  if (offered.telegram === true) channels.push('telegram');
  if (offered.webhook === true) channels.push('webhook');
  if (offered.discord === true) channels.push('discord');
  return channels;
}

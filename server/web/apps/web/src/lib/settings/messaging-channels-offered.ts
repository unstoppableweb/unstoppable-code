import 'server-only';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';

/**
 * The messaging channels Settings → Connections offers a person (CAN-9004),
 * from whether each one is offered. A channel ticket adds its own check
 * here (its flag for the person, and this deployment's bot configuration):
 * a channel without one is never listed, so its row stays hidden.
 */
export function messagingChannelsOffered(offered: {
  readonly slack: boolean;
  /** CAN-9005: the Telegram flag for the person and the bot's configuration. */
  readonly telegram?: boolean;
  /** CAN-9006: the webhook flag for the person. */
  readonly webhook?: boolean;
  /** CAN-9007: the Discord flag for the person and this deployment's bot. */
  readonly discord?: boolean;
}): MessagingChannelId[] {
  const channels: MessagingChannelId[] = [];
  if (offered.slack) channels.push('slack');
  if (offered.telegram === true) channels.push('telegram');
  if (offered.webhook === true) channels.push('webhook');
  if (offered.discord === true) channels.push('discord');
  return channels;
}

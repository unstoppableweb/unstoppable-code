import type { JSX } from 'react';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';
import {
  DiscordSocialIcon,
  HookIcon,
  SlackColorIcon,
  TelegramIcon,
} from '@canopy/ui-shared/icons/AppIcons';

/**
 * A messaging channel's mark at the 16px mark size, for its rows in
 * Settings → Connections and its conversations entry in the Orchestrator
 * sidebar (CAN-9004). Slack keeps its own colors, as on its Connect row;
 * the others follow the text color.
 */
export function MessagingChannelMark({
  channel,
  className = 'shrink-0',
}: {
  readonly channel: MessagingChannelId;
  readonly className?: string;
}): JSX.Element {
  switch (channel) {
    case 'slack':
      return <SlackColorIcon size="md" className={className} aria-hidden />;
    case 'telegram':
      return <TelegramIcon size="md" className={className} aria-hidden />;
    case 'discord':
      return <DiscordSocialIcon size="md" className={className} aria-hidden />;
    case 'webhook':
      return <HookIcon size="md" className={className} aria-hidden />;
  }
}

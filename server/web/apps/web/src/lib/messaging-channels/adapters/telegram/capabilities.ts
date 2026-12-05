// ---------------------------------------------------------------------------
// What Telegram can do as a messaging channel (CAN-9005). The core and the
// desktop read capabilities, never the channel id.
// ---------------------------------------------------------------------------

import type {
  ChannelCapabilities,
  ChannelLinkFlow,
} from '@/lib/messaging-channels/core/contract';

/** Telegram's own limit on one message's text, in UTF-16 code units. */
export const TELEGRAM_MESSAGE_MAX = 4_096;

/** Telegram's declared capabilities. */
export const TELEGRAM_CHANNEL_CAPABILITIES: ChannelCapabilities = {
  // A private chat's or a forum's topics; one tab per topic.
  threads: 'topics',
  // Mentions and replies to the bot in groups; no follow-up window in v1.
  groups: true,
  // Bots can't read a chat's history.
  historyRead: false,
  editMessages: true,
  maxMessageChars: TELEGRAM_MESSAGE_MAX,
  // `sendChatAction` typing, with the 👀 reaction as the persistent mark.
  workingIndicator: 'typing',
};

/** People link Telegram with a `t.me` deep link carrying a one-time token. */
export const TELEGRAM_CHANNEL_LINK_FLOW: ChannelLinkFlow = 'deep_link';

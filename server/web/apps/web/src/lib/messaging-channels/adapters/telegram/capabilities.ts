import type {
  ChannelCapabilities,
  ChannelLinkFlow,
} from '@/lib/messaging-channels/core/contract';

export const TELEGRAM_MESSAGE_MAX = 4_096;

export const TELEGRAM_CHANNEL_CAPABILITIES: ChannelCapabilities = {
  threads: 'topics',
  groups: true,
  historyRead: false,
  editMessages: true,
  maxMessageChars: TELEGRAM_MESSAGE_MAX,
  workingIndicator: 'typing',
};

export const TELEGRAM_CHANNEL_LINK_FLOW: ChannelLinkFlow = 'deep_link';

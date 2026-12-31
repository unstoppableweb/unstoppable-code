import type {
  ChannelCapabilities,
  ChannelLinkFlow,
} from '@/lib/messaging-channels/core/contract';

export const SLACK_CHANNEL_CAPABILITIES: ChannelCapabilities = {
  threads: 'native',
  groups: true,
  historyRead: true,
  editMessages: true,
  maxMessageChars: 4_000,
  workingIndicator: 'status',
};

export const SLACK_CHANNEL_LINK_FLOW: ChannelLinkFlow = 'oidc';

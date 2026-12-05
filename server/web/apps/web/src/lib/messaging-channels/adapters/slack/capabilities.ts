// ---------------------------------------------------------------------------
// What Slack can do as a messaging channel (CAN-9003). The core and the
// desktop read capabilities, never the channel id.
// ---------------------------------------------------------------------------

import type {
  ChannelCapabilities,
  ChannelLinkFlow,
} from '@/lib/messaging-channels/core/contract';

/** Slack's declared capabilities. */
export const SLACK_CHANNEL_CAPABILITIES: ChannelCapabilities = {
  // Replies go in the message's thread.
  threads: 'native',
  // Mentions in channels, and follow-ups in a live thread.
  groups: true,
  // The bot can read the thread it was mentioned in (CAN-7749).
  historyRead: true,
  editMessages: true,
  // Slack's limit is 4,000; replies keep their body under 3,500.
  maxMessageChars: 4_000,
  // The agent-session "thinking" status, with the 👀 reaction as fallback.
  workingIndicator: 'status',
};

/** People link Slack with Sign in with Slack. */
export const SLACK_CHANNEL_LINK_FLOW: ChannelLinkFlow = 'oidc';

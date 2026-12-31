import { CLIENT_FEATURE_FLAGS } from '../feature-flags/index';

export const MESSAGING_CHANNEL_IDS = [
  'slack',
  'telegram',
  'discord',
  'webhook',
] as const;

export type MessagingChannelId = (typeof MESSAGING_CHANNEL_IDS)[number];

export function isMessagingChannelId(
  value: unknown,
): value is MessagingChannelId {
  return (
    typeof value === 'string' &&
    (MESSAGING_CHANNEL_IDS as readonly string[]).includes(value)
  );
}

export interface MessagingChannelCapabilities {
  readonly audience: 'shared' | 'sender';
  readonly threads: 'native' | 'topics' | 'none';
  readonly history: 'platform' | 'received_window' | 'none';
  readonly maxReplyChars: number;
  readonly formatting: 'markdown' | 'plain';
}

export interface MessagingChannelDefinition {
  readonly id: MessagingChannelId;
  readonly label: string;
  readonly capabilities: MessagingChannelCapabilities;
  readonly conversationsTarget: string;
  readonly conversationsTitle: string;
}

export const MESSAGING_CHANNELS: Readonly<
  Record<MessagingChannelId, MessagingChannelDefinition>
> = {
  slack: {
    id: 'slack',
    label: 'Slack',
    capabilities: {
      audience: 'shared',
      threads: 'native',
      history: 'platform',
      maxReplyChars: 3_500,
      formatting: 'markdown',
    },
    conversationsTarget: 'slack-conversations',
    conversationsTitle: 'Slack conversations',
  },
  telegram: {
    id: 'telegram',
    label: 'Telegram',
    capabilities: {
      audience: 'shared',
      threads: 'topics',
      history: 'received_window',
      maxReplyChars: 4_000,
      formatting: 'markdown',
    },
    conversationsTarget: 'telegram-conversations',
    conversationsTitle: 'Telegram conversations',
  },
  discord: {
    id: 'discord',
    label: 'Discord',
    capabilities: {
      audience: 'shared',
      threads: 'native',
      history: 'platform',
      maxReplyChars: 2_000,
      formatting: 'markdown',
    },
    conversationsTarget: 'discord-conversations',
    conversationsTitle: 'Discord conversations',
  },
  webhook: {
    id: 'webhook',
    label: 'Webhook',
    capabilities: {
      audience: 'sender',
      threads: 'none',
      history: 'none',
      maxReplyChars: 16_000,
      formatting: 'plain',
    },
    conversationsTarget: 'webhook-conversations',
    conversationsTitle: 'Webhook messages',
  },
};

type MessagingChannelFlagKey =
  | typeof CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key
  | typeof CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests.key;

export const MESSAGING_CHANNEL_FLAG_KEYS: Readonly<
  Partial<Record<MessagingChannelId, MessagingChannelFlagKey>>
> = {
  slack: CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key,
  webhook: CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests.key,
};

export function messagingChannel(
  id: MessagingChannelId,
): MessagingChannelDefinition {
  return MESSAGING_CHANNELS[id];
}

export function messagingChannelForTarget(
  target: string,
): MessagingChannelId | null {
  return (
    MESSAGING_CHANNEL_IDS.find(
      (id) => MESSAGING_CHANNELS[id].conversationsTarget === target,
    ) ?? null
  );
}

export function messagingChannelReadsHistory(id: MessagingChannelId): boolean {
  return MESSAGING_CHANNELS[id].capabilities.history === 'platform';
}

export type MessagingChannelListening = Partial<
  Record<MessagingChannelId, boolean>
>;

export interface MessagingChannelListeningPreferences {
  readonly messagingChannelRequestsEnabled?: MessagingChannelListening;
  readonly slackOrchestratorRequestsEnabled?: boolean;
}

export function normalizeMessagingChannelListening(
  value: unknown,
): MessagingChannelListening {
  if (typeof value !== 'object' || value === null) return {};
  const result: MessagingChannelListening = {};
  for (const id of MESSAGING_CHANNEL_IDS) {
    const entry: unknown = Reflect.get(value, id);
    if (typeof entry === 'boolean') result[id] = entry;
  }
  return result;
}

export function messagingChannelListening(
  preferences: MessagingChannelListeningPreferences,
  channel: MessagingChannelId,
): boolean {
  const value = preferences.messagingChannelRequestsEnabled?.[channel];
  if (channel === 'slack')
    return (
      preferences.slackOrchestratorRequestsEnabled === true && value !== false
    );
  return value === true;
}

export function messagingChannelListeningPatch(
  preferences: MessagingChannelListeningPreferences,
  channel: MessagingChannelId,
  listening: boolean,
): {
  messagingChannelRequestsEnabled: MessagingChannelListening;
  slackOrchestratorRequestsEnabled?: boolean;
} {
  const map: MessagingChannelListening = {
    ...preferences.messagingChannelRequestsEnabled,
    [channel]: listening,
  };
  return channel === 'slack'
    ? {
        messagingChannelRequestsEnabled: map,
        slackOrchestratorRequestsEnabled: listening,
      }
    : { messagingChannelRequestsEnabled: map };
}

export interface MessagingChannelListeningRequest {
  readonly channel: MessagingChannelId;
  readonly listening: boolean;
}

export function parseMessagingChannelListeningRequest(
  value: unknown,
): MessagingChannelListeningRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('channel')) return null;
  const channel: unknown = Reflect.get(value, 'channel');
  const listening: unknown = Reflect.get(value, 'listening');
  if (!isMessagingChannelId(channel) || typeof listening !== 'boolean')
    return null;
  return { channel, listening };
}

/**
 * Messaging channels (CAN-9002, CAN-9004): the apps a person messages their
 * own computer's Orchestrator from. Slack shipped first; Telegram, a personal
 * webhook and Discord follow, each behind its own flag.
 *
 * This module is the protocol side of a channel: its id, what the platform
 * can do ({@link MessagingChannelCapabilities}), the reserved Orchestrator
 * target a hosted session sends to, and the names the desktop and settings
 * show. It holds no policy about who may send: each channel's reviewed
 * hosted call profile lives in `../remote-control/hosted-channels`, and a
 * channel without one can call nothing.
 *
 * The web's channel core (`apps/web/src/lib/messaging-channels/`, CAN-9003)
 * has its own adapter-side capability shape; the two describe the same
 * platforms and are kept in step by review, not by import, because the web
 * core is server-only.
 */

import { CLIENT_FEATURE_FLAGS } from '../feature-flags/index';

/** Every messaging channel, in the order settings and the sidebar list them. */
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

/**
 * What a platform can do, as the Orchestrator's turn guidance and the
 * conversation read need it.
 *
 * - `audience`: who can read the reply besides the sender. `shared` when the
 *   bot answers in a thread or group others read, `sender` when only the
 *   sender reads it (the webhook's caller).
 * - `threads`: replies stay in a thread (`native`), a forum topic
 *   (`topics`), or a flat chat (`none`).
 * - `history`: where earlier messages come from. `platform` reads the
 *   platform's own history (Slack, Discord); `received_window` reads the
 *   short window of messages the hosted core received in that conversation
 *   (Telegram, whose bots can't read history), which is what the channel's
 *   tab already holds; `none` has no earlier messages to read (the webhook,
 *   whose caller sends its own context). The conversation read is offered
 *   only for `platform` (CAN-9005): a `received_window` channel has no
 *   history to read beyond its tab, so the agent answers from the tab.
 * - `maxReplyChars`: about how long a reply may be before the hosted side
 *   cuts it; the guidance asks for less.
 * - `formatting`: `markdown` is rendered by the hosted adapter for the
 *   platform; `plain` is sent as written.
 */
export interface MessagingChannelCapabilities {
  readonly audience: 'shared' | 'sender';
  readonly threads: 'native' | 'topics' | 'none';
  readonly history: 'platform' | 'received_window' | 'none';
  readonly maxReplyChars: number;
  readonly formatting: 'markdown' | 'plain';
}

export interface MessagingChannelDefinition {
  readonly id: MessagingChannelId;
  /** The platform's name, as people know it: "Slack", "Webhook". */
  readonly label: string;
  readonly capabilities: MessagingChannelCapabilities;
  /**
   * The reserved `worktreeId` a hosted session of this channel names when it
   * sends to the Orchestrator. The computer maps it to this channel's own
   * conversations entry; no other caller may name it.
   */
  readonly conversationsTarget: string;
  /** The title of the channel's Orchestrator work entry on the computer. */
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
    // Shipped with CAN-7604; a wire contract with older desktops. Never edit.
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

/**
 * The client flag of each channel that still has one (CAN-9004): off hides
 * the channel's row in Settings → Connections and makes the computer refuse
 * that channel's hosted sends. Slack keeps the flag it shipped with
 * (CAN-7604). Telegram and Discord have none: they are on wherever the
 * hosted Canopy service is, and off in a local-only build.
 */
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

/** The channel whose reserved conversations target this is, if any. */
export function messagingChannelForTarget(
  target: string,
): MessagingChannelId | null {
  return (
    MESSAGING_CHANNEL_IDS.find(
      (id) => MESSAGING_CHANNELS[id].conversationsTarget === target,
    ) ?? null
  );
}

/**
 * Whether the Orchestrator may read earlier messages in this channel through
 * `conversation.read`: only where the platform keeps a history to read.
 * Telegram's bot can't read history, so its read is hidden and the agent
 * works from the messages the core received, already in its tab (CAN-9005).
 */
export function messagingChannelReadsHistory(id: MessagingChannelId): boolean {
  return MESSAGING_CHANNELS[id].capabilities.history === 'platform';
}

/**
 * Per-channel "listen for messages" preference (CAN-9004). Slack's value
 * shipped as `slackOrchestratorRequestsEnabled` (CAN-7604); that key stays
 * and every writer still sets it with the map, so an older desktop reading
 * the same file keeps its meaning. Slack listens only while the old key is
 * on and the map, where it has a Slack entry, agrees: a desktop downgraded
 * and upgraded again can only have turned it off, never silently on. Every
 * other channel is off until its map entry turns it on, and a value that is
 * missing, unknown or not a boolean reads as off.
 *
 * The cost of failing closed: a person who turned Slack off on a newer
 * desktop, downgraded, turned it on there and upgraded again finds it off,
 * an "off" they didn't choose on this desktop. Settings shows that channel's
 * row as not listening, with Turn on. Support can recognize it by that
 * history; turning it on again fixes it.
 */
export type MessagingChannelListening = Partial<
  Record<MessagingChannelId, boolean>
>;

export interface MessagingChannelListeningPreferences {
  readonly messagingChannelRequestsEnabled?: MessagingChannelListening;
  readonly slackOrchestratorRequestsEnabled?: boolean;
}

/** Known channels with a boolean value; everything else is dropped. */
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

/**
 * The preference patch that sets one channel's listening value: the full
 * map (preference saves replace a top-level key), and for Slack the old key
 * too. Desktop main builds it inside the preferences write queue, from the
 * preferences that queue just read (`preferences:set-messaging-channel-
 * listening`, CAN-9039), so two windows or a paired computer saving at the
 * same moment never drop each other's change. Only the fallback for an
 * older computer, which doesn't serve that channel, builds it in a window.
 */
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

/** Sets one channel's listening value on this computer (CAN-9039). */
export interface MessagingChannelListeningRequest {
  readonly channel: MessagingChannelId;
  readonly listening: boolean;
}

/**
 * The request, or null for anything else: an unknown channel, a value that
 * isn't a boolean, or any other key. Desktop main refuses null before it
 * reads or writes anything.
 */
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

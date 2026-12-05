// ---------------------------------------------------------------------------
// Discord gateway events as the channel core reads them (CAN-9007). Pure:
// the gateway worker connects, and these turn what it receives into the
// core's normalized message or a server install change.
//
// Only what reaches the bot without Discord's privileged message-content
// access counts: a DM to the bot, and a server message that mentions the
// bot (Discord fills in the text of exactly those). Messages from bots and
// webhooks, edits and system messages are ignored.
// ---------------------------------------------------------------------------

import type { InboundMessage } from '@/lib/messaging-channels/core/contract';
import { isDiscordSnowflake, snowflakeField } from './rest';
import { DISCORD_DM_REALM } from './text';

/** Gateway intents: guilds, guild messages and direct messages. */
export const DISCORD_GATEWAY_INTENTS = (1 << 0) | (1 << 9) | (1 << 12);

/** Message types that carry a person's text: default and reply. */
const PERSON_MESSAGE_TYPES: ReadonlySet<number> = new Set([0, 19]);

/** A thread's parent channel, as the worker knows it. */
export type DiscordThreadLookup = (
  channelId: string,
) => Promise<{ readonly parentId: string } | null>;

export type DiscordGatewayMessage =
  | { readonly kind: 'message'; readonly message: InboundMessage }
  | { readonly kind: 'ignored'; readonly reason: string };

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, name)
    : undefined;
}

function mentionsBot(data: unknown, botUserId: string): boolean {
  const mentions = field(data, 'mentions');
  return (
    Array.isArray(mentions) &&
    mentions.some((user) => snowflakeField(user, 'id') === botUserId)
  );
}

/**
 * A `MESSAGE_CREATE` payload as a normalized message, or why it isn't one.
 * `threadOf` says whether a server channel is a thread, and of which
 * channel; it is called only for a message that mentions the bot.
 */
export async function normalizeDiscordMessage(
  data: unknown,
  botUserId: string,
  threadOf: DiscordThreadLookup,
): Promise<DiscordGatewayMessage> {
  const messageId = snowflakeField(data, 'id');
  const channelId = snowflakeField(data, 'channel_id');
  const author = field(data, 'author');
  const authorId = snowflakeField(author, 'id');
  if (messageId === null || channelId === null || authorId === null)
    return { kind: 'ignored', reason: 'malformed' };
  if (
    field(author, 'bot') === true ||
    field(data, 'webhook_id') !== undefined ||
    authorId === botUserId
  )
    return { kind: 'ignored', reason: 'bot_author' };
  const type = field(data, 'type');
  if (typeof type !== 'number' || !PERSON_MESSAGE_TYPES.has(type))
    return { kind: 'ignored', reason: 'not_a_person_message' };
  const content = field(data, 'content');
  const text = typeof content === 'string' ? content : '';
  const attachments = field(data, 'attachments');
  const fileCount = Array.isArray(attachments) ? attachments.length : 0;
  const timestamp = field(data, 'timestamp');
  const sentAt = new Date(typeof timestamp === 'string' ? timestamp : NaN);
  const guildId = field(data, 'guild_id');
  if (guildId === undefined || guildId === null) {
    return {
      kind: 'message',
      message: {
        eventKey: messageId,
        address: {
          channel: 'discord',
          realm: DISCORD_DM_REALM,
          conversationId: channelId,
          threadId: channelId,
          senderId: authorId,
        },
        messageId,
        kind: 'direct_message',
        text,
        fileCount,
        sentAt,
      },
    };
  }
  if (!isDiscordSnowflake(guildId))
    return { kind: 'ignored', reason: 'malformed' };
  // Without message-content access, only a mention carries text.
  if (!mentionsBot(data, botUserId))
    return { kind: 'ignored', reason: 'not_mentioned' };
  const thread = await threadOf(channelId);
  return {
    kind: 'message',
    message: {
      eventKey: messageId,
      address: {
        channel: 'discord',
        realm: guildId,
        conversationId: thread === null ? channelId : thread.parentId,
        threadId: thread === null ? messageId : channelId,
        senderId: authorId,
      },
      messageId,
      kind: 'mention',
      text,
      fileCount,
      sentAt,
    },
  };
}

/** A change to which servers the bot is in. */
export type DiscordGuildChange =
  | {
      readonly kind: 'installed';
      readonly guildId: string;
      readonly name: string | null;
    }
  | { readonly kind: 'removed'; readonly guildId: string }
  /** An outage, not a removal: Discord will send the server again. */
  | { readonly kind: 'unavailable'; readonly guildId: string };

/** `GUILD_CREATE` and `GUILD_DELETE` as install changes; null otherwise. */
export function discordGuildChange(
  eventName: string,
  data: unknown,
): DiscordGuildChange | null {
  const guildId = snowflakeField(data, 'id');
  if (guildId === null) return null;
  if (eventName === 'GUILD_CREATE') {
    if (field(data, 'unavailable') === true)
      return { kind: 'unavailable', guildId };
    const name = field(data, 'name');
    return {
      kind: 'installed',
      guildId,
      name: typeof name === 'string' ? name.slice(0, 100) : null,
    };
  }
  if (eventName === 'GUILD_DELETE') {
    return field(data, 'unavailable') === true
      ? { kind: 'unavailable', guildId }
      : { kind: 'removed', guildId };
  }
  return null;
}

/**
 * The threads a `GUILD_CREATE` or `THREAD_CREATE`/`THREAD_UPDATE` names,
 * with their parents, for the worker's thread cache.
 */
export function discordThreadsOf(
  eventName: string,
  data: unknown,
): readonly { readonly id: string; readonly parentId: string }[] {
  const threadOf = (
    value: unknown,
  ): { readonly id: string; readonly parentId: string } | null => {
    const id = snowflakeField(value, 'id');
    const parentId = snowflakeField(value, 'parent_id');
    return id === null || parentId === null ? null : { id, parentId };
  };
  if (eventName === 'THREAD_CREATE' || eventName === 'THREAD_UPDATE') {
    const thread = threadOf(data);
    return thread === null ? [] : [thread];
  }
  if (eventName === 'GUILD_CREATE') {
    const threads = field(data, 'threads');
    if (!Array.isArray(threads)) return [];
    return threads.flatMap((thread) => {
      const found = threadOf(thread);
      return found === null ? [] : [found];
    });
  }
  return [];
}

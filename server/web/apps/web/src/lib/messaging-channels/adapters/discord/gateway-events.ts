import type { InboundMessage } from '@/lib/messaging-channels/core/contract';
import { isDiscordSnowflake, snowflakeField } from './rest';
import { DISCORD_DM_REALM } from './text';

export const DISCORD_GATEWAY_INTENTS = (1 << 0) | (1 << 9) | (1 << 12);

const PERSON_MESSAGE_TYPES: ReadonlySet<number> = new Set([0, 19]);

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

export type DiscordGuildChange =
  | {
      readonly kind: 'installed';
      readonly guildId: string;
      readonly name: string | null;
    }
  | { readonly kind: 'removed'; readonly guildId: string }
  | { readonly kind: 'unavailable'; readonly guildId: string };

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

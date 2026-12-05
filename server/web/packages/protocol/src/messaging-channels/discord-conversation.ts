import { z } from 'zod';

/**
 * `conversation.read` for a Discord tab (CAN-9007): earlier messages of the
 * Discord conversation behind the tab's latest request, read by the hosted
 * bot. The desktop calls it with the signed-in account's key; the web reads
 * only the caller's own tab's conversation, while its link is live.
 *
 * Without Discord's privileged message-content access the bot reads the
 * text of DMs, of messages that mention it and of its own messages; other
 * server messages come back marked as unreadable rather than left out.
 */
export const DISCORD_CONVERSATION_READ_PATH = '/api/v1/discord/conversation';

/** The client's own deadline for one read. */
export const DISCORD_CONVERSATION_READ_TIMEOUT_MS = 20_000;

export const discordConversationReadRequestSchema = z.strictObject({
  chatId: z.string().uuid(),
  /** Older messages: the cursor a previous read returned. */
  cursor: z
    .string()
    .regex(/^[0-9]{1,20}$/)
    .optional(),
});

export type DiscordConversationReadRequest = z.infer<
  typeof discordConversationReadRequestSchema
>;

export const discordConversationReadResponseSchema = z.strictObject({
  /** The messages, oldest first, one per line, as reference data. */
  text: z.string(),
  /** Where older messages start, or null when there are none. */
  cursor: z.string().nullable(),
});

export type DiscordConversationReadResponse = z.infer<
  typeof discordConversationReadResponseSchema
>;

/** Why a read gave nothing; the desktop maps each to one sentence. */
export const DISCORD_CONVERSATION_REFUSALS = [
  'unauthorized',
  'invalid_request',
  'not_available',
  'rate_limited',
  'discord_unavailable',
] as const;

export type DiscordConversationRefusal =
  (typeof DISCORD_CONVERSATION_REFUSALS)[number];

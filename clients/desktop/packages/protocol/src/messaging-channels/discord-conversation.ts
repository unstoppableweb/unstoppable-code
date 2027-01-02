import { z } from 'zod';

export const DISCORD_CONVERSATION_READ_PATH = '/api/v1/discord/conversation';

export const DISCORD_CONVERSATION_READ_TIMEOUT_MS = 20_000;

export const discordConversationReadRequestSchema = z.strictObject({
  chatId: z.string().uuid(),
  cursor: z
    .string()
    .regex(/^[0-9]{1,20}$/)
    .optional(),
});

export type DiscordConversationReadRequest = z.infer<
  typeof discordConversationReadRequestSchema
>;

export const discordConversationReadResponseSchema = z.strictObject({
  text: z.string(),
  cursor: z.string().nullable(),
});

export type DiscordConversationReadResponse = z.infer<
  typeof discordConversationReadResponseSchema
>;

export const DISCORD_CONVERSATION_REFUSALS = [
  'unauthorized',
  'invalid_request',
  'not_available',
  'rate_limited',
  'discord_unavailable',
] as const;

export type DiscordConversationRefusal =
  (typeof DISCORD_CONVERSATION_REFUSALS)[number];

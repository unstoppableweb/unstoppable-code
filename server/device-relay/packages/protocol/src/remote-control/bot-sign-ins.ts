import { z } from 'zod';

import { BotIdSchema } from '../canopy-core/core/bots/record';
import {
  BOT_SIGN_IN_LIMITS,
  BOT_SIGN_IN_RESOLUTIONS,
  BotSignInItemIdSchema,
  BotSignInOriginSchema,
} from '../canopy-core/core/bots/sign-ins';

export const RemoteBotSignInsReadRequestSchema = z.strictObject({
  botId: BotIdSchema,
});
export type RemoteBotSignInsReadRequest = z.output<
  typeof RemoteBotSignInsReadRequestSchema
>;

export const RemoteBotSignInItemSchema = z.object({
  itemId: BotSignInItemIdSchema,
  botId: BotIdSchema,
  origin: BotSignInOriginSchema,
  lastAt: z.iso.datetime(),
  runTitle: z.string().min(1).max(BOT_SIGN_IN_LIMITS.runTitleChars).nullable(),
});
export type RemoteBotSignInItem = z.output<typeof RemoteBotSignInItemSchema>;

export const RemoteBotSignInsReadReplySchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    items: z.array(RemoteBotSignInItemSchema).max(BOT_SIGN_IN_LIMITS.perBot),
  }),
  z.object({ status: z.literal('off') }),
  z.object({ status: z.literal('unreadable') }),
]);
export type RemoteBotSignInsReadReply = z.output<
  typeof RemoteBotSignInsReadReplySchema
>;

export const RemoteBotSignInsAnswerRequestSchema = z.strictObject({
  botId: BotIdSchema,
  itemId: BotSignInItemIdSchema,
  resolution: z.enum(BOT_SIGN_IN_RESOLUTIONS),
});
export type RemoteBotSignInsAnswerRequest = z.output<
  typeof RemoteBotSignInsAnswerRequestSchema
>;

export const RemoteBotSignInsAnswerReplySchema = z.object({
  status: z.enum(['resolved', 'not_found', 'off', 'refused']),
});
export type RemoteBotSignInsAnswerReply = z.output<
  typeof RemoteBotSignInsAnswerReplySchema
>;

import { z } from 'zod';

import { BotModeSchema } from '../bots/bot-mode';
import { BotIdSchema } from '../canopy-core/core/bots/record';

export const RemoteBotModeReadRequestSchema = z.strictObject({
  botId: BotIdSchema,
});
export type RemoteBotModeReadRequest = z.output<
  typeof RemoteBotModeReadRequestSchema
>;

export const RemoteBotModeSchema = z.object({
  mode: BotModeSchema,
  source: z.enum(['bot', 'personal-default', 'org-default', 'built-in']),
  cappedByOrg: z.boolean(),
  unconfirmed: z.literal(true).optional(),
  org: z.object({ name: z.string().min(1), known: z.boolean() }).nullable(),
});
export type RemoteBotMode = z.output<typeof RemoteBotModeSchema>;

export const RemoteBotModeReadReplySchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), botMode: RemoteBotModeSchema }),
  z.object({ status: z.literal('off') }),
  z.object({ status: z.literal('unreadable') }),
]);
export type RemoteBotModeReadReply = z.output<
  typeof RemoteBotModeReadReplySchema
>;

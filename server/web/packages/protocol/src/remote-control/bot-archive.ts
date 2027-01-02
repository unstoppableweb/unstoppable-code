import { z } from 'zod';

import { BotIdSchema, BotRecordSchema } from '../canopy-core/core/bots/record';
import { BotArchiveStepSchema } from '../canopy-core/core/bots/schemas';
import { RemoteBotImageUrlSchema } from './chat-bot-identity';

export const RemoteBotArchiveRequestSchema = z.strictObject({
  botId: BotIdSchema,
});
export type RemoteBotArchiveRequest = z.output<
  typeof RemoteBotArchiveRequestSchema
>;

export const RemoteBotRecordSchema = z.object(BotRecordSchema.shape);

export const RemoteListedBotSchema = RemoteBotRecordSchema.extend({
  imageUrl: RemoteBotImageUrlSchema.optional().catch(undefined),
});
export type RemoteListedBot = z.output<typeof RemoteListedBotSchema>;

export const RemoteBotListReplySchema = z.object({
  bots: z.array(RemoteListedBotSchema),
});

export const RemoteBotArchiveStepSchema = z.object(BotArchiveStepSchema.shape);

export const RemoteBotArchiveReplySchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), bot: RemoteBotRecordSchema }),
  z.object({
    ok: z.literal(false),
    reason: z.string().min(1).max(100),
    message: z.string().min(1).max(2000).nullable(),
  }),
]);

export const RemoteBotArchiveProgressReplySchema = z.object({
  steps: z.array(RemoteBotArchiveStepSchema).nullable(),
});
export type RemoteBotArchiveReply = z.output<
  typeof RemoteBotArchiveReplySchema
>;
export type RemoteBotArchiveProgressReply = z.output<
  typeof RemoteBotArchiveProgressReplySchema
>;

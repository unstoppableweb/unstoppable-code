import { z } from 'zod';
import { BotWorkItemIdSchema, BotWorkStatusSchema } from './work';

export const BotWorkChangeNoticeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('item'),
    itemId: BotWorkItemIdSchema,
    revision: z.int().min(0),
    created: z.boolean(),
    status: BotWorkStatusSchema,
    statusChanged: z.boolean(),
  }),
  z.strictObject({ kind: z.literal('question') }),
  z.strictObject({ kind: z.literal('checkIn.ended'), quiet: z.boolean() }),
  z.strictObject({ kind: z.literal('suggestion.granted') }),
  z.strictObject({
    kind: z.literal('suggestion.refused'),
    reason: z.string().min(1).max(64),
  }),
]);
export type BotWorkChangeNotice = z.output<typeof BotWorkChangeNoticeSchema>;

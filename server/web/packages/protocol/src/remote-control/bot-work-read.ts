import { z } from 'zod';

import { BotWorkDecisionWaitsSchema } from '../canopy-core/core/bots/decisions';
import { BotIdSchema } from '../canopy-core/core/bots/record';
import {
  BotActiveHoursSchema,
  BotWorkItemSchema,
  type BotWorkItem,
} from '../canopy-core/core/bots/work';

export const RemoteBotWorkReadRequestSchema = z.strictObject({
  botId: BotIdSchema,
});
export type RemoteBotWorkReadRequest = z.output<
  typeof RemoteBotWorkReadRequestSchema
>;

export const RemoteBotWorkReadReplySchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    items: z.array(BotWorkItemSchema),
    checkIns: z.object({
      enabled: z.boolean(),
      offerDismissed: z.boolean(),
      activeHours: BotActiveHoursSchema.nullable(),
    }),
    decisionWaits: BotWorkDecisionWaitsSchema.optional(),
  }),
  z.object({ status: z.literal('off') }),
  z.object({ status: z.literal('unreadable') }),
]);
export type RemoteBotWorkReadReply = z.output<
  typeof RemoteBotWorkReadReplySchema
>;

export function remoteBotWorkItem(item: BotWorkItem): BotWorkItem {
  return {
    itemId: item.itemId,
    title: item.title,
    status: item.status,
    summary: item.summary,
    doneWhen: item.doneWhen,
    nextStep: item.nextStep,
    repeats: item.repeats,
    nextCheckAt: item.nextCheckAt,
    missedChecks: item.missedChecks,
    pausedBy: item.pausedBy,
    origin: item.origin === null ? null : { ...item.origin },
    links: item.links.map((link) => ({ ...link })),
    updates: item.updates.map((update) => ({ ...update })),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    closedAt: item.closedAt,
    revision: item.revision,
  };
}

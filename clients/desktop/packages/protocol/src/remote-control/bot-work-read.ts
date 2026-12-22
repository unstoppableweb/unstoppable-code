import { z } from 'zod';

import { BotIdSchema } from '../canopy-core/core/bots/record';
import {
  BotActiveHoursSchema,
  BotWorkItemSchema,
  type BotWorkItem,
} from '../canopy-core/core/bots/work';

/**
 * A Bot's work record as web Remote Control's read-only Work panel shows it:
 * `bots:work:read`, served to a browser the computer announced
 * `features.botWork` to.
 *
 * The items are the record's own, copied key by key, with their updates,
 * links and origin: what the person sees in the panel on the computer. The
 * browser changes nothing; Pause, Resume, Mark as done, Stop, Delete and
 * check-ins stay on the computer. `off` while Bots or Bot work are off
 * there; `unreadable` for anything else, with no error text.
 */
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
  }),
  z.object({ status: z.literal('off') }),
  z.object({ status: z.literal('unreadable') }),
]);
export type RemoteBotWorkReadReply = z.output<
  typeof RemoteBotWorkReadReplySchema
>;

/**
 * An item as the browser may see it, key by key, so a field a later item
 * gains stays on the computer until it is added here.
 */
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

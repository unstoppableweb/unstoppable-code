import { z } from 'zod';

import {
  BotTriggerSettingsSchema,
  type BotTriggerSettings,
} from '../bots/bot-triggers';
import { BotIdSchema } from '../canopy-core/core/bots/record';

/**
 * A custom Bot's triggers as web Remote Control's read-only Bot settings
 * show them (CAN-10466): `bots:triggers:read`, served to a browser the
 * computer announced `features.botTriggers` to.
 *
 * The webhook is only whether its URL is set: its URL, token and id stay on
 * the computer. `off` while Bots or Bot triggers are off there; `unreadable`
 * for anything else, with no error text. `answersTelegram` (CAN-10499) is the
 * Bot's Answer Telegram messages switch; an older computer leaves it out,
 * which the web shows as unknown, never as off.
 */
export const RemoteBotTriggersReadRequestSchema = z.strictObject({
  botId: BotIdSchema,
});
export type RemoteBotTriggersReadRequest = z.output<
  typeof RemoteBotTriggersReadRequestSchema
>;

const { linear } = BotTriggerSettingsSchema.shape;

/**
 * Only what the tab shows, at every level: unknown keys (a newer computer's
 * event or field) are dropped, never a failed read.
 */
export const RemoteBotTriggerSettingsSchema = z.object({
  linear: z
    .object({
      events: z.object({
        assigned: z.boolean(),
        mentioned: z.boolean(),
        labelled: z.boolean(),
      }),
      label: linear.unwrap().shape.label,
    })
    .nullable(),
  github: z
    .object({
      events: z.object({
        ci_failed: z.boolean(),
        pr_merged: z.boolean(),
        review_requested: z.boolean(),
      }),
    })
    .nullable(),
  webhook: z
    .object({
      events: z.object({ call: z.boolean() }),
      urlSet: z.boolean(),
    })
    .nullable(),
});
export type RemoteBotTriggerSettings = z.output<
  typeof RemoteBotTriggerSettingsSchema
>;

export const RemoteBotTriggersReadReplySchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    triggers: RemoteBotTriggerSettingsSchema,
    answersTelegram: z.boolean().optional(),
  }),
  z.object({ status: z.literal('off') }),
  z.object({ status: z.literal('unreadable') }),
]);
export type RemoteBotTriggersReadReply = z.output<
  typeof RemoteBotTriggersReadReplySchema
>;

/**
 * The computer's stored triggers as the browser may see them, key by key:
 * the webhook's id becomes only whether it is set.
 */
export function remoteBotTriggerSettings(
  triggers: BotTriggerSettings,
): RemoteBotTriggerSettings {
  const { linear: l, github: g, webhook: w } = triggers;
  return {
    linear: l === null ? null : { events: { ...l.events }, label: l.label },
    github: g === null ? null : { events: { ...g.events } },
    webhook:
      w === null
        ? null
        : { events: { ...w.events }, urlSet: w.webhookId !== null },
  };
}

/**
 * The browser's read as the shared Triggers tab takes it: no webhook id,
 * and no Gmail until its tab reaches the browser (CAN-10506).
 */
export function botTriggerSettingsFromRemote(
  triggers: RemoteBotTriggerSettings,
): BotTriggerSettings {
  const { linear: l, github: g, webhook: w } = triggers;
  return {
    linear: l,
    github: g,
    webhook: w === null ? null : { events: w.events, webhookId: null },
    gmail: null,
  };
}

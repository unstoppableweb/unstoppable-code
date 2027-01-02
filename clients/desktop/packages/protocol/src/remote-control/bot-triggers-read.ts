import { z } from 'zod';

import {
  BotTriggerSettingsSchema,
  type BotTriggerSettings,
  type BotTriggersShown,
} from '../bots/bot-triggers';
import { GmailTriggerStatusSchema } from '../bots/gmail-trigger-status';
import { BotIdSchema } from '../canopy-core/core/bots/record';

export const RemoteBotTriggersReadRequestSchema = z.strictObject({
  botId: BotIdSchema,
});
export type RemoteBotTriggersReadRequest = z.output<
  typeof RemoteBotTriggersReadRequestSchema
>;

const { linear, gmail } = BotTriggerSettingsSchema.shape;
const gmailShape = gmail.unwrap().shape;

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
  gmail: z
    .object({
      events: z.object({ new_mail: z.boolean() }),
      from: gmailShape.from,
      subject: gmailShape.subject,
      label: gmailShape.label,
    })
    .nullable()
    .optional()
    .catch(undefined),
});
export type RemoteBotTriggerSettings = z.output<
  typeof RemoteBotTriggerSettingsSchema
>;

export const RemoteBotTriggersReadReplySchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    triggers: RemoteBotTriggerSettingsSchema,
    answersTelegram: z.boolean().optional(),
    gmailStatus: GmailTriggerStatusSchema.optional().catch(undefined),
  }),
  z.object({ status: z.literal('off') }),
  z.object({ status: z.literal('unreadable') }),
]);
export type RemoteBotTriggersReadReply = z.output<
  typeof RemoteBotTriggersReadReplySchema
>;

export function remoteBotTriggerSettings(
  triggers: BotTriggerSettings,
): RemoteBotTriggerSettings {
  const { linear: l, github: g, webhook: w, gmail: m } = triggers;
  return {
    linear: l === null ? null : { events: { ...l.events }, label: l.label },
    github: g === null ? null : { events: { ...g.events } },
    webhook:
      w === null
        ? null
        : { events: { ...w.events }, urlSet: w.webhookId !== null },
    gmail:
      m === null
        ? null
        : {
            events: { ...m.events },
            from: [...m.from],
            subject: [...m.subject],
            label: m.label,
          },
  };
}

export function botTriggerSettingsFromRemote(
  triggers: RemoteBotTriggerSettings,
): BotTriggersShown {
  const { linear: l, github: g, webhook: w, gmail: m } = triggers;
  return {
    linear: l,
    github: g,
    webhook: w === null ? null : { events: w.events, webhookId: null },
    gmail: m,
  };
}

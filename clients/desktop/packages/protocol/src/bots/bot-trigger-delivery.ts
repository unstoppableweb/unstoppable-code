/**
 * The cloud's one call to a member's computer for Bot triggers (CAN-10230,
 * CAN-10220 R8): `bot-triggers:deliver`, made only by the `bot-triggers`
 * first-party session and held to exactly this request on both ends
 * (`hostedInvocationAllowed`). It carries up to 20 queued events for the
 * account and names no Bot and no project: the computer picks the Bot.
 * The computer answers each event by its `dedupeKey`; a resend of the same
 * events is answered `duplicate`. Pure: no I/O.
 */
import { z } from 'zod';
import {
  BOT_TRIGGER_EVENT_KINDS,
  isBotTriggerLabel,
  type BotTriggerSource,
} from './bot-triggers';

export const BOT_TRIGGERS_DELIVER_CHANNEL = 'bot-triggers:deliver';

/**
 * The sources the cloud records and delivers. Gmail is not one (CAN-10501):
 * its events are made only on the computer, after the Bot's `since` and
 * filter, so the cloud never queues, stores or sends one.
 */
export const BOT_TRIGGER_CLOUD_SOURCES = [
  'linear',
  'github',
  'webhook',
] as const satisfies readonly BotTriggerSource[];

export type BotTriggerCloudSource = (typeof BOT_TRIGGER_CLOUD_SOURCES)[number];

/** The most events one call carries. */
export const BOT_TRIGGER_DELIVERY_BATCH_MAX = 20;

/**
 * One event as the cloud delivers it: the shared event's fields without a
 * Bot, plus the labels an issue just gained.
 */
export const BotTriggerDeliveryEventSchema = z
  .strictObject({
    source: z.enum(BOT_TRIGGER_CLOUD_SOURCES),
    kind: z.string().min(1).max(64),
    dedupeKey: z.string().min(1).max(512),
    itemKey: z.string().min(1).max(512),
    occurredAt: z.iso.datetime(),
    title: z.string().max(500),
    /** An `https:` link only: the computer shows it to the member. */
    url: z
      .url({ protocol: /^https$/ })
      .max(2048)
      .nullable(),
    body: z.string().max(65_536),
    labels: z.array(z.string().refine(isBotTriggerLabel)).max(500).optional(),
  })
  .refine((event) =>
    BOT_TRIGGER_EVENT_KINDS[event.source].some((kind) => kind === event.kind),
  );

export type BotTriggerDeliveryEvent = z.infer<
  typeof BotTriggerDeliveryEventSchema
>;

export const BotTriggerDeliverRequestSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    events: z
      .array(BotTriggerDeliveryEventSchema)
      .min(1)
      .max(BOT_TRIGGER_DELIVERY_BATCH_MAX),
  })
  .refine(
    (request) =>
      new Set(request.events.map((event) => event.dedupeKey)).size ===
      request.events.length,
  );

export type BotTriggerDeliverRequest = z.infer<
  typeof BotTriggerDeliverRequestSchema
>;

/**
 * The computer's answer per event. `refused` keeps the event queued in the
 * cloud: `gate_off` while Bot triggers is off on the computer,
 * `unsupported` when it can't take this event yet.
 */
export const BotTriggerDeliverResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  results: z
    .array(
      z.union([
        z.strictObject({
          dedupeKey: z.string().min(1).max(512),
          outcome: z.enum(['accepted', 'duplicate']),
        }),
        z.strictObject({
          dedupeKey: z.string().min(1).max(512),
          outcome: z.literal('refused'),
          reason: z.enum(['gate_off', 'unsupported']),
        }),
      ]),
    )
    .max(BOT_TRIGGER_DELIVERY_BATCH_MAX),
});

export type BotTriggerDeliverResult = z.infer<
  typeof BotTriggerDeliverResultSchema
>;

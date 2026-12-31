import { z } from 'zod';
import {
  BOT_TRIGGER_EVENT_KINDS,
  isBotTriggerLabel,
  type BotTriggerSource,
} from './bot-triggers';

export const BOT_TRIGGERS_DELIVER_CHANNEL = 'bot-triggers:deliver';

export const BOT_TRIGGER_CLOUD_SOURCES = [
  'linear',
  'github',
  'webhook',
] as const satisfies readonly BotTriggerSource[];

export type BotTriggerCloudSource = (typeof BOT_TRIGGER_CLOUD_SOURCES)[number];

export const BOT_TRIGGER_DELIVERY_BATCH_MAX = 20;

export const BotTriggerDeliveryEventSchema = z
  .strictObject({
    source: z.enum(BOT_TRIGGER_CLOUD_SOURCES),
    kind: z.string().min(1).max(64),
    dedupeKey: z.string().min(1).max(512),
    itemKey: z.string().min(1).max(512),
    occurredAt: z.iso.datetime(),
    title: z.string().max(500),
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

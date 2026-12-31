import { z } from 'zod';

export const ACCOUNT_BOT_WEBHOOKS_PATH = '/api/v1/settings/bot-webhooks';

export const BOT_WEBHOOK_CALL_PATH_PREFIX = '/api/v1/webhook/bots/';

export const BOT_WEBHOOK_BODY_MAX_BYTES = 65_536;

const botIdSchema = z.string().min(1).max(128);
const webhookIdSchema = z.uuid();

export const accountBotWebhookRotateInputSchema = z.strictObject({
  botId: botIdSchema,
  deviceId: z.string().min(1).max(128),
});

export const accountBotWebhookRotateResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    webhookId: webhookIdSchema,
    path: z.string().startsWith(BOT_WEBHOOK_CALL_PATH_PREFIX),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum([
      'not_available',
      'computer_not_paired',
      'too_many_webhooks',
    ]),
  }),
]);

export type AccountBotWebhookRotateResult = z.infer<
  typeof accountBotWebhookRotateResultSchema
>;

export const accountBotWebhookReadInputSchema = z.strictObject({
  webhookId: webhookIdSchema,
});

export const accountBotWebhookReadResultSchema = z.strictObject({
  path: z.string().startsWith(BOT_WEBHOOK_CALL_PATH_PREFIX).nullable(),
});

export type AccountBotWebhookReadResult = z.infer<
  typeof accountBotWebhookReadResultSchema
>;

export const accountBotWebhookRevokeInputSchema = z.strictObject({
  botId: botIdSchema,
});

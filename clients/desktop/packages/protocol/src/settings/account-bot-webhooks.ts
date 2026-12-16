import { z } from 'zod';

/**
 * A Bot's webhook URL (CAN-10218, Bot triggers S3). The URL itself is the
 * credential: a POST to it starts the Bot on the computer it was created
 * for. The web keeps one active URL per Bot; Regenerate replaces it and
 * the old one stops working. Only the Bot's owner reads it back, in the
 * Bot's Triggers tab; agents never create, read or revoke one (agent
 * action census: `not-agent`).
 */

/** The settings API path for a person's Bot webhook URLs. */
export const ACCOUNT_BOT_WEBHOOKS_PATH = '/api/v1/settings/bot-webhooks';

/** The public path a Bot's URL starts with; its last segment is the secret. */
export const BOT_WEBHOOK_CALL_PATH_PREFIX = '/api/v1/webhook/bots/';

/** The largest request body a call may carry, in bytes. */
export const BOT_WEBHOOK_BODY_MAX_BYTES = 65_536;

const botIdSchema = z.string().min(1).max(128);
/** A Bot's webhook id, as its trigger settings store it: a UUID. */
const webhookIdSchema = z.uuid();

/** Create or Regenerate: `deviceId` is the computer the Bot lives on. */
export const accountBotWebhookRotateInputSchema = z.strictObject({
  botId: botIdSchema,
  deviceId: z.string().min(1).max(128),
});

/**
 * The Bot's new URL, or why there is none. `not_available`: Bot triggers is
 * off for the person. `computer_not_paired`: that computer isn't one of
 * theirs paired for agents. `too_many_webhooks`: the person's other Bots
 * already hold the most URLs one account may.
 */
export const accountBotWebhookRotateResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    webhookId: webhookIdSchema,
    /** Starts with {@link BOT_WEBHOOK_CALL_PATH_PREFIX}; the host adds its origin. */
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

/** The URL's path while that webhook is the person's and active, else null. */
export const accountBotWebhookReadResultSchema = z.strictObject({
  path: z.string().startsWith(BOT_WEBHOOK_CALL_PATH_PREFIX).nullable(),
});

export type AccountBotWebhookReadResult = z.infer<
  typeof accountBotWebhookReadResultSchema
>;

/** Remove: every URL of the Bot stops working. */
export const accountBotWebhookRevokeInputSchema = z.strictObject({
  botId: botIdSchema,
});

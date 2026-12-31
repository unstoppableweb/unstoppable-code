import { z } from 'zod';

export const ACCOUNT_WEBHOOK_TOKENS_PATH = '/api/v1/settings/webhook-tokens';

export function accountWebhookTokenPath(tokenId: string): string {
  return `${ACCOUNT_WEBHOOK_TOKENS_PATH}/${encodeURIComponent(tokenId)}`;
}

export const WEBHOOK_MESSAGES_PATH = '/api/v1/messaging/webhook/messages';

export const WEBHOOK_TOKEN_PREFIX = 'cwh_';

export const WEBHOOK_TOKEN_NAME_MAX = 64;

export const WEBHOOK_TOKENS_PER_ACCOUNT_MAX = 20;

export const webhookTokenComputerSchema = z.looseObject({
  remoteId: z.string().min(1),
  name: z.string(),
  online: z.boolean(),
  deviceId: z.string().min(1).nullable().optional(),
});

export type WebhookTokenComputer = z.infer<typeof webhookTokenComputerSchema>;

export const webhookTokenSchema = z.looseObject({
  tokenId: z.string().min(1),
  name: z.string().min(1),
  computer: webhookTokenComputerSchema,
  lastUsedAt: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
});

export type WebhookToken = z.infer<typeof webhookTokenSchema>;

export const accountWebhookTokensSchema = z.looseObject({
  tokens: z.array(webhookTokenSchema),
  computers: z.array(webhookTokenComputerSchema),
});

export type AccountWebhookTokens = z.infer<typeof accountWebhookTokensSchema>;

export const accountWebhookTokenCreateInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(WEBHOOK_TOKEN_NAME_MAX),
  remoteId: z.string().min(1).max(128),
});

export const WEBHOOK_TOKEN_CREATE_REFUSALS = [
  'computer_not_paired',
  'too_many_tokens',
] as const;

export type WebhookTokenCreateRefusal =
  (typeof WEBHOOK_TOKEN_CREATE_REFUSALS)[number];

export const accountWebhookTokenCreateResultSchema = z.discriminatedUnion(
  'ok',
  [
    z.looseObject({
      ok: z.literal(true),
      token: webhookTokenSchema,
      secret: z.string().startsWith(WEBHOOK_TOKEN_PREFIX),
    }),
    z.looseObject({
      ok: z.literal(false),
      reason: z.enum(WEBHOOK_TOKEN_CREATE_REFUSALS),
    }),
  ],
);

export type AccountWebhookTokenCreateResult = z.infer<
  typeof accountWebhookTokenCreateResultSchema
>;

export const accountWebhookTokenRevokeInputSchema = z.strictObject({
  tokenId: z.string().min(1).max(64),
});

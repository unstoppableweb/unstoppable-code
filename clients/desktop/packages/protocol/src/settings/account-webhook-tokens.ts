import { z } from 'zod';

/**
 * Settings → Connections → Messaging apps → Webhook (CAN-9006): the person's
 * personal webhook tokens. Each token is created for one of their computers
 * paired for agents and shown once; only its hash is stored. Anything holding
 * a token can send messages to that computer's Orchestrator and read their
 * answers, and nothing else. Revoking a token stops it at once.
 *
 * Token management is a person's own action in settings: agents can't
 * create, list or revoke tokens (the agent action census records it as
 * `not-agent`).
 */

/** The webhook token settings API path, for the web route and both hosts. */
export const ACCOUNT_WEBHOOK_TOKENS_PATH = '/api/v1/settings/webhook-tokens';

/** One token's path; `tokenId` is the token's external id. */
export function accountWebhookTokenPath(tokenId: string): string {
  return `${ACCOUNT_WEBHOOK_TOKENS_PATH}/${encodeURIComponent(tokenId)}`;
}

/**
 * The public send endpoint a token authenticates with
 * `Authorization: Bearer`, for the example the shown-once dialog prints.
 */
export const WEBHOOK_MESSAGES_PATH = '/api/v1/messaging/webhook/messages';

/** Every webhook token starts with this, so a leaked one is recognizable. */
export const WEBHOOK_TOKEN_PREFIX = 'cwh_';

/** The longest token name, in characters. */
export const WEBHOOK_TOKEN_NAME_MAX = 64;

/** The most active tokens one account may hold. */
export const WEBHOOK_TOKENS_PER_ACCOUNT_MAX = 20;

export const webhookTokenComputerSchema = z.looseObject({
  /** The computer's remote id, as the token stores it. */
  remoteId: z.string().min(1),
  name: z.string(),
  online: z.boolean(),
  /** The computer's relay device id, so a desktop can tell which is itself. */
  deviceId: z.string().min(1).nullable().optional(),
});

export type WebhookTokenComputer = z.infer<typeof webhookTokenComputerSchema>;

export const webhookTokenSchema = z.looseObject({
  tokenId: z.string().min(1),
  name: z.string().min(1),
  computer: webhookTokenComputerSchema,
  /** ISO 8601, or null when the token was never used. */
  lastUsedAt: z.string().min(1).nullable(),
  /** ISO 8601. */
  createdAt: z.string().min(1),
});

export type WebhookToken = z.infer<typeof webhookTokenSchema>;

export const accountWebhookTokensSchema = z.looseObject({
  /** Active tokens, newest first. Revoked tokens are absent. */
  tokens: z.array(webhookTokenSchema),
  /** Computers paired for agents a new token may send to. */
  computers: z.array(webhookTokenComputerSchema),
});

export type AccountWebhookTokens = z.infer<typeof accountWebhookTokensSchema>;

export const accountWebhookTokenCreateInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(WEBHOOK_TOKEN_NAME_MAX),
  remoteId: z.string().min(1).max(128),
});

/**
 * Why a token wasn't created. `computer_not_paired`: the computer isn't one
 * of the person's computers paired for agents. `too_many_tokens`: the account
 * already holds {@link WEBHOOK_TOKENS_PER_ACCOUNT_MAX} active tokens.
 */
export const WEBHOOK_TOKEN_CREATE_REFUSALS = [
  'computer_not_paired',
  'too_many_tokens',
] as const;

export type WebhookTokenCreateRefusal =
  (typeof WEBHOOK_TOKEN_CREATE_REFUSALS)[number];

/**
 * The new token and its value, shown once and never readable again, or why
 * it wasn't created.
 */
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

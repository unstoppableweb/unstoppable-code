import { z } from 'zod';
import { slackLinkComputerSchema } from './account-slack-link';

export const ACCOUNT_TELEGRAM_LINKS_PATH = '/api/v1/settings/telegram-links';

export const ACCOUNT_TELEGRAM_LINK_STARTS_PATH = `${ACCOUNT_TELEGRAM_LINKS_PATH}/starts`;

export function accountTelegramLinkPath(linkId: string): string {
  return `${ACCOUNT_TELEGRAM_LINKS_PATH}/${encodeURIComponent(linkId)}`;
}

export function accountTelegramLinkPausedPath(linkId: string): string {
  return `${accountTelegramLinkPath(linkId)}/paused`;
}

export const TELEGRAM_LINK_TOKEN_TTL_MS = 10 * 60_000;

export const TELEGRAM_LINK_UNAVAILABLE_REASONS = [
  'not_configured',
  'client_disabled',
  'personal_account_required',
  'entitlement_denied',
  'entitlement_unavailable',
  'device_relay_not_configured',
] as const;

export type TelegramLinkUnavailableReason =
  (typeof TELEGRAM_LINK_UNAVAILABLE_REASONS)[number];

export const TELEGRAM_LINK_ATTENTION_REASONS = [
  'not_enabled',
  'account_inactive',
  'connection_invalid',
  'client_disabled',
  'desktop_unpaired',
] as const;

export type TelegramLinkAttentionReason =
  (typeof TELEGRAM_LINK_ATTENTION_REASONS)[number];

export const TELEGRAM_LINK_STATUSES = [
  'active',
  'paused',
  'needs_attention',
] as const;

export type TelegramLinkStatus = (typeof TELEGRAM_LINK_STATUSES)[number];

export const telegramLinkComputerSchema = slackLinkComputerSchema;

export type TelegramLinkComputer = z.infer<typeof telegramLinkComputerSchema>;

export const telegramAccountLinkSchema = z.looseObject({
  linkId: z.string().min(1),
  accountName: z.string(),
  computer: telegramLinkComputerSchema,
  status: z.enum(TELEGRAM_LINK_STATUSES),
  attentionReason: z.enum(TELEGRAM_LINK_ATTENTION_REASONS).nullable(),
  linkedAt: z.string().min(1),
});

export type TelegramAccountLink = z.infer<typeof telegramAccountLinkSchema>;

export const accountTelegramLinksSchema = z.looseObject({
  available: z.boolean(),
  unavailableReason: z.enum(TELEGRAM_LINK_UNAVAILABLE_REASONS).nullable(),
  botUsername: z.string(),
  links: z.array(telegramAccountLinkSchema),
  computers: z.array(telegramLinkComputerSchema),
});

export type AccountTelegramLinks = z.infer<typeof accountTelegramLinksSchema>;

export const accountTelegramLinkInputSchema = z.strictObject({
  linkId: z.string().uuid(),
});

export type AccountTelegramLinkInput = z.infer<
  typeof accountTelegramLinkInputSchema
>;

export const accountTelegramLinkPauseInputSchema = z.strictObject({
  linkId: z.string().uuid(),
  paused: z.boolean(),
});

export type AccountTelegramLinkPauseInput = z.infer<
  typeof accountTelegramLinkPauseInputSchema
>;

export const accountTelegramLinkStartInputSchema = z.strictObject({
  remoteId: z.string().min(1).max(64),
});

export type AccountTelegramLinkStartInput = z.infer<
  typeof accountTelegramLinkStartInputSchema
>;

export const TELEGRAM_LINK_START_REFUSALS = [
  'computer_not_paired',
  'too_many_attempts',
] as const;

export type TelegramLinkStartRefusal =
  (typeof TELEGRAM_LINK_START_REFUSALS)[number];

export const accountTelegramLinkStartResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    url: z.string().url().max(256),
    expiresAt: z.string().min(1),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(TELEGRAM_LINK_START_REFUSALS),
  }),
]);

export type AccountTelegramLinkStartResult = z.infer<
  typeof accountTelegramLinkStartResultSchema
>;

export const accountTelegramLinkMoveInputSchema = z.strictObject({
  linkId: z.string().uuid(),
  remoteId: z.string().min(1).max(64),
});

export type AccountTelegramLinkMoveInput = z.infer<
  typeof accountTelegramLinkMoveInputSchema
>;

export const TELEGRAM_LINK_MOVE_REFUSALS = [
  'computer_not_paired',
  'failed',
] as const;

export type TelegramLinkMoveRefusal =
  (typeof TELEGRAM_LINK_MOVE_REFUSALS)[number];

export const accountTelegramLinkMoveResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(TELEGRAM_LINK_MOVE_REFUSALS),
  }),
]);

export type AccountTelegramLinkMoveResult = z.infer<
  typeof accountTelegramLinkMoveResultSchema
>;

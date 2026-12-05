import { z } from 'zod';
import { slackLinkComputerSchema } from './account-slack-link';

/**
 * Settings → Connections → Messaging apps → Telegram (CAN-9005): the
 * person's Telegram account link. One Telegram account reaches one computer
 * paired for agents, through a first-party "Telegram" agent connection, and
 * an account holds at most one Telegram link (CAN-9002 decision).
 *
 * Connecting is a deep link: `account.telegram.link.start` makes a one-time,
 * ten-minute token for the computer the person picked and answers the
 * `t.me/<bot>?start=<token>` link. The person opens it and taps Start; the
 * bot receives the token with their Telegram id and links that id to the
 * account that made the token. No phone number is involved. The section
 * then reads again until the link appears.
 *
 * The read reports, for each active link, the status the dispatch resolver
 * would act on, so the panel and the resolver can't disagree.
 */

/** The Telegram link settings API path, for the web route and both hosts. */
export const ACCOUNT_TELEGRAM_LINKS_PATH = '/api/v1/settings/telegram-links';

/** `account.telegram.link.start`: a deep link for one computer. */
export const ACCOUNT_TELEGRAM_LINK_STARTS_PATH = `${ACCOUNT_TELEGRAM_LINKS_PATH}/starts`;

/** One link's path; `linkId` is the link's external id. */
export function accountTelegramLinkPath(linkId: string): string {
  return `${ACCOUNT_TELEGRAM_LINKS_PATH}/${encodeURIComponent(linkId)}`;
}

/** Where one link's paused state is set. */
export function accountTelegramLinkPausedPath(linkId: string): string {
  return `${accountTelegramLinkPath(linkId)}/paused`;
}

/** How long a deep link works, in milliseconds. */
export const TELEGRAM_LINK_TOKEN_TTL_MS = 10 * 60_000;

/**
 * Why linking is unavailable for this account. `not_configured`: this
 * deployment has no Telegram bot. `client_disabled`: Telegram links are
 * switched off for everyone. The rest are the hosted Remote Control
 * admission refusals pairing a computer would hit.
 */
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

/**
 * Why an active link can't carry messages right now, as the resolver would
 * refuse it. `desktop_unpaired`: the computer is no longer paired for agents.
 */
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

/** A computer a link may use: the same shape Slack's links report. */
export const telegramLinkComputerSchema = slackLinkComputerSchema;

export type TelegramLinkComputer = z.infer<typeof telegramLinkComputerSchema>;

export const telegramAccountLinkSchema = z.looseObject({
  linkId: z.string().min(1),
  /**
   * The Telegram account's `@username`, else its name, as Telegram reports
   * it now; empty when Telegram didn't say. Never show the numeric id.
   */
  accountName: z.string(),
  computer: telegramLinkComputerSchema,
  status: z.enum(TELEGRAM_LINK_STATUSES),
  /** Set only when `status` is `needs_attention`. */
  attentionReason: z.enum(TELEGRAM_LINK_ATTENTION_REASONS).nullable(),
  /** ISO 8601. */
  linkedAt: z.string().min(1),
});

export type TelegramAccountLink = z.infer<typeof telegramAccountLinkSchema>;

export const accountTelegramLinksSchema = z.looseObject({
  available: z.boolean(),
  /** Set only when `available` is false. */
  unavailableReason: z.enum(TELEGRAM_LINK_UNAVAILABLE_REASONS).nullable(),
  /** The bot's username, without the `@`; empty where there is no bot. */
  botUsername: z.string(),
  /** The active link, newest first; at most one. */
  links: z.array(telegramAccountLinkSchema),
  /** Computers paired for agents (not pending removal) a link may use. */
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

/** A computer paired for agents, by its remote id, to connect Telegram to. */
export const accountTelegramLinkStartInputSchema = z.strictObject({
  remoteId: z.string().min(1).max(64),
});

export type AccountTelegramLinkStartInput = z.infer<
  typeof accountTelegramLinkStartInputSchema
>;

/**
 * Why no deep link was made. `computer_not_paired`: the computer isn't the
 * account's, or isn't paired for agents. `too_many_attempts`: too many
 * unfinished connects for this account. Where Telegram isn't offered the
 * operation answers not found, as the read does.
 */
export const TELEGRAM_LINK_START_REFUSALS = [
  'computer_not_paired',
  'too_many_attempts',
] as const;

export type TelegramLinkStartRefusal =
  (typeof TELEGRAM_LINK_START_REFUSALS)[number];

export const accountTelegramLinkStartResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    /** `https://t.me/<bot>?start=<token>`: works once, for ten minutes. */
    url: z.string().url().max(256),
    /** ISO 8601. */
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

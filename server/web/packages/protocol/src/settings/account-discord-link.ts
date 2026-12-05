import { z } from 'zod';

/**
 * Settings → Connections → Messaging apps → Discord (CAN-9007): the person's
 * Discord account link. A link ties one Discord user, proven by Discord
 * sign-in with the `identify` scope alone, to this account and one computer
 * paired for agents, through a first-party "Discord" agent connection. One
 * Discord user reaches one computer; Change computer moves it.
 *
 * Connect is a settings write (`account.discord.link.start`) that returns
 * Discord's authorize URL for one computer. Either host opens it in the
 * browser, and the callback links the Discord user only for the signed-in
 * account that started it. The read reports each active link with the
 * status the message resolver would act on, so the panel and the resolver
 * can't disagree.
 */

/** The Discord link settings API path, for the web route and both hosts. */
export const ACCOUNT_DISCORD_LINKS_PATH = '/api/v1/settings/discord-links';

/** `account.discord.link.start`: Discord's authorize URL for one computer. */
export const ACCOUNT_DISCORD_LINK_START_PATH = `${ACCOUNT_DISCORD_LINKS_PATH}/start`;

/** Where Discord sends the person back after sign-in. */
export const DISCORD_LINK_CALLBACK_PATH = '/api/v1/discord/link/callback';

/** Discord's interactions endpoint for `/ask`. */
export const DISCORD_INTERACTIONS_PATH = '/api/v1/discord/interactions';

/** One link's path; `linkId` is the link's external id. */
export function accountDiscordLinkPath(linkId: string): string {
  return `${ACCOUNT_DISCORD_LINKS_PATH}/${encodeURIComponent(linkId)}`;
}

/** Where one link's paused state is set. */
export function accountDiscordLinkPausedPath(linkId: string): string {
  return `${accountDiscordLinkPath(linkId)}/paused`;
}

/**
 * Why linking is unavailable for this account. `not_configured`: this
 * deployment has no Discord bot. `client_disabled`: Discord links are
 * switched off for everyone. The rest are the hosted Remote Control
 * admission refusals pairing a computer would hit.
 */
export const DISCORD_LINK_UNAVAILABLE_REASONS = [
  'not_configured',
  'client_disabled',
  'personal_account_required',
  'entitlement_denied',
  'entitlement_unavailable',
  'device_relay_not_configured',
] as const;

export type DiscordLinkUnavailableReason =
  (typeof DISCORD_LINK_UNAVAILABLE_REASONS)[number];

/**
 * Why an active link can't carry messages right now, as the resolver would
 * refuse it. `desktop_unpaired`: the computer is no longer paired for
 * agents. The others mean the connection can't be used.
 */
export const DISCORD_LINK_ATTENTION_REASONS = [
  'not_enabled',
  'account_inactive',
  'connection_invalid',
  'client_disabled',
  'desktop_unpaired',
] as const;

export type DiscordLinkAttentionReason =
  (typeof DISCORD_LINK_ATTENTION_REASONS)[number];

export const DISCORD_LINK_STATUSES = [
  'active',
  'paused',
  'needs_attention',
] as const;

export type DiscordLinkStatus = (typeof DISCORD_LINK_STATUSES)[number];

export const discordLinkComputerSchema = z.looseObject({
  /** The computer's remote id, as connection policies store it. */
  remoteId: z.string().min(1),
  name: z.string(),
  online: z.boolean(),
  /** The computer's relay device id, so a desktop can tell which is itself. */
  deviceId: z.string().min(1).nullable().optional(),
});

export type DiscordLinkComputer = z.infer<typeof discordLinkComputerSchema>;

export const discordAccountLinkSchema = z.looseObject({
  linkId: z.string().min(1),
  /**
   * The Discord account's name as Discord reports it now; empty when it
   * couldn't be read. Never show the Discord user id in its place.
   */
  username: z.string(),
  computer: discordLinkComputerSchema,
  status: z.enum(DISCORD_LINK_STATUSES),
  /** Set only when `status` is `needs_attention`. */
  attentionReason: z.enum(DISCORD_LINK_ATTENTION_REASONS).nullable(),
  /** ISO 8601. */
  linkedAt: z.string().min(1),
});

export type DiscordAccountLink = z.infer<typeof discordAccountLinkSchema>;

export const accountDiscordLinksSchema = z.looseObject({
  available: z.boolean(),
  /** Set only when `available` is false. */
  unavailableReason: z.enum(DISCORD_LINK_UNAVAILABLE_REASONS).nullable(),
  /**
   * The bot's "Add to Discord" link, asking only for the permissions the bot
   * needs; null when this deployment has no bot.
   */
  installUrl: z.string().url().nullable(),
  /** Active links, newest first. At most one: one Discord user per account. */
  links: z.array(discordAccountLinkSchema),
  /** Computers paired for agents (not pending removal) a link may use. */
  computers: z.array(discordLinkComputerSchema),
});

export type AccountDiscordLinks = z.infer<typeof accountDiscordLinksSchema>;

export const accountDiscordLinkInputSchema = z.strictObject({
  linkId: z.string().uuid(),
});

export type AccountDiscordLinkInput = z.infer<
  typeof accountDiscordLinkInputSchema
>;

/** Pause or Resume: the link's own "Discord" connection. */
export const accountDiscordLinkPauseInputSchema = z.strictObject({
  linkId: z.string().uuid(),
  paused: z.boolean(),
});

export type AccountDiscordLinkPauseInput = z.infer<
  typeof accountDiscordLinkPauseInputSchema
>;

/** A computer paired for agents, by its remote id, to connect Discord to. */
export const accountDiscordLinkStartInputSchema = z.strictObject({
  remoteId: z.string().min(1).max(64),
});

export type AccountDiscordLinkStartInput = z.infer<
  typeof accountDiscordLinkStartInputSchema
>;

/**
 * Why Connect didn't start. `computer_not_paired`: the computer isn't the
 * account's, or isn't paired for agents. `too_many_attempts`: too many
 * unfinished connects for this account. Where Discord isn't offered the
 * operation answers not found, as the read does.
 */
export const DISCORD_LINK_START_REFUSALS = [
  'computer_not_paired',
  'too_many_attempts',
] as const;

export type DiscordLinkStartRefusal =
  (typeof DISCORD_LINK_START_REFUSALS)[number];

/** Discord's authorize URL, single use for 10 minutes, or why there is none. */
export const accountDiscordLinkStartResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), authorizeUrl: z.string().url() }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(DISCORD_LINK_START_REFUSALS),
  }),
]);

export type AccountDiscordLinkStartResult = z.infer<
  typeof accountDiscordLinkStartResultSchema
>;

/** Points the link at another of the person's computers paired for agents. */
export const accountDiscordLinkMoveInputSchema = z.strictObject({
  linkId: z.string().uuid(),
  remoteId: z.string().min(1).max(64),
});

export type AccountDiscordLinkMoveInput = z.infer<
  typeof accountDiscordLinkMoveInputSchema
>;

export const DISCORD_LINK_MOVE_REFUSALS = [
  'computer_not_paired',
  'failed',
] as const;

export type DiscordLinkMoveRefusal =
  (typeof DISCORD_LINK_MOVE_REFUSALS)[number];

export const accountDiscordLinkMoveResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(DISCORD_LINK_MOVE_REFUSALS),
  }),
]);

export type AccountDiscordLinkMoveResult = z.infer<
  typeof accountDiscordLinkMoveResultSchema
>;

/**
 * Where the callback sends the person: the Connections page with
 * `?discord=<outcome>`.
 */
export const DISCORD_LINK_OUTCOMES = [
  'linked',
  'cancelled',
  'failed',
  'expired',
  'unavailable',
  'wrong_account',
] as const;

export type DiscordLinkOutcome = (typeof DISCORD_LINK_OUTCOMES)[number];

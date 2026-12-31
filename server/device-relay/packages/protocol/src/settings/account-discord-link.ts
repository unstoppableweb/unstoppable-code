import { z } from 'zod';

export const ACCOUNT_DISCORD_LINKS_PATH = '/api/v1/settings/discord-links';

export const ACCOUNT_DISCORD_LINK_START_PATH = `${ACCOUNT_DISCORD_LINKS_PATH}/start`;

export const DISCORD_LINK_CALLBACK_PATH = '/api/v1/discord/link/callback';

export const DISCORD_INTERACTIONS_PATH = '/api/v1/discord/interactions';

export function accountDiscordLinkPath(linkId: string): string {
  return `${ACCOUNT_DISCORD_LINKS_PATH}/${encodeURIComponent(linkId)}`;
}

export function accountDiscordLinkPausedPath(linkId: string): string {
  return `${accountDiscordLinkPath(linkId)}/paused`;
}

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
  remoteId: z.string().min(1),
  name: z.string(),
  online: z.boolean(),
  deviceId: z.string().min(1).nullable().optional(),
});

export type DiscordLinkComputer = z.infer<typeof discordLinkComputerSchema>;

export const discordAccountLinkSchema = z.looseObject({
  linkId: z.string().min(1),
  username: z.string(),
  computer: discordLinkComputerSchema,
  status: z.enum(DISCORD_LINK_STATUSES),
  attentionReason: z.enum(DISCORD_LINK_ATTENTION_REASONS).nullable(),
  linkedAt: z.string().min(1),
});

export type DiscordAccountLink = z.infer<typeof discordAccountLinkSchema>;

export const accountDiscordLinksSchema = z.looseObject({
  available: z.boolean(),
  unavailableReason: z.enum(DISCORD_LINK_UNAVAILABLE_REASONS).nullable(),
  installUrl: z.string().url().nullable(),
  links: z.array(discordAccountLinkSchema),
  computers: z.array(discordLinkComputerSchema),
});

export type AccountDiscordLinks = z.infer<typeof accountDiscordLinksSchema>;

export const accountDiscordLinkInputSchema = z.strictObject({
  linkId: z.string().uuid(),
});

export type AccountDiscordLinkInput = z.infer<
  typeof accountDiscordLinkInputSchema
>;

export const accountDiscordLinkPauseInputSchema = z.strictObject({
  linkId: z.string().uuid(),
  paused: z.boolean(),
});

export type AccountDiscordLinkPauseInput = z.infer<
  typeof accountDiscordLinkPauseInputSchema
>;

export const accountDiscordLinkStartInputSchema = z.strictObject({
  remoteId: z.string().min(1).max(64),
});

export type AccountDiscordLinkStartInput = z.infer<
  typeof accountDiscordLinkStartInputSchema
>;

export const DISCORD_LINK_START_REFUSALS = [
  'computer_not_paired',
  'too_many_attempts',
] as const;

export type DiscordLinkStartRefusal =
  (typeof DISCORD_LINK_START_REFUSALS)[number];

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

export const DISCORD_LINK_OUTCOMES = [
  'linked',
  'cancelled',
  'failed',
  'expired',
  'unavailable',
  'wrong_account',
] as const;

export type DiscordLinkOutcome = (typeof DISCORD_LINK_OUTCOMES)[number];

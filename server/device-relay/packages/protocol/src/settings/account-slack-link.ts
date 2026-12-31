import { z } from 'zod';

export const ACCOUNT_SLACK_LINKS_PATH = '/api/v1/settings/slack-links';

export const ACCOUNT_SLACK_LINK_INTENTS_PATH = `${ACCOUNT_SLACK_LINKS_PATH}/intents`;

export const SLACK_CONNECT_HANDOFF_PATH = '/slack/connect';

export function slackConnectHandoffPath(intent: string): string {
  return `${SLACK_CONNECT_HANDOFF_PATH}?intent=${encodeURIComponent(intent)}`;
}

export function accountSlackLinkPath(linkId: string): string {
  return `${ACCOUNT_SLACK_LINKS_PATH}/${encodeURIComponent(linkId)}`;
}

export function accountSlackLinkPausedPath(linkId: string): string {
  return `${accountSlackLinkPath(linkId)}/paused`;
}

export const SLACK_LINK_UNAVAILABLE_REASONS = [
  'not_configured',
  'client_disabled',
  'personal_account_required',
  'entitlement_denied',
  'entitlement_unavailable',
  'device_relay_not_configured',
] as const;

export type SlackLinkUnavailableReason =
  (typeof SLACK_LINK_UNAVAILABLE_REASONS)[number];

export const SLACK_LINK_ATTENTION_REASONS = [
  'not_installed',
  'not_enabled',
  'account_inactive',
  'connection_invalid',
  'client_disabled',
  'desktop_unpaired',
] as const;

export type SlackLinkAttentionReason =
  (typeof SLACK_LINK_ATTENTION_REASONS)[number];

export const SLACK_LINK_STATUSES = [
  'active',
  'paused',
  'needs_attention',
] as const;

export type SlackLinkStatus = (typeof SLACK_LINK_STATUSES)[number];

export const slackLinkComputerSchema = z.looseObject({
  remoteId: z.string().min(1),
  name: z.string(),
  online: z.boolean(),
  deviceId: z.string().min(1).nullable().optional(),
});

export type SlackLinkComputer = z.infer<typeof slackLinkComputerSchema>;

export const slackAccountLinkSchema = z.looseObject({
  linkId: z.string().min(1),
  workspaceName: z.string(),
  workspaceId: z.string().min(1),
  computer: slackLinkComputerSchema,
  status: z.enum(SLACK_LINK_STATUSES),
  attentionReason: z.enum(SLACK_LINK_ATTENTION_REASONS).nullable(),
  linkedAt: z.string().min(1),
});

export type SlackAccountLink = z.infer<typeof slackAccountLinkSchema>;

export const accountSlackLinksSchema = z.looseObject({
  available: z.boolean(),
  unavailableReason: z.enum(SLACK_LINK_UNAVAILABLE_REASONS).nullable(),
  links: z.array(slackAccountLinkSchema),
  computers: z.array(slackLinkComputerSchema),
});

export type AccountSlackLinks = z.infer<typeof accountSlackLinksSchema>;

export const accountSlackLinkInputSchema = z.strictObject({
  linkId: z.string().uuid(),
});

export type AccountSlackLinkInput = z.infer<typeof accountSlackLinkInputSchema>;

export const accountSlackLinkPauseInputSchema = z.strictObject({
  linkId: z.string().uuid(),
  paused: z.boolean(),
});

export type AccountSlackLinkPauseInput = z.infer<
  typeof accountSlackLinkPauseInputSchema
>;

export const accountSlackLinkIntentInputSchema = z.strictObject({
  remoteId: z.string().min(1).max(64),
});

export type AccountSlackLinkIntentInput = z.infer<
  typeof accountSlackLinkIntentInputSchema
>;

export const SLACK_LINK_INTENT_REFUSALS = [
  'computer_not_paired',
  'too_many_attempts',
] as const;

export type SlackLinkIntentRefusal =
  (typeof SLACK_LINK_INTENT_REFUSALS)[number];

export const accountSlackLinkIntentResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), intent: z.string().min(16).max(256) }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(SLACK_LINK_INTENT_REFUSALS),
  }),
]);

export type AccountSlackLinkIntentResult = z.infer<
  typeof accountSlackLinkIntentResultSchema
>;

export const accountSlackLinkMoveInputSchema = z.strictObject({
  linkId: z.string().uuid(),
  remoteId: z.string().min(1).max(64),
});

export type AccountSlackLinkMoveInput = z.infer<
  typeof accountSlackLinkMoveInputSchema
>;

export const SLACK_LINK_MOVE_REFUSALS = [
  'computer_not_paired',
  'failed',
] as const;

export type SlackLinkMoveRefusal = (typeof SLACK_LINK_MOVE_REFUSALS)[number];

export const accountSlackLinkMoveResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(SLACK_LINK_MOVE_REFUSALS),
  }),
]);

export type AccountSlackLinkMoveResult = z.infer<
  typeof accountSlackLinkMoveResultSchema
>;

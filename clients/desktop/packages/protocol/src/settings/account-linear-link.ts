import { z } from 'zod';
import {
  DEFAULT_BOT_TRIGGER_LABEL_PATTERN,
  isBotTriggerLabel,
} from '../bots/bot-triggers';

export const LINEAR_APP_NAME = 'Unstoppable';

export const ACCOUNT_LINEAR_LINKS_PATH = '/api/v1/settings/linear-links';

export const ACCOUNT_LINEAR_LINK_START_PATH = `${ACCOUNT_LINEAR_LINKS_PATH}/start`;

export const LINEAR_LINK_CALLBACK_PATH = '/api/v1/linear/link/callback';

export function accountLinearLinkPath(linkId: string): string {
  return `${ACCOUNT_LINEAR_LINKS_PATH}/${encodeURIComponent(linkId)}`;
}

export const LINEAR_LINK_UNAVAILABLE_REASONS = [
  'not_offered',
  'client_disabled',
  'personal_account_required',
  'entitlement_denied',
  'entitlement_unavailable',
  'device_relay_not_configured',
] as const;

export type LinearLinkUnavailableReason =
  (typeof LINEAR_LINK_UNAVAILABLE_REASONS)[number];

export const LINEAR_LINK_ATTENTION_REASONS = [
  'not_enabled',
  'account_inactive',
  'connection_invalid',
  'client_disabled',
  'desktop_unpaired',
] as const;

export type LinearLinkAttentionReason =
  (typeof LINEAR_LINK_ATTENTION_REASONS)[number];

export const linearAccountLinkSchema = z.looseObject({
  linkId: z.string().min(1),
  workspaceName: z.string(),
  computer: z.looseObject({
    remoteId: z.string().min(1),
    name: z.string(),
  }),
  status: z.enum(['active', 'needs_attention']),
  attentionReason: z.enum(LINEAR_LINK_ATTENTION_REASONS).nullable(),
  linkedAt: z.string().min(1),
  appInstalled: z.boolean().optional(),
});

export type LinearAccountLink = z.infer<typeof linearAccountLinkSchema>;

export const linearLinkComputerSchema = z.looseObject({
  remoteId: z.string().min(1),
  name: z.string(),
  online: z.boolean(),
  deviceId: z.string().min(1).nullable().optional(),
});

export type LinearLinkComputer = z.infer<typeof linearLinkComputerSchema>;

export const accountLinearLinksSchema = z.looseObject({
  available: z.boolean(),
  unavailableReason: z.enum(LINEAR_LINK_UNAVAILABLE_REASONS).nullable(),
  links: z.array(linearAccountLinkSchema),
  computers: z.array(linearLinkComputerSchema).optional(),
  connectPending: z.boolean().optional(),
});

export type AccountLinearLinks = z.infer<typeof accountLinearLinksSchema>;

export const accountLinearLinkStartInputSchema = z.strictObject({
  remoteId: z.string().min(1).max(64),
});

export type AccountLinearLinkStartInput = z.infer<
  typeof accountLinearLinkStartInputSchema
>;

export const LINEAR_LINK_START_REFUSALS = [
  'computer_not_paired',
  'too_many_attempts',
] as const;

export const accountLinearLinkStartResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), authorizeUrl: z.string().url() }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(LINEAR_LINK_START_REFUSALS),
  }),
]);

export type AccountLinearLinkStartResult = z.infer<
  typeof accountLinearLinkStartResultSchema
>;

export const accountLinearLinkInputSchema = z.strictObject({
  linkId: z.string().uuid(),
});

export type AccountLinearLinkInput = z.infer<
  typeof accountLinearLinkInputSchema
>;

export const LINEAR_LINK_OUTCOMES = [
  'linked',
  'cancelled',
  'failed',
  'expired',
  'unavailable',
  'wrong_account',
  'linked_elsewhere',
] as const;

export type LinearLinkOutcome = (typeof LINEAR_LINK_OUTCOMES)[number];

export const ACCOUNT_LINEAR_LABELS_PATH = `${ACCOUNT_LINEAR_LINKS_PATH}/labels`;

export const LINEAR_LABELS_MAX = 250;

export const accountLinearLabelsSchema = z.looseObject({
  labels: z.array(z.string().refine(isBotTriggerLabel)).max(LINEAR_LABELS_MAX),
});

export type AccountLinearLabels = z.infer<typeof accountLinearLabelsSchema>;

export const accountLinearLabelEnsureInputSchema = z.strictObject({
  name: z.string().regex(DEFAULT_BOT_TRIGGER_LABEL_PATTERN),
});

export type AccountLinearLabelEnsureInput = z.infer<
  typeof accountLinearLabelEnsureInputSchema
>;

export const LINEAR_LABEL_ENSURE_REFUSALS = [
  'not_connected',
  'refused',
  'unreachable',
  'too_many_requests',
] as const;

export const accountLinearLabelEnsureResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(LINEAR_LABEL_ENSURE_REFUSALS),
  }),
]);

export type AccountLinearLabelEnsureResult = z.infer<
  typeof accountLinearLabelEnsureResultSchema
>;

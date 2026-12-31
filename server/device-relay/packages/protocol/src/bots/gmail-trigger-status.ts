import { z } from 'zod';

export const GmailTriggerOutcomeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ok'), caughtUp: z.boolean() }),
  z.strictObject({ kind: z.literal('needs_bot_modes') }),
  z.strictObject({ kind: z.literal('usage_limit') }),
  z.strictObject({ kind: z.literal('no_gmail_tool') }),
  z.strictObject({
    kind: z.literal('not_connected'),
    reason: z.enum(['own_sign_in', 'api_key', 'gmail_not_linked']),
  }),
  z.strictObject({
    kind: z.literal('error'),
    reason: z.enum([
      'model_blocked',
      'failed',
      'unverified',
      'unreadable',
      'cancelled',
      'state',
    ]),
  }),
]);
export type GmailTriggerOutcome = z.output<typeof GmailTriggerOutcomeSchema>;

export const GmailTriggerStatusSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('off') }),
  z.strictObject({ state: z.literal('needs_bot_modes') }),
  z.strictObject({ state: z.literal('usage_limit') }),
  z.strictObject({ state: z.literal('unchecked') }),
  z.strictObject({
    state: z.literal('checked'),
    outcome: GmailTriggerOutcomeSchema,
    checkedAt: z.iso.datetime(),
    stale: z.boolean(),
    failing: z.boolean(),
    skipped: z.boolean(),
    labelsOverLimit: z.boolean(),
    searchFailed: z.boolean(),
  }),
]);
export type GmailTriggerStatus = z.output<typeof GmailTriggerStatusSchema>;

export type GmailTriggerStatusReply =
  | GmailTriggerStatus
  | { readonly state: 'unavailable' };

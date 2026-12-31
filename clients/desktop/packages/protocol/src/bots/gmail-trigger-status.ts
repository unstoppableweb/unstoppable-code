import { z } from 'zod';

/**
 * The Gmail poller's status as a window or the web Portal reads it
 * (CAN-10506, Gmail Bots G5). One poller serves every Bot on a computer, so
 * this is the computer's, not a Bot's.
 *
 * Closed at every level: fixed kinds, reasons and booleans, and one ISO
 * time. Nothing in it can carry mail, a filter or error text.
 *
 * - `off`: Bot triggers are off on the computer.
 * - `needs_bot_modes`, `usage_limit`: the computer's switches now, whatever
 *   the last poll found.
 * - `unchecked`: no readable last poll yet.
 * - `checked`: the last poll's outcome. `stale` when it is older than the
 *   poller's interval allows (or in the future); `failing` after 3 failed
 *   polls in a row.
 */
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
    /** Some mail was over the per-poll limits. */
    skipped: z.boolean(),
    /** More than 5 distinct labels: the later ones aren't searched. */
    labelsOverLimit: z.boolean(),
    /** One search failed while others were read. */
    searchFailed: z.boolean(),
  }),
]);
export type GmailTriggerStatus = z.output<typeof GmailTriggerStatusSchema>;

/**
 * A window's read or check now: the status, or `unavailable` for anything
 * but this computer's own window with Bots on and an empty request.
 */
export type GmailTriggerStatusReply =
  | GmailTriggerStatus
  | { readonly state: 'unavailable' };

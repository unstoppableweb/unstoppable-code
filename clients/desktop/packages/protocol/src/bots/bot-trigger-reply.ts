/**
 * The Bot's answer to a Linear trigger, posted back by the app (CAN-10221,
 * S6c). The member's computer sends it, authenticated by its own key, for
 * one event the cloud delivered to that account; the cloud posts it as one
 * comment by the Unstoppable app user on the issue that event came from.
 * The request names the event only: never an issue, workspace or Bot.
 * Each delivered event gets at most one comment, ever, so a resend after a
 * lost answer reports `posted` again and posts nothing new. Pure: no I/O.
 */
import { z } from 'zod';

export const BOT_TRIGGER_REPLY_PATH = '/api/v1/linear/replies';

/** The most characters a reply's text carries. */
export const BOT_TRIGGER_REPLY_TEXT_MAX = 10_000;

export const BotTriggerReplyRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** The event's key, as the cloud delivered it (`bot-triggers:deliver`). */
  dedupeKey: z.string().min(1).max(512),
  text: z.string().min(1).max(BOT_TRIGGER_REPLY_TEXT_MAX),
});

export type BotTriggerReplyRequest = z.infer<
  typeof BotTriggerReplyRequestSchema
>;

/**
 * - `posted`: the comment is on the issue (now, or from an earlier call).
 * - `not_found`: no Linear event of this account's was delivered under that
 *   key (or it is older than the cloud keeps events).
 * - `not_linked`: the account's Linear link for that person and workspace
 *   has ended.
 * - `not_installed`: the workspace has no Unstoppable app now.
 * - `not_postable`: Linear refused the comment (the app can't see the
 *   issue, or it is gone).
 * - `unreachable`: Linear didn't answer; the same call may be made again.
 * - `too_many_requests`: try again later.
 * All but `unreachable` and `too_many_requests` are final.
 */
export const BOT_TRIGGER_REPLY_OUTCOMES = [
  'posted',
  'not_found',
  'not_linked',
  'not_installed',
  'not_postable',
  'unreachable',
  'too_many_requests',
] as const;

export type BotTriggerReplyOutcome =
  (typeof BOT_TRIGGER_REPLY_OUTCOMES)[number];

export const BotTriggerReplyResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  outcome: z.enum(BOT_TRIGGER_REPLY_OUTCOMES),
});

export type BotTriggerReplyResult = z.infer<typeof BotTriggerReplyResultSchema>;

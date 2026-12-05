// ---------------------------------------------------------------------------
// The follow-up window (CAN-7832, shared by CAN-9003): after the bot answers
// someone in a thread, their next messages there reach the Orchestrator
// without a mention, until they say "stop" or the window lapses.
// ---------------------------------------------------------------------------

/** How long after the bot's last reply a follow-up is still answered. */
export const CHANNEL_FOLLOW_UP_WINDOW_MS = 30 * 60_000;

/** The eligibility read's one row. */
export interface ChannelFollowUpWindow {
  /** The latest older mention isn't stopped; null when there is none. */
  readonly open: boolean | null;
  /** The bot's latest reply, result or pending send in the conversation. */
  readonly anchor: Date | null;
}

/** The rule applied to the eligibility read; pure, for the tests. */
export function isFollowUpEligible(
  window: ChannelFollowUpWindow,
  eventTime: Date,
): boolean {
  return (
    window.open === true &&
    window.anchor !== null &&
    eventTime.getTime() <= window.anchor.getTime() + CHANNEL_FOLLOW_UP_WINDOW_MS
  );
}

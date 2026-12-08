// ---------------------------------------------------------------------------
// Slack thread follow-ups (CAN-7832): who may keep talking to the bot in a
// thread without a new mention, and the stops that end that.
//
// There is no table of its own. A conversation is the Slack
// `channel_dispatches` rows for one team, app, channel, root thread and
// sender (`channel-tables/message-stores.ts`); each row's `source` says whether it sent a mention or a follow-up.
//
// - A message is eligible when the latest mention row older than it is not
//   stopped, and it was written no more than 30 minutes after the anchor: the
//   latest posted reply (`final_kind` `reply`), the latest posted result after
//   an acknowledgment (`result_kind` `reply`), the latest posted work-tracking
//   update (`channel_dispatch_updates.posted_at`; card edits don't count), or
//   the latest send still waiting for its reply or result. With no anchor it
//   is not eligible.
// - A stop marks the latest mention row older than the stop; the next mention
//   that reaches a send writes a new mention row, which reopens the window.
//   A ✋ on a reply, result or update post of a row still open also stops
//   the conversation's active work tracking and asks the waker to deliver
//   the stop (the card then says so).
//
// Every operation is one statement. Nothing here logs: callers log outcomes
// from a closed list, never which thread has a live conversation.
// ---------------------------------------------------------------------------

import 'server-only';

/** How long after the bot's last reply a follow-up is still answered. */
export const SLACK_FOLLOW_UP_WINDOW_MS = 30 * 60_000;

/** One person's conversation with the bot in one thread. */
export interface SlackConversationKey {
  readonly teamId: string;
  readonly appId: string;
  readonly channelId: string;
  /** The root of the thread; a top-level mention's own `ts`. */
  readonly threadTs: string;
  readonly senderUserId: string;
}

/** The message being judged. */
export interface SlackFollowUpMessage {
  /** Its Slack `ts`: only mentions older than it count. */
  readonly messageTs: string;
  /** Slack's `event_time`, whole seconds. */
  readonly eventTime: Date;
}

/** A ✋ on one of the bot's replies. */
export interface SlackFollowUpReactionStop {
  readonly teamId: string;
  readonly appId: string;
  readonly channelId: string;
  /**
   * The reacted message: a row's `final_message_ts` or `result_message_ts`,
   * or one of its update posts' `message_ts`.
   */
  readonly replyTs: string;
  /** Only the asker's own reaction matches. */
  readonly reactorUserId: string;
  /** The reaction's `event_time`: only mentions before it are stopped. */
  readonly eventTime: Date;
  readonly now: Date;
}

/** What the events endpoint uses. */
export interface SlackFollowUpIngressStore {
  isEligible(
    key: SlackConversationKey,
    message: SlackFollowUpMessage,
  ): Promise<boolean>;
  /** Stops the asker's conversation that owns the reply; a miss is a no-op. */
  stopByReaction(input: SlackFollowUpReactionStop): Promise<void>;
}

/** What the dispatch worker uses. */
export interface SlackFollowUpDispatchStore {
  isEligible(
    key: SlackConversationKey,
    message: SlackFollowUpMessage,
  ): Promise<boolean>;
  /**
   * Stops the conversation's latest mention older than `beforeMessageTs`,
   * keeping an earlier stop's time; no mention row is a no-op.
   */
  stopConversation(
    key: SlackConversationKey,
    beforeMessageTs: string,
    now: Date,
  ): Promise<void>;
}

export interface SlackFollowUpStore
  extends SlackFollowUpIngressStore, SlackFollowUpDispatchStore {}

/** The eligibility read's one row. */
export interface SlackFollowUpWindow {
  /** The latest older mention isn't stopped; null when there is none. */
  readonly open: boolean | null;
  readonly anchor: Date | null;
}

/** The rule applied to the eligibility read; pure, for the tests. */
export function isSlackFollowUpEligible(
  window: SlackFollowUpWindow,
  eventTime: Date,
): boolean {
  return (
    window.open === true &&
    window.anchor !== null &&
    eventTime.getTime() <= window.anchor.getTime() + SLACK_FOLLOW_UP_WINDOW_MS
  );
}

/**
 * The upper `ts` bound for a reaction: anything posted before the second
 * after its `event_time`, which Slack sends in whole seconds.
 */
export function slackReactionTsBound(eventTime: Date): string {
  return String(Math.floor(eventTime.getTime() / 1000) + 1);
}

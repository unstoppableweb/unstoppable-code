// ---------------------------------------------------------------------------
// Slack thread follow-ups (CAN-7832) and ambient replies (CAN-9801): who may
// keep talking to an agent in a thread without a new mention, and the stops
// that end that.
//
// A conversation is the Slack `channel_dispatches` rows for one team, app,
// channel, root thread and owner (`channel-tables/message-stores.ts`): the
// owner is the row's `owner_id`, or its sender when that is null. Each row's
// `source` says whether it sent a mention, a follow-up, an ambient message
// or a DM.
//
// - A thread reply that mentions nobody is routed by `routeThreadReply`, top
//   rule first:
//   1. The sender's own conversation, when the latest mention or ambient row
//      older than the message is not stopped, and the message was written no
//      more than 30 minutes after the anchor: the latest posted reply
//      (`final_kind` `reply`), the latest posted result after an
//      acknowledgment (`result_kind` `reply`), the latest posted
//      work-tracking update (`channel_dispatch_updates.posted_at`; card
//      edits don't count), or the latest send still waiting for its reply
//      or result. A follow-up, handled like a mention.
//   2. Otherwise, the agent of someone else whose post in the thread is the
//      most recent before the message, when the message was written no more
//      than 30 minutes after that owner's latest post, the thread's ambient
//      replies aren't stopped and the channel isn't shared with another
//      organization. An ambient message, for that owner.
//   3. Otherwise nothing: a person's own untagged post never wakes their
//      agent uninvited.
//   Every route also notes the message and its sender as the thread's latest
//   human message (`channel_threads`), in a thread an agent is in. An
//   ambient reply stays silent once someone other than its message's sender
//   wrote after it (`slackHumanAnsweredAfter`, CAN-9835): the sender adding
//   context is never an answer.
// - A stop marks the latest mention or ambient row of the stopper's
//   conversation older than the stop; the next one that reaches a send
//   writes a new row, which reopens the window. A ✋ on a reply, result or
//   update post of a row still open also stops the conversation's active
//   work tracking and asks the waker to deliver the stop (the card then says
//   so). Either stop, from anyone, also stops ambient replies in the whole
//   thread, for as long as the thread's state is kept (it is pruned with the
//   events, long after any window closed); a mention is still answered.
//
// Nothing here logs: callers log outcomes from a closed list, never which
// thread has a live conversation.
// ---------------------------------------------------------------------------

import 'server-only';
import type { SlackMessageOwner } from './event-store';
import { compareSlackTs } from './slack-ts';

/** How long after the bot's last reply a follow-up is still answered. */
export const SLACK_FOLLOW_UP_WINDOW_MS = 30 * 60_000;

/** One thread in one channel. */
export interface SlackThreadKey {
  readonly teamId: string;
  readonly appId: string;
  readonly channelId: string;
  /** The root of the thread; a top-level mention's own `ts`. */
  readonly threadTs: string;
}

/** One person's conversation with their agent in one thread. */
export interface SlackConversationKey extends SlackThreadKey {
  /** The conversation's owner: the sender of its mentions. */
  readonly senderUserId: string;
}

/** A thread reply that mentions nobody, to route (CAN-9801). */
export interface SlackThreadReply extends SlackConversationKey {
  readonly messageTs: string;
  /** Slack's `event_time`, whole seconds. */
  readonly eventTime: Date;
  /**
   * Whether the message may reach someone else's agent: false in a channel
   * shared with another organization (Slack Connect).
   */
  readonly ambientAllowed: boolean;
}

/** Where a thread reply that mentions nobody goes (CAN-9801). */
export type SlackThreadReplyRoute =
  /** The sender's own conversation: a follow-up. */
  | { readonly kind: 'follow_up' }
  /** Someone else's agent: an ambient message for its owner. */
  | { readonly kind: 'ambient'; readonly owner: SlackMessageOwner }
  | { readonly kind: 'none' };

/** An ambient message, re-checked under the dispatch claim (CAN-9801). */
export interface SlackAmbientMessage extends SlackThreadKey {
  readonly eventId: string;
  readonly messageTs: string;
  /** Its sender, whose own later messages never count as an answer. */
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

/** The people a message tags, to check for links (CAN-9802). */
export interface SlackTaggedPeople {
  readonly teamId: string;
  readonly appId: string;
  /** Slack user ids of the install's team, in the message's order. */
  readonly userIds: readonly string[];
}

/** What the events endpoint uses. */
export interface SlackFollowUpIngressStore {
  /**
   * The tagged people who have an active link for the app, in the message's
   * order (CAN-9802). Only a link is read: whether one is a member of the
   * channel is the dispatch worker's check.
   */
  linkedPeople(tagged: SlackTaggedPeople): Promise<readonly string[]>;
  /**
   * Routes a thread reply that mentions nobody, and notes it and its sender
   * as a human message of the thread.
   */
  routeThreadReply(reply: SlackThreadReply): Promise<SlackThreadReplyRoute>;
  /**
   * Notes a human message and its sender in a thread an agent is in;
   * nothing in any other thread.
   */
  noteHumanMessage(
    thread: SlackThreadKey,
    messageTs: string,
    senderUserId: string,
  ): Promise<void>;
  /**
   * Notes a recorded tagged message and its sender as a human message of its
   * thread, and opens the thread's state, so later replies are noted before
   * any agent has posted there (CAN-9802).
   */
  openThread(
    thread: SlackThreadKey,
    messageTs: string,
    senderUserId: string,
  ): Promise<void>;
  /**
   * A ✋ on one of the bot's posts: stops the asker's conversation that owns
   * it (the reactor's own), and ambient replies in its thread (anyone's). A
   * miss is a no-op.
   */
  stopByReaction(input: SlackFollowUpReactionStop): Promise<void>;
}

/** What the dispatch worker uses. */
export interface SlackFollowUpDispatchStore {
  isEligible(
    key: SlackConversationKey,
    message: SlackFollowUpMessage,
  ): Promise<boolean>;
  /**
   * Whether an ambient message may still be sent: the event still holds its
   * claim, the thread's ambient replies aren't stopped, and nobody but its
   * own sender wrote in the thread after it (CAN-9835).
   */
  isAmbientEligible(message: SlackAmbientMessage): Promise<boolean>;
  /**
   * The channel's ambient reply budget as it stands (CAN-9803), read without
   * a lock, so a topic post asks no computer for a score whose reply the
   * reservation would refuse anyway: whether the channel is at its limit,
   * and which of `owners` are at theirs. The same counts the reply
   * reservation (`reserveAmbientFinal`) holds under its lock.
   */
  ambientBudget(
    channel: {
      readonly teamId: string;
      readonly appId: string;
      readonly channelId: string;
    },
    owners: readonly string[],
    limits: {
      readonly perConversation: number;
      readonly perOwner: number;
      readonly windowMs: number;
    },
    now: Date,
  ): Promise<{
    readonly channelFull: boolean;
    readonly ownersFull: ReadonlySet<string>;
  }>;
  /**
   * How many topic posts (CAN-9803) went to triage lately, so scoring stays
   * bounded even when no reply comes of it: the channel's topic rows since
   * `since`, this one included, and for each of `people`, the install's
   * topic rows since then that named them a candidate.
   */
  topicTriageLoad(
    channel: {
      readonly teamId: string;
      readonly appId: string;
      readonly channelId: string;
    },
    people: readonly string[],
    since: Date,
  ): Promise<{
    readonly channel: number;
    readonly people: ReadonlyMap<string, number>;
  }>;
  /**
   * Stops the conversation's latest mention or ambient row older than
   * `beforeMessageTs`, keeping an earlier stop's time, and stops ambient
   * replies in the thread.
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

/** The routing read's one row (CAN-9801). */
export interface SlackThreadRouteRead {
  /** The sender's own conversation. */
  readonly own: SlackFollowUpWindow;
  /** The owner of the latest other agent's post before the message. */
  readonly ambientOwner: SlackMessageOwner | null;
  /** That owner's latest post in the thread. */
  readonly ambientAnchor: Date | null;
  readonly threadStopped: boolean;
}

/** The routing rule applied to the routing read; pure, for the tests. */
export function slackThreadReplyRouteOf(
  read: SlackThreadRouteRead,
  reply: Pick<SlackThreadReply, 'eventTime' | 'ambientAllowed'>,
): SlackThreadReplyRoute {
  if (isSlackFollowUpEligible(read.own, reply.eventTime)) {
    return { kind: 'follow_up' };
  }
  if (
    reply.ambientAllowed &&
    !read.threadStopped &&
    read.ambientOwner !== null &&
    isSlackFollowUpEligible(
      { open: true, anchor: read.ambientAnchor },
      reply.eventTime,
    )
  ) {
    return { kind: 'ambient', owner: read.ambientOwner };
  }
  return { kind: 'none' };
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
 * A thread's latest human messages (`channel_threads`, CAN-9835): the latest
 * one and its sender, and the latest one from anyone else. That is enough to
 * tell, for any sender, whether someone other than them wrote after a given
 * message. No text, and only Slack ids.
 */
export interface SlackThreadHumans {
  readonly lastTs: string | null;
  /** Null for a note from before CAN-9835; read as someone else. */
  readonly lastSenderUserId: string | null;
  /** The latest from anyone other than `lastSenderUserId`. */
  readonly lastOtherTs: string | null;
}

export const SLACK_NO_THREAD_HUMANS: SlackThreadHumans = {
  lastTs: null,
  lastSenderUserId: null,
  lastOtherTs: null,
};

const SLACK_TS = /^[0-9]+(\.[0-9]+)?$/;

/** A well-formed `ts`, or null; a malformed one is never compared. */
function slackTsOf(ts: string | null): string | null {
  return ts !== null && SLACK_TS.test(ts) ? ts : null;
}

/** Whether `ts` is after `than`; never for a missing or malformed one. */
function isSlackTsAfter(ts: string | null, than: string | null): boolean {
  const a = slackTsOf(ts);
  const b = slackTsOf(than);
  return a !== null && b !== null && compareSlackTs(a, b) > 0;
}

/**
 * Notes a human message in a thread's state, in any arrival order; a message
 * noted again changes nothing. Pure, for the tests: the Prisma store's upsert
 * (`noteHumanMessageIn`) applies the same rule in one statement.
 */
export function noteSlackThreadHuman(
  humans: SlackThreadHumans,
  messageTs: string,
  senderUserId: string,
): SlackThreadHumans {
  if (slackTsOf(messageTs) === null) return humans;
  const last = slackTsOf(humans.lastTs);
  if (last === null || isSlackTsAfter(messageTs, last)) {
    // The latest so far was the max over everyone, so once someone else
    // writes later, it is the latest from anyone but them.
    return {
      lastTs: messageTs,
      lastSenderUserId: senderUserId,
      lastOtherTs:
        last !== null && humans.lastSenderUserId === senderUserId
          ? humans.lastOtherTs
          : last,
    };
  }
  // An older message, or the latest again: only an older one from someone
  // else can move the latest from anyone else.
  if (
    compareSlackTs(messageTs, last) === 0 ||
    humans.lastSenderUserId === senderUserId
  ) {
    return humans;
  }
  const other = slackTsOf(humans.lastOtherTs);
  return other === null || isSlackTsAfter(messageTs, other)
    ? { ...humans, lastOtherTs: messageTs }
    : humans;
}

/**
 * Whether someone other than the message's own sender wrote in its thread
 * after it (CAN-9835): the rule that keeps an ambient reply silent once a
 * human answered. The sender's own later messages are context, never an
 * answer; anyone else's, the agent's owner included, is.
 */
export function slackHumanAnsweredAfter(
  humans: SlackThreadHumans,
  message: { readonly messageTs: string; readonly senderUserId: string },
): boolean {
  // `lastTs` is the latest from anyone, so when its sender is someone else
  // it decides; when it is the sender's own, the latest from anyone else
  // does.
  if (humans.lastSenderUserId !== message.senderUserId) {
    return isSlackTsAfter(humans.lastTs, message.messageTs);
  }
  return isSlackTsAfter(humans.lastOtherTs, message.messageTs);
}

/**
 * The upper `ts` bound for a reaction: anything posted before the second
 * after its `event_time`, which Slack sends in whole seconds.
 */
export function slackReactionTsBound(eventTime: Date): string {
  return String(Math.floor(eventTime.getTime() / 1000) + 1);
}

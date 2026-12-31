import 'server-only';
import type { SlackMessageOwner } from './event-store';
import { compareSlackTs } from './slack-ts';

export const SLACK_FOLLOW_UP_WINDOW_MS = 24 * 60 * 60_000;

export interface SlackThreadKey {
  readonly teamId: string;
  readonly appId: string;
  readonly channelId: string;
  readonly threadTs: string;
}

export interface SlackConversationKey extends SlackThreadKey {
  readonly senderUserId: string;
}

export interface SlackThreadReply extends SlackConversationKey {
  readonly messageTs: string;
  readonly eventTime: Date;
  readonly ambientAllowed: boolean;
}

export type SlackThreadReplyRoute =
  | { readonly kind: 'follow_up' }
  | { readonly kind: 'ambient'; readonly owner: SlackMessageOwner }
  | { readonly kind: 'none' };

export interface SlackAmbientMessage extends SlackThreadKey {
  readonly eventId: string;
  readonly messageTs: string;
  readonly senderUserId: string;
}

export interface SlackFollowUpMessage {
  readonly messageTs: string;
  readonly eventTime: Date;
}

export interface SlackFollowUpReactionStop {
  readonly teamId: string;
  readonly appId: string;
  readonly channelId: string;
  readonly replyTs: string;
  readonly reactorUserId: string;
  readonly eventTime: Date;
  readonly now: Date;
}

export interface SlackTaggedPeople {
  readonly teamId: string;
  readonly appId: string;
  readonly userIds: readonly string[];
}

export interface SlackFollowUpIngressStore {
  linkedPeople(tagged: SlackTaggedPeople): Promise<readonly string[]>;
  routeThreadReply(reply: SlackThreadReply): Promise<SlackThreadReplyRoute>;
  noteHumanMessage(
    thread: SlackThreadKey,
    messageTs: string,
    senderUserId: string,
  ): Promise<void>;
  openThread(
    thread: SlackThreadKey,
    messageTs: string,
    senderUserId: string,
  ): Promise<void>;
  stopByReaction(input: SlackFollowUpReactionStop): Promise<void>;
}

export interface SlackFollowUpDispatchStore {
  isEligible(
    key: SlackConversationKey,
    message: SlackFollowUpMessage,
  ): Promise<boolean>;
  isAmbientEligible(message: SlackAmbientMessage): Promise<boolean>;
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
  stopConversation(
    key: SlackConversationKey,
    beforeMessageTs: string,
    now: Date,
  ): Promise<void>;
}

export interface SlackFollowUpStore
  extends SlackFollowUpIngressStore, SlackFollowUpDispatchStore {}

export interface SlackFollowUpWindow {
  readonly open: boolean | null;
  readonly anchor: Date | null;
}

export interface SlackThreadRouteRead {
  readonly own: SlackFollowUpWindow;
  readonly ambientOwner: SlackMessageOwner | null;
  readonly ambientAnchor: Date | null;
  readonly threadStopped: boolean;
}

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

export interface SlackThreadHumans {
  readonly lastTs: string | null;
  readonly lastSenderUserId: string | null;
  readonly lastOtherTs: string | null;
}

export const SLACK_NO_THREAD_HUMANS: SlackThreadHumans = {
  lastTs: null,
  lastSenderUserId: null,
  lastOtherTs: null,
};

const SLACK_TS = /^[0-9]+(\.[0-9]+)?$/;

function slackTsOf(ts: string | null): string | null {
  return ts !== null && SLACK_TS.test(ts) ? ts : null;
}

function isSlackTsAfter(ts: string | null, than: string | null): boolean {
  const a = slackTsOf(ts);
  const b = slackTsOf(than);
  return a !== null && b !== null && compareSlackTs(a, b) > 0;
}

export function noteSlackThreadHuman(
  humans: SlackThreadHumans,
  messageTs: string,
  senderUserId: string,
): SlackThreadHumans {
  if (slackTsOf(messageTs) === null) return humans;
  const last = slackTsOf(humans.lastTs);
  if (last === null || isSlackTsAfter(messageTs, last)) {
    return {
      lastTs: messageTs,
      lastSenderUserId: senderUserId,
      lastOtherTs:
        last !== null && humans.lastSenderUserId === senderUserId
          ? humans.lastOtherTs
          : last,
    };
  }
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

export function slackHumanAnsweredAfter(
  humans: SlackThreadHumans,
  message: { readonly messageTs: string; readonly senderUserId: string },
): boolean {
  if (humans.lastSenderUserId !== message.senderUserId) {
    return isSlackTsAfter(humans.lastTs, message.messageTs);
  }
  return isSlackTsAfter(humans.lastOtherTs, message.messageTs);
}

export function slackReactionTsBound(eventTime: Date): string {
  return String(Math.floor(eventTime.getTime() / 1000) + 1);
}

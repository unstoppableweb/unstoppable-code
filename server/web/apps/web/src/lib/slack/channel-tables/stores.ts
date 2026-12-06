// ---------------------------------------------------------------------------
// Slack's stores for a table set (CAN-9008), and the per-call ones.
//
// A job or request that reads a numeric id and writes by it (the dispatch
// and reply workers, the tracking waker's tick, the link flows, the thread
// context route) takes its stores from `slack*For(mode)` once, with the mode
// read at its start. Stores whose calls name rows only by Slack's own keys
// (ingress, the sweeper, the follow-up window, a wake request) may read the
// mode per call: two calls in different modes still address the same rows.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  PRISMA_SLACK_DISPATCH_STORE,
  PRISMA_SLACK_SETUP_NOTICE_STORE,
  type SlackDispatchStore,
  type SlackSetupNoticeStore,
} from '../dispatch-store';
import {
  PRISMA_SLACK_DISPATCH_EVENT_STORE,
  PRISMA_SLACK_EVENT_STORE,
  type SlackDispatchEventStore,
  type SlackEventStore,
} from '../event-store';
import {
  PRISMA_SLACK_FOLLOW_UP_STORE,
  type SlackFollowUpStore,
} from '../follow-up-store';
import {
  PRISMA_SLACK_REPLY_STORE,
  PRISMA_SLACK_TRACKING_WAKE_STORE,
  type SlackReplyStore,
  type SlackTrackingWakeStore,
} from '../reply-store';
import {
  CHANNEL_SLACK_DISPATCH_EVENT_STORE,
  CHANNEL_SLACK_DISPATCH_STORE,
  CHANNEL_SLACK_EVENT_STORE,
  CHANNEL_SLACK_FOLLOW_UP_STORE,
  CHANNEL_SLACK_SETUP_NOTICE_STORE,
} from './message-stores';
import { readSlackTableMode, type SlackTableMode } from './mode';
import {
  CHANNEL_SLACK_REPLY_STORE,
  CHANNEL_SLACK_TRACKING_WAKE_STORE,
} from './reply-store';

/** The dispatch worker's stores for one job. */
export interface SlackDispatchStores {
  readonly events: SlackDispatchEventStore;
  readonly dispatches: SlackDispatchStore;
  readonly notices: SlackSetupNoticeStore;
  readonly followUps: SlackFollowUpStore;
}

export function slackDispatchStoresFor(
  mode: SlackTableMode,
): SlackDispatchStores {
  return mode === 'channel'
    ? {
        events: CHANNEL_SLACK_DISPATCH_EVENT_STORE,
        dispatches: CHANNEL_SLACK_DISPATCH_STORE,
        notices: CHANNEL_SLACK_SETUP_NOTICE_STORE,
        followUps: CHANNEL_SLACK_FOLLOW_UP_STORE,
      }
    : {
        events: PRISMA_SLACK_DISPATCH_EVENT_STORE,
        dispatches: PRISMA_SLACK_DISPATCH_STORE,
        notices: PRISMA_SLACK_SETUP_NOTICE_STORE,
        followUps: PRISMA_SLACK_FOLLOW_UP_STORE,
      };
}

export function slackReplyStoreFor(mode: SlackTableMode): SlackReplyStore {
  return mode === 'channel'
    ? CHANNEL_SLACK_REPLY_STORE
    : PRISMA_SLACK_REPLY_STORE;
}

export function slackTrackingWakeStoreFor(
  mode: SlackTableMode,
): SlackTrackingWakeStore {
  return mode === 'channel'
    ? CHANNEL_SLACK_TRACKING_WAKE_STORE
    : PRISMA_SLACK_TRACKING_WAKE_STORE;
}

async function eventStore(): Promise<SlackEventStore> {
  return (await readSlackTableMode()) === 'channel'
    ? CHANNEL_SLACK_EVENT_STORE
    : PRISMA_SLACK_EVENT_STORE;
}

/** Ingress and the sweeper: keyed calls, so the mode is read per call. */
export const MODE_SLACK_EVENT_STORE: SlackEventStore = {
  insert: async (record) => (await eventStore()).insert(record),
  markPublished: async (key, publishedAt) =>
    (await eventStore()).markPublished(key, publishedAt),
  claimPending: async (options) => (await eventStore()).claimPending(options),
  abandonStale: async (createdBefore, now, limit) =>
    (await eventStore()).abandonStale(createdBefore, now, limit),
  clearText: async (createdBefore, limit) =>
    (await eventStore()).clearText(createdBefore, limit),
  deleteExpired: async (createdBefore, limit) =>
    (await eventStore()).deleteExpired(createdBefore, limit),
};

async function followUpStore(): Promise<SlackFollowUpStore> {
  return (await readSlackTableMode()) === 'channel'
    ? CHANNEL_SLACK_FOLLOW_UP_STORE
    : PRISMA_SLACK_FOLLOW_UP_STORE;
}

/** Ingress's follow-up window and ✋ stops: keyed calls. */
export const MODE_SLACK_FOLLOW_UP_STORE: SlackFollowUpStore = {
  isEligible: async (key, message) =>
    (await followUpStore()).isEligible(key, message),
  stopByReaction: async (input) =>
    (await followUpStore()).stopByReaction(input),
  stopConversation: async (key, beforeMessageTs, now) =>
    (await followUpStore()).stopConversation(key, beforeMessageTs, now),
};

/** The sweeper's notice prune: a keyless bulk delete. */
export const MODE_SLACK_SETUP_NOTICE_PRUNE: Pick<
  SlackSetupNoticeStore,
  'prune'
> = {
  prune: async (before, limit) =>
    ((await readSlackTableMode()) === 'channel'
      ? CHANNEL_SLACK_SETUP_NOTICE_STORE
      : PRISMA_SLACK_SETUP_NOTICE_STORE
    ).prune(before, limit),
};

/** A desktop's wake request: keyed by the account and tab. */
export const MODE_SLACK_WAKE_REQUEST: Pick<
  SlackTrackingWakeStore,
  'requestWake'
> = {
  requestWake: async (userId, chatId) =>
    slackTrackingWakeStoreFor(await readSlackTableMode()).requestWake(
      userId,
      chatId,
    ),
};

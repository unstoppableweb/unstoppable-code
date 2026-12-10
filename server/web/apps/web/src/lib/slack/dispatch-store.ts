// ---------------------------------------------------------------------------
// The Slack dispatch worker's stores (CAN-7607), held on the channel tables
// (`channel-tables/message-stores.ts`).
//
// A dispatch row (`channel_dispatches`) records where a mention, a thread follow-up
// (CAN-7832) or a direct message to the bot (CAN-8124) went, written only
// after the paired computer acknowledged the send; `source` says which. It is
// the contract the reply worker (CAN-7608) reads: one row per event, at most
// one per Slack message, and the reply job is published only after the row
// commits.
//
// A setup notice row (`channel_setup_notices`) holds the once-per-day setup notice per Slack sender,
// whatever the reason: a reservation is one statement, and it is reverted
// only after a definite post failure.
// ---------------------------------------------------------------------------

import 'server-only';
import type { SlackEventKey } from './event-store';

/**
 * Which kind of Slack message a mapping row sent (CAN-7832, CAN-8124), or
 * `ambient` for another person's message an owner's agent handled
 * (CAN-9801).
 */
export type SlackDispatchSource =
  | 'mention'
  | 'follow_up'
  | 'ambient'
  | 'direct_message';

/**
 * Reads a stored `source`. `follow_up`, `ambient` and `direct_message` read
 * as themselves; anything else is a mention, which keeps rows written before
 * a source existed correct.
 */
export function slackDispatchSourceOf(value: string): SlackDispatchSource {
  if (
    value === 'follow_up' ||
    value === 'ambient' ||
    value === 'direct_message'
  )
    return value;
  return 'mention';
}

/** What the worker supplies for a mapping row; the rest is the event's. */
export interface SlackMentionDispatchInsert {
  readonly userId: number;
  /** A `channel_account_links` id; the name predates the channel tables. */
  readonly slackAccountLinkId: number;
  /** `AgentRemoteIdentity.externalId` of the computer. */
  readonly remoteId: string;
  readonly relayDeviceId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly worktreeId: string | null;
  readonly delivery: 'accepted' | 'queued' | null;
  readonly sentAt: Date;
  /**
   * `follow_up` for a thread follow-up (CAN-7832), `ambient` for another
   * person's message (CAN-9801), `direct_message` for a direct message to
   * the bot (CAN-8124), else `mention`. An ambient row's owner comes from
   * its event row.
   */
  readonly source: SlackDispatchSource;
}

export interface SlackMentionDispatchRecord
  extends SlackEventKey, SlackMentionDispatchInsert {
  readonly channelId: string;
  readonly threadTs: string;
  readonly messageTs: string;
  readonly senderUserId: string;
}

/**
 * A mapping insert's answer: `inserted`; `recorded` (an earlier attempt wrote
 * it); `duplicate_message` (another event for the same Slack message has the
 * row); or `claim_lost` (the event's claim token no longer matches).
 */
export type SlackMappingInsertResult =
  | 'inserted'
  | 'recorded'
  | 'duplicate_message'
  | 'claim_lost';

export interface SlackDispatchStore {
  findByEvent(key: SlackEventKey): Promise<SlackMentionDispatchRecord | null>;
  /**
   * Inserts the mapping from the event row where the triple and the claim
   * token match, in one statement; both unique indexes count as conflicts.
   */
  insertMapping(
    key: SlackEventKey,
    claimToken: string,
    insert: SlackMentionDispatchInsert,
  ): Promise<SlackMappingInsertResult>;
}

export interface SlackSetupNoticeKey {
  readonly teamId: string;
  readonly appId: string;
  readonly slackUserId: string;
}

export interface SlackSetupNoticePrevious {
  readonly sentAt: Date;
  readonly reason: string;
}

export type SlackSetupNoticeReservation =
  | {
      readonly reserved: true;
      /** The pair this reservation replaced; null for a sender's first. */
      readonly previous: SlackSetupNoticePrevious | null;
    }
  | { readonly reserved: false };

/** The window a sender hears at most one setup notice in. */
export const SLACK_SETUP_NOTICE_WINDOW_MS = 24 * 60 * 60_000;

export interface SlackSetupNoticeStore {
  /** Reserves the sender's notice unless one was sent in the last 24 hours. */
  reserve(
    key: SlackSetupNoticeKey,
    reason: string,
    now: Date,
  ): Promise<SlackSetupNoticeReservation>;
  /**
   * Reverts the reservation written at `sentAt` after a definite post
   * failure: restores `previous`, or deletes the row when there was none.
   */
  revert(
    key: SlackSetupNoticeKey,
    sentAt: Date,
    previous: SlackSetupNoticePrevious | null,
  ): Promise<void>;
  /** Deletes up to `limit` rows last sent before `before`. */
  prune(before: Date, limit: number): Promise<number>;
}

export function deliveryOf(value: string | null): 'accepted' | 'queued' | null {
  return value === 'accepted' || value === 'queued' ? value : null;
}

// ---------------------------------------------------------------------------
// The Slack reply worker's state (CAN-7608): columns on the dispatch mapping
// row (`channel_dispatches`) the dispatch worker wrote (CAN-7607). The store
// is `channel-tables/reply-store.ts`.
//
// - A claim is a token and a lease measured on the database clock; every
//   later write checks the token, so a copy that lost its claim writes
//   nothing.
// - The final slot holds the one final post per event: the reply or exactly
//   one terminal status. The first kind reserved sticks.
// - The approval slot holds the one approval status per event.
// - The result slot holds the one result per event, when the final reply was
//   an acknowledgment whose turn armed a completion watcher: the answer of
//   the turn that watcher starts, claimed by its message ID (unique per tab,
//   so two rows never post one result).
// - `replyCompletedAt` set is terminal: every later copy of the job acks.
//
// A follow-up row (`source` `follow_up`, CAN-7832) may complete with no
// post at all, and then never confirms the final slot.
//
// The agent-session "thinking" status (CAN-8124) belongs to the whole
// thread, so a mention or DM row sets it back to `active` only when no other
// row of the thread still holds it (`hasOtherStatusHolder`).
//
// Work tracking (slack work tracking): a row whose acknowledgment armed a
// watcher on a desktop that reports watcher facts keeps following the work
// for up to 72 hours. `tracking_state` marks it; each watcher-started update
// turn it processes is a `channel_dispatch_updates` row claimed by message ID.
// A message is claimed by a single-result row (one that waits for one
// watcher result instead of tracking the work) or a tracked row, never both:
// both claims take the same transaction-scoped advisory lock on
// (chat, message). A parked tracked row holds no claim; the waker
// (`claimDueWakes`) republishes its job when the desktop asks or the backstop
// passes. A completed row never stays `active`.
//
// No reply text is ever stored: it is re-read from the computer, so no
// transcript content lands in Postgres.
// ---------------------------------------------------------------------------

import 'server-only';
import type {
  ChannelAmbientLimits,
  ChannelAmbientReservation,
} from '@/lib/messaging-channels/core/ports';
import type { SlackDispatchSource } from './dispatch-store';
import type { SlackEventKey, SlackMessageOwner } from './event-store';

/** What the one final post is. */
export type SlackReplyFinalKind =
  | 'reply'
  | 'deadline'
  | 'turn_stopped'
  | 'not_found';

export function finalKindOf(value: string | null): SlackReplyFinalKind | null {
  switch (value) {
    case 'reply':
    case 'deadline':
    case 'turn_stopped':
    case 'not_found':
      return value;
    default:
      return null;
  }
}

/** What the one result post is. */
export type SlackReplyResultKind = 'reply' | 'deadline' | 'turn_stopped';

export function resultKindOf(
  value: string | null,
): SlackReplyResultKind | null {
  switch (value) {
    case 'reply':
    case 'deadline':
    case 'turn_stopped':
      return value;
    default:
      return null;
  }
}

/** Where a tracked row's work tracking stands. */
export type SlackTrackingState =
  | 'active'
  | 'done'
  | 'stopped'
  | 'expired'
  | 'superseded';

export function trackingStateOf(
  value: string | null,
): SlackTrackingState | null {
  switch (value) {
    case 'active':
    case 'done':
    case 'stopped':
    case 'expired':
    case 'superseded':
      return value;
    default:
      return null;
  }
}

/** What a processed update did. */
export type SlackUpdateKind = 'post' | 'status' | 'none' | 'expired';

export function updateKindOf(value: string | null): SlackUpdateKind | null {
  switch (value) {
    case 'post':
    case 'status':
    case 'none':
    case 'expired':
      return value;
    default:
      return null;
  }
}

/** The status an update carried. */
export type SlackUpdateStatusKind = 'progress' | 'blocked' | 'done';

export function updateStatusKindOf(
  value: string | null,
): SlackUpdateStatusKind | null {
  switch (value) {
    case 'progress':
    case 'blocked':
    case 'done':
      return value;
    default:
      return null;
  }
}

/** One update a tracked row claimed. */
export interface SlackDispatchUpdateRow {
  readonly id: bigint;
  readonly seq: number;
  readonly messageId: string;
  readonly kind: SlackUpdateKind | null;
  readonly statusKind: SlackUpdateStatusKind | null;
  readonly attempts: number;
  readonly reservedAt: Date | null;
  readonly postedAt: Date | null;
  readonly messageTs: string | null;
  readonly cardEditedAt: Date | null;
  readonly completedAt: Date | null;
}

export type SlackUpdateClaim =
  | { readonly result: 'claimed'; readonly update: SlackDispatchUpdateRow }
  | { readonly result: 'taken' }
  | { readonly result: 'claim_lost' };

export type SlackUpdateReservation =
  | 'reserved'
  | 'already'
  | 'stopped'
  | 'claim_lost';

/** A row the waker published, with the wake stamp it wrote. */
export interface SlackTrackingWake extends SlackEventKey {
  readonly id: bigint;
  readonly stamp: Date;
}

/** The mapping row, its reply state, and the event's sender facts. */
export interface SlackReplyRow extends SlackEventKey {
  readonly id: bigint;
  readonly channelId: string;
  readonly threadTs: string;
  /** The mention's own message, which carries the reaction. */
  readonly messageTs: string;
  readonly senderUserId: string;
  readonly userId: number;
  /** A `channel_account_links` id; the name predates the channel tables. */
  readonly slackAccountLinkId: number;
  readonly remoteId: string;
  readonly relayDeviceId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly sentAt: Date;
  /**
   * A thread follow-up (CAN-7832) may answer with the no-reply marker; a
   * direct message (CAN-8124) is answered unprefixed and never honours it.
   */
  readonly source: SlackDispatchSource;
  readonly replyAttempts: number;
  readonly finalKind: SlackReplyFinalKind | null;
  readonly finalReservedAt: Date | null;
  readonly finalPostedAt: Date | null;
  readonly finalMessageTs: string | null;
  /**
   * The final post's text, decrypted in memory, for card edits that make no
   * read-back (CAN-10212); null when none is stored or it can't be read.
   */
  readonly finalCardBase: string | null;
  readonly approvalReservedAt: Date | null;
  readonly approvalPostedAt: Date | null;
  /** When a follow-up's pending mark was added (CAN-9846). */
  readonly pendingMarkedAt: Date | null;
  /** Set when the final reply promised a result a watcher brings back. */
  readonly resultExpectedAt: Date | null;
  readonly resultMessageId: string | null;
  readonly resultKind: SlackReplyResultKind | null;
  readonly resultReservedAt: Date | null;
  readonly resultPostedAt: Date | null;
  /** The posted result's Slack `ts`, for the ✋ stop. */
  readonly resultMessageTs: string | null;
  readonly slackRetryAt: Date | null;
  readonly replyOutcome: string | null;
  readonly replyCompletedAt: Date | null;
  /** From the event: the sender's own team; null when Slack sent none. */
  readonly senderTeamId: string | null;
  /** From the event: the Enterprise Grid id; null outside Enterprise Grid. */
  readonly enterpriseId: string | null;
  /** From the event: an ambient row's owner (CAN-9801); null otherwise. */
  readonly owner: SlackMessageOwner | null;
  /** From the event: Slack's `event_time` of the message. */
  readonly eventTime: Date;
  /** Null on a row that never tracked its work. */
  readonly trackingState: SlackTrackingState | null;
  readonly trackingStartedAt: Date | null;
  readonly trackingCheckedAt: Date | null;
  readonly trackingCardEditedAt: Date | null;
  /** Confirmed update posts, against the post cap. */
  readonly trackingPostCount: number;
}

export type SlackReplyClaimResult =
  | { readonly ok: true; readonly attempts: number }
  | { readonly ok: false; readonly reason: 'completed' | 'held' };

export type SlackReplyWrite = 'ok' | 'claim_lost';

export type SlackReplyFinalReservation =
  | { readonly result: 'reserved' }
  | {
      readonly result: 'already';
      readonly kind: SlackReplyFinalKind;
      readonly reservedAt: Date | null;
      readonly postedAt: Date | null;
    }
  | { readonly result: 'claim_lost' };

export type SlackReplyApprovalReservation =
  | 'reserved'
  | 'already'
  | 'claim_lost';

export type SlackReplyResultClaim = 'claimed' | 'taken' | 'claim_lost';

/** The thread a row's agent-session status belongs to (CAN-8124). */
export interface SlackReplyThread {
  readonly channelId: string;
  readonly threadTs: string;
}

export interface SlackReplyStore {
  load(key: SlackEventKey): Promise<SlackReplyRow | null>;
  /**
   * Claims an uncompleted row whose claim is absent or older than `leaseMs`
   * by the database clock, and counts the attempt.
   */
  claim(
    key: SlackEventKey,
    token: string,
    leaseMs: number,
  ): Promise<SlackReplyClaimResult>;
  release(key: SlackEventKey, token: string): Promise<void>;
  /** Reserves the final slot for `kind` only while it is empty. */
  reserveFinal(
    key: SlackEventKey,
    token: string,
    kind: SlackReplyFinalKind,
    now: Date,
  ): Promise<SlackReplyFinalReservation>;
  /**
   * Reserves an ambient row's final reply slot (CAN-9801) only while every
   * ambient gate holds, under one lock per channel; see
   * `ChannelReplyStore.reserveAmbientFinal`.
   */
  reserveAmbientFinal(
    key: SlackEventKey,
    token: string,
    limits: ChannelAmbientLimits,
    now: Date,
  ): Promise<ChannelAmbientReservation>;
  /** Moves an unconfirmed reservation to `now`, right before a re-send. */
  restampFinal(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyWrite>;
  /**
   * Confirms the final post; `cardBase`, the text this send posted, is kept
   * encrypted until the row completes (CAN-10212).
   */
  confirmFinal(
    key: SlackEventKey,
    token: string,
    messageTs: string | null,
    now: Date,
    cardBase?: string,
  ): Promise<SlackReplyWrite>;
  /** Clears the reservation stamped `reservedAt`, after a definite refusal. */
  clearFinal(
    key: SlackEventKey,
    token: string,
    reservedAt: Date,
  ): Promise<SlackReplyWrite>;
  reserveApproval(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyApprovalReservation>;
  confirmApproval(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyWrite>;
  clearApproval(
    key: SlackEventKey,
    token: string,
    reservedAt: Date,
  ): Promise<SlackReplyWrite>;
  /** Records a follow-up's pending mark before it is added (CAN-9846). */
  reservePendingMark(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyApprovalReservation>;
  /** Marks the row as waiting for a result after its final reply. */
  expectResult(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyWrite>;
  /**
   * Takes `messageId` as the row's result turn while it names none;
   * `taken` when another row of the tab took that message first.
   */
  claimResultMessage(
    key: SlackEventKey,
    token: string,
    messageId: string,
  ): Promise<SlackReplyResultClaim>;
  /** Reserves the result slot for `kind` only while it is empty. */
  reserveResult(
    key: SlackEventKey,
    token: string,
    kind: SlackReplyResultKind,
    now: Date,
  ): Promise<SlackReplyApprovalReservation>;
  /** Moves an unconfirmed result reservation to `now`, before a re-send. */
  restampResult(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyWrite>;
  confirmResult(
    key: SlackEventKey,
    token: string,
    messageTs: string | null,
    now: Date,
  ): Promise<SlackReplyWrite>;
  /** Clears the result reservation stamped `reservedAt`, after a refusal. */
  clearResult(
    key: SlackEventKey,
    token: string,
    reservedAt: Date,
  ): Promise<SlackReplyWrite>;
  setSlackRetryAt(
    key: SlackEventKey,
    token: string,
    at: Date,
  ): Promise<SlackReplyWrite>;
  /**
   * Whether another mention or DM row of the same thread still holds the
   * "thinking" status (CAN-8124): sent after `sentAfter` (the reply expiry
   * before now), not completed, no approval posted, and not parked on an
   * acknowledgment that promised a result. The caller's own release must
   * already be written.
   */
  hasOtherStatusHolder(
    key: SlackEventKey,
    thread: SlackReplyThread,
    sentAfter: Date,
  ): Promise<boolean>;
  /**
   * Terminal: records the outcome and clears the claim. On a tracked row it
   * also writes `trackingEnd` (an `active` row without one ends `stopped`),
   * so a completed row never stays `active`.
   */
  complete(
    key: SlackEventKey,
    token: string,
    outcome: string,
    now: Date,
    trackingEnd?: Exclude<SlackTrackingState, 'active'>,
  ): Promise<SlackReplyWrite>;

  // Work tracking ------------------------------------------------------------

  /**
   * Starts tracking while the row has never tracked: stamps the start and
   * the check, and asks older active tracked rows of the tab to wake, so
   * they mark themselves superseded promptly.
   */
  startTracking(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyWrite>;
  /** Parks a tracked row: stamps the check (database clock), clears the claim. */
  park(key: SlackEventKey, token: string): Promise<SlackReplyWrite>;
  /**
   * Claims `messageId` as one of the row's updates, under the shared
   * (chat, message) advisory lock: `taken` when a single-result row's result or
   * another row's update holds it.
   */
  claimUpdate(
    key: SlackEventKey,
    token: string,
    row: { readonly id: bigint; readonly chatId: string },
    messageId: string,
  ): Promise<SlackUpdateClaim>;
  /**
   * Reserves an update's post while none is reserved, and only while the row
   * is `active` (unless `anyState`, for the expired post): `stopped` when a
   * ✋ landed.
   */
  reserveUpdate(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
    now: Date,
    anyState?: boolean,
  ): Promise<SlackUpdateReservation>;
  restampUpdate(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
    now: Date,
  ): Promise<SlackReplyWrite>;
  /**
   * Confirms an update's post and counts it once: a confirm of an already
   * confirmed post writes nothing and answers `ok`. It leaves `kind` to
   * `finishUpdate`, so the expired post keeps `expired`.
   */
  confirmUpdate(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
    messageTs: string | null,
    now: Date,
  ): Promise<SlackReplyWrite>;
  /** Clears the reservation stamped `reservedAt`, after a definite refusal. */
  clearUpdate(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
    reservedAt: Date,
  ): Promise<SlackReplyWrite>;
  /**
   * Records an update's kinds before its edit or post. `kind` is null while
   * the update is in progress, so `finishUpdate` records what happened.
   */
  setUpdateKind(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
    kind: SlackUpdateKind | null,
    statusKind: SlackUpdateStatusKind | null,
  ): Promise<SlackReplyWrite>;
  /** Records a card edit, on the update whose status it applied when given. */
  markCardEdited(
    key: SlackEventKey,
    token: string,
    updateId: bigint | null,
    now: Date,
  ): Promise<SlackReplyWrite>;
  /** Counts a run that couldn't read the update; answers the new count. */
  bumpUpdateAttempts(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
  ): Promise<number | 'claim_lost'>;
  /** Marks an update processed, recording `kind` unless one is set. */
  finishUpdate(
    key: SlackEventKey,
    token: string,
    updateId: bigint,
    kind: SlackUpdateKind,
    now: Date,
  ): Promise<SlackReplyWrite>;
  /** The row's updates, by `seq`. */
  loadUpdates(dispatchId: bigint): Promise<readonly SlackDispatchUpdateRow[]>;
  /**
   * The `userMessageId` of the earliest later row of the tab that tracks (or
   * tracked) its work, or that waits for one result (a single-result row), or
   * null: this row's updates end at that message, so a newer request's
   * result is never taken as this row's update.
   */
  nextTrackedBoundary(chatId: string, sentAt: Date): Promise<string | null>;
}

/**
 * The tracking wake path (slack work tracking), outside the claim: it touches
 * only the wake columns and uses the database clock.
 */
export interface SlackTrackingWakeStore {
  /**
   * Asks the caller's active tracked rows in the tab to run soon, unless an
   * earlier request is still unconsumed (it will see the new state anyway).
   */
  requestWake(userId: number, chatId: string): Promise<void>;
  /**
   * Stamps and returns up to `limit` rows due a wake: a request newer than
   * the last wake, or nothing for `backstopMs`.
   */
  claimDueWakes(
    limit: number,
    backstopMs: number,
  ): Promise<readonly SlackTrackingWake[]>;
  /** Undoes a wake whose publish failed, if it is still the latest. */
  clearWake(id: bigint, stamp: Date): Promise<void>;
}

/**
 * The transaction-scoped advisory lock both message claims take, so a
 * single-result row's result claim and a tracked update claim of one message
 * serialize.
 */
export function messageLockKey(chatId: string, messageId: string): string {
  return `slack-dispatch-message:${chatId}:${messageId}`;
}

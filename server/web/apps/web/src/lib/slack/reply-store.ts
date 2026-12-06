// ---------------------------------------------------------------------------
// The Slack reply worker's state (CAN-7608): columns on the dispatch mapping
// row (`slack_mention_dispatches`) the dispatch worker wrote (CAN-7607).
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
// turn it processes is a `slack_dispatch_updates` row claimed by message ID.
// A message is claimed by a legacy result row or a tracked row, never both:
// both claims take the same transaction-scoped advisory lock on
// (chat, message). A parked tracked row holds no claim; the waker
// (`claimDueWakes`) republishes its job when the desktop asks or the backstop
// passes. A completed row never stays `active`.
//
// No reply text is ever stored: it is re-read from the computer, so no
// transcript content lands in Postgres.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../generated/client';
import { slackEventFilter } from './channel-tables/filters';
import {
  mirrorDispatches,
  mirrorUpdatedDispatches,
} from './channel-tables/mirror-sql';
import {
  inSlackWrite,
  slackEventLock,
  type SlackTx,
} from './channel-tables/mode';
import {
  slackDispatchSourceOf,
  type SlackDispatchSource,
} from './dispatch-store';
import type { SlackEventKey } from './event-store';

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
  readonly approvalReservedAt: Date | null;
  readonly approvalPostedAt: Date | null;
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
  /** Moves an unconfirmed reservation to `now`, right before a re-send. */
  restampFinal(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackReplyWrite>;
  confirmFinal(
    key: SlackEventKey,
    token: string,
    messageTs: string | null,
    now: Date,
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
   * (chat, message) advisory lock: `taken` when a legacy row's result or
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
   * tracked) its work, or that waits for one result (the legacy path), or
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

const REPLY_ROW_SELECT = {
  teamId: true,
  appId: true,
  eventId: true,
  channelId: true,
  threadTs: true,
  messageTs: true,
  senderUserId: true,
  userId: true,
  slackAccountLinkId: true,
  remoteId: true,
  relayDeviceId: true,
  chatId: true,
  userMessageId: true,
  sentAt: true,
  source: true,
  replyAttempts: true,
  finalKind: true,
  finalReservedAt: true,
  finalPostedAt: true,
  finalMessageTs: true,
  approvalReservedAt: true,
  approvalPostedAt: true,
  resultExpectedAt: true,
  resultMessageId: true,
  resultKind: true,
  resultReservedAt: true,
  resultPostedAt: true,
  resultMessageTs: true,
  slackRetryAt: true,
  replyOutcome: true,
  replyCompletedAt: true,
  id: true,
  trackingState: true,
  trackingStartedAt: true,
  trackingCheckedAt: true,
  trackingCardEditedAt: true,
  trackingPostCount: true,
  slackEvent: { select: { senderTeamId: true, enterpriseId: true } },
} as const;

const UPDATE_ROW_SELECT = {
  id: true,
  seq: true,
  messageId: true,
  kind: true,
  statusKind: true,
  attempts: true,
  reservedAt: true,
  postedAt: true,
  messageTs: true,
  cardEditedAt: true,
  completedAt: true,
} as const;

function updateRowOf(row: {
  readonly id: bigint;
  readonly seq: number;
  readonly messageId: string;
  readonly kind: string | null;
  readonly statusKind: string | null;
  readonly attempts: number;
  readonly reservedAt: Date | null;
  readonly postedAt: Date | null;
  readonly messageTs: string | null;
  readonly cardEditedAt: Date | null;
  readonly completedAt: Date | null;
}): SlackDispatchUpdateRow {
  // Field by field, so a wider select (the owner, in `claimUpdate`) never
  // leaks into the row.
  return {
    id: row.id,
    seq: row.seq,
    messageId: row.messageId,
    kind: updateKindOf(row.kind),
    statusKind: updateStatusKindOf(row.statusKind),
    attempts: row.attempts,
    reservedAt: row.reservedAt,
    postedAt: row.postedAt,
    messageTs: row.messageTs,
    cardEditedAt: row.cardEditedAt,
    completedAt: row.completedAt,
  };
}

/**
 * The transaction-scoped advisory lock both message claims take, so a legacy
 * result claim and a tracked update claim of one message serialize.
 */
export function messageLockKey(chatId: string, messageId: string): string {
  return `slack-dispatch-message:${chatId}:${messageId}`;
}

/** The guard on an update write: the update, under the row's live claim. */
function updateWhere(
  key: SlackEventKey,
  token: string,
  updateId: bigint,
): Prisma.SlackDispatchUpdateWhereInput {
  return {
    id: updateId,
    slackMentionDispatch: { is: { ...key, replyClaimToken: token } },
  };
}

/**
 * One write to a dispatch row (or its updates) and its mirror on the channel
 * tables, in one transaction under the event's lock (CAN-9008). The write is
 * unchanged; the mirror copies the row and its updates.
 */
function replyWrite<T>(
  key: SlackEventKey,
  write: (prisma: SlackTx) => Promise<T>,
): Promise<T> {
  return inSlackWrite(slackEventLock(key), async (prisma) => {
    const result = await write(prisma);
    await mirrorDispatches(prisma, 'slack', slackEventFilter(key));
    return result;
  });
}

function updateWrite(
  key: SlackEventKey,
  token: string,
  updateId: bigint,
  extraWhere: Prisma.SlackDispatchUpdateWhereInput,
  data: Prisma.SlackDispatchUpdateUpdateManyMutationInput,
): Promise<SlackReplyWrite> {
  return replyWrite(key, (prisma) =>
    updateWriteIn(prisma, key, token, updateId, extraWhere, data),
  );
}

async function updateWriteIn(
  prisma: SlackTx,
  key: SlackEventKey,
  token: string,
  updateId: bigint,
  extraWhere: Prisma.SlackDispatchUpdateWhereInput,
  data: Prisma.SlackDispatchUpdateUpdateManyMutationInput,
): Promise<SlackReplyWrite> {
  const { count } = await prisma.slackDispatchUpdate.updateMany({
    where: { ...updateWhere(key, token, updateId), ...extraWhere },
    data,
  });
  if (count === 1) return 'ok';
  // The update exists but the extra guard didn't match: still ours.
  return (await held(prisma, key, token)) ? 'ok' : 'claim_lost';
}

const WakeRowsSchema = z.array(
  z.object({
    id: z.bigint(),
    team_id: z.string(),
    app_id: z.string(),
    event_id: z.string(),
    tracking_woken_at: z.date(),
  }),
);

const IdRowsSchema = z.array(z.object({ id: z.bigint() }));

const ClaimRowsSchema = z.array(z.object({ reply_attempts: z.number() }));

async function held(
  prisma: SlackTx,
  key: SlackEventKey,
  token: string,
): Promise<boolean> {
  const count = await prisma.slackMentionDispatch.count({
    where: { ...key, replyClaimToken: token },
  });
  return count === 1;
}

/** One token-guarded `updateMany`; `claim_lost` when no row matched. */
function guardedWrite(
  key: SlackEventKey,
  token: string,
  extraWhere: Prisma.SlackMentionDispatchWhereInput,
  data: Prisma.SlackMentionDispatchUpdateManyMutationInput,
): Promise<SlackReplyWrite> {
  return replyWrite(key, async (prisma) => {
    const { count } = await prisma.slackMentionDispatch.updateMany({
      where: { ...key, replyClaimToken: token, ...extraWhere },
      data,
    });
    return count === 1 ? 'ok' : 'claim_lost';
  });
}

export const PRISMA_SLACK_REPLY_STORE: SlackReplyStore = {
  load: async (key) => {
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.slackMentionDispatch.findUnique({
      where: { teamId_appId_eventId: key },
      select: REPLY_ROW_SELECT,
    });
    if (row === null) return null;
    const { slackEvent, ...rest } = row;
    return {
      ...rest,
      finalKind: finalKindOf(row.finalKind),
      resultKind: resultKindOf(row.resultKind),
      source: slackDispatchSourceOf(row.source),
      senderTeamId: slackEvent.senderTeamId,
      enterpriseId: slackEvent.enterpriseId,
      trackingState: trackingStateOf(row.trackingState),
    };
  },
  claim: (key, token, leaseMs) =>
    replyWrite(key, async (prisma): Promise<SlackReplyClaimResult> => {
      // `timestamptz` columns, so `now()` is the database clock directly.
      const claimed = ClaimRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
        UPDATE "slack_mention_dispatches"
           SET "reply_claimed_at" = now(),
               "reply_claim_token" = ${token}::uuid,
               "reply_attempts" = "reply_attempts" + 1,
               "updated_at" = now()
         WHERE "team_id" = ${key.teamId}
           AND "app_id" = ${key.appId}
           AND "event_id" = ${key.eventId}
           AND "reply_completed_at" IS NULL
           AND ("reply_claimed_at" IS NULL
                OR "reply_claimed_at" <= now()
                   - ${leaseMs} * interval '1 millisecond')
        RETURNING "reply_attempts"
      `),
      );
      const row = claimed[0];
      if (row !== undefined) return { ok: true, attempts: row.reply_attempts };
      const current = await prisma.slackMentionDispatch.findUnique({
        where: { teamId_appId_eventId: key },
        select: { replyCompletedAt: true },
      });
      return {
        ok: false,
        reason:
          current === null || current.replyCompletedAt !== null
            ? 'completed'
            : 'held',
      };
    }),
  release: (key, token) =>
    replyWrite(key, async (prisma) => {
      await prisma.slackMentionDispatch.updateMany({
        where: { ...key, replyClaimToken: token },
        data: { replyClaimToken: null, replyClaimedAt: null },
      });
    }),
  reserveFinal: (key, token, kind, now) =>
    replyWrite(key, async (prisma): Promise<SlackReplyFinalReservation> => {
      const { count } = await prisma.slackMentionDispatch.updateMany({
        where: { ...key, replyClaimToken: token, finalKind: null },
        data: { finalKind: kind, finalReservedAt: now },
      });
      if (count === 1) return { result: 'reserved' };
      const row = await prisma.slackMentionDispatch.findUnique({
        where: { teamId_appId_eventId: key },
        select: {
          replyClaimToken: true,
          finalKind: true,
          finalReservedAt: true,
          finalPostedAt: true,
        },
      });
      const stored = row === null ? null : finalKindOf(row.finalKind);
      if (row === null || row.replyClaimToken !== token || stored === null) {
        return { result: 'claim_lost' };
      }
      return {
        result: 'already',
        kind: stored,
        reservedAt: row.finalReservedAt,
        postedAt: row.finalPostedAt,
      };
    }),
  restampFinal: (key, token, now) =>
    guardedWrite(
      key,
      token,
      { finalKind: { not: null }, finalPostedAt: null },
      { finalReservedAt: now },
    ),
  confirmFinal: (key, token, messageTs, now) =>
    guardedWrite(
      key,
      token,
      { finalKind: { not: null } },
      { finalPostedAt: now, finalMessageTs: messageTs },
    ),
  clearFinal: (key, token, reservedAt) =>
    guardedWrite(
      key,
      token,
      { finalReservedAt: reservedAt, finalPostedAt: null },
      { finalKind: null, finalReservedAt: null },
    ),
  reserveApproval: (key, token, now) =>
    replyWrite(key, async (prisma): Promise<SlackReplyApprovalReservation> => {
      const { count } = await prisma.slackMentionDispatch.updateMany({
        where: { ...key, replyClaimToken: token, approvalReservedAt: null },
        data: { approvalReservedAt: now },
      });
      if (count === 1) return 'reserved';
      return (await held(prisma, key, token)) ? 'already' : 'claim_lost';
    }),
  confirmApproval: (key, token, now) =>
    guardedWrite(
      key,
      token,
      { approvalReservedAt: { not: null } },
      { approvalPostedAt: now },
    ),
  clearApproval: (key, token, reservedAt) =>
    guardedWrite(
      key,
      token,
      { approvalReservedAt: reservedAt, approvalPostedAt: null },
      { approvalReservedAt: null },
    ),
  expectResult: (key, token, now) =>
    guardedWrite(key, token, {}, { resultExpectedAt: now }),
  claimResultMessage: async (key, token, messageId) => {
    try {
      return await replyWrite(
        key,
        async (tx): Promise<SlackReplyResultClaim> => {
          const row = await tx.slackMentionDispatch.findUnique({
            where: { teamId_appId_eventId: key },
            select: {
              chatId: true,
              replyClaimToken: true,
              resultMessageId: true,
            },
          });
          if (row === null || row.replyClaimToken !== token)
            return 'claim_lost';
          if (row.resultMessageId !== null) {
            return row.resultMessageId === messageId ? 'claimed' : 'taken';
          }
          await tx.$executeRaw(
            Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${messageLockKey(row.chatId, messageId)}, 0))`,
          );
          // A tracked row's update holds the message: never both.
          const update = await tx.slackDispatchUpdate.findUnique({
            where: { chatId_messageId: { chatId: row.chatId, messageId } },
            select: { id: true },
          });
          if (update !== null) return 'taken';
          const { count } = await tx.slackMentionDispatch.updateMany({
            where: { ...key, replyClaimToken: token, resultMessageId: null },
            data: { resultMessageId: messageId },
          });
          return count === 1 ? 'claimed' : 'claim_lost';
        },
      );
    } catch (error) {
      // The tab's unique (chat, result message) index: another row has it.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      )
        return 'taken';
      throw error;
    }
  },
  reserveResult: (key, token, kind, now) =>
    replyWrite(key, async (prisma): Promise<SlackReplyApprovalReservation> => {
      const { count } = await prisma.slackMentionDispatch.updateMany({
        where: { ...key, replyClaimToken: token, resultKind: null },
        data: { resultKind: kind, resultReservedAt: now },
      });
      if (count === 1) return 'reserved';
      return (await held(prisma, key, token)) ? 'already' : 'claim_lost';
    }),
  restampResult: (key, token, now) =>
    guardedWrite(
      key,
      token,
      { resultReservedAt: { not: null }, resultPostedAt: null },
      { resultReservedAt: now },
    ),
  confirmResult: (key, token, messageTs, now) =>
    guardedWrite(
      key,
      token,
      { resultReservedAt: { not: null } },
      { resultPostedAt: now, resultMessageTs: messageTs },
    ),
  clearResult: (key, token, reservedAt) =>
    guardedWrite(
      key,
      token,
      { resultReservedAt: reservedAt, resultPostedAt: null },
      { resultKind: null, resultReservedAt: null },
    ),
  setSlackRetryAt: (key, token, at) =>
    guardedWrite(key, token, {}, { slackRetryAt: at }),
  hasOtherStatusHolder: async (key, thread, sentAfter) => {
    const { prisma } = await import('@/lib/prisma');
    // Served by the (team, channel, thread, sender) index.
    const holder = await prisma.slackMentionDispatch.findFirst({
      where: {
        teamId: key.teamId,
        appId: key.appId,
        channelId: thread.channelId,
        threadTs: thread.threadTs,
        eventId: { not: key.eventId },
        source: { in: ['mention', 'direct_message'] },
        replyCompletedAt: null,
        approvalPostedAt: null,
        sentAt: { gt: sentAfter },
        // Not parked on an acknowledgment that promised a result or tracks
        // its work.
        OR: [
          { finalKind: null },
          { finalKind: { not: 'reply' } },
          { finalPostedAt: null },
          { resultExpectedAt: null, trackingState: null },
        ],
      },
      select: { id: true },
    });
    return holder !== null;
  },
  complete: (key, token, outcome, now, trackingEnd) =>
    replyWrite(key, async (prisma): Promise<SlackReplyWrite> => {
      const end = trackingEnd ?? null;
      // One write: an `active` row never completes without an end state.
      const rows = IdRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
        UPDATE "slack_mention_dispatches"
           SET "reply_completed_at" = ${now},
               "reply_outcome" = ${outcome},
               "reply_claim_token" = NULL,
               "reply_claimed_at" = NULL,
               "tracking_state" = CASE
                 WHEN "tracking_state" IS NULL THEN NULL
                 WHEN ${end}::text IS NOT NULL THEN ${end}::text
                 WHEN "tracking_state" = 'active' THEN 'stopped'
                 ELSE "tracking_state"
               END,
               "updated_at" = now()
         WHERE "team_id" = ${key.teamId}
           AND "app_id" = ${key.appId}
           AND "event_id" = ${key.eventId}
           AND "reply_claim_token" = ${token}::uuid
           AND "reply_completed_at" IS NULL
        RETURNING "id"
      `),
      );
      return rows.length === 1 ? 'ok' : 'claim_lost';
    }),
  startTracking: (key, token, now) =>
    inSlackWrite(slackEventLock(key), async (tx): Promise<SlackReplyWrite> => {
      const { count } = await tx.slackMentionDispatch.updateMany({
        where: { ...key, replyClaimToken: token, trackingState: null },
        data: {
          trackingState: 'active',
          trackingStartedAt: now,
          trackingCheckedAt: now,
        },
      });
      if (count !== 1) return 'claim_lost';
      // Older active tracked rows of the tab mark themselves superseded on
      // their next run; ask for it now rather than at the backstop.
      const woken = IdRowsSchema.parse(
        await tx.$queryRaw(Prisma.sql`
        UPDATE "slack_mention_dispatches" AS older
           SET "tracking_wake_requested_at" = now()
          FROM "slack_mention_dispatches" AS self
         WHERE self."team_id" = ${key.teamId}
           AND self."app_id" = ${key.appId}
           AND self."event_id" = ${key.eventId}
           AND older."chat_id" = self."chat_id"
           AND older."user_id" = self."user_id"
           AND older."id" <> self."id"
           AND older."sent_at" < self."sent_at"
           AND older."tracking_state" = 'active'
           AND older."reply_completed_at" IS NULL
        RETURNING older."id"
      `),
      );
      // This row and the older ones it asked to wake, which it holds
      // (CAN-9008).
      await mirrorDispatches(tx, 'slack', slackEventFilter(key), {
        updates: false,
      });
      await mirrorUpdatedDispatches(
        tx,
        'slack',
        woken.map((row) => row.id),
      );
      return 'ok';
    }),
  park: (key, token) =>
    replyWrite(key, async (prisma): Promise<SlackReplyWrite> => {
      const rows = IdRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
        UPDATE "slack_mention_dispatches"
           SET "tracking_checked_at" = now(),
               "reply_claim_token" = NULL,
               "reply_claimed_at" = NULL,
               "updated_at" = now()
         WHERE "team_id" = ${key.teamId}
           AND "app_id" = ${key.appId}
           AND "event_id" = ${key.eventId}
           AND "reply_claim_token" = ${token}::uuid
           AND "reply_completed_at" IS NULL
        RETURNING "id"
      `),
      );
      return rows.length === 1 ? 'ok' : 'claim_lost';
    }),
  claimUpdate: async (key, token, row, messageId) => {
    try {
      return await replyWrite(key, async (tx): Promise<SlackUpdateClaim> => {
        await tx.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${messageLockKey(row.chatId, messageId)}, 0))`,
        );
        const mine = await tx.slackMentionDispatch.count({
          where: { ...key, replyClaimToken: token },
        });
        if (mine !== 1) return { result: 'claim_lost' };
        // A legacy row's result holds the message: never both.
        const legacy = await tx.slackMentionDispatch.count({
          where: { chatId: row.chatId, resultMessageId: messageId },
        });
        if (legacy > 0) return { result: 'taken' };
        const existing = await tx.slackDispatchUpdate.findUnique({
          where: { chatId_messageId: { chatId: row.chatId, messageId } },
          select: { ...UPDATE_ROW_SELECT, slackMentionDispatchId: true },
        });
        if (existing !== null) {
          if (existing.slackMentionDispatchId !== row.id) {
            return { result: 'taken' };
          }
          return { result: 'claimed', update: updateRowOf(existing) };
        }
        const last = await tx.slackDispatchUpdate.aggregate({
          where: { slackMentionDispatchId: row.id },
          _max: { seq: true },
        });
        const created = await tx.slackDispatchUpdate.create({
          data: {
            slackMentionDispatchId: row.id,
            chatId: row.chatId,
            messageId,
            seq: (last._max.seq ?? 0) + 1,
          },
          select: UPDATE_ROW_SELECT,
        });
        return { result: 'claimed', update: updateRowOf(created) };
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        // Lost a race on the (chat, message) or (row, seq) key: read the
        // owner, outside the transaction.
        const { prisma } = await import('@/lib/prisma');
        const existing = await prisma.slackDispatchUpdate.findUnique({
          where: { chatId_messageId: { chatId: row.chatId, messageId } },
          select: { ...UPDATE_ROW_SELECT, slackMentionDispatchId: true },
        });
        if (existing === null || existing.slackMentionDispatchId !== row.id) {
          return { result: 'taken' };
        }
        return { result: 'claimed', update: updateRowOf(existing) };
      }
      throw error;
    }
  },
  reserveUpdate: (key, token, updateId, now, anyState = false) =>
    replyWrite(key, async (prisma): Promise<SlackUpdateReservation> => {
      const { count } = await prisma.slackDispatchUpdate.updateMany({
        where: {
          id: updateId,
          reservedAt: null,
          slackMentionDispatch: {
            is: {
              ...key,
              replyClaimToken: token,
              ...(anyState ? {} : { trackingState: 'active' }),
            },
          },
        },
        data: { reservedAt: now },
      });
      if (count === 1) return 'reserved';
      const row = await prisma.slackMentionDispatch.findUnique({
        where: { teamId_appId_eventId: key },
        select: { replyClaimToken: true, trackingState: true },
      });
      if (row === null || row.replyClaimToken !== token) return 'claim_lost';
      if (!anyState && row.trackingState !== 'active') return 'stopped';
      return 'already';
    }),
  restampUpdate: (key, token, updateId, now) =>
    updateWrite(
      key,
      token,
      updateId,
      { reservedAt: { not: null }, postedAt: null },
      { reservedAt: now },
    ),
  confirmUpdate: (key, token, updateId, messageTs, now) =>
    replyWrite(key, async (tx): Promise<SlackReplyWrite> => {
      const { count } = await tx.slackDispatchUpdate.updateMany({
        where: {
          ...updateWhere(key, token, updateId),
          reservedAt: { not: null },
          postedAt: null,
        },
        data: { postedAt: now, messageTs },
      });
      if (count === 1) {
        await tx.slackMentionDispatch.updateMany({
          where: { ...key, replyClaimToken: token },
          data: { trackingPostCount: { increment: 1 } },
        });
        return 'ok';
      }
      // Already confirmed (a read-back confirm): counted once.
      const mine = await tx.slackMentionDispatch.count({
        where: { ...key, replyClaimToken: token },
      });
      return mine === 1 ? 'ok' : 'claim_lost';
    }),
  clearUpdate: (key, token, updateId, reservedAt) =>
    updateWrite(
      key,
      token,
      updateId,
      { reservedAt, postedAt: null },
      { reservedAt: null },
    ),
  setUpdateKind: (key, token, updateId, kind, statusKind) =>
    updateWrite(key, token, updateId, {}, { kind, statusKind }),
  markCardEdited: (key, token, updateId, now) =>
    replyWrite(key, async (tx): Promise<SlackReplyWrite> => {
      const { count } = await tx.slackMentionDispatch.updateMany({
        where: { ...key, replyClaimToken: token },
        data: { trackingCardEditedAt: now },
      });
      if (count !== 1) return 'claim_lost';
      if (updateId !== null) {
        await tx.slackDispatchUpdate.updateMany({
          where: { id: updateId },
          data: { cardEditedAt: now },
        });
      }
      return 'ok';
    }),
  bumpUpdateAttempts: (key, token, updateId) =>
    replyWrite(key, async (prisma): Promise<number | 'claim_lost'> => {
      const { count } = await prisma.slackDispatchUpdate.updateMany({
        where: updateWhere(key, token, updateId),
        data: { attempts: { increment: 1 } },
      });
      if (count !== 1) return 'claim_lost';
      const update = await prisma.slackDispatchUpdate.findUnique({
        where: { id: updateId },
        select: { attempts: true },
      });
      return update === null ? 'claim_lost' : update.attempts;
    }),
  finishUpdate: (key, token, updateId, kind, now) =>
    replyWrite(key, async (prisma): Promise<SlackReplyWrite> => {
      const { count } = await prisma.slackDispatchUpdate.updateMany({
        where: { ...updateWhere(key, token, updateId), kind: null },
        data: { kind, completedAt: now },
      });
      if (count === 1) return 'ok';
      return updateWriteIn(
        prisma,
        key,
        token,
        updateId,
        { completedAt: null },
        { completedAt: now },
      );
    }),
  loadUpdates: async (dispatchId) => {
    const { prisma } = await import('@/lib/prisma');
    const rows = await prisma.slackDispatchUpdate.findMany({
      where: { slackMentionDispatchId: dispatchId },
      orderBy: { seq: 'asc' },
      select: UPDATE_ROW_SELECT,
    });
    return rows.map(updateRowOf);
  },
  nextTrackedBoundary: async (chatId, sentAt) => {
    const { prisma } = await import('@/lib/prisma');
    const later = await prisma.slackMentionDispatch.findFirst({
      where: {
        chatId,
        sentAt: { gt: sentAt },
        OR: [
          { trackingState: { not: null } },
          { resultExpectedAt: { not: null } },
        ],
      },
      orderBy: { sentAt: 'asc' },
      select: { userMessageId: true },
    });
    return later?.userMessageId ?? null;
  },
};

export const PRISMA_SLACK_TRACKING_WAKE_STORE: SlackTrackingWakeStore = {
  requestWake: (userId, chatId) =>
    inSlackWrite(null, async (prisma) => {
      // An unconsumed request (no wake since it) means no run has started yet,
      // and the run that starts will see the new state: nothing is lost, and
      // writes stay bounded to one per waker tick.
      const woken = IdRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
      UPDATE "slack_mention_dispatches"
         SET "tracking_wake_requested_at" = now()
       WHERE "user_id" = ${userId}
         AND "chat_id" = ${chatId}
         AND "tracking_state" = 'active'
         AND "reply_completed_at" IS NULL
         AND NOT (
           "tracking_wake_requested_at" IS NOT NULL
           AND ("tracking_woken_at" IS NULL
                OR "tracking_woken_at" < "tracking_wake_requested_at")
         )
      RETURNING "id"
    `),
      );
      await mirrorUpdatedDispatches(
        prisma,
        'slack',
        woken.map((row) => row.id),
      );
    }),
  claimDueWakes: (limit, backstopMs) =>
    inSlackWrite(null, async (prisma) => {
      const rows = WakeRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
        UPDATE "slack_mention_dispatches"
           SET "tracking_woken_at" = now()
         WHERE "id" IN (
           SELECT "id"
             FROM "slack_mention_dispatches"
            WHERE "tracking_state" IN ('active', 'stopped')
              AND "reply_completed_at" IS NULL
              AND (
                ("tracking_wake_requested_at" IS NOT NULL
                 AND ("tracking_woken_at" IS NULL
                      OR "tracking_woken_at" < "tracking_wake_requested_at"))
                OR GREATEST(
                     "tracking_checked_at",
                     COALESCE("tracking_woken_at", "tracking_checked_at")
                   ) <= now() - ${backstopMs} * interval '1 millisecond'
              )
            ORDER BY "tracking_checked_at" ASC
            LIMIT ${limit}
            FOR UPDATE SKIP LOCKED
         )
        RETURNING "id", "team_id", "app_id", "event_id", "tracking_woken_at"
      `),
      );
      if (rows.length > 0) {
        await mirrorUpdatedDispatches(
          prisma,
          'slack',
          rows.map((row) => row.id),
        );
      }
      return rows.map((row) => ({
        id: row.id,
        teamId: row.team_id,
        appId: row.app_id,
        eventId: row.event_id,
        stamp: row.tracking_woken_at,
      }));
    }),
  clearWake: (id, stamp) =>
    inSlackWrite(null, async (prisma) => {
      await prisma.slackMentionDispatch.updateMany({
        where: { id, trackingWokenAt: stamp },
        data: { trackingWokenAt: null },
      });
      await mirrorUpdatedDispatches(prisma, 'slack', [id]);
    }),
};

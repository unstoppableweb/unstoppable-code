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
// No reply text is ever stored: it is re-read from the computer, so no
// transcript content lands in Postgres.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import type { Prisma } from '../../../generated/client';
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

function finalKindOf(value: string | null): SlackReplyFinalKind | null {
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

function resultKindOf(value: string | null): SlackReplyResultKind | null {
  switch (value) {
    case 'reply':
    case 'deadline':
    case 'turn_stopped':
      return value;
    default:
      return null;
  }
}

/** The mapping row, its reply state, and the event's sender facts. */
export interface SlackReplyRow extends SlackEventKey {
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
  /** Terminal: records the outcome and clears the claim. */
  complete(
    key: SlackEventKey,
    token: string,
    outcome: string,
    now: Date,
  ): Promise<SlackReplyWrite>;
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
  slackEvent: { select: { senderTeamId: true, enterpriseId: true } },
} as const;

const ClaimRowsSchema = z.array(z.object({ reply_attempts: z.number() }));

async function held(key: SlackEventKey, token: string): Promise<boolean> {
  const { prisma } = await import('@/lib/prisma');
  const count = await prisma.slackMentionDispatch.count({
    where: { ...key, replyClaimToken: token },
  });
  return count === 1;
}

/** One token-guarded `updateMany`; `claim_lost` when no row matched. */
async function guardedWrite(
  key: SlackEventKey,
  token: string,
  extraWhere: Prisma.SlackMentionDispatchWhereInput,
  data: Prisma.SlackMentionDispatchUpdateManyMutationInput,
): Promise<SlackReplyWrite> {
  const { prisma } = await import('@/lib/prisma');
  const { count } = await prisma.slackMentionDispatch.updateMany({
    where: { ...key, replyClaimToken: token, ...extraWhere },
    data,
  });
  return count === 1 ? 'ok' : 'claim_lost';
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
    };
  },
  claim: async (key, token, leaseMs) => {
    const { prisma } = await import('@/lib/prisma');
    const { Prisma } = await import('../../../generated/client');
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
  },
  release: async (key, token) => {
    const { prisma } = await import('@/lib/prisma');
    await prisma.slackMentionDispatch.updateMany({
      where: { ...key, replyClaimToken: token },
      data: { replyClaimToken: null, replyClaimedAt: null },
    });
  },
  reserveFinal: async (key, token, kind, now) => {
    const { prisma } = await import('@/lib/prisma');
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
  },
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
  reserveApproval: async (key, token, now) => {
    const { prisma } = await import('@/lib/prisma');
    const { count } = await prisma.slackMentionDispatch.updateMany({
      where: { ...key, replyClaimToken: token, approvalReservedAt: null },
      data: { approvalReservedAt: now },
    });
    if (count === 1) return 'reserved';
    return (await held(key, token)) ? 'already' : 'claim_lost';
  },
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
    const { prisma } = await import('@/lib/prisma');
    const { Prisma } = await import('../../../generated/client');
    try {
      const { count } = await prisma.slackMentionDispatch.updateMany({
        where: { ...key, replyClaimToken: token, resultMessageId: null },
        data: { resultMessageId: messageId },
      });
      if (count === 1) return 'claimed';
    } catch (error) {
      // The tab's unique (chat, result message) index: another row has it.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      )
        return 'taken';
      throw error;
    }
    const row = await prisma.slackMentionDispatch.findUnique({
      where: { teamId_appId_eventId: key },
      select: { replyClaimToken: true, resultMessageId: true },
    });
    if (row === null || row.replyClaimToken !== token) return 'claim_lost';
    return row.resultMessageId === messageId ? 'claimed' : 'taken';
  },
  reserveResult: async (key, token, kind, now) => {
    const { prisma } = await import('@/lib/prisma');
    const { count } = await prisma.slackMentionDispatch.updateMany({
      where: { ...key, replyClaimToken: token, resultKind: null },
      data: { resultKind: kind, resultReservedAt: now },
    });
    if (count === 1) return 'reserved';
    return (await held(key, token)) ? 'already' : 'claim_lost';
  },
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
        // Not parked on an acknowledgment that promised a result.
        OR: [
          { finalKind: null },
          { finalKind: { not: 'reply' } },
          { finalPostedAt: null },
          { resultExpectedAt: null },
        ],
      },
      select: { id: true },
    });
    return holder !== null;
  },
  complete: (key, token, outcome, now) =>
    guardedWrite(
      key,
      token,
      { replyCompletedAt: null },
      {
        replyCompletedAt: now,
        replyOutcome: outcome,
        replyClaimToken: null,
        replyClaimedAt: null,
      },
    ),
};

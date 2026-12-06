// ---------------------------------------------------------------------------
// Slack's reply store on the channel tables (CAN-9008): `reply-store.ts`,
// statement for statement, over `channel_dispatches` and
// `channel_dispatch_updates`, for when `canopy-web-slack-channel-tables` is
// on. The claim, the replay-safe post slots, the result claim and work
// tracking (CAN-8985) keep their guarantees; every write mirrors the row
// and its updates back onto the `slack_*` tables in the same transaction.
//
// A message claim takes the same advisory lock (`messageLockKey`) in both
// modes, so a legacy result claim and a tracked update claim of one message
// serialize however the flag reads for each.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../../generated/client';
import { slackDispatchSourceOf } from '../dispatch-store';
import type { SlackEventKey } from '../event-store';
import {
  finalKindOf,
  messageLockKey,
  resultKindOf,
  trackingStateOf,
  updateKindOf,
  updateStatusKindOf,
  type SlackDispatchUpdateRow,
  type SlackReplyApprovalReservation,
  type SlackReplyClaimResult,
  type SlackReplyFinalReservation,
  type SlackReplyResultClaim,
  type SlackReplyStore,
  type SlackReplyWrite,
  type SlackTrackingWakeStore,
  type SlackUpdateClaim,
  type SlackUpdateReservation,
} from '../reply-store';
import { channelEventFilter } from './filters';
import { SLACK_CHANNEL, slackChannelEventKey, slackEventKeyOf } from './keys';
import { mirrorDispatches, mirrorUpdatedDispatches } from './mirror-sql';
import { inSlackWrite, slackEventLock, type SlackTx } from './mode';

function replyWrite<T>(
  key: SlackEventKey,
  write: (prisma: SlackTx) => Promise<T>,
): Promise<T> {
  return inSlackWrite(slackEventLock(key), async (prisma) => {
    const result = await write(prisma);
    await mirrorDispatches(prisma, 'channel', channelEventFilter(key));
    return result;
  });
}

const where = slackChannelEventKey;

function keyed(key: SlackEventKey) {
  return { channel_realm_eventKey: slackChannelEventKey(key) };
}

function realmSql(key: SlackEventKey): Prisma.Sql {
  const channelKey = slackChannelEventKey(key);
  return Prisma.sql`"channel" = ${SLACK_CHANNEL}
    AND "realm" = ${channelKey.realm}
    AND "event_key" = ${channelKey.eventKey}`;
}

const UPDATE_ROW_SELECT = {
  id: true,
  seq: true,
  messageId: true,
  kind: true,
  statusKind: true,
  attempts: true,
  reservedAt: true,
  postedAt: true,
  messageRef: true,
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
  readonly messageRef: string | null;
  readonly cardEditedAt: Date | null;
  readonly completedAt: Date | null;
}): SlackDispatchUpdateRow {
  return {
    id: row.id,
    seq: row.seq,
    messageId: row.messageId,
    kind: updateKindOf(row.kind),
    statusKind: updateStatusKindOf(row.statusKind),
    attempts: row.attempts,
    reservedAt: row.reservedAt,
    postedAt: row.postedAt,
    messageTs: row.messageRef,
    cardEditedAt: row.cardEditedAt,
    completedAt: row.completedAt,
  };
}

function updateWhere(
  key: SlackEventKey,
  token: string,
  updateId: bigint,
): Prisma.ChannelDispatchUpdateWhereInput {
  return {
    id: updateId,
    channelDispatch: { is: { ...where(key), replyClaimToken: token } },
  };
}

async function held(
  prisma: SlackTx,
  key: SlackEventKey,
  token: string,
): Promise<boolean> {
  const count = await prisma.channelDispatch.count({
    where: { ...where(key), replyClaimToken: token },
  });
  return count === 1;
}

function guardedWrite(
  key: SlackEventKey,
  token: string,
  extraWhere: Prisma.ChannelDispatchWhereInput,
  data: Prisma.ChannelDispatchUpdateManyMutationInput,
): Promise<SlackReplyWrite> {
  return replyWrite(key, async (prisma) => {
    const { count } = await prisma.channelDispatch.updateMany({
      where: { ...where(key), replyClaimToken: token, ...extraWhere },
      data,
    });
    return count === 1 ? 'ok' : 'claim_lost';
  });
}

async function updateWriteIn(
  prisma: SlackTx,
  key: SlackEventKey,
  token: string,
  updateId: bigint,
  extraWhere: Prisma.ChannelDispatchUpdateWhereInput,
  data: Prisma.ChannelDispatchUpdateUpdateManyMutationInput,
): Promise<SlackReplyWrite> {
  const { count } = await prisma.channelDispatchUpdate.updateMany({
    where: { ...updateWhere(key, token, updateId), ...extraWhere },
    data,
  });
  if (count === 1) return 'ok';
  return (await held(prisma, key, token)) ? 'ok' : 'claim_lost';
}

function updateWrite(
  key: SlackEventKey,
  token: string,
  updateId: bigint,
  extraWhere: Prisma.ChannelDispatchUpdateWhereInput,
  data: Prisma.ChannelDispatchUpdateUpdateManyMutationInput,
): Promise<SlackReplyWrite> {
  return replyWrite(key, (prisma) =>
    updateWriteIn(prisma, key, token, updateId, extraWhere, data),
  );
}

const ClaimRowsSchema = z.array(z.object({ reply_attempts: z.number() }));
const IdRowsSchema = z.array(z.object({ id: z.bigint() }));
const WakeRowsSchema = z.array(
  z.object({
    id: z.bigint(),
    realm: z.string(),
    event_key: z.string(),
    tracking_woken_at: z.date(),
  }),
);

export const CHANNEL_SLACK_REPLY_STORE: SlackReplyStore = {
  load: async (key) => {
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.channelDispatch.findUnique({
      where: keyed(key),
      select: {
        id: true,
        conversationId: true,
        threadId: true,
        messageId: true,
        senderId: true,
        userId: true,
        channelAccountLinkId: true,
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
        finalMessageRef: true,
        approvalReservedAt: true,
        approvalPostedAt: true,
        resultExpectedAt: true,
        resultMessageId: true,
        resultKind: true,
        resultReservedAt: true,
        resultPostedAt: true,
        resultMessageRef: true,
        platformRetryAt: true,
        replyOutcome: true,
        replyCompletedAt: true,
        trackingState: true,
        trackingStartedAt: true,
        trackingCheckedAt: true,
        trackingCardEditedAt: true,
        trackingPostCount: true,
        channelEvent: { select: { senderRealm: true, enterpriseId: true } },
      },
    });
    if (row === null) return null;
    return {
      teamId: key.teamId,
      appId: key.appId,
      eventId: key.eventId,
      id: row.id,
      channelId: row.conversationId,
      threadTs: row.threadId,
      messageTs: row.messageId,
      senderUserId: row.senderId,
      userId: row.userId,
      // A `channel_account_links` id; this job reads links from there too.
      slackAccountLinkId: row.channelAccountLinkId,
      remoteId: row.remoteId,
      relayDeviceId: row.relayDeviceId,
      chatId: row.chatId,
      userMessageId: row.userMessageId,
      sentAt: row.sentAt,
      source: slackDispatchSourceOf(row.source),
      replyAttempts: row.replyAttempts,
      finalKind: finalKindOf(row.finalKind),
      finalReservedAt: row.finalReservedAt,
      finalPostedAt: row.finalPostedAt,
      finalMessageTs: row.finalMessageRef,
      approvalReservedAt: row.approvalReservedAt,
      approvalPostedAt: row.approvalPostedAt,
      resultExpectedAt: row.resultExpectedAt,
      resultMessageId: row.resultMessageId,
      resultKind: resultKindOf(row.resultKind),
      resultReservedAt: row.resultReservedAt,
      resultPostedAt: row.resultPostedAt,
      resultMessageTs: row.resultMessageRef,
      slackRetryAt: row.platformRetryAt,
      replyOutcome: row.replyOutcome,
      replyCompletedAt: row.replyCompletedAt,
      senderTeamId: row.channelEvent.senderRealm,
      enterpriseId: row.channelEvent.enterpriseId,
      trackingState: trackingStateOf(row.trackingState),
      trackingStartedAt: row.trackingStartedAt,
      trackingCheckedAt: row.trackingCheckedAt,
      trackingCardEditedAt: row.trackingCardEditedAt,
      trackingPostCount: row.trackingPostCount,
    };
  },
  claim: (key, token, leaseMs) =>
    replyWrite(key, async (prisma): Promise<SlackReplyClaimResult> => {
      const claimed = ClaimRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          UPDATE "channel_dispatches"
             SET "reply_claimed_at" = now(),
                 "reply_claim_token" = ${token}::uuid,
                 "reply_attempts" = "reply_attempts" + 1,
                 "updated_at" = now()
           WHERE ${realmSql(key)}
             AND "reply_completed_at" IS NULL
             AND ("reply_claimed_at" IS NULL
                  OR "reply_claimed_at" <= now()
                     - ${leaseMs} * interval '1 millisecond')
          RETURNING "reply_attempts"
        `),
      );
      const row = claimed[0];
      if (row !== undefined) return { ok: true, attempts: row.reply_attempts };
      const current = await prisma.channelDispatch.findUnique({
        where: keyed(key),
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
      await prisma.channelDispatch.updateMany({
        where: { ...where(key), replyClaimToken: token },
        data: { replyClaimToken: null, replyClaimedAt: null },
      });
    }),
  reserveFinal: (key, token, kind, now) =>
    replyWrite(key, async (prisma): Promise<SlackReplyFinalReservation> => {
      const { count } = await prisma.channelDispatch.updateMany({
        where: { ...where(key), replyClaimToken: token, finalKind: null },
        data: { finalKind: kind, finalReservedAt: now },
      });
      if (count === 1) return { result: 'reserved' };
      const row = await prisma.channelDispatch.findUnique({
        where: keyed(key),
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
      { finalPostedAt: now, finalMessageRef: messageTs },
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
      const { count } = await prisma.channelDispatch.updateMany({
        where: {
          ...where(key),
          replyClaimToken: token,
          approvalReservedAt: null,
        },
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
          const row = await tx.channelDispatch.findUnique({
            where: keyed(key),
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
          const update = await tx.channelDispatchUpdate.findUnique({
            where: { chatId_messageId: { chatId: row.chatId, messageId } },
            select: { id: true },
          });
          if (update !== null) return 'taken';
          const { count } = await tx.channelDispatch.updateMany({
            where: {
              ...where(key),
              replyClaimToken: token,
              resultMessageId: null,
            },
            data: { resultMessageId: messageId },
          });
          return count === 1 ? 'claimed' : 'claim_lost';
        },
      );
    } catch (error) {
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
      const { count } = await prisma.channelDispatch.updateMany({
        where: { ...where(key), replyClaimToken: token, resultKind: null },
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
      { resultPostedAt: now, resultMessageRef: messageTs },
    ),
  clearResult: (key, token, reservedAt) =>
    guardedWrite(
      key,
      token,
      { resultReservedAt: reservedAt, resultPostedAt: null },
      { resultKind: null, resultReservedAt: null },
    ),
  setSlackRetryAt: (key, token, at) =>
    guardedWrite(key, token, {}, { platformRetryAt: at }),
  hasOtherStatusHolder: async (key, thread, sentAfter) => {
    const { prisma } = await import('@/lib/prisma');
    const channelKey = slackChannelEventKey(key);
    const holder = await prisma.channelDispatch.findFirst({
      where: {
        channel: SLACK_CHANNEL,
        realm: channelKey.realm,
        conversationId: thread.channelId,
        threadId: thread.threadTs,
        eventKey: { not: channelKey.eventKey },
        source: { in: ['mention', 'direct_message'] },
        replyCompletedAt: null,
        approvalPostedAt: null,
        sentAt: { gt: sentAfter },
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
      const rows = IdRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          UPDATE "channel_dispatches"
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
           WHERE ${realmSql(key)}
             AND "reply_claim_token" = ${token}::uuid
             AND "reply_completed_at" IS NULL
          RETURNING "id"
        `),
      );
      return rows.length === 1 ? 'ok' : 'claim_lost';
    }),
  startTracking: (key, token, now) =>
    inSlackWrite(slackEventLock(key), async (tx): Promise<SlackReplyWrite> => {
      const { count } = await tx.channelDispatch.updateMany({
        where: { ...where(key), replyClaimToken: token, trackingState: null },
        data: {
          trackingState: 'active',
          trackingStartedAt: now,
          trackingCheckedAt: now,
        },
      });
      if (count !== 1) return 'claim_lost';
      const channelKey = slackChannelEventKey(key);
      const woken = IdRowsSchema.parse(
        await tx.$queryRaw(Prisma.sql`
        UPDATE "channel_dispatches" AS older
           SET "tracking_wake_requested_at" = now()
          FROM "channel_dispatches" AS self
         WHERE self."channel" = ${SLACK_CHANNEL}
           AND self."realm" = ${channelKey.realm}
           AND self."event_key" = ${channelKey.eventKey}
           AND older."chat_id" = self."chat_id"
           AND older."user_id" = self."user_id"
           AND older."id" <> self."id"
           AND older."sent_at" < self."sent_at"
           AND older."tracking_state" = 'active'
           AND older."reply_completed_at" IS NULL
        RETURNING older."id"
      `),
      );
      await mirrorDispatches(tx, 'channel', channelEventFilter(key), {
        updates: false,
      });
      await mirrorUpdatedDispatches(
        tx,
        'channel',
        woken.map((row) => row.id),
      );
      return 'ok';
    }),
  park: (key, token) =>
    replyWrite(key, async (prisma): Promise<SlackReplyWrite> => {
      const rows = IdRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          UPDATE "channel_dispatches"
             SET "tracking_checked_at" = now(),
                 "reply_claim_token" = NULL,
                 "reply_claimed_at" = NULL,
                 "updated_at" = now()
           WHERE ${realmSql(key)}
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
        const mine = await tx.channelDispatch.count({
          where: { ...where(key), replyClaimToken: token },
        });
        if (mine !== 1) return { result: 'claim_lost' };
        const legacy = await tx.channelDispatch.count({
          where: {
            channel: SLACK_CHANNEL,
            chatId: row.chatId,
            resultMessageId: messageId,
          },
        });
        if (legacy > 0) return { result: 'taken' };
        const existing = await tx.channelDispatchUpdate.findUnique({
          where: { chatId_messageId: { chatId: row.chatId, messageId } },
          select: { ...UPDATE_ROW_SELECT, channelDispatchId: true },
        });
        if (existing !== null) {
          if (existing.channelDispatchId !== row.id) return { result: 'taken' };
          return { result: 'claimed', update: updateRowOf(existing) };
        }
        const last = await tx.channelDispatchUpdate.aggregate({
          where: { channelDispatchId: row.id },
          _max: { seq: true },
        });
        const created = await tx.channelDispatchUpdate.create({
          data: {
            channelDispatchId: row.id,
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
        const { prisma } = await import('@/lib/prisma');
        const existing = await prisma.channelDispatchUpdate.findUnique({
          where: { chatId_messageId: { chatId: row.chatId, messageId } },
          select: { ...UPDATE_ROW_SELECT, channelDispatchId: true },
        });
        if (existing === null || existing.channelDispatchId !== row.id) {
          return { result: 'taken' };
        }
        return { result: 'claimed', update: updateRowOf(existing) };
      }
      throw error;
    }
  },
  reserveUpdate: (key, token, updateId, now, anyState = false) =>
    replyWrite(key, async (prisma): Promise<SlackUpdateReservation> => {
      const { count } = await prisma.channelDispatchUpdate.updateMany({
        where: {
          id: updateId,
          reservedAt: null,
          channelDispatch: {
            is: {
              ...where(key),
              replyClaimToken: token,
              ...(anyState ? {} : { trackingState: 'active' }),
            },
          },
        },
        data: { reservedAt: now },
      });
      if (count === 1) return 'reserved';
      const row = await prisma.channelDispatch.findUnique({
        where: keyed(key),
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
      const { count } = await tx.channelDispatchUpdate.updateMany({
        where: {
          ...updateWhere(key, token, updateId),
          reservedAt: { not: null },
          postedAt: null,
        },
        data: { postedAt: now, messageRef: messageTs },
      });
      if (count === 1) {
        await tx.channelDispatch.updateMany({
          where: { ...where(key), replyClaimToken: token },
          data: { trackingPostCount: { increment: 1 } },
        });
        return 'ok';
      }
      const mine = await tx.channelDispatch.count({
        where: { ...where(key), replyClaimToken: token },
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
      const { count } = await tx.channelDispatch.updateMany({
        where: { ...where(key), replyClaimToken: token },
        data: { trackingCardEditedAt: now },
      });
      if (count !== 1) return 'claim_lost';
      if (updateId !== null) {
        await tx.channelDispatchUpdate.updateMany({
          where: { id: updateId },
          data: { cardEditedAt: now },
        });
      }
      return 'ok';
    }),
  bumpUpdateAttempts: (key, token, updateId) =>
    replyWrite(key, async (prisma): Promise<number | 'claim_lost'> => {
      const { count } = await prisma.channelDispatchUpdate.updateMany({
        where: updateWhere(key, token, updateId),
        data: { attempts: { increment: 1 } },
      });
      if (count !== 1) return 'claim_lost';
      const update = await prisma.channelDispatchUpdate.findUnique({
        where: { id: updateId },
        select: { attempts: true },
      });
      return update === null ? 'claim_lost' : update.attempts;
    }),
  finishUpdate: (key, token, updateId, kind, now) =>
    replyWrite(key, async (prisma): Promise<SlackReplyWrite> => {
      const { count } = await prisma.channelDispatchUpdate.updateMany({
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
    const rows = await prisma.channelDispatchUpdate.findMany({
      where: { channelDispatchId: dispatchId },
      orderBy: { seq: 'asc' },
      select: UPDATE_ROW_SELECT,
    });
    return rows.map(updateRowOf);
  },
  nextTrackedBoundary: async (chatId, sentAt) => {
    const { prisma } = await import('@/lib/prisma');
    const later = await prisma.channelDispatch.findFirst({
      where: {
        channel: SLACK_CHANNEL,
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

export const CHANNEL_SLACK_TRACKING_WAKE_STORE: SlackTrackingWakeStore = {
  requestWake: (userId, chatId) =>
    inSlackWrite(null, async (prisma) => {
      const woken = IdRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
        UPDATE "channel_dispatches"
           SET "tracking_wake_requested_at" = now()
         WHERE "channel" = ${SLACK_CHANNEL}
           AND "user_id" = ${userId}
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
        'channel',
        woken.map((row) => row.id),
      );
    }),
  claimDueWakes: (limit, backstopMs) =>
    inSlackWrite(null, async (prisma) => {
      const rows = WakeRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          UPDATE "channel_dispatches"
             SET "tracking_woken_at" = now()
           WHERE "id" IN (
             SELECT "id"
               FROM "channel_dispatches"
              WHERE "channel" = ${SLACK_CHANNEL}
                AND "tracking_state" IN ('active', 'stopped')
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
          RETURNING "id", "realm", "event_key", "tracking_woken_at"
        `),
      );
      if (rows.length > 0) {
        await mirrorUpdatedDispatches(
          prisma,
          'channel',
          rows.map((row) => row.id),
        );
      }
      return rows.flatMap((row) => {
        const key = slackEventKeyOf({
          channel: SLACK_CHANNEL,
          realm: row.realm,
          eventKey: row.event_key,
        });
        return key === null
          ? []
          : [{ ...key, id: row.id, stamp: row.tracking_woken_at }];
      });
    }),
  clearWake: (id, stamp) =>
    inSlackWrite(null, async (prisma) => {
      await prisma.channelDispatch.updateMany({
        where: { id, channel: SLACK_CHANNEL, trackingWokenAt: stamp },
        data: { trackingWokenAt: null },
      });
      await mirrorUpdatedDispatches(prisma, 'channel', [id]);
    }),
};

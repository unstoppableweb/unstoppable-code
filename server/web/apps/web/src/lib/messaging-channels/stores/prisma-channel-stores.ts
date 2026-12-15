// ---------------------------------------------------------------------------
// The channel core's store ports over the channel-neutral tables (CAN-9003):
// `channel_events`, `channel_dispatches`, `channel_setup_notices`,
// `channel_account_links` and `channel_link_attempts`.
//
// Each implementation mirrors the Slack store it generalizes, statement for
// statement, so the two keep the same guarantees: the dispatch claim is one
// conditional update against the database clock, every write after a claim
// checks the claim token, a mapping insert counts every unique index as a
// conflict, and a setup notice reservation is one statement. Rows are
// addressed by `(channel, realm, event_key)`; the numeric id never leaves
// this module except as the row's arrival order for follow-ups.
//
// Messages on one conversation are ordered by arrival (`channel_events.id`),
// since app message ids don't share one order across apps.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import type { Prisma } from '../../../../generated/client';
import type {
  ChannelId,
  ChannelLinkFlow,
  ChannelMessageKind,
} from '../core/contract';
import {
  isFollowUpEligible,
  type ChannelFollowUpWindow,
} from '../core/follow-up-window';
import type { ChannelEventKey } from '../core/ids';
import type { ChannelEventRecord } from '../core/ingress';
import {
  CHANNEL_LINK_EVALUATION_SELECT,
  type ChannelLinkForEvaluation,
} from '../core/link-evaluation';
import {
  CHANNEL_SETUP_NOTICE_WINDOW_MS,
  type ChannelClaimedWrite,
  type ChannelDispatchEventStore,
  type ChannelDispatchRow,
  type ChannelDispatchStore,
  type ChannelEventIngressStore,
  type ChannelEventSweepStore,
  type ChannelFollowUpStore,
  type ChannelLinkAttemptStore,
  type ChannelLinkStore,
  type ChannelReplyFinalKind,
  type ChannelReplyResultKind,
  type ChannelReplyRow,
  type ChannelReplyStore,
  type ChannelSetupNoticeStore,
} from '../core/ports';

/** A `channel_events` row's address, as the bindings read it. */
export interface ChannelEventRow extends ChannelEventKey {
  /** Arrival order within the table; never leaves the stores and bindings. */
  readonly id: bigint;
  readonly eventTime: Date;
  readonly conversationId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly senderId: string;
  readonly senderRealm: string | null;
  readonly enterpriseId: string | null;
}

/** Every channel the core knows; the mapped type keeps this exhaustive. */
const CHANNEL_IDS: { readonly [K in ChannelId]: K } = {
  slack: 'slack',
  discord: 'discord',
  telegram: 'telegram',
  webhook: 'webhook',
  test: 'test',
};

const KNOWN_CHANNELS: readonly ChannelId[] = Object.values(CHANNEL_IDS);

function channelIdOf(value: string): ChannelId | null {
  return KNOWN_CHANNELS.find((channel) => channel === value) ?? null;
}

function kindOf(value: string): ChannelMessageKind {
  // An ambient row (CAN-9801) reads as itself, so it is never handled, or
  // posted to, as a mention.
  if (
    value === 'follow_up' ||
    value === 'ambient' ||
    value === 'direct_message'
  )
    return value;
  return 'mention';
}

function finalKindOf(value: string | null): ChannelReplyFinalKind | null {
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

function resultKindOf(value: string | null): ChannelReplyResultKind | null {
  switch (value) {
    case 'reply':
    case 'deadline':
    case 'turn_stopped':
      return value;
    default:
      return null;
  }
}

function keyWhere(key: ChannelEventKey): {
  channel: string;
  realm: string;
  eventKey: string;
} {
  return { channel: key.channel, realm: key.realm, eventKey: key.eventKey };
}

// ---------------------------------------------------------------------------
// Ingress and sweep
// ---------------------------------------------------------------------------

const ClaimedRowsSchema = z.array(
  z.object({
    channel: z.string(),
    realm: z.string(),
    event_key: z.string(),
    event_type: z.string(),
  }),
);

/**
 * Slack's rows on these tables are swept by Slack's own sweeper
 * (`lib/slack/event-sweep.ts`), with Slack's own cutoffs and batches, so
 * the channel sweeper leaves them alone.
 */
const NOT_SLACK = { channel: { not: 'slack' } } as const;

export const PRISMA_CHANNEL_EVENT_STORE: ChannelEventIngressStore<
  ChannelEventKey,
  ChannelEventRecord
> &
  ChannelEventSweepStore<ChannelEventKey> = {
  insert: async (record) => {
    const { prisma } = await import('@/lib/prisma');
    // `skipDuplicates` is `INSERT ... ON CONFLICT DO NOTHING` on the unique
    // key, so a concurrent retry of the same delivery inserts nothing.
    const { count } = await prisma.channelEvent.createMany({
      data: [
        {
          channel: record.channel,
          realm: record.realm,
          eventKey: record.eventKey,
          eventType: record.kind,
          eventTime: record.eventTime,
          conversationId: record.conversationId,
          threadId: record.threadId,
          messageId: record.messageId,
          senderId: record.senderId,
          senderRealm: record.senderRealm,
          enterpriseId: record.enterpriseId,
          textEnc: record.textEnc,
          keyVersion: record.keyVersion,
          fileCount: record.fileCount,
          createdAt: record.createdAt,
          updatedAt: record.createdAt,
        },
      ],
      skipDuplicates: true,
    });
    return count === 1 ? 'inserted' : 'duplicate';
  },
  markPublished: async (key, publishedAt) => {
    const { prisma } = await import('@/lib/prisma');
    await prisma.channelEvent.updateMany({
      where: { ...keyWhere(key), publishedAt: null },
      data: { publishedAt },
    });
  },
  claimPending: async (options) => {
    if (options.limit <= 0) return [];
    const { prisma } = await import('@/lib/prisma');
    const { Prisma } = await import('../../../../generated/client');
    const rows = ClaimedRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        UPDATE "channel_events"
           SET "last_publish_attempt_at" = ${options.now},
               "publish_attempts" = "publish_attempts" + 1,
               "updated_at" = ${options.now}
         WHERE "id" IN (
           SELECT "id" FROM "channel_events"
            WHERE "published_at" IS NULL
              AND "abandoned_at" IS NULL
              -- Only the sweeper's own channel: it publishes to that
              -- channel's topic alone.
              AND "channel" = ${options.channel}
              AND "created_at" <= ${options.createdAtOrBefore}
              AND "created_at" > ${options.createdAfter}
              AND ("last_publish_attempt_at" IS NULL
                   OR "last_publish_attempt_at" <= ${options.leaseExpiredAtOrBefore})
            ORDER BY "created_at" ASC
            LIMIT ${options.limit}
            FOR UPDATE SKIP LOCKED
         )
        RETURNING "channel", "realm", "event_key", "event_type"
      `),
    );
    return rows.flatMap((row) => {
      const channel = channelIdOf(row.channel);
      return channel === null
        ? []
        : [
            {
              key: { channel, realm: row.realm, eventKey: row.event_key },
              eventType: row.event_type,
            },
          ];
    });
  },
  abandonStale: async (createdBefore, now, limit) => {
    const { prisma } = await import('@/lib/prisma');
    const { count } = await prisma.channelEvent.updateMany({
      where: {
        ...NOT_SLACK,
        publishedAt: null,
        abandonedAt: null,
        createdAt: { lt: createdBefore },
      },
      data: { abandonedAt: now },
      limit,
    });
    return count;
  },
  clearText: async (createdBefore, limit) => {
    const { prisma } = await import('@/lib/prisma');
    const { count } = await prisma.channelEvent.updateMany({
      where: {
        ...NOT_SLACK,
        createdAt: { lt: createdBefore },
        OR: [{ textEnc: { not: null } }, { keyVersion: { not: null } }],
      },
      data: { textEnc: null, keyVersion: null },
      limit,
    });
    return count;
  },
  // The retention window is the same for every channel, so these sweeps
  // span all of them but Slack (see `NOT_SLACK`); a per-channel window would
  // add a `channel` filter.
  deleteExpired: async (createdBefore, limit) => {
    const { prisma } = await import('@/lib/prisma');
    const { count } = await prisma.channelEvent.deleteMany({
      where: { ...NOT_SLACK, createdAt: { lt: createdBefore } },
      limit,
    });
    return count;
  },
  pruneNotices: async (before, limit) => {
    const { prisma } = await import('@/lib/prisma');
    const { count } = await prisma.channelSetupNotice.deleteMany({
      where: { ...NOT_SLACK, lastSentAt: { lt: before } },
      limit,
    });
    return count;
  },
};

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

const EVENT_ROW_SELECT = {
  id: true,
  realm: true,
  eventKey: true,
  eventType: true,
  eventTime: true,
  conversationId: true,
  threadId: true,
  messageId: true,
  senderId: true,
  senderRealm: true,
  enterpriseId: true,
  textEnc: true,
  keyVersion: true,
  fileCount: true,
  abandonedAt: true,
  dispatchAttempts: true,
  dispatchSendStartedAt: true,
  statusPostedAt: true,
  dispatchCompletedAt: true,
} as const satisfies Prisma.ChannelEventSelect;

const ClaimRowsSchema = z.array(z.object({ dispatch_attempts: z.number() }));

const ClaimMissRowsSchema = z.array(
  z.object({ finished: z.boolean(), remaining_ms: z.number() }),
);

export const PRISMA_CHANNEL_DISPATCH_EVENT_STORE: ChannelDispatchEventStore<
  ChannelEventKey,
  ChannelEventRow
> = {
  load: async (key) => {
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.channelEvent.findUnique({
      where: { channel_realm_eventKey: keyWhere(key) },
      select: EVENT_ROW_SELECT,
    });
    if (row === null) return null;
    const loaded: ChannelDispatchRow<ChannelEventRow> = {
      eventType: row.eventType,
      eventTime: row.eventTime,
      target: {
        conversationId: row.conversationId,
        threadId: row.threadId,
        messageId: row.messageId,
        senderId: row.senderId,
      },
      textEnc: row.textEnc,
      keyVersion: row.keyVersion,
      fileCount: row.fileCount,
      abandonedAt: row.abandonedAt,
      dispatchAttempts: row.dispatchAttempts,
      dispatchSendStartedAt: row.dispatchSendStartedAt,
      statusPostedAt: row.statusPostedAt,
      dispatchCompletedAt: row.dispatchCompletedAt,
      native: {
        id: row.id,
        channel: key.channel,
        realm: row.realm,
        eventKey: row.eventKey,
        eventTime: row.eventTime,
        conversationId: row.conversationId,
        threadId: row.threadId,
        messageId: row.messageId,
        senderId: row.senderId,
        senderRealm: row.senderRealm,
        enterpriseId: row.enterpriseId,
      },
    };
    return loaded;
  },
  claim: async (key, token, leaseMs) => {
    const { prisma } = await import('@/lib/prisma');
    const { Prisma } = await import('../../../../generated/client');
    // The columns are UTC `timestamp`; `now() AT TIME ZONE 'UTC'` is the
    // database clock in the same terms, whatever the session time zone.
    const claimed = ClaimRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        UPDATE "channel_events"
           SET "dispatch_claimed_at" = (now() AT TIME ZONE 'UTC'),
               "dispatch_claim_token" = ${token}::uuid,
               "dispatch_attempts" = "dispatch_attempts" + 1,
               "updated_at" = (now() AT TIME ZONE 'UTC')
         WHERE "channel" = ${key.channel}
           AND "realm" = ${key.realm}
           AND "event_key" = ${key.eventKey}
           AND "abandoned_at" IS NULL
           AND "dispatch_completed_at" IS NULL
           AND ("dispatch_claimed_at" IS NULL
                OR "dispatch_claimed_at" <= (now() AT TIME ZONE 'UTC')
                   - ${leaseMs} * interval '1 millisecond')
        RETURNING "dispatch_attempts"
      `),
    );
    const row = claimed[0];
    if (row !== undefined) {
      return { ok: true, token, attempts: row.dispatch_attempts };
    }
    const missed = ClaimMissRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        SELECT ("abandoned_at" IS NOT NULL
                OR "dispatch_completed_at" IS NOT NULL) AS "finished",
               -- EXTRACT returns numeric, which Prisma reads as a Decimal;
               -- cast so the row parses as a number. GREATEST ignores NULL,
               -- so a released claim reads as 0.
               CEIL(GREATEST(0, EXTRACT(EPOCH FROM (
                 "dispatch_claimed_at" + ${leaseMs} * interval '1 millisecond'
                 - (now() AT TIME ZONE 'UTC'))) * 1000))::integer AS "remaining_ms"
          FROM "channel_events"
         WHERE "channel" = ${key.channel}
           AND "realm" = ${key.realm}
           AND "event_key" = ${key.eventKey}
      `),
    );
    const miss = missed[0];
    if (miss === undefined || miss.finished) {
      return { ok: false, reason: 'completed' };
    }
    // A claim released between the two reads leaves nothing to wait for.
    return { ok: false, reason: 'held', remainingMs: miss.remaining_ms };
  },
  release: async (key, token) => {
    const { prisma } = await import('@/lib/prisma');
    await prisma.channelEvent.updateMany({
      where: { ...keyWhere(key), dispatchClaimToken: token },
      data: { dispatchClaimedAt: null, dispatchClaimToken: null },
    });
  },
  markSendStarted: async (key, token, now) => {
    const { prisma } = await import('@/lib/prisma');
    const { count } = await prisma.channelEvent.updateMany({
      where: {
        ...keyWhere(key),
        dispatchClaimToken: token,
        dispatchSendStartedAt: null,
      },
      data: { dispatchSendStartedAt: now },
    });
    if (count === 1) return 'ok';
    const held = await prisma.channelEvent.count({
      where: { ...keyWhere(key), dispatchClaimToken: token },
    });
    return held === 1 ? 'ok' : 'claim_lost';
  },
  reserveStatusPost: async (key, token, now) => {
    const { prisma } = await import('@/lib/prisma');
    const { count } = await prisma.channelEvent.updateMany({
      where: {
        ...keyWhere(key),
        dispatchClaimToken: token,
        statusPostedAt: null,
      },
      data: { statusPostedAt: now },
    });
    if (count === 1) return 'reserved';
    const held = await prisma.channelEvent.count({
      where: { ...keyWhere(key), dispatchClaimToken: token },
    });
    return held === 1 ? 'already_posted' : 'claim_lost';
  },
  clearStatusPost: async (key, token, stampedAt) => {
    const { prisma } = await import('@/lib/prisma');
    await prisma.channelEvent.updateMany({
      where: {
        ...keyWhere(key),
        dispatchClaimToken: token,
        statusPostedAt: stampedAt,
      },
      data: { statusPostedAt: null },
    });
  },
  complete: async (key, token, outcome, now) => {
    const { prisma } = await import('@/lib/prisma');
    const { count } = await prisma.channelEvent.updateMany({
      where: {
        ...keyWhere(key),
        dispatchClaimToken: token,
        dispatchCompletedAt: null,
      },
      data: {
        dispatchCompletedAt: now,
        dispatchOutcome: outcome,
        dispatchClaimedAt: null,
        dispatchClaimToken: null,
      },
    });
    return count === 1 ? 'ok' : 'claim_lost';
  },
};

export const PRISMA_CHANNEL_DISPATCH_STORE: ChannelDispatchStore<ChannelEventKey> =
  {
    hasMapping: async (key) => {
      const { prisma } = await import('@/lib/prisma');
      const row = await prisma.channelDispatch.findUnique({
        where: { channel_realm_eventKey: keyWhere(key) },
        select: { id: true },
      });
      return row !== null;
    },
    insertMapping: async (key, claimToken, insert) => {
      const { prisma } = await import('@/lib/prisma');
      const { Prisma } = await import('../../../../generated/client');
      // No conflict target: the event, key and message indexes all count.
      const inserted = await prisma.$executeRaw(Prisma.sql`
        INSERT INTO "channel_dispatches" (
          "channel_event_id", "channel", "realm", "event_key",
          "conversation_id", "thread_id", "message_id", "sender_id",
          "user_id", "channel_account_link_id", "remote_id",
          "relay_device_id", "chat_id", "user_message_id", "worktree_id",
          "delivery", "sent_at", "source", "created_at", "updated_at"
        )
        SELECT e."id", e."channel", e."realm", e."event_key",
               e."conversation_id", e."thread_id", e."message_id",
               e."sender_id", ${insert.userId}, ${insert.linkId},
               ${insert.remoteId}::uuid, ${insert.relayDeviceId},
               ${insert.chatId}, ${insert.userMessageId}, ${insert.worktreeId},
               ${insert.delivery}, ${insert.sentAt}, ${insert.source},
               now(), now()
          FROM "channel_events" e
         WHERE e."channel" = ${key.channel}
           AND e."realm" = ${key.realm}
           AND e."event_key" = ${key.eventKey}
           AND e."dispatch_claim_token" = ${claimToken}::uuid
        ON CONFLICT DO NOTHING
      `);
      if (inserted === 1) return 'inserted';
      const existing = await prisma.channelDispatch.findUnique({
        where: { channel_realm_eventKey: keyWhere(key) },
        select: { id: true },
      });
      if (existing !== null) return 'recorded';
      const sameMessage = await prisma.channelDispatch.findUnique({
        where: { userMessageId: insert.userMessageId },
        select: { id: true },
      });
      return sameMessage !== null ? 'duplicate_message' : 'claim_lost';
    },
  };

const ReservationRowsSchema = z.array(
  z.object({
    previous_sent_at: z.date().nullable(),
    previous_reason: z.string().nullable(),
  }),
);

export const PRISMA_CHANNEL_SETUP_NOTICE_STORE: ChannelSetupNoticeStore<ChannelEventRow> =
  {
    reserve: async (row, reason, now) => {
      const { prisma } = await import('@/lib/prisma');
      const { Prisma } = await import('../../../../generated/client');
      const cutoff = new Date(now.getTime() - CHANNEL_SETUP_NOTICE_WINDOW_MS);
      const rows = ReservationRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          WITH prev AS (
            SELECT "last_sent_at", "last_reason" FROM "channel_setup_notices"
             WHERE "channel" = ${row.channel}
               AND "realm" = ${row.realm}
               AND "external_user_id" = ${row.senderId}
          )
          INSERT INTO "channel_setup_notices" (
            "channel", "realm", "external_user_id", "last_sent_at",
            "last_reason", "created_at", "updated_at"
          )
          VALUES (${row.channel}, ${row.realm}, ${row.senderId}, ${now},
                  ${reason}, ${now}, ${now})
          ON CONFLICT ("channel", "realm", "external_user_id") DO UPDATE
             SET "last_sent_at" = EXCLUDED."last_sent_at",
                 "last_reason" = EXCLUDED."last_reason",
                 "updated_at" = EXCLUDED."updated_at"
           WHERE "channel_setup_notices"."last_sent_at" <= ${cutoff}
          RETURNING (SELECT "last_sent_at" FROM prev) AS "previous_sent_at",
                    (SELECT "last_reason" FROM prev) AS "previous_reason"
        `),
      );
      const reserved = rows[0];
      if (reserved === undefined) return { reserved: false };
      return {
        reserved: true,
        previous:
          reserved.previous_sent_at !== null &&
          reserved.previous_reason !== null
            ? {
                sentAt: reserved.previous_sent_at,
                reason: reserved.previous_reason,
              }
            : null,
      };
    },
    revert: async (row, sentAt, previous) => {
      const { prisma } = await import('@/lib/prisma');
      const where = {
        channel: row.channel,
        realm: row.realm,
        externalUserId: row.senderId,
        lastSentAt: sentAt,
      };
      if (previous === null) {
        await prisma.channelSetupNotice.deleteMany({ where });
        return;
      }
      await prisma.channelSetupNotice.updateMany({
        where,
        data: { lastSentAt: previous.sentAt, lastReason: previous.reason },
      });
    },
  };

const WindowRowsSchema = z.array(
  z.object({ open: z.boolean().nullable(), anchor: z.date().nullable() }),
);

export const PRISMA_CHANNEL_FOLLOW_UP_STORE: ChannelFollowUpStore<ChannelEventRow> =
  {
    isEligible: async (row) => {
      const { prisma } = await import('@/lib/prisma');
      const { Prisma } = await import('../../../../generated/client');
      // Served by the (channel, realm, conversation, thread, sender) index.
      const rows = WindowRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          WITH conv AS (
            SELECT "source", "channel_event_id", "follow_ups_stopped_at",
                   "final_kind", "final_posted_at", "reply_completed_at",
                   "result_kind", "result_posted_at", "sent_at"
              FROM "channel_dispatches"
             WHERE "channel" = ${row.channel}
               AND "realm" = ${row.realm}
               AND "conversation_id" = ${row.conversationId}
               AND "thread_id" = ${row.threadId}
               AND "sender_id" = ${row.senderId}
          )
          SELECT (SELECT "follow_ups_stopped_at" IS NULL FROM conv
                   WHERE "source" = 'mention'
                     AND "channel_event_id" < ${row.id}
                   ORDER BY "channel_event_id" DESC LIMIT 1) AS "open",
                 GREATEST(
                   (SELECT max("final_posted_at") FROM conv
                     WHERE "final_kind" = 'reply'),
                   (SELECT max("result_posted_at") FROM conv
                     WHERE "result_kind" = 'reply'),
                   (SELECT max("sent_at") FROM conv
                     WHERE "reply_completed_at" IS NULL)
                 ) AS "anchor"
        `),
      );
      const window: ChannelFollowUpWindow | undefined = rows[0];
      return window !== undefined && isFollowUpEligible(window, row.eventTime);
    },
    stopConversation: async (row, now) => {
      const { prisma } = await import('@/lib/prisma');
      const { Prisma } = await import('../../../../generated/client');
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "channel_dispatches"
           SET "follow_ups_stopped_at" = COALESCE("follow_ups_stopped_at", ${now}),
               "updated_at" = now()
         WHERE "id" = (
           SELECT "id" FROM "channel_dispatches"
            WHERE "channel" = ${row.channel}
              AND "realm" = ${row.realm}
              AND "conversation_id" = ${row.conversationId}
              AND "thread_id" = ${row.threadId}
              AND "sender_id" = ${row.senderId}
              AND "source" = 'mention'
              AND "channel_event_id" < ${row.id}
            ORDER BY "channel_event_id" DESC
            LIMIT 1
         )
      `);
    },
  };

// ---------------------------------------------------------------------------
// Reply
// ---------------------------------------------------------------------------

const REPLY_ROW_SELECT = {
  id: true,
  channelEventId: true,
  realm: true,
  eventKey: true,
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
  finalKind: true,
  finalReservedAt: true,
  finalPostedAt: true,
  finalMessageRef: true,
  approvalReservedAt: true,
  pendingMarkedAt: true,
  resultExpectedAt: true,
  resultMessageId: true,
  resultKind: true,
  resultReservedAt: true,
  resultPostedAt: true,
  platformRetryAt: true,
  replyCompletedAt: true,
  channelEvent: {
    select: { eventTime: true, senderRealm: true, enterpriseId: true },
  },
} as const satisfies Prisma.ChannelDispatchSelect;

const ReplyClaimRowsSchema = z.array(z.object({ reply_attempts: z.number() }));

async function replyHeld(
  key: ChannelEventKey,
  token: string,
): Promise<boolean> {
  const { prisma } = await import('@/lib/prisma');
  const count = await prisma.channelDispatch.count({
    where: { ...keyWhere(key), replyClaimToken: token },
  });
  return count === 1;
}

/** One token-guarded `updateMany`; `claim_lost` when no row matched. */
async function guardedWrite(
  key: ChannelEventKey,
  token: string,
  extraWhere: Prisma.ChannelDispatchWhereInput,
  data: Prisma.ChannelDispatchUpdateManyMutationInput,
): Promise<ChannelClaimedWrite> {
  const { prisma } = await import('@/lib/prisma');
  const { count } = await prisma.channelDispatch.updateMany({
    where: { ...keyWhere(key), replyClaimToken: token, ...extraWhere },
    data,
  });
  return count === 1 ? 'ok' : 'claim_lost';
}

export const PRISMA_CHANNEL_REPLY_STORE: ChannelReplyStore<
  ChannelEventKey,
  ChannelEventRow
> = {
  load: async (key) => {
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.channelDispatch.findUnique({
      where: { channel_realm_eventKey: keyWhere(key) },
      select: REPLY_ROW_SELECT,
    });
    if (row === null) return null;
    const loaded: ChannelReplyRow<ChannelEventRow> = {
      id: row.id,
      target: {
        conversationId: row.conversationId,
        threadId: row.threadId,
        messageId: row.messageId,
        senderId: row.senderId,
      },
      userId: row.userId,
      linkId: row.channelAccountLinkId,
      remoteId: row.remoteId,
      relayDeviceId: row.relayDeviceId,
      chatId: row.chatId,
      userMessageId: row.userMessageId,
      sentAt: row.sentAt,
      source: kindOf(row.source),
      finalKind: finalKindOf(row.finalKind),
      finalReservedAt: row.finalReservedAt,
      finalPostedAt: row.finalPostedAt,
      finalMessageRef: row.finalMessageRef,
      // Only Slack edits a card (CAN-10212); these channels keep no base.
      finalCardBase: null,
      approvalReservedAt: row.approvalReservedAt,
      pendingMarkedAt: row.pendingMarkedAt,
      resultExpectedAt: row.resultExpectedAt,
      resultMessageId: row.resultMessageId,
      resultKind: resultKindOf(row.resultKind),
      resultReservedAt: row.resultReservedAt,
      resultPostedAt: row.resultPostedAt,
      platformRetryAt: row.platformRetryAt,
      replyCompletedAt: row.replyCompletedAt,
      // The channel tables don't track work yet (no tracking store).
      trackingState: null,
      trackingStartedAt: null,
      trackingCardEditedAt: null,
      trackingPostCount: 0,
      native: {
        id: row.channelEventId,
        channel: key.channel,
        realm: row.realm,
        eventKey: row.eventKey,
        eventTime: row.channelEvent.eventTime,
        conversationId: row.conversationId,
        threadId: row.threadId,
        messageId: row.messageId,
        senderId: row.senderId,
        senderRealm: row.channelEvent.senderRealm,
        enterpriseId: row.channelEvent.enterpriseId,
      },
    };
    return loaded;
  },
  claim: async (key, token, leaseMs) => {
    const { prisma } = await import('@/lib/prisma');
    const { Prisma } = await import('../../../../generated/client');
    // `timestamptz` columns, so `now()` is the database clock directly.
    const claimed = ReplyClaimRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        UPDATE "channel_dispatches"
           SET "reply_claimed_at" = now(),
               "reply_claim_token" = ${token}::uuid,
               "reply_attempts" = "reply_attempts" + 1,
               "updated_at" = now()
         WHERE "channel" = ${key.channel}
           AND "realm" = ${key.realm}
           AND "event_key" = ${key.eventKey}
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
      where: { channel_realm_eventKey: keyWhere(key) },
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
    await prisma.channelDispatch.updateMany({
      where: { ...keyWhere(key), replyClaimToken: token },
      data: { replyClaimToken: null, replyClaimedAt: null },
    });
  },
  reserveFinal: async (key, token, kind, now) => {
    const { prisma } = await import('@/lib/prisma');
    const { count } = await prisma.channelDispatch.updateMany({
      where: { ...keyWhere(key), replyClaimToken: token, finalKind: null },
      data: { finalKind: kind, finalReservedAt: now },
    });
    if (count === 1) return { result: 'reserved' };
    const row = await prisma.channelDispatch.findUnique({
      where: { channel_realm_eventKey: keyWhere(key) },
      select: { replyClaimToken: true, finalKind: true },
    });
    if (
      row === null ||
      row.replyClaimToken !== token ||
      finalKindOf(row.finalKind) === null
    ) {
      return { result: 'claim_lost' };
    }
    return { result: 'already' };
  },
  restampFinal: (key, token, now) =>
    guardedWrite(
      key,
      token,
      { finalKind: { not: null }, finalPostedAt: null },
      { finalReservedAt: now },
    ),
  confirmFinal: (key, token, ref, now) =>
    guardedWrite(
      key,
      token,
      { finalKind: { not: null } },
      { finalPostedAt: now, finalMessageRef: ref },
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
    const { count } = await prisma.channelDispatch.updateMany({
      where: {
        ...keyWhere(key),
        replyClaimToken: token,
        approvalReservedAt: null,
      },
      data: { approvalReservedAt: now },
    });
    if (count === 1) return 'reserved';
    return (await replyHeld(key, token)) ? 'already' : 'claim_lost';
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
  reservePendingMark: async (key, token, now) => {
    const { prisma } = await import('@/lib/prisma');
    const { count } = await prisma.channelDispatch.updateMany({
      where: {
        ...keyWhere(key),
        replyClaimToken: token,
        pendingMarkedAt: null,
      },
      data: { pendingMarkedAt: now },
    });
    if (count === 1) return 'reserved';
    return (await replyHeld(key, token)) ? 'already' : 'claim_lost';
  },
  expectResult: (key, token, now) =>
    guardedWrite(key, token, {}, { resultExpectedAt: now }),
  claimResultMessage: async (key, token, messageId) => {
    const { prisma } = await import('@/lib/prisma');
    const { Prisma } = await import('../../../../generated/client');
    try {
      const { count } = await prisma.channelDispatch.updateMany({
        where: {
          ...keyWhere(key),
          replyClaimToken: token,
          resultMessageId: null,
        },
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
    const row = await prisma.channelDispatch.findUnique({
      where: { channel_realm_eventKey: keyWhere(key) },
      select: { replyClaimToken: true, resultMessageId: true },
    });
    if (row === null || row.replyClaimToken !== token) return 'claim_lost';
    return row.resultMessageId === messageId ? 'claimed' : 'taken';
  },
  reserveResult: async (key, token, kind, now) => {
    const { prisma } = await import('@/lib/prisma');
    const { count } = await prisma.channelDispatch.updateMany({
      where: { ...keyWhere(key), replyClaimToken: token, resultKind: null },
      data: { resultKind: kind, resultReservedAt: now },
    });
    if (count === 1) return 'reserved';
    return (await replyHeld(key, token)) ? 'already' : 'claim_lost';
  },
  restampResult: (key, token, now) =>
    guardedWrite(
      key,
      token,
      { resultReservedAt: { not: null }, resultPostedAt: null },
      { resultReservedAt: now },
    ),
  confirmResult: (key, token, ref, now) =>
    guardedWrite(
      key,
      token,
      { resultReservedAt: { not: null } },
      { resultPostedAt: now, resultMessageRef: ref },
    ),
  clearResult: (key, token, reservedAt) =>
    guardedWrite(
      key,
      token,
      { resultReservedAt: reservedAt, resultPostedAt: null },
      { resultKind: null, resultReservedAt: null },
    ),
  setPlatformRetryAt: (key, token, at) =>
    guardedWrite(key, token, {}, { platformRetryAt: at }),
  hasOtherWorkingHolder: async (key, row, sentAfter) => {
    const { prisma } = await import('@/lib/prisma');
    // Served by the prefix of the (channel, realm, conversation, thread,
    // sender) index: the holder may be any sender in the thread.
    const holder = await prisma.channelDispatch.findFirst({
      where: {
        channel: key.channel,
        realm: key.realm,
        conversationId: row.target.conversationId,
        threadId: row.target.threadId,
        eventKey: { not: key.eventKey },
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

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

export const PRISMA_CHANNEL_LINK_STORE: ChannelLinkStore<ChannelLinkForEvaluation> =
  {
    loadActiveLink: async (identity) => {
      const { prisma } = await import('@/lib/prisma');
      return prisma.channelAccountLink.findFirst({
        where: {
          channel: identity.channel,
          realm: identity.realm,
          externalUserId: identity.externalUserId,
          unlinkedAt: null,
        },
        select: CHANNEL_LINK_EVALUATION_SELECT,
      });
    },
  };

const ConsumedAttemptRowsSchema = z.array(
  z.object({
    id: z.number(),
    channel: z.string(),
    flow: z.string(),
    state_hash: z.string(),
    nonce_hash: z.string().nullable(),
    user_id: z.number(),
    session_id: z.string().nullable(),
    realm: z.string().nullable(),
    agent_remote_identity_id: z.number().nullable(),
    expires_at: z.date(),
    redirect_uri: z.string().nullable(),
  }),
);

function linkFlowOf(value: string): ChannelLinkFlow | null {
  return value === 'oidc' ||
    value === 'oauth' ||
    value === 'deep_link' ||
    value === 'code'
    ? value
    : null;
}

export const PRISMA_CHANNEL_LINK_ATTEMPT_STORE: ChannelLinkAttemptStore = {
  create: async (attempt, now) => {
    const { prisma } = await import('@/lib/prisma');
    await prisma.$transaction([
      prisma.channelLinkAttempt.deleteMany({
        where: {
          userId: attempt.userId,
          channel: attempt.channel,
          OR: [{ consumedAt: { not: null } }, { expiresAt: { lte: now } }],
        },
      }),
      prisma.channelLinkAttempt.create({
        data: {
          channel: attempt.channel,
          flow: attempt.flow,
          stateHash: attempt.stateHash,
          nonceHash: attempt.nonceHash,
          userId: attempt.userId,
          sessionId: attempt.sessionId,
          realm: attempt.realm,
          agentRemoteIdentityId: attempt.agentRemoteIdentityId,
          expiresAt: attempt.expiresAt,
          redirectUri: attempt.redirectUri ?? null,
        },
      }),
    ]);
  },
  consume: async (channel, stateHash, now) => {
    const { prisma } = await import('@/lib/prisma');
    const { Prisma } = await import('../../../../generated/client');
    // One conditional update consumes at most once and returns the row it
    // spent, so nothing can delete it between the consume and the read.
    const rows = ConsumedAttemptRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        UPDATE "channel_link_attempts"
           SET "consumed_at" = ${now},
               "updated_at" = ${now}
         WHERE "channel" = ${channel}
           AND "state_hash" = ${stateHash}
           AND "consumed_at" IS NULL
           AND "expires_at" > ${now}
        RETURNING "id", "channel", "flow", "state_hash", "nonce_hash",
                  "user_id", "session_id", "realm",
                  "agent_remote_identity_id", "expires_at", "redirect_uri"
      `),
    );
    const row = rows[0];
    if (row === undefined) return null;
    const flow = linkFlowOf(row.flow);
    if (flow === null) return null;
    return {
      id: row.id,
      channel: row.channel,
      flow,
      stateHash: row.state_hash,
      nonceHash: row.nonce_hash,
      userId: row.user_id,
      sessionId: row.session_id,
      realm: row.realm,
      agentRemoteIdentityId: row.agent_remote_identity_id,
      expiresAt: row.expires_at,
      redirectUri: row.redirect_uri,
    };
  },
};

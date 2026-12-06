// ---------------------------------------------------------------------------
// Slack's message stores on the channel tables (CAN-9008): the same
// interfaces as `event-store.ts`, `dispatch-store.ts` and
// `follow-up-store.ts`, statement for statement, over `channel_events`,
// `channel_dispatches`, `channel_dispatch_updates` and
// `channel_setup_notices`, for when `canopy-web-slack-channel-tables` is on.
// Every write mirrors what it touched back onto the `slack_*` tables in the
// same transaction, so turning the flag off again loses nothing.
//
// Rows are addressed by Slack's keys (`keys.ts`); the numeric ids these
// stores hand out are `channel_*` ids, so a job pins one table set for its
// whole run (`mode.ts`).
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../../generated/client';
import {
  deliveryOf,
  SLACK_SETUP_NOTICE_WINDOW_MS,
  slackDispatchSourceOf,
  type SlackDispatchStore,
  type SlackMappingInsertResult,
  type SlackMentionDispatchInsert,
  type SlackSetupNoticeKey,
  type SlackSetupNoticeReservation,
  type SlackSetupNoticeStore,
} from '../dispatch-store';
import type {
  SlackClaimedWrite,
  SlackDispatchClaimResult,
  SlackDispatchEventStore,
  SlackEventKey,
  SlackEventStore,
} from '../event-store';
import {
  isSlackFollowUpEligible,
  slackReactionTsBound,
  type SlackFollowUpStore,
} from '../follow-up-store';
import {
  channelConversationFilter,
  channelEventFilter,
  channelEventsFilter,
} from './filters';
import {
  channelEventTypeOfSlack,
  SLACK_CHANNEL,
  slackChannelEventKey,
  slackEventKeyOf,
  slackEventTypeOfChannel,
  slackRealm,
} from './keys';
import {
  deleteMirroredEventsGone,
  deleteMirroredNoticesGone,
  mirrorDispatches,
  mirrorEvents,
  mirrorNotice,
  mirrorUpdatedDispatches,
} from './mirror-sql';
import {
  inSlackWrite,
  slackEventLock,
  slackNoticeLock,
  type SlackTx,
} from './mode';

/** One write to a `channel_events` row and its mirror, under the event's lock. */
function eventWrite<T>(
  key: SlackEventKey,
  write: (prisma: SlackTx) => Promise<T>,
): Promise<T> {
  return inSlackWrite(slackEventLock(key), async (prisma) => {
    const result = await write(prisma);
    await mirrorEvents(prisma, 'channel', channelEventFilter(key));
    return result;
  });
}

/** The unique-key lookup of a Slack event's channel row. */
function keyed(key: SlackEventKey) {
  return { channel_realm_eventKey: slackChannelEventKey(key) };
}

/** A token-guarded `updateMany` where on a Slack event's channel row. */
function where(key: SlackEventKey) {
  return slackChannelEventKey(key);
}

// ---------------------------------------------------------------------------
// Ingress and the sweeper
// ---------------------------------------------------------------------------

const ClaimedRowsSchema = z.array(
  z.object({
    channel: z.string(),
    realm: z.string(),
    event_key: z.string(),
    event_type: z.string(),
  }),
);

export const CHANNEL_SLACK_EVENT_STORE: SlackEventStore = {
  insert: (record) =>
    eventWrite(record, async (prisma): Promise<'inserted' | 'duplicate'> => {
      const { count } = await prisma.channelEvent.createMany({
        data: [
          {
            ...slackChannelEventKey(record),
            eventType: channelEventTypeOfSlack(record.eventType),
            eventTime: record.eventTime,
            conversationId: record.channelId,
            threadId: record.threadTs,
            messageId: record.messageTs,
            senderId: record.senderUserId,
            senderRealm: record.senderTeamId,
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
    }),
  markPublished: (key, publishedAt) =>
    eventWrite(key, async (prisma) => {
      await prisma.channelEvent.updateMany({
        where: { ...where(key), publishedAt: null },
        data: { publishedAt },
      });
    }),
  claimPending: async (options) => {
    if (options.limit <= 0) return [];
    return inSlackWrite(null, async (prisma) => {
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
                AND "channel" = ${SLACK_CHANNEL}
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
      const claimed = rows.flatMap((row) => {
        const key = slackEventKeyOf({
          channel: row.channel,
          realm: row.realm,
          eventKey: row.event_key,
        });
        return key === null
          ? []
          : [{ ...key, eventType: slackEventTypeOfChannel(row.event_type) }];
      });
      if (claimed.length > 0) {
        await mirrorEvents(prisma, 'channel', channelEventsFilter(claimed));
      }
      return claimed;
    });
  },
  abandonStale: (createdBefore, now, limit) =>
    inSlackWrite(null, async (prisma) => {
      const { count } = await prisma.channelEvent.updateMany({
        where: {
          channel: SLACK_CHANNEL,
          publishedAt: null,
          abandonedAt: null,
          createdAt: { lt: createdBefore },
        },
        data: { abandonedAt: now },
        limit,
      });
      if (count > 0) {
        await mirrorEvents(
          prisma,
          'channel',
          Prisma.sql`s."abandoned_at" = ${now} AND s."created_at" < ${createdBefore}`,
        );
      }
      return count;
    }),
  clearText: (createdBefore, limit) =>
    inSlackWrite(null, async (prisma) => {
      // One statement that names the rows it cleared, so the copy takes only
      // those.
      const cleared = ClaimedRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          UPDATE "channel_events"
             SET "text_enc" = NULL,
                 "key_version" = NULL,
                 "updated_at" = (now() AT TIME ZONE 'UTC')
           WHERE "id" IN (
             SELECT "id" FROM "channel_events"
              WHERE "channel" = ${SLACK_CHANNEL}
                AND "created_at" < ${createdBefore}
                AND ("text_enc" IS NOT NULL OR "key_version" IS NOT NULL)
              LIMIT ${limit}
           )
          RETURNING "channel", "realm", "event_key", "event_type"
        `),
      );
      const keys = cleared.flatMap((row) => {
        const key = slackEventKeyOf({
          channel: row.channel,
          realm: row.realm,
          eventKey: row.event_key,
        });
        return key === null ? [] : [key];
      });
      if (keys.length > 0) {
        await mirrorEvents(prisma, 'channel', channelEventsFilter(keys));
      }
      return cleared.length;
    }),
  deleteExpired: (createdBefore, limit) =>
    inSlackWrite(null, async (prisma) => {
      const { count } = await prisma.channelEvent.deleteMany({
        where: { channel: SLACK_CHANNEL, createdAt: { lt: createdBefore } },
        limit,
      });
      if (count > 0) {
        await deleteMirroredEventsGone(prisma, 'channel', createdBefore, limit);
      }
      return count;
    }),
};

// ---------------------------------------------------------------------------
// The dispatch worker's claim on the event row
// ---------------------------------------------------------------------------

const ClaimRowsSchema = z.array(z.object({ dispatch_attempts: z.number() }));

const ClaimMissRowsSchema = z.array(
  z.object({ finished: z.boolean(), remaining_ms: z.number() }),
);

export const CHANNEL_SLACK_DISPATCH_EVENT_STORE: SlackDispatchEventStore = {
  load: async (key) => {
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.channelEvent.findUnique({
      where: keyed(key),
      select: {
        eventType: true,
        eventTime: true,
        conversationId: true,
        senderId: true,
        senderRealm: true,
        enterpriseId: true,
        messageId: true,
        threadId: true,
        textEnc: true,
        keyVersion: true,
        fileCount: true,
        abandonedAt: true,
        dispatchAttempts: true,
        dispatchSendStartedAt: true,
        statusPostedAt: true,
        dispatchCompletedAt: true,
      },
    });
    if (row === null) return null;
    return {
      teamId: key.teamId,
      appId: key.appId,
      eventId: key.eventId,
      eventType: slackEventTypeOfChannel(row.eventType),
      eventTime: row.eventTime,
      channelId: row.conversationId,
      senderUserId: row.senderId,
      senderTeamId: row.senderRealm,
      enterpriseId: row.enterpriseId,
      messageTs: row.messageId,
      threadTs: row.threadId,
      textEnc: row.textEnc,
      keyVersion: row.keyVersion,
      fileCount: row.fileCount,
      abandonedAt: row.abandonedAt,
      dispatchAttempts: row.dispatchAttempts,
      dispatchSendStartedAt: row.dispatchSendStartedAt,
      statusPostedAt: row.statusPostedAt,
      dispatchCompletedAt: row.dispatchCompletedAt,
    };
  },
  claim: (key, token, leaseMs) =>
    eventWrite(key, async (prisma): Promise<SlackDispatchClaimResult> => {
      const realm = slackRealm(key.teamId, key.appId);
      // The columns are UTC `timestamp`, as on `slack_events`.
      const claimed = ClaimRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          UPDATE "channel_events"
             SET "dispatch_claimed_at" = (now() AT TIME ZONE 'UTC'),
                 "dispatch_claim_token" = ${token}::uuid,
                 "dispatch_attempts" = "dispatch_attempts" + 1,
                 "updated_at" = (now() AT TIME ZONE 'UTC')
           WHERE "channel" = ${SLACK_CHANNEL}
             AND "realm" = ${realm}
             AND "event_key" = ${key.eventId}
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
                 CEIL(GREATEST(0, EXTRACT(EPOCH FROM (
                   "dispatch_claimed_at" + ${leaseMs} * interval '1 millisecond'
                   - (now() AT TIME ZONE 'UTC'))) * 1000))::integer AS "remaining_ms"
            FROM "channel_events"
           WHERE "channel" = ${SLACK_CHANNEL}
             AND "realm" = ${realm}
             AND "event_key" = ${key.eventId}
        `),
      );
      const miss = missed[0];
      if (miss === undefined || miss.finished) {
        return { ok: false, reason: 'completed' };
      }
      return { ok: false, reason: 'held', remainingMs: miss.remaining_ms };
    }),
  release: (key, token) =>
    eventWrite(key, async (prisma) => {
      await prisma.channelEvent.updateMany({
        where: { ...where(key), dispatchClaimToken: token },
        data: { dispatchClaimedAt: null, dispatchClaimToken: null },
      });
    }),
  markSendStarted: (key, token, now) =>
    eventWrite(key, async (prisma): Promise<SlackClaimedWrite> => {
      const { count } = await prisma.channelEvent.updateMany({
        where: {
          ...where(key),
          dispatchClaimToken: token,
          dispatchSendStartedAt: null,
        },
        data: { dispatchSendStartedAt: now },
      });
      if (count === 1) return 'ok';
      const held = await prisma.channelEvent.count({
        where: { ...where(key), dispatchClaimToken: token },
      });
      return held === 1 ? 'ok' : 'claim_lost';
    }),
  reserveStatusPost: (key, token, now) =>
    eventWrite(
      key,
      async (prisma): Promise<'reserved' | 'already_posted' | 'claim_lost'> => {
        const { count } = await prisma.channelEvent.updateMany({
          where: {
            ...where(key),
            dispatchClaimToken: token,
            statusPostedAt: null,
          },
          data: { statusPostedAt: now },
        });
        if (count === 1) return 'reserved';
        const held = await prisma.channelEvent.count({
          where: { ...where(key), dispatchClaimToken: token },
        });
        return held === 1 ? 'already_posted' : 'claim_lost';
      },
    ),
  clearStatusPost: (key, token, stampedAt) =>
    eventWrite(key, async (prisma) => {
      await prisma.channelEvent.updateMany({
        where: {
          ...where(key),
          dispatchClaimToken: token,
          statusPostedAt: stampedAt,
        },
        data: { statusPostedAt: null },
      });
    }),
  complete: (key, token, outcome, now) =>
    eventWrite(key, async (prisma): Promise<SlackClaimedWrite> => {
      const { count } = await prisma.channelEvent.updateMany({
        where: {
          ...where(key),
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
    }),
};

// ---------------------------------------------------------------------------
// The dispatch mapping row and setup notices
// ---------------------------------------------------------------------------

export const CHANNEL_SLACK_DISPATCH_STORE: SlackDispatchStore = {
  findByEvent: async (key) => {
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.channelDispatch.findUnique({
      where: keyed(key),
      select: {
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
        worktreeId: true,
        delivery: true,
        sentAt: true,
        source: true,
      },
    });
    if (row === null) return null;
    return {
      teamId: key.teamId,
      appId: key.appId,
      eventId: key.eventId,
      channelId: row.conversationId,
      threadTs: row.threadId,
      messageTs: row.messageId,
      senderUserId: row.senderId,
      userId: row.userId,
      // A `channel_account_links` id: this store's whole job reads links
      // from that table too.
      slackAccountLinkId: row.channelAccountLinkId,
      remoteId: row.remoteId,
      relayDeviceId: row.relayDeviceId,
      chatId: row.chatId,
      userMessageId: row.userMessageId,
      worktreeId: row.worktreeId,
      delivery: deliveryOf(row.delivery),
      sentAt: row.sentAt,
      source: slackDispatchSourceOf(row.source),
    };
  },
  insertMapping: (key, claimToken, insert) =>
    inSlackWrite(slackEventLock(key), async (prisma) => {
      const result = await insertMappingIn(prisma, key, claimToken, insert);
      await mirrorDispatches(prisma, 'channel', channelEventFilter(key));
      return result;
    }),
};

async function insertMappingIn(
  prisma: SlackTx,
  key: SlackEventKey,
  claimToken: string,
  insert: SlackMentionDispatchInsert,
): Promise<SlackMappingInsertResult> {
  const realm = slackRealm(key.teamId, key.appId);
  // No conflict target: the event, key and message indexes all count.
  const inserted = await prisma.$executeRaw(Prisma.sql`
    INSERT INTO "channel_dispatches" (
      "channel_event_id", "channel", "realm", "event_key", "conversation_id",
      "thread_id", "message_id", "sender_id", "user_id",
      "channel_account_link_id", "remote_id", "relay_device_id", "chat_id",
      "user_message_id", "worktree_id", "delivery", "sent_at", "source",
      "created_at", "updated_at"
    )
    SELECT e."id", e."channel", e."realm", e."event_key", e."conversation_id",
           e."thread_id", e."message_id", e."sender_id",
           ${insert.userId}, ${insert.slackAccountLinkId},
           ${insert.remoteId}::uuid, ${insert.relayDeviceId},
           ${insert.chatId}, ${insert.userMessageId}, ${insert.worktreeId},
           ${insert.delivery}, ${insert.sentAt}, ${insert.source},
           now(), now()
      FROM "channel_events" e
     WHERE e."channel" = ${SLACK_CHANNEL}
       AND e."realm" = ${realm}
       AND e."event_key" = ${key.eventId}
       AND e."dispatch_claim_token" = ${claimToken}::uuid
    ON CONFLICT DO NOTHING
  `);
  if (inserted === 1) return 'inserted';
  const existing = await prisma.channelDispatch.findUnique({
    where: keyed(key),
    select: { id: true },
  });
  if (existing !== null) return 'recorded';
  const sameMessage = await prisma.channelDispatch.findUnique({
    where: { userMessageId: insert.userMessageId },
    select: { id: true },
  });
  return sameMessage !== null ? 'duplicate_message' : 'claim_lost';
}

const ReservationRowsSchema = z.array(
  z.object({
    previous_sent_at: z.date().nullable(),
    previous_reason: z.string().nullable(),
  }),
);

function noticeWhere(key: SlackSetupNoticeKey) {
  return {
    channel: SLACK_CHANNEL,
    realm: slackRealm(key.teamId, key.appId),
    externalUserId: key.slackUserId,
  };
}

export const CHANNEL_SLACK_SETUP_NOTICE_STORE: SlackSetupNoticeStore = {
  reserve: (key, reason, now) =>
    inSlackWrite(slackNoticeLock(key), async (prisma) => {
      const reservation = await reserveNoticeIn(prisma, key, reason, now);
      await mirrorNotice(prisma, 'channel', key);
      return reservation;
    }),
  revert: (key, sentAt, previous) =>
    inSlackWrite(slackNoticeLock(key), async (prisma) => {
      const noticeKey = { ...noticeWhere(key), lastSentAt: sentAt };
      if (previous === null) {
        await prisma.channelSetupNotice.deleteMany({ where: noticeKey });
      } else {
        await prisma.channelSetupNotice.updateMany({
          where: noticeKey,
          data: { lastSentAt: previous.sentAt, lastReason: previous.reason },
        });
      }
      await mirrorNotice(prisma, 'channel', key);
    }),
  prune: (before, limit) =>
    inSlackWrite(null, async (prisma) => {
      const { count } = await prisma.channelSetupNotice.deleteMany({
        where: { channel: SLACK_CHANNEL, lastSentAt: { lt: before } },
        limit,
      });
      if (count > 0) {
        await deleteMirroredNoticesGone(prisma, 'channel', before, limit);
      }
      return count;
    }),
};

async function reserveNoticeIn(
  prisma: SlackTx,
  key: SlackSetupNoticeKey,
  reason: string,
  now: Date,
): Promise<SlackSetupNoticeReservation> {
  const realm = slackRealm(key.teamId, key.appId);
  const cutoff = new Date(now.getTime() - SLACK_SETUP_NOTICE_WINDOW_MS);
  const rows = ReservationRowsSchema.parse(
    await prisma.$queryRaw(Prisma.sql`
      WITH prev AS (
        SELECT "last_sent_at", "last_reason" FROM "channel_setup_notices"
         WHERE "channel" = ${SLACK_CHANNEL}
           AND "realm" = ${realm}
           AND "external_user_id" = ${key.slackUserId}
      )
      INSERT INTO "channel_setup_notices" (
        "channel", "realm", "external_user_id", "last_sent_at", "last_reason",
        "created_at", "updated_at"
      )
      VALUES (${SLACK_CHANNEL}, ${realm}, ${key.slackUserId}, ${now},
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
  const row = rows[0];
  if (row === undefined) return { reserved: false };
  return {
    reserved: true,
    previous:
      row.previous_sent_at !== null && row.previous_reason !== null
        ? { sentAt: row.previous_sent_at, reason: row.previous_reason }
        : null,
  };
}

// ---------------------------------------------------------------------------
// Follow-ups
// ---------------------------------------------------------------------------

/**
 * A Slack `ts` column as a number, or null for anything else. The channel
 * tables hold other channels' message ids too; the filter on `channel` makes
 * those rows irrelevant, but the planner may evaluate a plain cast first.
 */
function tsNumeric(column: string): Prisma.Sql {
  return Prisma.raw(
    `(CASE WHEN ${column} ~ '^[0-9]+(\\.[0-9]+)?$' THEN ${column}::numeric END)`,
  );
}

const IdRowsSchema = z.array(z.object({ id: z.bigint() }));

const WindowRowsSchema = z.array(
  z.object({ open: z.boolean().nullable(), anchor: z.date().nullable() }),
);

export const CHANNEL_SLACK_FOLLOW_UP_STORE: SlackFollowUpStore = {
  isEligible: async (key, message) => {
    const { prisma } = await import('@/lib/prisma');
    const rows = WindowRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        WITH conv AS MATERIALIZED (
          SELECT s."id", s."source", s."message_id", s."follow_ups_stopped_at",
                 s."final_kind", s."final_posted_at", s."reply_completed_at",
                 s."result_kind", s."result_posted_at", s."sent_at"
            FROM "channel_dispatches" s
           WHERE s."channel" = ${SLACK_CHANNEL}
             AND ${channelConversationFilter(key)}
        )
        SELECT (SELECT "follow_ups_stopped_at" IS NULL FROM conv
                 WHERE "source" = 'mention'
                   AND ${tsNumeric('"message_id"')} < ${message.messageTs}::numeric
                 ORDER BY ${tsNumeric('"message_id"')} DESC LIMIT 1) AS "open",
               GREATEST(
                 (SELECT max("final_posted_at") FROM conv
                   WHERE "final_kind" = 'reply'),
                 (SELECT max("result_posted_at") FROM conv
                   WHERE "result_kind" = 'reply'),
                 (SELECT max(u."posted_at")
                    FROM "channel_dispatch_updates" u
                    JOIN conv ON u."channel_dispatch_id" = conv."id"),
                 (SELECT max("sent_at") FROM conv
                   WHERE "reply_completed_at" IS NULL)
               ) AS "anchor"
      `),
    );
    const row = rows[0];
    return row !== undefined && isSlackFollowUpEligible(row, message.eventTime);
  },
  stopConversation: (key, beforeMessageTs, now) =>
    inSlackWrite(null, async (prisma) => {
      const stopped = IdRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
        UPDATE "channel_dispatches"
           SET "follow_ups_stopped_at" = COALESCE("follow_ups_stopped_at", ${now}),
               "updated_at" = now()
         WHERE "id" = (
           SELECT s."id" FROM "channel_dispatches" s
            WHERE s."channel" = ${SLACK_CHANNEL}
              AND ${channelConversationFilter(key)}
              AND s."source" = 'mention'
              AND ${tsNumeric('s."message_id"')} < ${beforeMessageTs}::numeric
            ORDER BY ${tsNumeric('s."message_id"')} DESC
            LIMIT 1
         )
        RETURNING "id"
      `),
      );
      await mirrorUpdatedDispatches(
        prisma,
        'channel',
        stopped.map((row) => row.id),
      );
    }),
  stopByReaction: async (input) => {
    const bound = slackReactionTsBound(input.eventTime);
    const realm = slackRealm(input.teamId, input.appId);
    const reacted = Prisma.sql`
      r."channel" = ${SLACK_CHANNEL}
      AND r."realm" = ${realm}
      AND r."conversation_id" = ${input.channelId}
      AND (r."final_message_ref" = ${input.replyTs}
           OR r."result_message_ref" = ${input.replyTs}
           OR r."id" IN (SELECT u."channel_dispatch_id"
                           FROM "channel_dispatch_updates" u
                          WHERE u."message_ref" = ${input.replyTs}))
      AND r."sender_id" = ${input.reactorUserId}
    `;
    await inSlackWrite(null, async (prisma) => {
      const stopped = IdRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
        UPDATE "channel_dispatches"
           SET "follow_ups_stopped_at" = COALESCE("follow_ups_stopped_at", ${input.now}),
               "updated_at" = now()
         WHERE "id" = (
           SELECT m."id"
             FROM "channel_dispatches" r
             JOIN "channel_dispatches" m
               ON m."channel" = r."channel"
              AND m."realm" = r."realm"
              AND m."conversation_id" = r."conversation_id"
              AND m."thread_id" = r."thread_id"
              AND m."sender_id" = r."sender_id"
            WHERE ${reacted}
              AND m."source" = 'mention'
              AND ${tsNumeric('m."message_id"')} < ${bound}::numeric
            ORDER BY ${tsNumeric('m."message_id"')} DESC
            LIMIT 1
         )
        RETURNING "id"
      `),
      );
      const tracked = IdRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
        UPDATE "channel_dispatches" t
           SET "tracking_state" = 'stopped',
               "tracking_wake_requested_at" = now(),
               "updated_at" = now()
          FROM (
            SELECT r."channel", r."realm", r."conversation_id", r."thread_id",
                   r."sender_id"
              FROM "channel_dispatches" r
             WHERE ${reacted}
               AND r."reply_completed_at" IS NULL
             LIMIT 1
          ) c
         WHERE t."channel" = c."channel"
           AND t."realm" = c."realm"
           AND t."conversation_id" = c."conversation_id"
           AND t."thread_id" = c."thread_id"
           AND t."sender_id" = c."sender_id"
           AND t."tracking_state" = 'active'
           AND t."reply_completed_at" IS NULL
        RETURNING t."id"
      `),
      );
      await mirrorUpdatedDispatches(prisma, 'channel', [
        ...stopped.map((row) => row.id),
        ...tracked.map((row) => row.id),
      ]);
    });
  },
};

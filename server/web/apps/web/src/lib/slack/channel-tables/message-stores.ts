// ---------------------------------------------------------------------------
// Slack's message stores: the interfaces of `event-store.ts`,
// `dispatch-store.ts` and `follow-up-store.ts` over `channel_events`,
// `channel_dispatches`, `channel_dispatch_updates` and
// `channel_setup_notices`.
//
// Rows are addressed by Slack's keys (`keys.ts`); the numeric ids these
// stores hand out are `channel_*` ids.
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
  SlackEventRecord,
  SlackEventStore,
  SlackMessageClaimKind,
} from '../event-store';
import {
  isSlackFollowUpEligible,
  slackReactionTsBound,
  slackThreadReplyRouteOf,
  type SlackFollowUpStore,
  type SlackThreadKey,
} from '../follow-up-store';
import {
  channelConversationFilter,
  channelThreadFilter,
  DISPATCH_OWNER,
  tsNumeric,
} from './filters';
import {
  channelEventTypeOfSlack,
  SLACK_CHANNEL,
  slackChannelEventKey,
  slackEventKeyOf,
  slackEventTypeOfChannel,
  slackLinkIdentity,
  slackRealm,
} from './keys';
import {
  humanAnsweredAfter,
  THREAD_HUMAN_COLUMNS,
  ThreadHumanFields,
} from './thread-humans';
import { inSlackWrite, type SlackTx } from './write';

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

const IdRowsSchema = z.array(z.object({ id: z.bigint() }));

const ClaimedRowsSchema = z.array(
  z.object({
    channel: z.string(),
    realm: z.string(),
    event_key: z.string(),
    event_type: z.string(),
  }),
);

/** Rolls back an untagged path's row whose message another path claimed. */
class MessageClaimedError extends Error {
  override readonly name = 'MessageClaimedError';
}

const MessageClaimRowsSchema = z.array(z.object({ id: z.bigint() }));

/**
 * Records the message's claim for the event row just inserted (CAN-9801). A
 * mention takes the claim from an untagged path; an untagged path never
 * takes one, and its row is rolled back.
 */
async function claimMessageIn(
  prisma: SlackTx,
  record: SlackEventRecord,
  kind: SlackMessageClaimKind,
): Promise<void> {
  const realm = slackRealm(record.teamId, record.appId);
  const owner = record.owner?.userId ?? record.senderUserId;
  const takeover =
    kind === 'mention'
      ? Prisma.sql`DO UPDATE SET "channel_event_id" = EXCLUDED."channel_event_id",
                                 "kind" = EXCLUDED."kind",
                                 "owner_id" = EXCLUDED."owner_id",
                                 "updated_at" = now()
                    WHERE "channel_message_claims"."kind" <> 'mention'`
      : Prisma.sql`DO NOTHING`;
  const claimed = MessageClaimRowsSchema.parse(
    await prisma.$queryRaw(Prisma.sql`
      INSERT INTO "channel_message_claims" (
        "channel_event_id", "channel", "realm", "conversation_id",
        "message_id", "kind", "owner_id", "created_at", "updated_at"
      )
      SELECT e."id", e."channel", e."realm", e."conversation_id",
             e."message_id", ${kind}, ${owner}, now(), now()
        FROM "channel_events" e
       WHERE e."channel" = ${SLACK_CHANNEL}
         AND e."realm" = ${realm}
         AND e."event_key" = ${record.eventId}
      ON CONFLICT ("channel", "realm", "conversation_id", "message_id")
      ${takeover}
      RETURNING "id"
    `),
  );
  // A mention answered by an earlier mention row keeps going: the dispatch
  // mapping's message index still sends it once.
  if (claimed.length === 0 && kind !== 'mention') {
    throw new MessageClaimedError();
  }
}

export const CHANNEL_SLACK_EVENT_STORE: SlackEventStore = {
  insert: async (record) => {
    try {
      return await inSlackWrite(
        async (prisma): Promise<'inserted' | 'duplicate'> => {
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
                ownerId: record.owner?.userId ?? null,
                ownerRealm: record.owner?.teamId ?? null,
                ownerCandidates: [...(record.ownerCandidates ?? [])],
                ownerCandidateWeights: [
                  ...(record.ownerCandidateWeights ?? []),
                ],
                textEnc: record.textEnc,
                keyVersion: record.keyVersion,
                fileCount: record.fileCount,
                createdAt: record.createdAt,
                updatedAt: record.createdAt,
              },
            ],
            skipDuplicates: true,
          });
          if (count !== 1) return 'duplicate';
          if (record.claim !== undefined) {
            await claimMessageIn(prisma, record, record.claim);
          }
          return 'inserted';
        },
      );
    } catch (error) {
      // Another path holds the message: nothing was recorded.
      if (error instanceof MessageClaimedError) return 'duplicate';
      throw error;
    }
  },
  markPublished: (key, publishedAt) =>
    inSlackWrite(async (prisma) => {
      await prisma.channelEvent.updateMany({
        where: { ...where(key), publishedAt: null },
        data: { publishedAt },
      });
    }),
  claimPending: async (options) => {
    if (options.limit <= 0) return [];
    return inSlackWrite(async (prisma) => {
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
      return rows.flatMap((row) => {
        const key = slackEventKeyOf({
          channel: row.channel,
          realm: row.realm,
          eventKey: row.event_key,
        });
        return key === null
          ? []
          : [{ ...key, eventType: slackEventTypeOfChannel(row.event_type) }];
      });
    });
  },
  abandonStale: async (createdBefore, now, limit) => {
    if (limit <= 0) return 0;
    // Oldest first, skipping rows a publisher holds; raw SQL skips Prisma's
    // `@updatedAt`, so the statement sets it.
    return inSlackWrite(async (prisma) => {
      const abandoned = IdRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          UPDATE "channel_events"
             SET "abandoned_at" = ${now},
                 "updated_at" = ${now}
           WHERE "id" IN (
             SELECT "id" FROM "channel_events"
              WHERE "channel" = ${SLACK_CHANNEL}
                AND "published_at" IS NULL
                AND "abandoned_at" IS NULL
                AND "created_at" < ${createdBefore}
              ORDER BY "created_at" ASC
              LIMIT ${limit}
              FOR UPDATE SKIP LOCKED
           )
          RETURNING "id"
        `),
      );
      return abandoned.length;
    });
  },
  clearText: (createdBefore, limit) =>
    inSlackWrite(async (prisma) => {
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
      return cleared.length;
    }),
  deleteExpired: (createdBefore, limit) =>
    inSlackWrite(async (prisma) => {
      const { count } = await prisma.channelEvent.deleteMany({
        where: { channel: SLACK_CHANNEL, createdAt: { lt: createdBefore } },
        limit,
      });
      // A thread's state (CAN-9801) lives as long as the events around it:
      // past retention no window can still be open.
      await prisma.channelThread.deleteMany({
        where: { channel: SLACK_CHANNEL, updatedAt: { lt: createdBefore } },
        limit,
      });
      // A member list (CAN-9802) nobody filled or changed in that long is
      // stale anyway; its members go with it.
      await prisma.channelMemberList.deleteMany({
        where: { channel: SLACK_CHANNEL, updatedAt: { lt: createdBefore } },
        limit,
      });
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
        ownerId: true,
        ownerRealm: true,
        ownerCandidates: true,
        ownerCandidateWeights: true,
        ownerSettledAt: true,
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
      owner:
        row.ownerId === null
          ? null
          : { userId: row.ownerId, teamId: row.ownerRealm },
      ownerCandidates: row.ownerCandidates,
      ownerCandidateWeights: row.ownerCandidateWeights,
      ownerSettledAt: row.ownerSettledAt,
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
    inSlackWrite(async (prisma): Promise<SlackDispatchClaimResult> => {
      const realm = slackRealm(key.teamId, key.appId);
      // The columns are UTC `timestamp`.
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
    inSlackWrite(async (prisma) => {
      await prisma.channelEvent.updateMany({
        where: { ...where(key), dispatchClaimToken: token },
        data: { dispatchClaimedAt: null, dispatchClaimToken: null },
      });
    }),
  markSendStarted: (key, token, now) =>
    inSlackWrite(async (prisma): Promise<SlackClaimedWrite> => {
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
    inSlackWrite(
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
    inSlackWrite(async (prisma) => {
      await prisma.channelEvent.updateMany({
        where: {
          ...where(key),
          dispatchClaimToken: token,
          statusPostedAt: stampedAt,
        },
        data: { statusPostedAt: null },
      });
    }),
  setOwner: (key, token, owner) =>
    inSlackWrite(async (prisma): Promise<SlackClaimedWrite> => {
      const realm = slackRealm(key.teamId, key.appId);
      const moved = IdRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          UPDATE "channel_events"
             SET "owner_id" = ${owner.userId},
                 "owner_realm" = ${owner.teamId},
                 "owner_settled_at" = (now() AT TIME ZONE 'UTC'),
                 "updated_at" = (now() AT TIME ZONE 'UTC')
           WHERE "channel" = ${SLACK_CHANNEL}
             AND "realm" = ${realm}
             AND "event_key" = ${key.eventId}
             AND "dispatch_claim_token" = ${token}::uuid
             AND "dispatch_send_started_at" IS NULL
          RETURNING "id"
        `),
      );
      const row = moved[0];
      if (row === undefined) return 'claim_lost';
      await prisma.channelMessageClaim.updateMany({
        where: { channelEventId: row.id },
        data: { ownerId: owner.userId },
      });
      return 'ok';
    }),
  complete: (key, token, outcome, now) =>
    inSlackWrite(async (prisma): Promise<SlackClaimedWrite> => {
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
      // A `channel_account_links` id.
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
    inSlackWrite((prisma) => insertMappingIn(prisma, key, claimToken, insert)),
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
      "thread_id", "message_id", "sender_id", "owner_id", "user_id",
      "channel_account_link_id", "remote_id", "relay_device_id", "chat_id",
      "user_message_id", "worktree_id", "delivery", "sent_at", "source",
      "created_at", "updated_at"
    )
    SELECT e."id", e."channel", e."realm", e."event_key", e."conversation_id",
           e."thread_id", e."message_id", e."sender_id", e."owner_id",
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
    inSlackWrite((prisma) => reserveNoticeIn(prisma, key, reason, now)),
  revert: (key, sentAt, previous) =>
    inSlackWrite(async (prisma) => {
      const noticeKey = { ...noticeWhere(key), lastSentAt: sentAt };
      if (previous === null) {
        await prisma.channelSetupNotice.deleteMany({ where: noticeKey });
      } else {
        await prisma.channelSetupNotice.updateMany({
          where: noticeKey,
          data: { lastSentAt: previous.sentAt, lastReason: previous.reason },
        });
      }
    }),
  prune: (before, limit) =>
    inSlackWrite(async (prisma) => {
      const { count } = await prisma.channelSetupNotice.deleteMany({
        where: { channel: SLACK_CHANNEL, lastSentAt: { lt: before } },
        limit,
      });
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

const WindowRowsSchema = z.array(
  z.object({ open: z.boolean().nullable(), anchor: z.date().nullable() }),
);

const RouteRowsSchema = z.array(
  z.object({
    own_open: z.boolean().nullable(),
    own_anchor: z.date().nullable(),
    ambient_owner: z.string().nullable(),
    ambient_owner_realm: z.string().nullable(),
    ambient_anchor: z.date().nullable(),
    thread_stopped: z.boolean().nullable(),
  }),
);

const AmbientRowsSchema = z.array(
  z.object({
    claimed: z.boolean(),
    stopped: z.boolean(),
    ...ThreadHumanFields,
  }),
);
const TopicLoadRowsSchema = z.array(
  z.object({ person: z.string().nullable(), count: z.number() }),
);
const AmbientBudgetRowsSchema = z.array(
  z.object({ owner: z.string().nullable(), count: z.number() }),
);

/**
 * The thread's dispatch rows (`conv`, with each row's owner) and every agent
 * post among them (`posts`: a posted reply, result or update, with its
 * owner, time and message `ts`).
 */
function threadPostsCte(key: SlackThreadKey): Prisma.Sql {
  return Prisma.sql`
    conv AS MATERIALIZED (
      SELECT s."id", ${DISPATCH_OWNER} AS "owner", s."source", s."message_id",
             s."follow_ups_stopped_at", s."final_kind", s."final_posted_at",
             s."final_message_ref", s."reply_completed_at", s."result_kind",
             s."result_posted_at", s."result_message_ref", s."sent_at",
             s."channel_event_id"
        FROM "channel_dispatches" s
       WHERE s."channel" = ${SLACK_CHANNEL}
         AND ${channelThreadFilter(key)}
    ),
    posts AS (
      SELECT "owner", "channel_event_id", "final_posted_at" AS "at",
             "final_message_ref" AS "ref"
        FROM conv
       WHERE "final_kind" = 'reply' AND "final_posted_at" IS NOT NULL
      UNION ALL
      SELECT "owner", "channel_event_id", "result_posted_at",
             "result_message_ref"
        FROM conv
       WHERE "result_kind" = 'reply' AND "result_posted_at" IS NOT NULL
      UNION ALL
      SELECT conv."owner", conv."channel_event_id", u."posted_at",
             u."message_ref"
        FROM "channel_dispatch_updates" u
        JOIN conv ON u."channel_dispatch_id" = conv."id"
       WHERE u."posted_at" IS NOT NULL
    )`;
}

/** The `channel_threads` row of a thread, read as `t`. */
function threadRowFilter(key: SlackThreadKey): Prisma.Sql {
  return Prisma.sql`t."channel" = ${SLACK_CHANNEL}
    AND t."realm" = ${slackRealm(key.teamId, key.appId)}
    AND t."conversation_id" = ${key.channelId}
    AND t."thread_id" = ${key.threadTs}`;
}

/**
 * Stops ambient replies in a thread, keeping an earlier stop. The row lives
 * as long as the events around it (`deleteExpired`).
 */
async function stopThreadAmbientIn(
  prisma: SlackTx,
  key: SlackThreadKey,
  now: Date,
): Promise<void> {
  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO "channel_threads" (
      "channel", "realm", "conversation_id", "thread_id",
      "ambient_stopped_at", "created_at", "updated_at"
    )
    VALUES (${SLACK_CHANNEL}, ${slackRealm(key.teamId, key.appId)},
            ${key.channelId}, ${key.threadTs}, ${now}, now(), now())
    ON CONFLICT ("channel", "realm", "conversation_id", "thread_id")
    DO UPDATE SET "ambient_stopped_at" =
                    COALESCE("channel_threads"."ambient_stopped_at",
                             EXCLUDED."ambient_stopped_at"),
                  "updated_at" = now()
  `);
}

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
                 WHERE "source" IN ('mention', 'ambient')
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
  routeThreadReply: async (reply) => {
    const routed = await inSlackWrite(async (prisma) => {
      await noteHumanMessageIn(
        prisma,
        reply,
        reply.messageTs,
        reply.senderUserId,
      );
      return RouteRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          WITH ${threadPostsCte(reply)},
          candidate AS (
            SELECT "owner", "channel_event_id" FROM posts
             WHERE "owner" <> ${reply.senderUserId}
               AND ${tsNumeric('"ref"')} < ${reply.messageTs}::numeric
             ORDER BY ${tsNumeric('"ref"')} DESC
             LIMIT 1
          )
          SELECT
            (SELECT "follow_ups_stopped_at" IS NULL FROM conv
              WHERE "owner" = ${reply.senderUserId}
                AND "source" IN ('mention', 'ambient')
                AND ${tsNumeric('"message_id"')} < ${reply.messageTs}::numeric
              ORDER BY ${tsNumeric('"message_id"')} DESC LIMIT 1) AS "own_open",
            GREATEST(
              (SELECT max("at") FROM posts
                WHERE "owner" = ${reply.senderUserId}),
              (SELECT max("sent_at") FROM conv
                WHERE "owner" = ${reply.senderUserId}
                  AND "reply_completed_at" IS NULL)
            ) AS "own_anchor",
            (SELECT "owner" FROM candidate) AS "ambient_owner",
            (SELECT CASE WHEN e."owner_id" IS NULL THEN e."sender_realm"
                         ELSE e."owner_realm" END
               FROM candidate c
               JOIN "channel_events" e ON e."id" = c."channel_event_id")
              AS "ambient_owner_realm",
            (SELECT max(p."at") FROM posts p
              WHERE p."owner" = (SELECT "owner" FROM candidate))
              AS "ambient_anchor",
            (SELECT t."ambient_stopped_at" IS NOT NULL
               FROM "channel_threads" t
              WHERE ${threadRowFilter(reply)}) AS "thread_stopped"
        `),
      );
    });
    const row = routed[0];
    if (row === undefined) return { kind: 'none' };
    return slackThreadReplyRouteOf(
      {
        own: { open: row.own_open, anchor: row.own_anchor },
        ambientOwner:
          row.ambient_owner === null
            ? null
            : { userId: row.ambient_owner, teamId: row.ambient_owner_realm },
        ambientAnchor: row.ambient_anchor,
        threadStopped: row.thread_stopped === true,
      },
      reply,
    );
  },
  noteHumanMessage: (thread, messageTs, senderUserId) =>
    inSlackWrite((prisma) =>
      noteHumanMessageIn(prisma, thread, messageTs, senderUserId),
    ),
  openThread: (thread, messageTs, senderUserId) =>
    inSlackWrite((prisma) =>
      noteHumanMessageIn(prisma, thread, messageTs, senderUserId, true),
    ),
  // A tagged person is linked when they have an active link for the app,
  // under any install team, as the resolver reads it (`links.ts`); a tag
  // names a user of the install's own team.
  linkedPeople: async (tagged) => {
    if (tagged.userIds.length === 0) return [];
    const { prisma } = await import('@/lib/prisma');
    const rows = await prisma.channelAccountLink.findMany({
      where: {
        channel: SLACK_CHANNEL,
        realm: { endsWith: `:${tagged.appId}` },
        externalUserId: {
          in: tagged.userIds.map((userId) =>
            slackLinkIdentity(tagged.teamId, userId),
          ),
        },
        unlinkedAt: null,
      },
      select: { externalUserId: true },
    });
    const linked = new Set(rows.map((row) => row.externalUserId));
    return tagged.userIds.filter((userId) =>
      linked.has(slackLinkIdentity(tagged.teamId, userId)),
    );
  },
  // A read outside the write transaction: the claim it checks was committed
  // with the event row before the dispatch job was published, and a miss
  // reads as ineligible, so a replica gap can only drop a reply, never send
  // one.
  isAmbientEligible: async (message) => {
    const { prisma } = await import('@/lib/prisma');
    const realm = slackRealm(message.teamId, message.appId);
    const rows = AmbientRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        SELECT
          EXISTS (
            SELECT 1 FROM "channel_message_claims" c
              JOIN "channel_events" e ON e."id" = c."channel_event_id"
             WHERE c."channel" = ${SLACK_CHANNEL}
               AND c."realm" = ${realm}
               AND c."conversation_id" = ${message.channelId}
               AND c."message_id" = ${message.messageTs}
               AND c."kind" = 'ambient'
               AND e."event_key" = ${message.eventId}
          ) AS "claimed",
          COALESCE(t."ambient_stopped_at" IS NOT NULL, FALSE) AS "stopped",
          ${THREAD_HUMAN_COLUMNS}
          FROM (SELECT 1) AS one
          LEFT JOIN "channel_threads" t ON ${threadRowFilter(message)}
      `),
    );
    const row = rows[0];
    return (
      row !== undefined &&
      row.claimed &&
      !row.stopped &&
      !humanAnsweredAfter(row, message)
    );
  },
  // Topic rows are written at ingress and kept for 7 days, so the hour's
  // count is always there to read.
  topicTriageLoad: async (channel, people, since) => {
    const { prisma } = await import('@/lib/prisma');
    const realm = slackRealm(channel.teamId, channel.appId);
    const rows = TopicLoadRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        SELECT NULL::text AS "person", count(*)::int AS "count"
          FROM "channel_events" e
         WHERE e."channel" = ${SLACK_CHANNEL}
           AND e."realm" = ${realm}
           AND e."conversation_id" = ${channel.channelId}
           AND e."event_type" = 'topic'
           AND e."created_at" > ${since}
        UNION ALL
        SELECT p."person", count(e."id")::int AS "count"
          FROM unnest(${[...people]}::text[]) AS p("person")
          LEFT JOIN "channel_events" e
            ON e."channel" = ${SLACK_CHANNEL}
           AND e."realm" = ${realm}
           AND e."event_type" = 'topic'
           AND e."created_at" > ${since}
           AND p."person" = ANY(e."owner_candidates")
         GROUP BY p."person"
      `),
    );
    const counts = new Map<string, number>();
    let total = 0;
    for (const row of rows) {
      if (row.person === null) total = row.count;
      else counts.set(row.person, row.count);
    }
    return { channel: total, people: counts };
  },
  // Read without the reservation's lock: a budget it reads as open may still
  // refuse the reply, never the other way round.
  ambientBudget: async (channel, owners, limits, now) => {
    const { prisma } = await import('@/lib/prisma');
    const since = new Date(now.getTime() - limits.windowMs);
    const rows = AmbientBudgetRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        SELECT COALESCE(s."owner_id", s."sender_id") AS "owner",
               count(*)::int AS "count"
          FROM "channel_dispatches" s
         WHERE s."channel" = ${SLACK_CHANNEL}
           AND s."realm" = ${slackRealm(channel.teamId, channel.appId)}
           AND s."conversation_id" = ${channel.channelId}
           AND s."source" = 'ambient'
           AND s."final_kind" = 'reply'
           AND s."final_reserved_at" > ${since}
         GROUP BY 1
      `),
    );
    const total = rows.reduce((sum, row) => sum + row.count, 0);
    const asked = new Set(owners);
    return {
      channelFull: total >= limits.perConversation,
      ownersFull: new Set(
        rows
          .filter(
            (row) =>
              row.owner !== null &&
              asked.has(row.owner) &&
              row.count >= limits.perOwner,
          )
          .map((row) => row.owner ?? ''),
      ),
    };
  },
  stopConversation: (key, beforeMessageTs, now) =>
    inSlackWrite(async (prisma) => {
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "channel_dispatches"
           SET "follow_ups_stopped_at" = COALESCE("follow_ups_stopped_at", ${now}),
               "updated_at" = now()
         WHERE "id" = (
           SELECT s."id" FROM "channel_dispatches" s
            WHERE s."channel" = ${SLACK_CHANNEL}
              AND ${channelConversationFilter(key)}
              AND s."source" IN ('mention', 'ambient')
              AND ${tsNumeric('s."message_id"')} < ${beforeMessageTs}::numeric
            ORDER BY ${tsNumeric('s."message_id"')} DESC
            LIMIT 1
         )
      `);
      // Anyone's stop silences every agent's ambient replies in the thread.
      await stopThreadAmbientIn(prisma, key, now);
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
    `;
    // The reactor's own conversation: a row they own.
    const ownReacted = Prisma.sql`${reacted}
      AND COALESCE(r."owner_id", r."sender_id") = ${input.reactorUserId}`;
    await inSlackWrite(async (prisma) => {
      await prisma.$executeRaw(Prisma.sql`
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
              AND COALESCE(m."owner_id", m."sender_id")
                  = COALESCE(r."owner_id", r."sender_id")
            WHERE ${ownReacted}
              AND m."source" IN ('mention', 'ambient')
              AND ${tsNumeric('m."message_id"')} < ${bound}::numeric
            ORDER BY ${tsNumeric('m."message_id"')} DESC
            LIMIT 1
         )
      `);
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "channel_dispatches" t
           SET "tracking_state" = 'stopped',
               "tracking_wake_requested_at" = now(),
               "updated_at" = now()
          FROM (
            SELECT r."channel", r."realm", r."conversation_id", r."thread_id",
                   COALESCE(r."owner_id", r."sender_id") AS "owner"
              FROM "channel_dispatches" r
             WHERE ${ownReacted}
               AND r."reply_completed_at" IS NULL
             LIMIT 1
          ) c
         WHERE t."channel" = c."channel"
           AND t."realm" = c."realm"
           AND t."conversation_id" = c."conversation_id"
           AND t."thread_id" = c."thread_id"
           AND COALESCE(t."owner_id", t."sender_id") = c."owner"
           AND t."tracking_state" = 'active'
           AND t."reply_completed_at" IS NULL
      `);
      // Anyone's ✋ on any of the bot's posts silences every agent's ambient
      // replies in that post's thread (CAN-9801).
      await prisma.$executeRaw(Prisma.sql`
        INSERT INTO "channel_threads" (
          "channel", "realm", "conversation_id", "thread_id",
          "ambient_stopped_at", "created_at", "updated_at"
        )
        SELECT r."channel", r."realm", r."conversation_id", r."thread_id",
               ${input.now}, now(), now()
          FROM "channel_dispatches" r
         WHERE ${reacted}
         LIMIT 1
        ON CONFLICT ("channel", "realm", "conversation_id", "thread_id")
        DO UPDATE SET "ambient_stopped_at" =
                        COALESCE("channel_threads"."ambient_stopped_at",
                                 EXCLUDED."ambient_stopped_at"),
                      "updated_at" = now()
      `);
    });
  },
};

/**
 * Notes a human message in a thread an agent is in: one with a dispatch row,
 * or one a recorded tagged message opened (`open`, CAN-9802), whose row it
 * creates; a thread with neither gets no row. The row keeps the latest human
 * message and its sender, and the latest from anyone else (CAN-9835), in any
 * arrival order: the rule `noteSlackThreadHuman` states, which this upsert
 * applies in one statement. Noting a message again changes nothing. Known
 * limit: a message that arrives before the thread's first dispatch row or
 * its open isn't noted; the reply reservation still sees every agent post
 * after it.
 */
async function noteHumanMessageIn(
  prisma: SlackTx,
  key: SlackThreadKey,
  messageTs: string,
  senderUserId: string,
  open = false,
): Promise<void> {
  const realm = slackRealm(key.teamId, key.appId);
  const inThread = open
    ? Prisma.sql`TRUE`
    : Prisma.sql`EXISTS (
        SELECT 1 FROM "channel_dispatches" s
         WHERE s."channel" = ${SLACK_CHANNEL}
           AND ${channelThreadFilter(key)}
      ) OR EXISTS (
        SELECT 1 FROM "channel_threads" t
         WHERE ${threadRowFilter(key)}
      )`;
  const last = tsNumeric('"channel_threads"."last_human_message_id"');
  const other = tsNumeric('"channel_threads"."last_other_human_message_id"');
  const noted = tsNumeric('EXCLUDED."last_human_message_id"');
  // The noted message is the latest so far (or the row had none).
  const newer = Prisma.sql`(${noted} IS NOT NULL
    AND (${last} IS NULL OR ${last} < ${noted}))`;
  // The stored sender is the latest's only while it names the latest
  // (`threadHumansOf`); otherwise, as on a row from before CAN-9835 or one a
  // writer from before it moved, the latest's sender is unknown: someone
  // else.
  const sameSender = Prisma.sql`("channel_threads"."last_human_sender_id"
      = EXCLUDED."last_human_sender_id"
    AND "channel_threads"."last_human_sender_message_id"
      = "channel_threads"."last_human_message_id")`;
  // The latest so far was the latest from everyone, so once someone else
  // writes later it becomes the latest from anyone but them; an older
  // message from someone else can only move the latest from anyone else.
  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO "channel_threads" (
      "channel", "realm", "conversation_id", "thread_id",
      "last_human_message_id", "last_human_sender_id",
      "last_human_sender_message_id", "created_at", "updated_at"
    )
    SELECT ${SLACK_CHANNEL}, ${realm}, ${key.channelId}, ${key.threadTs},
           ${messageTs}, ${senderUserId}, ${messageTs}, now(), now()
     WHERE ${inThread}
    ON CONFLICT ("channel", "realm", "conversation_id", "thread_id")
    DO UPDATE SET
      "last_other_human_message_id" = CASE
        WHEN ${newer} THEN
          CASE WHEN ${sameSender}
               THEN "channel_threads"."last_other_human_message_id"
               ELSE "channel_threads"."last_human_message_id" END
        WHEN ${noted} IS NULL
          OR ${noted} = ${last}
          OR ${sameSender}
        THEN "channel_threads"."last_other_human_message_id"
        WHEN ${other} IS NULL OR ${other} < ${noted}
        THEN EXCLUDED."last_human_message_id"
        ELSE "channel_threads"."last_other_human_message_id" END,
      "last_human_sender_id" = CASE WHEN ${newer}
        THEN EXCLUDED."last_human_sender_id"
        ELSE "channel_threads"."last_human_sender_id" END,
      "last_human_sender_message_id" = CASE WHEN ${newer}
        THEN EXCLUDED."last_human_sender_message_id"
        ELSE "channel_threads"."last_human_sender_message_id" END,
      "last_human_message_id" = CASE WHEN ${newer}
        THEN EXCLUDED."last_human_message_id"
        ELSE "channel_threads"."last_human_message_id" END,
      "updated_at" = now()
  `);
}

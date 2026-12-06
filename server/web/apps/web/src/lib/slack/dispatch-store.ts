// ---------------------------------------------------------------------------
// The Slack dispatch worker's own tables (CAN-7607).
//
// `slack_mention_dispatches` records where a mention, a thread follow-up
// (CAN-7832) or a direct message to the bot (CAN-8124) went, written only
// after the paired computer acknowledged the send; `source` says which. It is
// the contract the reply worker (CAN-7608) reads: one row per event, at most
// one per Slack message, and the reply job is published only after the row
// commits.
//
// `slack_setup_notices` holds the once-per-day setup notice per Slack sender,
// whatever the reason: a reservation is one statement, and it is reverted
// only after a definite post failure.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../generated/client';
import { slackEventFilter } from './channel-tables/filters';
import {
  deleteMirroredNoticesGone,
  mirrorDispatches,
  mirrorNotice,
} from './channel-tables/mirror-sql';
import {
  inSlackWrite,
  slackEventLock,
  slackNoticeLock,
} from './channel-tables/mode';
import type { SlackEventKey } from './event-store';

/** Which kind of Slack message a mapping row sent (CAN-7832, CAN-8124). */
export type SlackDispatchSource = 'mention' | 'follow_up' | 'direct_message';

/**
 * Reads a stored `source`. `follow_up` and `direct_message` read as
 * themselves; anything else is a mention, which keeps rows written before a
 * source existed correct.
 */
export function slackDispatchSourceOf(value: string): SlackDispatchSource {
  if (value === 'follow_up' || value === 'direct_message') return value;
  return 'mention';
}

/** What the worker supplies for a mapping row; the rest is the event's. */
export interface SlackMentionDispatchInsert {
  readonly userId: number;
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
   * `follow_up` for a thread follow-up (CAN-7832), `direct_message` for a
   * direct message to the bot (CAN-8124), else `mention`.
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

const MAPPING_SELECT = {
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
  worktreeId: true,
  delivery: true,
  sentAt: true,
  source: true,
} as const;

export function deliveryOf(value: string | null): 'accepted' | 'queued' | null {
  return value === 'accepted' || value === 'queued' ? value : null;
}

export const PRISMA_SLACK_DISPATCH_STORE: SlackDispatchStore = {
  findByEvent: async (key) => {
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.slackMentionDispatch.findUnique({
      where: { teamId_appId_eventId: key },
      select: MAPPING_SELECT,
    });
    return row === null
      ? null
      : {
          ...row,
          delivery: deliveryOf(row.delivery),
          source: slackDispatchSourceOf(row.source),
        };
  },
  insertMapping: (key, claimToken, insert) =>
    inSlackWrite(slackEventLock(key), async (prisma) => {
      const result = await insertMappingIn(prisma, key, claimToken, insert);
      await mirrorDispatches(prisma, 'slack', slackEventFilter(key));
      return result;
    }),
};

async function insertMappingIn(
  prisma: Prisma.TransactionClient,
  key: SlackEventKey,
  claimToken: string,
  insert: SlackMentionDispatchInsert,
): Promise<SlackMappingInsertResult> {
  // No conflict target: the event, triple and message indexes all count.
  const inserted = await prisma.$executeRaw(Prisma.sql`
      INSERT INTO "slack_mention_dispatches" (
        "slack_event_id", "team_id", "app_id", "event_id", "channel_id",
        "thread_ts", "message_ts", "sender_user_id", "user_id",
        "slack_account_link_id", "remote_id", "relay_device_id", "chat_id",
        "user_message_id", "worktree_id", "delivery", "sent_at", "source",
        "created_at", "updated_at"
      )
      SELECT e."id", e."team_id", e."app_id", e."event_id", e."channel_id",
             e."thread_ts", e."message_ts", e."sender_user_id",
             ${insert.userId}, ${insert.slackAccountLinkId},
             ${insert.remoteId}::uuid, ${insert.relayDeviceId},
             ${insert.chatId}, ${insert.userMessageId}, ${insert.worktreeId},
             ${insert.delivery}, ${insert.sentAt}, ${insert.source},
             now(), now()
        FROM "slack_events" e
       WHERE e."team_id" = ${key.teamId}
         AND e."app_id" = ${key.appId}
         AND e."event_id" = ${key.eventId}
         AND e."dispatch_claim_token" = ${claimToken}::uuid
      ON CONFLICT DO NOTHING
    `);
  if (inserted === 1) return 'inserted';
  const existing = await prisma.slackMentionDispatch.findUnique({
    where: { teamId_appId_eventId: key },
    select: { id: true },
  });
  if (existing !== null) return 'recorded';
  const sameMessage = await prisma.slackMentionDispatch.findUnique({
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

export const PRISMA_SLACK_SETUP_NOTICE_STORE: SlackSetupNoticeStore = {
  reserve: (key, reason, now) =>
    inSlackWrite(slackNoticeLock(key), async (prisma) => {
      const reservation = await reserveNoticeIn(prisma, key, reason, now);
      await mirrorNotice(prisma, 'slack', key);
      return reservation;
    }),
  revert: (key, sentAt, previous) =>
    inSlackWrite(slackNoticeLock(key), async (prisma) => {
      const where = { ...key, lastSentAt: sentAt };
      if (previous === null) {
        await prisma.slackSetupNotice.deleteMany({ where });
      } else {
        await prisma.slackSetupNotice.updateMany({
          where,
          data: { lastSentAt: previous.sentAt, lastReason: previous.reason },
        });
      }
      await mirrorNotice(prisma, 'slack', key);
    }),
  prune: (before, limit) =>
    inSlackWrite(null, async (prisma) => {
      const { count } = await prisma.slackSetupNotice.deleteMany({
        where: { lastSentAt: { lt: before } },
        limit,
      });
      if (count > 0) {
        await deleteMirroredNoticesGone(prisma, 'slack', before, limit);
      }
      return count;
    }),
};

async function reserveNoticeIn(
  prisma: Prisma.TransactionClient,
  key: SlackSetupNoticeKey,
  reason: string,
  now: Date,
): Promise<SlackSetupNoticeReservation> {
  const cutoff = new Date(now.getTime() - SLACK_SETUP_NOTICE_WINDOW_MS);
  const rows = ReservationRowsSchema.parse(
    await prisma.$queryRaw(Prisma.sql`
        WITH prev AS (
          SELECT "last_sent_at", "last_reason" FROM "slack_setup_notices"
           WHERE "team_id" = ${key.teamId}
             AND "app_id" = ${key.appId}
             AND "slack_user_id" = ${key.slackUserId}
        )
        INSERT INTO "slack_setup_notices" (
          "team_id", "app_id", "slack_user_id", "last_sent_at", "last_reason",
          "created_at", "updated_at"
        )
        VALUES (${key.teamId}, ${key.appId}, ${key.slackUserId}, ${now},
                ${reason}, ${now}, ${now})
        ON CONFLICT ("team_id", "app_id", "slack_user_id") DO UPDATE
           SET "last_sent_at" = EXCLUDED."last_sent_at",
               "last_reason" = EXCLUDED."last_reason",
               "updated_at" = EXCLUDED."updated_at"
         WHERE "slack_setup_notices"."last_sent_at" <= ${cutoff}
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

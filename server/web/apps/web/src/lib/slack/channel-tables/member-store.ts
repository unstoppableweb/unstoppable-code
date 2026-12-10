// ---------------------------------------------------------------------------
// Slack's channel member lists (CAN-9802, `channel-members.ts`) over
// `channel_member_lists` and `channel_members`. A list is keyed on the
// channel, realm (`<team>:<app>`) and conversation; a person on its list and
// their Slack user id.
//
// Two clocks, each for one comparison:
// - The database clock decides freshness, the failure cooldown and whether a
//   leave overtook a fill: the fill's start and a leave's mark read the
//   statement's own time (`clock_timestamp()`), not their transaction's, so
//   pods with skewed clocks agree.
// - Slack's `event_time` orders the membership events of one person: a join
//   or leave applies only when it is newer than the last one applied (a
//   leave also when equal), so an older event that arrives late (a retry, a
//   slow delivery) never undoes a newer one. A leave stays as a row that
//   isn't a member, across fills, for that reason. A join for someone the
//   list has no row for isn't trusted against the list's fill (it may be a
//   late retry from before a leave the list never saw): it marks the list
//   stale (`invalidated_at`), so it is refilled from Slack before its next
//   use. Unlike a leave it doesn't fence a fill in flight, which still
//   commits its members, since a missed join only leaves someone out.
// - One fill per list at a time: `beginFill` takes a lease
//   (`fill_started_at`), a fill only commits over an older one, and every
//   release clears the lease only while it is still this fill's.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../../generated/client';
import type {
  SlackConversationRef,
  SlackMemberStore,
} from '../channel-members';
import { SLACK_CHANNEL, slackRealm } from './keys';
import { inSlackWrite } from './write';

/** The list row of one channel, read as `l`. */
function listFilter(ref: SlackConversationRef): Prisma.Sql {
  return Prisma.sql`l."channel" = ${SLACK_CHANNEL}
    AND l."realm" = ${slackRealm(ref.teamId, ref.appId)}
    AND l."conversation_id" = ${ref.channelId}`;
}

const ReadRowsSchema = z.array(
  z.object({
    fresh: z.boolean().nullable(),
    cooling: z.boolean().nullable(),
    members: z.array(z.string()),
  }),
);

const BeginRowsSchema = z.array(z.object({ started_at: z.date() }));

const JoinRowsSchema = z.array(
  z.object({ id: z.bigint(), known: z.boolean() }),
);

const CommitRowsSchema = z.array(
  z.object({ id: z.bigint(), changed: z.boolean(), invalidated: z.boolean() }),
);

/** The lease after a fill ends: cleared only while it is still this fill's. */
function releasedLease(startedAt: Date): Prisma.Sql {
  return Prisma.sql`CASE WHEN "fill_started_at" = ${startedAt} THEN NULL
                         ELSE "fill_started_at" END`;
}

/**
 * How long a fill's lease holds: above the fill's own deadline
 * (`SLACK_MEMBER_FILL_DEADLINE_MS`) plus its commit.
 */
const FILL_LEASE_MS = 60_000;

export const CHANNEL_SLACK_MEMBER_STORE: SlackMemberStore = {
  noteJoined: (ref, userId, eventTime) =>
    inSlackWrite(async (prisma) => {
      // Locks the list row, as a leave and a commit do.
      const rows = JoinRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          SELECT l."id",
                 EXISTS (SELECT 1 FROM "channel_members" m
                          WHERE m."list_id" = l."id"
                            AND m."member_id" = ${userId}) AS "known"
            FROM "channel_member_lists" l
           WHERE ${listFilter(ref)}
           FOR UPDATE
        `),
      );
      const list = rows[0];
      if (list === undefined) return;
      if (!list.known) {
        await prisma.$executeRaw(Prisma.sql`
          UPDATE "channel_member_lists"
             SET "fetched_at" = NULL,
                 "invalidated_at" = clock_timestamp(),
                 "updated_at" = now()
           WHERE "id" = ${list.id}
        `);
        return;
      }
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "channel_members"
           SET "is_member" = true,
               "event_at" = ${eventTime},
               "updated_at" = clock_timestamp()
         WHERE "list_id" = ${list.id}
           AND "member_id" = ${userId}
           AND ("event_at" IS NULL OR "event_at" < ${eventTime})
      `);
    }),
  noteLeft: (ref, userId, eventTime) =>
    inSlackWrite(async (prisma) => {
      // The mark and the leave in one statement: a fill that started before
      // it, and commits after it, sees the mark. A leave wins a tie.
      await prisma.$executeRaw(Prisma.sql`
        WITH list AS (
          UPDATE "channel_member_lists" l
             SET "changed_at" = clock_timestamp(), "updated_at" = now()
           WHERE ${listFilter(ref)}
          RETURNING l."id"
        )
        INSERT INTO "channel_members" (
          "list_id", "member_id", "is_member", "event_at", "created_at",
          "updated_at"
        )
        SELECT list."id", ${userId}, false, ${eventTime}, now(), clock_timestamp()
          FROM list
        ON CONFLICT ("list_id", "member_id") DO UPDATE
           SET "is_member" = false,
               "event_at" = EXCLUDED."event_at",
               "updated_at" = clock_timestamp()
         WHERE "channel_members"."event_at" IS NULL
            OR "channel_members"."event_at" <= EXCLUDED."event_at"
      `);
    }),
  invalidate: (ref) =>
    inSlackWrite(async (prisma) => {
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "channel_member_lists" l
           SET "fetched_at" = NULL,
               "changed_at" = clock_timestamp(),
               "updated_at" = now()
         WHERE ${listFilter(ref)}
      `);
    }),
  readMembers: async (ref, userIds, maxAgeMs, failureCooldownMs) => {
    const { prisma } = await import('@/lib/prisma');
    const rows = ReadRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        SELECT (l."fetched_at" > now() - ${maxAgeMs} * interval '1 millisecond')
                 AS "fresh",
               (l."fill_failed_at"
                  > now() - ${failureCooldownMs} * interval '1 millisecond')
                 AS "cooling",
               COALESCE(
                 array_agg(m."member_id"::text)
                   FILTER (WHERE m."member_id" IS NOT NULL),
                 ARRAY[]::text[]) AS "members"
          FROM "channel_member_lists" l
          LEFT JOIN "channel_members" m
            ON m."list_id" = l."id"
           AND m."is_member"
           AND m."member_id" = ANY(${[...userIds]}::text[])
         WHERE ${listFilter(ref)}
         GROUP BY l."id", l."fetched_at", l."fill_failed_at"
      `),
    );
    const row = rows[0];
    if (row?.fresh === true) {
      return { kind: 'fresh', members: new Set(row.members) };
    }
    return row?.cooling === true ? { kind: 'cooling' } : { kind: 'stale' };
  },
  beginFill: (ref) =>
    inSlackWrite(async (prisma) => {
      // Takes the lease unless another fill holds it.
      const rows = BeginRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          INSERT INTO "channel_member_lists" (
            "channel", "realm", "conversation_id", "fill_started_at",
            "created_at", "updated_at"
          )
          VALUES (${SLACK_CHANNEL}, ${slackRealm(ref.teamId, ref.appId)},
                  ${ref.channelId}, clock_timestamp(), now(), now())
          ON CONFLICT ("channel", "realm", "conversation_id")
          DO UPDATE SET "fill_started_at" = clock_timestamp(),
                        "updated_at" = now()
           WHERE "channel_member_lists"."fill_started_at" IS NULL
              OR "channel_member_lists"."fill_started_at"
                 < clock_timestamp() - ${FILL_LEASE_MS} * interval '1 millisecond'
          RETURNING "fill_started_at" AS "started_at"
        `),
      );
      return rows[0]?.started_at ?? null;
    }),
  markFillFailed: (ref, startedAt) =>
    inSlackWrite(async (prisma) => {
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "channel_member_lists" l
           SET "fill_failed_at" = CASE WHEN "fill_started_at" = ${startedAt}
                                       THEN clock_timestamp()
                                       ELSE "fill_failed_at" END,
               "fill_started_at" = ${releasedLease(startedAt)},
               "updated_at" = now()
         WHERE ${listFilter(ref)}
      `);
    }),
  releaseFill: (ref, startedAt) =>
    inSlackWrite(async (prisma) => {
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "channel_member_lists" l
           SET "fill_started_at" = NULL, "updated_at" = now()
         WHERE ${listFilter(ref)}
           AND l."fill_started_at" = ${startedAt}
      `);
    }),
  commitFill: (ref, startedAt, memberIds) =>
    inSlackWrite(async (prisma) => {
      // Locks the list row, so a leave waits for this commit or lands first.
      const rows = CommitRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          SELECT l."id",
                 ((l."changed_at" IS NOT NULL
                   AND l."changed_at" >= ${startedAt})
                  OR (l."fetched_at" IS NOT NULL
                      AND l."fetched_at" >= ${startedAt})) AS "changed",
                 (l."invalidated_at" IS NOT NULL
                  AND l."invalidated_at" >= ${startedAt}) AS "invalidated"
            FROM "channel_member_lists" l
           WHERE ${listFilter(ref)}
           FOR UPDATE
        `),
      );
      const list = rows[0];
      // A list pruned mid-fill, or one a newer fill already answered for,
      // reads like a leave: nothing is written.
      if (list === undefined) return 'changed';
      if (list.changed) {
        // Gives the lease back, so the retry fills again at once.
        await prisma.$executeRaw(Prisma.sql`
          UPDATE "channel_member_lists"
             SET "fill_started_at" = ${releasedLease(startedAt)},
                 "updated_at" = now()
           WHERE "id" = ${list.id}
        `);
        return 'changed';
      }
      // The fill's answer replaces the members. Rows an event wrote stay,
      // with their event time, so a late older event still can't undo them;
      // a join noted after the fill started (`updated_at`, the database
      // clock) stays a member, since the fill's pages may predate it. A leave
      // in that time fenced the commit above. Every statement here runs in
      // this one transaction under the list row's lock, and the event writes
      // stamp `updated_at` with `clock_timestamp()`, the clock the fill's
      // start was read on; this commit's own `now()` stamps are later than
      // the start, and only a later fill compares against them.
      await prisma.$executeRaw(Prisma.sql`
        DELETE FROM "channel_members"
         WHERE "list_id" = ${list.id} AND "event_at" IS NULL
      `);
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "channel_members"
           SET "is_member" = false, "updated_at" = now()
         WHERE "list_id" = ${list.id} AND "is_member"
           AND "updated_at" < ${startedAt}
      `);
      // Slack listing someone whose leave row is older than this fill means
      // they are back: a fill commits only when no leave came after its
      // start, so it is the newer word.
      if (memberIds.length > 0) {
        await prisma.$executeRaw(Prisma.sql`
          INSERT INTO "channel_members" (
            "list_id", "member_id", "is_member", "created_at", "updated_at"
          )
          SELECT ${list.id}, ids."member_id", true, now(), now()
            FROM unnest(${[...memberIds]}::text[]) AS ids("member_id")
          ON CONFLICT ("list_id", "member_id") DO UPDATE
             SET "is_member" = true, "updated_at" = now()
        `);
      }
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "channel_member_lists"
           SET "fetched_at" = ${list.invalidated ? null : startedAt},
               "fill_failed_at" = NULL,
               "fill_started_at" = ${releasedLease(startedAt)},
               "updated_at" = now()
         WHERE "id" = ${list.id}
      `);
      return 'committed';
    }),
};

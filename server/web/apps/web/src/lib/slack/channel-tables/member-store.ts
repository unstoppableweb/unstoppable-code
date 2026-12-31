import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../../generated/client';
import type {
  SlackConversationRef,
  SlackMemberStore,
} from '../channel-members';
import { SLACK_CHANNEL, slackRealm } from './keys';
import { inSlackWrite } from './write';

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

function releasedLease(startedAt: Date): Prisma.Sql {
  return Prisma.sql`CASE WHEN "fill_started_at" = ${startedAt} THEN NULL
                         ELSE "fill_started_at" END`;
}

const FILL_LEASE_MS = 60_000;

export const CHANNEL_SLACK_MEMBER_STORE: SlackMemberStore = {
  noteJoined: (ref, userId, eventTime) =>
    inSlackWrite(async (prisma) => {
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
      if (list === undefined) return 'changed';
      if (list.changed) {
        await prisma.$executeRaw(Prisma.sql`
          UPDATE "channel_member_lists"
             SET "fill_started_at" = ${releasedLease(startedAt)},
                 "updated_at" = now()
           WHERE "id" = ${list.id}
        `);
        return 'changed';
      }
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

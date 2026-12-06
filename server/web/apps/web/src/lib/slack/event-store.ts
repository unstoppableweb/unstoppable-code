// ---------------------------------------------------------------------------
// The Slack mentions `POST /api/v1/slack/events` records (CAN-7605), and the
// eligible thread follow-ups (`event_type` `message`, CAN-7832), and direct
// messages to the bot (`event_type` `direct_message`, CAN-8124).
//
// One row per Slack team, app and event id, which is the dedupe key: a Slack
// retry of the same delivery inserts nothing. The message text is kept as an
// envelope-encrypted secret whose AAD binds it to that triple, so a row's
// ciphertext cannot be replayed under another event. Rows are addressed by
// the triple everywhere; the numeric id never leaves this module.
//
// Publish states: `publishedAt` and `abandonedAt` both null is pending;
// `publishedAt` set is enqueued; `abandonedAt` set is terminal and wins over
// a late stamp. The endpoint publishes a new row once; the sweeper
// (`event-sweep.ts`) claims, republishes, abandons and expires the rest.
// Every age cutoff compares `createdAt` against a time the caller passes.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../generated/client';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import { slackEventFilter, slackEventsFilter } from './channel-tables/filters';
import {
  deleteMirroredEventsGone,
  mirrorEvents,
} from './channel-tables/mirror-sql';
import {
  inSlackWrite,
  slackEventLock,
  type SlackTx,
} from './channel-tables/mode';

/** The triple a row, and the dispatch job announcing it, is keyed on. */
export interface SlackEventKey {
  readonly teamId: string;
  readonly appId: string;
  readonly eventId: string;
}

/** A mention to record, text already encrypted. */
export interface SlackEventRecord extends SlackEventKey {
  readonly eventType: string;
  readonly eventTime: Date;
  readonly channelId: string;
  readonly senderUserId: string;
  /** The sender's own team (`event.user_team`); null when Slack sent none. */
  readonly senderTeamId: string | null;
  /** The envelope's Enterprise Grid id; null outside Enterprise Grid. */
  readonly enterpriseId: string | null;
  readonly messageTs: string;
  readonly threadTs: string;
  readonly textEnc: string | null;
  readonly keyVersion: string | null;
  /** How many files Slack listed on the message; 0 for none. */
  readonly fileCount: number;
  readonly createdAt: Date;
}

/** A row as the dispatch worker (CAN-7607) reads it. */
export interface SlackDispatchEventRow extends SlackEventKey {
  /**
   * `app_mention`, `message` for a thread follow-up (CAN-7832), or
   * `direct_message` for a direct message to the bot (CAN-8124). The row,
   * not the job attribute, is the authority: the endpoint wrote it after
   * every filter.
   */
  readonly eventType: string;
  readonly eventTime: Date;
  readonly channelId: string;
  readonly senderUserId: string;
  readonly senderTeamId: string | null;
  readonly enterpriseId: string | null;
  readonly messageTs: string;
  readonly threadTs: string;
  readonly textEnc: string | null;
  readonly keyVersion: string | null;
  /** How many files Slack listed on the message; 0 for none. */
  readonly fileCount: number;
  readonly abandonedAt: Date | null;
  readonly dispatchAttempts: number;
  readonly dispatchSendStartedAt: Date | null;
  readonly statusPostedAt: Date | null;
  readonly dispatchCompletedAt: Date | null;
}

/** A dispatch claim: the token every later write checks, or why not. */
export type SlackDispatchClaimResult =
  | {
      readonly ok: true;
      readonly token: string;
      /** `dispatch_attempts` after this claim; 1 on the first. */
      readonly attempts: number;
    }
  /** Completed, abandoned or gone: nothing left to do. */
  | { readonly ok: false; readonly reason: 'completed' }
  /** Another claim is live; it lapses in `remainingMs` (database clock). */
  | {
      readonly ok: false;
      readonly reason: 'held';
      readonly remainingMs: number;
    };

/** A guarded write's answer: done, or the claim token no longer matches. */
export type SlackClaimedWrite = 'ok' | 'claim_lost';

/** A pending row the sweeper leased for one publish attempt. */
export interface ClaimedSlackEvent extends SlackEventKey {
  readonly eventType: string;
}

export interface SlackEventClaimOptions {
  readonly now: Date;
  /** Only rows created at or before this, clear of in-flight endpoint publishes. */
  readonly createdAtOrBefore: Date;
  /** Only rows created after this; older pending rows are being abandoned. */
  readonly createdAfter: Date;
  /** Only rows never attempted, or last attempted at or before this. */
  readonly leaseExpiredAtOrBefore: Date;
  readonly limit: number;
}

/** Where mentions are kept; Postgres outside tests. */
export interface SlackEventStore {
  /** Inserts the row, or nothing when the triple exists (a Slack retry). */
  insert(record: SlackEventRecord): Promise<'inserted' | 'duplicate'>;
  /** Stamps `publishedAt` on the row when it is not stamped yet. */
  markPublished(key: SlackEventKey, publishedAt: Date): Promise<void>;
  /** Leases up to `limit` pending rows, skipping any another sweep holds. */
  claimPending(
    options: SlackEventClaimOptions,
  ): Promise<readonly ClaimedSlackEvent[]>;
  /** Abandons up to `limit` pending rows created before `createdBefore`. */
  abandonStale(createdBefore: Date, now: Date, limit: number): Promise<number>;
  /** Clears the text of up to `limit` rows created before `createdBefore`. */
  clearText(createdBefore: Date, limit: number): Promise<number>;
  /** Deletes up to `limit` rows created before `createdBefore`. */
  deleteExpired(createdBefore: Date, limit: number): Promise<number>;
}

/**
 * The dispatch worker's claim and outcome writes (CAN-7607). The claim is one
 * conditional update against the database clock, so pods with skewed clocks
 * agree on the lease. Every write after it checks the claim token.
 */
export interface SlackDispatchEventStore {
  load(key: SlackEventKey): Promise<SlackDispatchEventRow | null>;
  /**
   * Claims a row that is not abandoned, not completed and not held by a live
   * claim; takes a fresh `token` and counts the attempt.
   */
  claim(
    key: SlackEventKey,
    token: string,
    leaseMs: number,
  ): Promise<SlackDispatchClaimResult>;
  /** Clears the claim where `token` still holds it, so a retry claims at once. */
  release(key: SlackEventKey, token: string): Promise<void>;
  /** Stamps the send start; keeps an earlier stamp. */
  markSendStarted(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<SlackClaimedWrite>;
  /**
   * Stamps `statusPostedAt` when it is null, before an ephemeral status:
   * `reserved`, `already_posted` (an earlier attempt stamped it) or
   * `claim_lost`.
   */
  reserveStatusPost(
    key: SlackEventKey,
    token: string,
    now: Date,
  ): Promise<'reserved' | 'already_posted' | 'claim_lost'>;
  /** Clears the stamp written at `stampedAt`, after a definite post failure. */
  clearStatusPost(
    key: SlackEventKey,
    token: string,
    stampedAt: Date,
  ): Promise<void>;
  /** Completes the row with `outcome` and drops the claim. */
  complete(
    key: SlackEventKey,
    token: string,
    outcome: string,
    now: Date,
  ): Promise<SlackClaimedWrite>;
}

function textAadOf(key: SlackEventKey): string {
  return ['slack-event', key.teamId, key.appId, key.eventId].join(
    AAD_FIELD_SEPARATOR,
  );
}

/**
 * Encrypts a mention's text for its row. Empty text is stored as `null`.
 * The key fields must already be validated Slack ids (they exclude the AAD
 * separator).
 */
export function encryptSlackEventText(
  key: SlackEventKey,
  text: string | undefined,
): { textEnc: string | null; keyVersion: string | null } {
  if (text === undefined || text.length === 0) {
    return { textEnc: null, keyVersion: null };
  }
  const { envelope, keyVersion } = encryptSecret(text, textAadOf(key));
  return { textEnc: envelope, keyVersion };
}

/**
 * Decrypts a row's text, in memory only, for the dispatch worker (CAN-7607).
 * Throws on a missing key or an envelope that belongs to another event.
 */
export function decryptSlackEventText(
  key: SlackEventKey,
  textEnc: string,
  keyVersion: string,
): string {
  return decryptSecret(textEnc, keyVersion, textAadOf(key));
}

const ClaimedRowsSchema = z.array(
  z.object({
    team_id: z.string(),
    app_id: z.string(),
    event_id: z.string(),
    event_type: z.string(),
  }),
);

const ClaimRowsSchema = z.array(z.object({ dispatch_attempts: z.number() }));

const KeyRowsSchema = z.array(
  z.object({ team_id: z.string(), app_id: z.string(), event_id: z.string() }),
);

const ClaimMissRowsSchema = z.array(
  z.object({
    finished: z.boolean(),
    remaining_ms: z.number(),
  }),
);

/**
 * One write to an event row and its mirror on the channel tables, in one
 * transaction under the event's lock (CAN-9008). The write is unchanged; the
 * mirror copies the row it touched.
 */
function eventWrite<T>(
  key: SlackEventKey,
  write: (prisma: SlackTx) => Promise<T>,
): Promise<T> {
  return inSlackWrite(slackEventLock(key), async (prisma) => {
    const result = await write(prisma);
    await mirrorEvents(prisma, 'slack', slackEventFilter(key));
    return result;
  });
}

export const PRISMA_SLACK_DISPATCH_EVENT_STORE: SlackDispatchEventStore = {
  load: async (key) => {
    const { prisma } = await import('@/lib/prisma');
    return prisma.slackEvent.findUnique({
      where: { teamId_appId_eventId: key },
      select: {
        teamId: true,
        appId: true,
        eventId: true,
        eventType: true,
        eventTime: true,
        channelId: true,
        senderUserId: true,
        senderTeamId: true,
        enterpriseId: true,
        messageTs: true,
        threadTs: true,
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
  },
  claim: (key, token, leaseMs) =>
    eventWrite(key, async (prisma): Promise<SlackDispatchClaimResult> => {
      // The columns are UTC `timestamp`; `now() AT TIME ZONE 'UTC'` is the
      // database clock in the same terms, whatever the session time zone.
      const claimed = ClaimRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          UPDATE "slack_events"
             SET "dispatch_claimed_at" = (now() AT TIME ZONE 'UTC'),
                 "dispatch_claim_token" = ${token}::uuid,
                 "dispatch_attempts" = "dispatch_attempts" + 1,
                 "updated_at" = (now() AT TIME ZONE 'UTC')
           WHERE "team_id" = ${key.teamId}
             AND "app_id" = ${key.appId}
             AND "event_id" = ${key.eventId}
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
            FROM "slack_events"
           WHERE "team_id" = ${key.teamId}
             AND "app_id" = ${key.appId}
             AND "event_id" = ${key.eventId}
        `),
      );
      const miss = missed[0];
      if (miss === undefined || miss.finished) {
        return { ok: false, reason: 'completed' };
      }
      // A claim released between the two reads leaves nothing to wait for.
      return { ok: false, reason: 'held', remainingMs: miss.remaining_ms };
    }),
  release: (key, token) =>
    eventWrite(key, async (prisma) => {
      await prisma.slackEvent.updateMany({
        where: { ...key, dispatchClaimToken: token },
        data: { dispatchClaimedAt: null, dispatchClaimToken: null },
      });
    }),
  markSendStarted: (key, token, now) =>
    eventWrite(key, async (prisma): Promise<SlackClaimedWrite> => {
      const { count } = await prisma.slackEvent.updateMany({
        where: {
          ...key,
          dispatchClaimToken: token,
          dispatchSendStartedAt: null,
        },
        data: { dispatchSendStartedAt: now },
      });
      if (count === 1) return 'ok';
      const held = await prisma.slackEvent.count({
        where: { ...key, dispatchClaimToken: token },
      });
      return held === 1 ? 'ok' : 'claim_lost';
    }),
  reserveStatusPost: (key, token, now) =>
    eventWrite(
      key,
      async (prisma): Promise<'reserved' | 'already_posted' | 'claim_lost'> => {
        const { count } = await prisma.slackEvent.updateMany({
          where: { ...key, dispatchClaimToken: token, statusPostedAt: null },
          data: { statusPostedAt: now },
        });
        if (count === 1) return 'reserved';
        const held = await prisma.slackEvent.count({
          where: { ...key, dispatchClaimToken: token },
        });
        return held === 1 ? 'already_posted' : 'claim_lost';
      },
    ),
  clearStatusPost: (key, token, stampedAt) =>
    eventWrite(key, async (prisma) => {
      await prisma.slackEvent.updateMany({
        where: {
          ...key,
          dispatchClaimToken: token,
          statusPostedAt: stampedAt,
        },
        data: { statusPostedAt: null },
      });
    }),
  complete: (key, token, outcome, now) =>
    eventWrite(key, async (prisma): Promise<SlackClaimedWrite> => {
      const { count } = await prisma.slackEvent.updateMany({
        where: {
          ...key,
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

export const PRISMA_SLACK_EVENT_STORE: SlackEventStore = {
  insert: (record) =>
    eventWrite(record, async (prisma): Promise<'inserted' | 'duplicate'> => {
      // `skipDuplicates` is `INSERT ... ON CONFLICT DO NOTHING` on the unique
      // triple, so a concurrent retry of the same delivery inserts nothing.
      const { count } = await prisma.slackEvent.createMany({
        data: [{ ...record, updatedAt: record.createdAt }],
        skipDuplicates: true,
      });
      return count === 1 ? 'inserted' : 'duplicate';
    }),
  markPublished: (key, publishedAt) =>
    eventWrite(key, async (prisma) => {
      await prisma.slackEvent.updateMany({
        where: { ...key, publishedAt: null },
        data: { publishedAt },
      });
    }),
  claimPending: async (options) => {
    if (options.limit <= 0) return [];
    // Many rows: they are leased `FOR UPDATE SKIP LOCKED`, so no row lock.
    return inSlackWrite(null, async (prisma) => {
      const rows = ClaimedRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          UPDATE "slack_events"
             SET "last_publish_attempt_at" = ${options.now},
                 "publish_attempts" = "publish_attempts" + 1,
                 "updated_at" = ${options.now}
           WHERE "id" IN (
             SELECT "id" FROM "slack_events"
              WHERE "published_at" IS NULL
                AND "abandoned_at" IS NULL
                AND "created_at" <= ${options.createdAtOrBefore}
                AND "created_at" > ${options.createdAfter}
                AND ("last_publish_attempt_at" IS NULL
                     OR "last_publish_attempt_at" <= ${options.leaseExpiredAtOrBefore})
              ORDER BY "created_at" ASC
              LIMIT ${options.limit}
              FOR UPDATE SKIP LOCKED
           )
          RETURNING "team_id", "app_id", "event_id", "event_type"
        `),
      );
      const claimed = rows.map((row) => ({
        teamId: row.team_id,
        appId: row.app_id,
        eventId: row.event_id,
        eventType: row.event_type,
      }));
      if (claimed.length > 0) {
        await mirrorEvents(prisma, 'slack', slackEventsFilter(claimed));
      }
      return claimed;
    });
  },
  abandonStale: (createdBefore, now, limit) =>
    inSlackWrite(null, async (prisma) => {
      const { count } = await prisma.slackEvent.updateMany({
        where: {
          publishedAt: null,
          abandonedAt: null,
          createdAt: { lt: createdBefore },
        },
        data: { abandonedAt: now },
        limit,
      });
      // The rows this run abandoned carry exactly `now`.
      if (count > 0) {
        await mirrorEvents(
          prisma,
          'slack',
          Prisma.sql`s."abandoned_at" = ${now} AND s."created_at" < ${createdBefore}`,
        );
      }
      return count;
    }),
  clearText: (createdBefore, limit) =>
    inSlackWrite(null, async (prisma) => {
      // The same clear as before, as one statement that names the rows it
      // cleared, so the copy takes only those (CAN-9008).
      const cleared = KeyRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          UPDATE "slack_events"
             SET "text_enc" = NULL,
                 "key_version" = NULL,
                 "updated_at" = (now() AT TIME ZONE 'UTC')
           WHERE "id" IN (
             SELECT "id" FROM "slack_events"
              WHERE "created_at" < ${createdBefore}
                AND ("text_enc" IS NOT NULL OR "key_version" IS NOT NULL)
              LIMIT ${limit}
           )
          RETURNING "team_id", "app_id", "event_id"
        `),
      );
      if (cleared.length > 0) {
        await mirrorEvents(
          prisma,
          'slack',
          slackEventsFilter(
            cleared.map((row) => ({
              teamId: row.team_id,
              appId: row.app_id,
              eventId: row.event_id,
            })),
          ),
        );
      }
      return cleared.length;
    }),
  deleteExpired: (createdBefore, limit) =>
    inSlackWrite(null, async (prisma) => {
      const { count } = await prisma.slackEvent.deleteMany({
        where: { createdAt: { lt: createdBefore } },
        limit,
      });
      if (count > 0) {
        await deleteMirroredEventsGone(prisma, 'slack', createdBefore, limit);
      }
      return count;
    }),
};

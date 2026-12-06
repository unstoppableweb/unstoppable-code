// ---------------------------------------------------------------------------
// Slack thread follow-ups (CAN-7832): who may keep talking to the bot in a
// thread without a new mention, and the stops that end that.
//
// There is no table of its own. A conversation is the
// `slack_mention_dispatches` rows for one team, app, channel, root thread and
// sender; each row's `source` says whether it sent a mention or a follow-up.
//
// - A message is eligible when the latest mention row older than it is not
//   stopped, and it was written no more than 30 minutes after the anchor: the
//   latest posted reply (`final_kind` `reply`), the latest posted result after
//   an acknowledgment (`result_kind` `reply`), the latest posted work-tracking
//   update (`slack_dispatch_updates.posted_at`; card edits don't count), or
//   the latest send still waiting for its reply or result. With no anchor it
//   is not eligible.
// - A stop marks the latest mention row older than the stop; the next mention
//   that reaches a send writes a new mention row, which reopens the window.
//   A ✋ on a reply, result or update post of a row still open also stops
//   the conversation's active work tracking and asks the waker to deliver
//   the stop (the card then says so).
//
// Every operation is one statement. Nothing here logs: callers log outcomes
// from a closed list, never which thread has a live conversation.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../generated/client';
import { mirrorUpdatedDispatches } from './channel-tables/mirror-sql';
import { inSlackWrite } from './channel-tables/mode';

/** How long after the bot's last reply a follow-up is still answered. */
export const SLACK_FOLLOW_UP_WINDOW_MS = 30 * 60_000;

/** One person's conversation with the bot in one thread. */
export interface SlackConversationKey {
  readonly teamId: string;
  readonly appId: string;
  readonly channelId: string;
  /** The root of the thread; a top-level mention's own `ts`. */
  readonly threadTs: string;
  readonly senderUserId: string;
}

/** The message being judged. */
export interface SlackFollowUpMessage {
  /** Its Slack `ts`: only mentions older than it count. */
  readonly messageTs: string;
  /** Slack's `event_time`, whole seconds. */
  readonly eventTime: Date;
}

/** A ✋ on one of the bot's replies. */
export interface SlackFollowUpReactionStop {
  readonly teamId: string;
  readonly appId: string;
  readonly channelId: string;
  /**
   * The reacted message: a row's `final_message_ts` or `result_message_ts`,
   * or one of its update posts' `message_ts`.
   */
  readonly replyTs: string;
  /** Only the asker's own reaction matches. */
  readonly reactorUserId: string;
  /** The reaction's `event_time`: only mentions before it are stopped. */
  readonly eventTime: Date;
  readonly now: Date;
}

/** What the events endpoint uses. */
export interface SlackFollowUpIngressStore {
  isEligible(
    key: SlackConversationKey,
    message: SlackFollowUpMessage,
  ): Promise<boolean>;
  /** Stops the asker's conversation that owns the reply; a miss is a no-op. */
  stopByReaction(input: SlackFollowUpReactionStop): Promise<void>;
}

/** What the dispatch worker uses. */
export interface SlackFollowUpDispatchStore {
  isEligible(
    key: SlackConversationKey,
    message: SlackFollowUpMessage,
  ): Promise<boolean>;
  /**
   * Stops the conversation's latest mention older than `beforeMessageTs`,
   * keeping an earlier stop's time; no mention row is a no-op.
   */
  stopConversation(
    key: SlackConversationKey,
    beforeMessageTs: string,
    now: Date,
  ): Promise<void>;
}

export interface SlackFollowUpStore
  extends SlackFollowUpIngressStore, SlackFollowUpDispatchStore {}

/** The eligibility read's one row. */
export interface SlackFollowUpWindow {
  /** The latest older mention isn't stopped; null when there is none. */
  readonly open: boolean | null;
  readonly anchor: Date | null;
}

/** The rule applied to the eligibility read; pure, for the tests. */
export function isSlackFollowUpEligible(
  window: SlackFollowUpWindow,
  eventTime: Date,
): boolean {
  return (
    window.open === true &&
    window.anchor !== null &&
    eventTime.getTime() <= window.anchor.getTime() + SLACK_FOLLOW_UP_WINDOW_MS
  );
}

/**
 * The upper `ts` bound for a reaction: anything posted before the second
 * after its `event_time`, which Slack sends in whole seconds.
 */
export function slackReactionTsBound(eventTime: Date): string {
  return String(Math.floor(eventTime.getTime() / 1000) + 1);
}

const IdRowsSchema = z.array(z.object({ id: z.bigint() }));

const WindowRowsSchema = z.array(
  z.object({ open: z.boolean().nullable(), anchor: z.date().nullable() }),
);

export const PRISMA_SLACK_FOLLOW_UP_STORE: SlackFollowUpStore = {
  isEligible: async (key, message) => {
    const { prisma } = await import('@/lib/prisma');
    // Served by the (team, channel, thread, sender) index. `message_ts` is a
    // validated Slack ts, so the numeric cast orders rows as Slack did.
    const rows = WindowRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        WITH conv AS (
          SELECT "id", "source", "message_ts", "follow_ups_stopped_at",
                 "final_kind", "final_posted_at", "reply_completed_at",
                 "result_kind", "result_posted_at", "sent_at"
            FROM "slack_mention_dispatches"
           WHERE "team_id" = ${key.teamId}
             AND "app_id" = ${key.appId}
             AND "channel_id" = ${key.channelId}
             AND "thread_ts" = ${key.threadTs}
             AND "sender_user_id" = ${key.senderUserId}
        )
        SELECT (SELECT "follow_ups_stopped_at" IS NULL FROM conv
                 WHERE "source" = 'mention'
                   AND "message_ts"::numeric < ${message.messageTs}::numeric
                 ORDER BY "message_ts"::numeric DESC LIMIT 1) AS "open",
               GREATEST(
                 (SELECT max("final_posted_at") FROM conv
                   WHERE "final_kind" = 'reply'),
                 (SELECT max("result_posted_at") FROM conv
                   WHERE "result_kind" = 'reply'),
                 (SELECT max(u."posted_at")
                    FROM "slack_dispatch_updates" u
                    JOIN conv ON u."slack_mention_dispatch_id" = conv."id"),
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
      UPDATE "slack_mention_dispatches"
         SET "follow_ups_stopped_at" = COALESCE("follow_ups_stopped_at", ${now}),
             "updated_at" = now()
       WHERE "id" = (
         SELECT "id" FROM "slack_mention_dispatches"
          WHERE "team_id" = ${key.teamId}
            AND "app_id" = ${key.appId}
            AND "channel_id" = ${key.channelId}
            AND "thread_ts" = ${key.threadTs}
            AND "sender_user_id" = ${key.senderUserId}
            AND "source" = 'mention'
            AND "message_ts"::numeric < ${beforeMessageTs}::numeric
          ORDER BY "message_ts"::numeric DESC
          LIMIT 1
       )
      RETURNING "id"
    `),
      );
      await mirrorUpdatedDispatches(
        prisma,
        'slack',
        stopped.map((row) => row.id),
      );
    }),
  stopByReaction: async (input) => {
    const bound = slackReactionTsBound(input.eventTime);
    // The reacted row is found through the (team, channel, final ts) or
    // (team, channel, result ts) index, or an update post's ts index: a ✋ on
    // the acknowledgment, the result it promised, or a tracking update. Its
    // sender must be the reactor, so only the asker's own ✋ counts.
    const reacted = Prisma.sql`
      r."team_id" = ${input.teamId}
      AND r."app_id" = ${input.appId}
      AND r."channel_id" = ${input.channelId}
      AND (r."final_message_ts" = ${input.replyTs}
           OR r."result_message_ts" = ${input.replyTs}
           OR r."id" IN (SELECT u."slack_mention_dispatch_id"
                           FROM "slack_dispatch_updates" u
                          WHERE u."message_ts" = ${input.replyTs}))
      AND r."sender_user_id" = ${input.reactorUserId}
    `;
    // Two statements, one transaction: the stopped mention row may also be
    // the tracked row, and one statement can't update a row twice.
    await inSlackWrite(null, async (prisma) => {
      const stopped = IdRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
        UPDATE "slack_mention_dispatches"
           SET "follow_ups_stopped_at" = COALESCE("follow_ups_stopped_at", ${input.now}),
               "updated_at" = now()
         WHERE "id" = (
           SELECT m."id"
             FROM "slack_mention_dispatches" r
             JOIN "slack_mention_dispatches" m
               ON m."team_id" = r."team_id"
              AND m."app_id" = r."app_id"
              AND m."channel_id" = r."channel_id"
              AND m."thread_ts" = r."thread_ts"
              AND m."sender_user_id" = r."sender_user_id"
            WHERE ${reacted}
              AND m."source" = 'mention'
              AND m."message_ts"::numeric < ${bound}::numeric
            ORDER BY m."message_ts"::numeric DESC
            LIMIT 1
         )
        RETURNING "id"
      `),
      );
      // Work tracking stops only on a ✋ at a row still open; a ✋ on a
      // completed row's post changes nothing here. The waker delivers it.
      const tracked = IdRowsSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
        UPDATE "slack_mention_dispatches" t
           SET "tracking_state" = 'stopped',
               "tracking_wake_requested_at" = now(),
               "updated_at" = now()
          FROM (
            SELECT r."team_id", r."app_id", r."channel_id", r."thread_ts",
                   r."sender_user_id"
              FROM "slack_mention_dispatches" r
             WHERE ${reacted}
               AND r."reply_completed_at" IS NULL
             LIMIT 1
          ) c
         WHERE t."team_id" = c."team_id"
           AND t."app_id" = c."app_id"
           AND t."channel_id" = c."channel_id"
           AND t."thread_ts" = c."thread_ts"
           AND t."sender_user_id" = c."sender_user_id"
           AND t."tracking_state" = 'active'
           AND t."reply_completed_at" IS NULL
        RETURNING t."id"
      `),
      );
      // The rows it stopped, which it holds (CAN-9008).
      await mirrorUpdatedDispatches(prisma, 'slack', [
        ...stopped.map((row) => row.id),
        ...tracked.map((row) => row.id),
      ]);
    });
  },
};

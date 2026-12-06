// ---------------------------------------------------------------------------
// The row filters Slack's mirrors take (CAN-9008), in each set's columns.
// Every filter reads the source table as `s` (see `mirror-sql.ts`).
// ---------------------------------------------------------------------------

import { Prisma } from '../../../../generated/client';
import type { SlackEventKey } from '../event-store';
import type { SlackConversationKey } from '../follow-up-store';
import { slackRealm } from './keys';

/** One event, and its dispatch row: both Slack tables carry the triple. */
export function slackEventFilter(key: SlackEventKey): Prisma.Sql {
  return Prisma.sql`s."team_id" = ${key.teamId} AND s."app_id" = ${key.appId}
    AND s."event_id" = ${key.eventId}`;
}

/** One event, and its dispatch row, on the channel tables. */
export function channelEventFilter(key: SlackEventKey): Prisma.Sql {
  return Prisma.sql`s."realm" = ${slackRealm(key.teamId, key.appId)}
    AND s."event_key" = ${key.eventId}`;
}

/** Several events by key. */
export function slackEventsFilter(keys: readonly SlackEventKey[]): Prisma.Sql {
  return Prisma.sql`(s."team_id", s."app_id", s."event_id") IN (
    SELECT * FROM unnest(${keys.map((key) => key.teamId)}::text[],
                         ${keys.map((key) => key.appId)}::text[],
                         ${keys.map((key) => key.eventId)}::text[]))`;
}

export function channelEventsFilter(
  keys: readonly SlackEventKey[],
): Prisma.Sql {
  return Prisma.sql`(s."realm", s."event_key") IN (
    SELECT * FROM unnest(${keys.map((key) => slackRealm(key.teamId, key.appId))}::text[],
                         ${keys.map((key) => key.eventId)}::text[]))`;
}

/** One person's conversation with the bot in one thread (dispatch rows). */
export function slackConversationFilter(key: SlackConversationKey): Prisma.Sql {
  return Prisma.sql`s."team_id" = ${key.teamId} AND s."app_id" = ${key.appId}
    AND s."channel_id" = ${key.channelId} AND s."thread_ts" = ${key.threadTs}
    AND s."sender_user_id" = ${key.senderUserId}`;
}

export function channelConversationFilter(
  key: SlackConversationKey,
): Prisma.Sql {
  return Prisma.sql`s."realm" = ${slackRealm(key.teamId, key.appId)}
    AND s."conversation_id" = ${key.channelId}
    AND s."thread_id" = ${key.threadTs}
    AND s."sender_id" = ${key.senderUserId}`;
}

/** One person's dispatch rows in one tab. */
export function chatFilter(userId: number, chatId: string): Prisma.Sql {
  return Prisma.sql`s."user_id" = ${userId} AND s."chat_id" = ${chatId}`;
}

/** Dispatch rows by their numeric ids in the source set. */
export function idsFilter(ids: readonly bigint[]): Prisma.Sql {
  return Prisma.sql`s."id" = ANY(${ids.map(String)}::bigint[])`;
}

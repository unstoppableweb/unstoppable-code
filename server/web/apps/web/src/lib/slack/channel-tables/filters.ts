// ---------------------------------------------------------------------------
// The row filters Slack's follow-up queries take, in the channel tables'
// columns. The filters read the dispatch table as `s`.
// ---------------------------------------------------------------------------

import { Prisma } from '../../../../generated/client';
import type { SlackConversationKey, SlackThreadKey } from '../follow-up-store';
import { slackRealm } from './keys';

/** A row's owner: its `owner_id` (an ambient row), else its sender. */
export const DISPATCH_OWNER = Prisma.raw(
  'COALESCE(s."owner_id", s."sender_id")',
);

/** Every dispatch row of one thread. */
export function channelThreadFilter(key: SlackThreadKey): Prisma.Sql {
  return Prisma.sql`s."realm" = ${slackRealm(key.teamId, key.appId)}
    AND s."conversation_id" = ${key.channelId}
    AND s."thread_id" = ${key.threadTs}`;
}

/** One person's conversation with their agent in one thread (dispatch rows). */
export function channelConversationFilter(
  key: SlackConversationKey,
): Prisma.Sql {
  return Prisma.sql`${channelThreadFilter(key)}
    AND ${DISPATCH_OWNER} = ${key.senderUserId}`;
}

/**
 * A Slack `ts` column as a number, or null for anything else. The channel
 * tables hold other channels' message ids too; the filter on `channel` makes
 * those rows irrelevant, but the planner may evaluate a plain cast first.
 */
export function tsNumeric(column: string): Prisma.Sql {
  return Prisma.raw(
    `(CASE WHEN ${column} ~ '^[0-9]+(\\.[0-9]+)?$' THEN ${column}::numeric END)`,
  );
}

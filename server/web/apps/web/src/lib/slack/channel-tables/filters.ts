// ---------------------------------------------------------------------------
// The row filter Slack's follow-up queries take, in the channel tables'
// columns. The filter reads the dispatch table as `s`.
// ---------------------------------------------------------------------------

import { Prisma } from '../../../../generated/client';
import type { SlackConversationKey } from '../follow-up-store';
import { slackRealm } from './keys';

/** One person's conversation with the bot in one thread (dispatch rows). */
export function channelConversationFilter(
  key: SlackConversationKey,
): Prisma.Sql {
  return Prisma.sql`s."realm" = ${slackRealm(key.teamId, key.appId)}
    AND s."conversation_id" = ${key.channelId}
    AND s."thread_id" = ${key.threadTs}
    AND s."sender_id" = ${key.senderUserId}`;
}

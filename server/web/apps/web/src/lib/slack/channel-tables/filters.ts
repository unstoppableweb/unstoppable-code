import { Prisma } from '../../../../generated/client';
import type { SlackConversationKey, SlackThreadKey } from '../follow-up-store';
import { slackRealm } from './keys';

export const DISPATCH_OWNER = Prisma.raw(
  'COALESCE(s."owner_id", s."sender_id")',
);

export function channelThreadFilter(key: SlackThreadKey): Prisma.Sql {
  return Prisma.sql`s."realm" = ${slackRealm(key.teamId, key.appId)}
    AND s."conversation_id" = ${key.channelId}
    AND s."thread_id" = ${key.threadTs}`;
}

export function channelConversationFilter(
  key: SlackConversationKey,
): Prisma.Sql {
  return Prisma.sql`${channelThreadFilter(key)}
    AND ${DISPATCH_OWNER} = ${key.senderUserId}`;
}

export function tsNumeric(column: string): Prisma.Sql {
  return Prisma.raw(
    `(CASE WHEN ${column} ~ '^[0-9]+(\\.[0-9]+)?$' THEN ${column}::numeric END)`,
  );
}

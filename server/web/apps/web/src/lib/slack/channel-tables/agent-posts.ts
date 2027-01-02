import { Prisma } from '../../../../generated/client';
import type { SlackThreadKey } from '../follow-up-store';
import { tsNumeric } from './filters';
import { SLACK_CHANNEL, slackRealm } from './keys';

export const AGENT_POSTS = Prisma.raw(
  `"channel_agent_posts" p
     JOIN "channel_account_links" l ON l."id" = p."channel_account_link_id"`,
);

export const AGENT_POST_OWNER = Prisma.raw(
  `split_part(l."external_user_id", ':', 2)`,
);

export function agentThreadFilter(key: SlackThreadKey): Prisma.Sql {
  return Prisma.sql`p."channel" = ${SLACK_CHANNEL}
    AND p."realm" = ${slackRealm(key.teamId, key.appId)}
    AND p."conversation_id" = ${key.channelId}
    AND p."thread_id" = ${key.threadTs}
    AND p."state" = 'POSTED'
    AND p."message_id" IS NOT NULL
    AND p."posted_at" IS NOT NULL`;
}

export function agentPostsIn(key: SlackThreadKey): Prisma.Sql {
  return Prisma.sql`
    SELECT ${AGENT_POST_OWNER} AS "owner",
           split_part(l."external_user_id", ':', 1) AS "owner_realm",
           p."message_id" AS "ref", p."posted_at" AS "at",
           p."follow_ups_stopped_at"
      FROM ${AGENT_POSTS}
     WHERE ${agentThreadFilter(key)}`;
}

export function agentThreadOpen(
  ownerUserId: string,
  beforeMessageTs: string,
): Prisma.Sql {
  return Prisma.sql`
    (SELECT bool_and("follow_ups_stopped_at" IS NULL) FROM agent
      WHERE "owner" = ${ownerUserId}
        AND ${tsNumeric('"ref"')} < ${beforeMessageTs}::numeric)`;
}

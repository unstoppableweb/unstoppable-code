import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../generated/client';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import {
  AGENT_POST_OWNER,
  AGENT_POSTS,
  agentThreadFilter,
} from './channel-tables/agent-posts';
import { channelConversationFilter, tsNumeric } from './channel-tables/filters';
import { SLACK_CHANNEL } from './channel-tables/keys';
import { inSlackWrite } from './channel-tables/write';
import type { SlackConversationKey } from './follow-up-store';

export interface SlackAgentPostTextKey {
  readonly userId: number;
  readonly keyHash: string;
}

function textAadOf(key: SlackAgentPostTextKey): string {
  return ['slack-agent-post', String(key.userId), key.keyHash].join(
    AAD_FIELD_SEPARATOR,
  );
}

export function encryptSlackAgentPostText(
  key: SlackAgentPostTextKey,
  text: string,
): { readonly textEnc: string; readonly keyVersion: string } {
  const { envelope, keyVersion } = encryptSecret(text, textAadOf(key));
  return { textEnc: envelope, keyVersion };
}

export function decryptSlackAgentPostText(
  post: SlackAgentPostTextKey & {
    readonly textEnc: string;
    readonly keyVersion: string;
  },
): string {
  return decryptSecret(post.textEnc, post.keyVersion, textAadOf(post));
}

export interface SlackAgentThreadPost extends SlackAgentPostTextKey {
  readonly botId: string | null;
  readonly sourceProjectId: string;
  readonly sourceWorktreeId: string;
  readonly sourceChatId: string;
  readonly textEnc: string | null;
  readonly keyVersion: string | null;
}

export interface SlackAgentThreadStore {
  findStarter(
    owner: SlackConversationKey,
    userId: number,
    beforeMessageTs: string,
  ): Promise<SlackAgentThreadPost | null>;
  findOwnerChat(
    owner: SlackConversationKey,
    beforeMessageTs: string,
  ): Promise<string | null>;
  reserveOfflineNote(owner: SlackConversationKey, now: Date): Promise<boolean>;
  revertOfflineNote(owner: SlackConversationKey, notedAt: Date): Promise<void>;
}

const PostRowsSchema = z.array(
  z.object({
    user_id: z.number(),
    key_hash: z.string(),
    bot_id: z.string().nullable(),
    source_project_id: z.string(),
    source_worktree_id: z.string(),
    source_chat_id: z.string(),
    text_enc: z.string().nullable(),
    key_version: z.string().nullable(),
  }),
);

const ChatRowsSchema = z.array(z.object({ chat_id: z.string() }));

function ownedBy(owner: SlackConversationKey): Prisma.Sql {
  return Prisma.sql`${agentThreadFilter(owner)}
    AND ${AGENT_POST_OWNER} = ${owner.senderUserId}`;
}

export const PRISMA_SLACK_AGENT_THREAD_STORE: SlackAgentThreadStore = {
  findStarter: async (owner, userId, beforeMessageTs) => {
    const { prisma } = await import('@/lib/prisma');
    const [row] = PostRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        SELECT p."user_id", p."key_hash", p."bot_id", p."source_project_id",
               p."source_worktree_id", p."source_chat_id", p."text_enc",
               p."key_version"
          FROM ${AGENT_POSTS}
         WHERE ${ownedBy(owner)}
           AND p."user_id" = ${userId}
           AND ${tsNumeric('p."message_id"')} < ${beforeMessageTs}::numeric
           AND NOT EXISTS (
             SELECT 1 FROM "channel_dispatches" s
              WHERE s."channel" = ${SLACK_CHANNEL}
                AND ${channelConversationFilter(owner)}
                AND ${tsNumeric('s."message_id"')}
                  < ${tsNumeric('p."message_id"')}
           )
         ORDER BY ${tsNumeric('p."message_id"')} ASC
         LIMIT 1
      `),
    );
    return row === undefined
      ? null
      : {
          userId: row.user_id,
          keyHash: row.key_hash,
          botId: row.bot_id,
          sourceProjectId: row.source_project_id,
          sourceWorktreeId: row.source_worktree_id,
          sourceChatId: row.source_chat_id,
          textEnc: row.text_enc,
          keyVersion: row.key_version,
        };
  },
  findOwnerChat: async (owner, beforeMessageTs) => {
    const { prisma } = await import('@/lib/prisma');
    const [row] = ChatRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        SELECT s."chat_id" FROM "channel_dispatches" s
         WHERE s."channel" = ${SLACK_CHANNEL}
           AND ${channelConversationFilter(owner)}
           AND s."source" <> 'ambient'
           AND ${tsNumeric('s."message_id"')} < ${beforeMessageTs}::numeric
         ORDER BY ${tsNumeric('s."message_id"')} DESC
         LIMIT 1
      `),
    );
    return row?.chat_id ?? null;
  },
  reserveOfflineNote: (owner, now) =>
    inSlackWrite(async (prisma) => {
      const reserved = await prisma.$executeRaw(Prisma.sql`
        UPDATE "channel_agent_posts"
           SET "offline_noted_at" = ${now}, "updated_at" = now()
         WHERE "offline_noted_at" IS NULL
           AND "id" = (
             SELECT p."id" FROM ${AGENT_POSTS}
              WHERE ${ownedBy(owner)}
              ORDER BY p."id" ASC
              LIMIT 1
           )
      `);
      return reserved === 1;
    }),
  revertOfflineNote: (owner, notedAt) =>
    inSlackWrite(async (prisma) => {
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "channel_agent_posts"
           SET "offline_noted_at" = NULL, "updated_at" = now()
         WHERE "offline_noted_at" = ${notedAt}
           AND "id" IN (
             SELECT p."id" FROM ${AGENT_POSTS} WHERE ${ownedBy(owner)}
           )
      `);
    }),
};

import 'server-only';
import { Prisma } from '../../../generated/client';
import { encryptSlackAgentPostText } from './agent-thread-store';
import { SLACK_CHANNEL } from './channel-tables/keys';
import { inSlackWrite, type SlackTx } from './channel-tables/write';

export const SLACK_AGENT_POST_LEASE_MS = 30_000;

export const SLACK_AGENT_POST_SAME_REQUEST_MS = 15 * 60_000;

export const SLACK_AGENT_POST_LIMITS = [
  { windowMs: 60_000, max: 10 },
  { windowMs: 60 * 60_000, max: 60 },
] as const;

export interface SlackAgentPostTarget {
  readonly linkId: number;
  readonly realm: string;
  readonly conversationId: string;
}

export interface SlackAgentPostRequest extends SlackAgentPostTarget {
  readonly userId: number;
  readonly threadId: string | null;
  readonly botId: string | null;
  readonly source: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
  readonly keyHash: string;
  readonly requestDigest: string;
  readonly text: string;
}

const POST_SELECT = {
  id: true,
  externalId: true,
  realm: true,
  conversationId: true,
  threadId: true,
  messageId: true,
  requestDigest: true,
  adoptedKeyHash: true,
  state: true,
  sendStartedAt: true,
  createdAt: true,
} as const satisfies Prisma.ChannelAgentPostSelect;

export type SlackAgentPost = Prisma.ChannelAgentPostGetPayload<{
  select: typeof POST_SELECT;
}>;

export type SlackAgentPostClaim =
  | { readonly kind: 'claimed'; readonly post: SlackAgentPost }
  | { readonly kind: 'posted'; readonly post: SlackAgentPost }
  | { readonly kind: 'unresolved'; readonly post: SlackAgentPost }
  | { readonly kind: 'in_flight'; readonly retryAfterMs: number }
  | { readonly kind: 'key_reused' }
  | { readonly kind: 'rate_limited'; readonly retryAfterMs: number };

async function lockPerson(tx: SlackTx, userId: number): Promise<void> {
  await tx.$executeRaw(Prisma.sql`
    SELECT pg_advisory_xact_lock(hashtextextended(${`channel_agent_posts:${userId}`}, 0))
  `);
}

async function limitedFor(
  tx: SlackTx,
  userId: number,
  now: Date,
): Promise<number | null> {
  for (const { windowMs, max } of SLACK_AGENT_POST_LIMITS) {
    const recent = await tx.channelAgentPost.findMany({
      where: {
        userId,
        createdAt: { gt: new Date(now.getTime() - windowMs) },
      },
      orderBy: { createdAt: 'desc' },
      take: max,
      select: { createdAt: true },
    });
    const oldest = recent[max - 1];
    if (oldest !== undefined)
      return Math.max(
        1_000,
        oldest.createdAt.getTime() + windowMs - now.getTime(),
      );
  }
  return null;
}

function pendingClaim(post: SlackAgentPost, now: Date): SlackAgentPostClaim {
  const leaseLeft =
    post.sendStartedAt.getTime() + SLACK_AGENT_POST_LEASE_MS - now.getTime();
  return post.state === 'SENDING' && leaseLeft > 0
    ? { kind: 'in_flight', retryAfterMs: leaseLeft }
    : { kind: 'unresolved', post };
}

function sentUnder(
  userId: number,
  keyHash: string,
): Prisma.ChannelAgentPostWhereInput {
  return {
    userId,
    OR: [
      { keyHash },
      { adoptedKeyHash: keyHash },
      { displacedKeyHashes: { has: keyHash } },
    ],
  };
}

function sendingTo(target: SlackAgentPostTarget, now: Date) {
  return {
    channelAccountLinkId: target.linkId,
    realm: target.realm,
    conversationId: target.conversationId,
    state: 'SENDING',
    sendStartedAt: now,
  } as const;
}

export async function readSlackAgentPost(
  userId: number,
  keyHash: string,
): Promise<SlackAgentPost | null> {
  const { prisma } = await import('@/lib/prisma');
  return prisma.channelAgentPost.findFirst({
    where: sentUnder(userId, keyHash),
    select: POST_SELECT,
  });
}

export function claimSlackAgentPost(
  request: SlackAgentPostRequest,
  now: Date,
): Promise<SlackAgentPostClaim> {
  const { userId, keyHash, requestDigest } = request;
  return inSlackWrite(async (tx) => {
    await lockPerson(tx, userId);
    const existing = await tx.channelAgentPost.findFirst({
      where: sentUnder(userId, keyHash),
      select: POST_SELECT,
    });
    if (existing !== null) {
      if (existing.requestDigest !== requestDigest)
        return { kind: 'key_reused' };
      if (existing.state === 'POSTED')
        return { kind: 'posted', post: existing };
      if (existing.state !== 'FAILED') return pendingClaim(existing, now);
      return {
        kind: 'claimed',
        post: await tx.channelAgentPost.update({
          where: { id: existing.id },
          data: sendingTo(request, now),
          select: POST_SELECT,
        }),
      };
    }
    const sameRequest = await tx.channelAgentPost.findFirst({
      where: {
        userId,
        sourceChatId: request.source.chatId,
        requestDigest,
        state: { in: ['SENDING', 'UNKNOWN'] },
        createdAt: {
          gt: new Date(now.getTime() - SLACK_AGENT_POST_SAME_REQUEST_MS),
        },
      },
      orderBy: { createdAt: 'desc' },
      select: POST_SELECT,
    });
    if (sameRequest !== null) {
      await tx.channelAgentPost.update({
        where: { id: sameRequest.id },
        data: {
          adoptedKeyHash: keyHash,
          ...(sameRequest.adoptedKeyHash === null
            ? {}
            : {
                displacedKeyHashes: { push: sameRequest.adoptedKeyHash },
              }),
        },
      });
      return pendingClaim(sameRequest, now);
    }
    const retryAfterMs = await limitedFor(tx, userId, now);
    if (retryAfterMs !== null) return { kind: 'rate_limited', retryAfterMs };
    return {
      kind: 'claimed',
      post: await tx.channelAgentPost.create({
        data: {
          userId,
          ...sendingTo(request, now),
          channel: SLACK_CHANNEL,
          threadId: request.threadId,
          botId: request.botId,
          sourceProjectId: request.source.projectId,
          sourceWorktreeId: request.source.worktreeId,
          sourceChatId: request.source.chatId,
          keyHash,
          requestDigest,
          ...encryptSlackAgentPostText({ userId, keyHash }, request.text),
          createdAt: now,
        },
        select: POST_SELECT,
      }),
    };
  });
}

export async function reclaimSlackAgentPost(
  post: SlackAgentPost,
  target: SlackAgentPostTarget,
  now: Date,
): Promise<SlackAgentPost | null> {
  const data = sendingTo(target, now);
  const { count } = await inSlackWrite((tx) =>
    tx.channelAgentPost.updateMany({
      where: {
        id: post.id,
        state: post.state,
        sendStartedAt: post.sendStartedAt,
      },
      data,
    }),
  );
  return count === 1
    ? {
        ...post,
        realm: data.realm,
        conversationId: data.conversationId,
        state: data.state,
        sendStartedAt: data.sendStartedAt,
      }
    : null;
}

export async function settleSlackAgentPost(
  id: bigint,
  outcome:
    | {
        readonly state: 'POSTED';
        readonly messageId: string;
        readonly threadId: string;
        readonly postedAt: Date;
      }
    | { readonly state: 'FAILED' | 'UNKNOWN' },
): Promise<void> {
  await inSlackWrite((tx) =>
    tx.channelAgentPost.updateMany({
      where: { id, state: { not: 'POSTED' } },
      data: outcome,
    }),
  );
}

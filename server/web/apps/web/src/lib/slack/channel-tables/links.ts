import 'server-only';
import type { Prisma } from '../../../../generated/client';
import { CHANNEL_LINK_EVALUATION_SELECT } from '@/lib/messaging-channels/core/link-evaluation';
import { unlinkChannelLinkInTx } from '@/lib/messaging-channels/channel-links';
import type { OAuthDb } from '@/lib/oauth-server/contract';
import type {
  CreateSlackLinkAttemptResult,
  NewSlackLinkAttempt,
  SlackLinkAttemptRecord,
} from '../link/attempts';
import {
  SLACK_CONNECT_INTENT_TTL_MS,
  SLACK_INTENT_TRANSACTION,
  type MintSlackConnectIntentResult,
  type SlackConnectIntentDb,
} from '../link/intents';
import {
  createSlackLinkConnection,
  LINK_TRANSACTION,
  lockSlackAccountTeamKey,
  lockSlackUserKey,
  readSlackFirstPartyClient,
  SLACK_LINK_HOST_READS,
  type SlackLinkStore,
  type SlackLinkTx,
} from '../link/link-store';
import type { SlackLinkForEvaluation } from '../link/resolve';
import {
  hashLinkSecret,
  isLinkSecretShape,
  mintLinkSecret,
  SLACK_LINK_PENDING_CAP,
} from '../link/tokens';
import {
  SLACK_CHANNEL,
  SLACK_CONNECT_INTENT_FLOW,
  SLACK_OIDC_FLOW,
  slackLinkIdentity,
  slackLinkIdentityParts,
  slackRealm,
  slackRealmParts,
} from './keys';
import { retrySlackWrite } from './write';

export const CHANNEL_SLACK_LINK_SELECT = {
  ...CHANNEL_LINK_EVALUATION_SELECT,
  realmName: true,
} as const satisfies Prisma.ChannelAccountLinkSelect;

type ChannelSlackLinkRow = Prisma.ChannelAccountLinkGetPayload<{
  select: typeof CHANNEL_SLACK_LINK_SELECT;
}>;

export function slackLinkOfChannelRow(
  row: ChannelSlackLinkRow,
): SlackLinkForEvaluation | null {
  if (row.channel !== SLACK_CHANNEL) return null;
  const realm = slackRealmParts(row.realm);
  const identity = slackLinkIdentityParts(row.externalUserId);
  if (realm === null || identity === null) return null;
  return {
    id: row.id,
    externalId: row.externalId,
    userId: row.userId,
    slackInstallTeamId: realm.teamId,
    slackAppId: realm.appId,
    slackUserTeamId: identity.userTeamId,
    slackUserId: identity.slackUserId,
    slackEnterpriseId: row.enterpriseId,
    slackTeamName: row.realmName ?? '',
    linkedAt: row.linkedAt,
    user: row.user,
    agentConnection: row.agentConnection,
    agentRemoteIdentity: row.agentRemoteIdentity,
  };
}

export async function loadActiveChannelSlackLink(key: {
  readonly appId: string;
  readonly userTeamId: string;
  readonly slackUserId: string;
}): Promise<SlackLinkForEvaluation | null> {
  const { prisma } = await import('@/lib/prisma');
  const row = await prisma.channelAccountLink.findFirst({
    where: {
      channel: SLACK_CHANNEL,
      externalUserId: slackLinkIdentity(key.userTeamId, key.slackUserId),
      realm: { endsWith: `:${key.appId}` },
      unlinkedAt: null,
    },
    select: CHANNEL_SLACK_LINK_SELECT,
  });
  return row === null ? null : slackLinkOfChannelRow(row);
}

export async function readActiveChannelSlackLinks(
  userId: number,
): Promise<SlackLinkForEvaluation[]> {
  const { prisma } = await import('@/lib/prisma');
  const rows = await prisma.channelAccountLink.findMany({
    where: { userId, channel: SLACK_CHANNEL, unlinkedAt: null },
    select: CHANNEL_SLACK_LINK_SELECT,
    orderBy: { linkedAt: 'desc' },
  });
  return rows.flatMap((row) => {
    const link = slackLinkOfChannelRow(row);
    return link === null ? [] : [link];
  });
}

export async function loadChannelSlackLinkById(
  id: number,
): Promise<(SlackLinkForEvaluation & { unlinkedAt: Date | null }) | null> {
  const { prisma } = await import('@/lib/prisma');
  const row = await prisma.channelAccountLink.findUnique({
    where: { id },
    select: { ...CHANNEL_SLACK_LINK_SELECT, unlinkedAt: true },
  });
  if (row === null) return null;
  const link = slackLinkOfChannelRow(row);
  return link === null ? null : { ...link, unlinkedAt: row.unlinkedAt };
}

export function findActiveChannelSlackLink(
  db: Pick<OAuthDb, 'channelAccountLink'>,
  userId: number,
  linkExternalId: string,
) {
  return db.channelAccountLink.findFirst({
    where: {
      channel: SLACK_CHANNEL,
      externalId: linkExternalId,
      userId,
      unlinkedAt: null,
    },
    select: {
      id: true,
      agentConnectionId: true,
      agentConnection: {
        select: {
          externalId: true,
          userId: true,
          status: true,
          revision: true,
        },
      },
    },
  });
}

export async function moveChannelSlackLinkInTx(
  tx: OAuthDb,
  linkId: number,
  agentRemoteIdentityId: number,
): Promise<boolean> {
  const moved = await tx.channelAccountLink.updateMany({
    where: { id: linkId, channel: SLACK_CHANNEL, unlinkedAt: null },
    data: { agentRemoteIdentityId },
  });
  return moved.count === 1;
}

function channelLinkTx(tx: OAuthDb): SlackLinkTx {
  return {
    lockSlackUser: (appId, userTeamId, slackUserId) =>
      lockSlackUserKey(tx, appId, userTeamId, slackUserId),
    lockAccountTeam: (userId, installTeamId) =>
      lockSlackAccountTeamKey(tx, userId, installTeamId),
    readFirstPartyClient: () => readSlackFirstPartyClient(tx),
    findActiveLinks: (keys) =>
      tx.channelAccountLink.findMany({
        where: {
          channel: SLACK_CHANNEL,
          unlinkedAt: null,
          OR: [
            {
              externalUserId: slackLinkIdentity(
                keys.userTeamId,
                keys.slackUserId,
              ),
              realm: { endsWith: `:${keys.appId}` },
            },
            {
              userId: keys.userId,
              realm: { startsWith: `${keys.installTeamId}:` },
            },
          ],
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      }),
    supersede: async (linkId, now) => {
      await unlinkChannelLinkInTx(tx, {
        linkId,
        reason: 'superseded',
        now,
      });
    },
    createConnection: ({ oauthClientId, commit }) =>
      createSlackLinkConnection(tx, oauthClientId, commit),
    createLink: async ({ agentConnectionId, commit }) => {
      const link = await tx.channelAccountLink.create({
        data: {
          userId: commit.userId,
          channel: SLACK_CHANNEL,
          realm: slackRealm(commit.installTeamId, commit.appId),
          externalUserId: slackLinkIdentity(
            commit.userTeamId,
            commit.slackUserId,
          ),
          enterpriseId: commit.enterpriseId,
          realmName: commit.teamName,
          agentRemoteIdentityId: commit.computer.agentRemoteIdentityId,
          agentConnectionId,
          linkedAt: commit.now,
        },
        select: { externalId: true },
      });
      return { externalId: link.externalId };
    },
  };
}

async function createChannelSlackLinkAttempt(
  tx: OAuthDb,
  attempt: NewSlackLinkAttempt,
  now: Date,
): Promise<CreateSlackLinkAttemptResult> {
  const scope = {
    userId: attempt.userId,
    channel: SLACK_CHANNEL,
    flow: SLACK_OIDC_FLOW,
  };
  await tx.channelLinkAttempt.deleteMany({
    where: {
      ...scope,
      OR: [
        { expiresAt: { lte: now } },
        { consumedAt: { not: null } },
        { sessionId: attempt.sessionId },
      ],
    },
  });
  const pending = await tx.channelLinkAttempt.count({ where: scope });
  if (pending >= SLACK_LINK_PENDING_CAP) {
    return { ok: false, reason: 'too_many_attempts' };
  }
  await tx.channelLinkAttempt.create({
    data: {
      ...scope,
      stateHash: attempt.stateHash,
      nonceHash: attempt.nonceHash,
      sessionId: attempt.sessionId,
      realm: null,
      agentRemoteIdentityId: attempt.agentRemoteIdentityId,
      expiresAt: attempt.expiresAt,
      brand: attempt.brand,
      frontendOrigin: attempt.frontendOrigin,
      redirectUri: attempt.redirectUri,
    },
  });
  return { ok: true };
}

async function findChannelSlackLinkAttempt(
  db: OAuthDb,
  stateHash: string,
): Promise<SlackLinkAttemptRecord | null> {
  const row = await db.channelLinkAttempt.findUnique({ where: { stateHash } });
  if (
    row === null ||
    row.channel !== SLACK_CHANNEL ||
    row.flow !== SLACK_OIDC_FLOW ||
    row.nonceHash === null ||
    row.sessionId === null ||
    row.brand === null ||
    row.frontendOrigin === null ||
    row.redirectUri === null ||
    row.agentRemoteIdentityId === null
  ) {
    return null;
  }
  return {
    id: row.id,
    stateHash: row.stateHash,
    nonceHash: row.nonceHash,
    userId: row.userId,
    sessionId: row.sessionId,
    brand: row.brand,
    frontendOrigin: row.frontendOrigin,
    redirectUri: row.redirectUri,
    agentRemoteIdentityId: row.agentRemoteIdentityId,
    expiresAt: row.expiresAt,
    consumedAt: row.consumedAt,
  };
}

export async function mintChannelSlackConnectIntent(
  db: SlackConnectIntentDb,
  input: {
    readonly userId: number;
    readonly agentRemoteIdentityId: number;
    readonly now?: Date;
  },
): Promise<MintSlackConnectIntentResult> {
  const now = input.now ?? new Date();
  const intent = mintLinkSecret();
  const expiresAt = new Date(now.getTime() + SLACK_CONNECT_INTENT_TTL_MS);
  const scope = {
    userId: input.userId,
    channel: SLACK_CHANNEL,
    flow: SLACK_CONNECT_INTENT_FLOW,
  };
  return retrySlackWrite(() =>
    db.$transaction(async (tx) => {
      await tx.channelLinkAttempt.deleteMany({
        where: {
          ...scope,
          OR: [
            { expiresAt: { lte: now } },
            { consumedAt: { not: null } },
            { agentRemoteIdentityId: input.agentRemoteIdentityId },
          ],
        },
      });
      const pending = await tx.channelLinkAttempt.count({ where: scope });
      if (pending >= SLACK_LINK_PENDING_CAP) {
        return { ok: false, reason: 'too_many_attempts' } as const;
      }
      await tx.channelLinkAttempt.create({
        data: {
          ...scope,
          stateHash: hashLinkSecret(intent),
          agentRemoteIdentityId: input.agentRemoteIdentityId,
          expiresAt,
        },
      });
      return { ok: true, intent, expiresAt } as const;
    }, SLACK_INTENT_TRANSACTION),
  );
}

async function redeemChannelSlackConnectIntent(
  tx: OAuthDb,
  userId: number,
  intent: string,
  now: Date,
): Promise<{ ok: true; agentRemoteIdentityId: number } | { ok: false }> {
  if (!isLinkSecretShape(intent)) return { ok: false };
  const stateHash = hashLinkSecret(intent);
  const consumed = await tx.channelLinkAttempt.updateMany({
    where: {
      stateHash,
      channel: SLACK_CHANNEL,
      flow: SLACK_CONNECT_INTENT_FLOW,
      userId,
      consumedAt: null,
      expiresAt: { gt: now },
    },
    data: { consumedAt: now },
  });
  if (consumed.count !== 1) return { ok: false };
  const row = await tx.channelLinkAttempt.findUnique({
    where: { stateHash },
    select: { agentRemoteIdentityId: true, userId: true },
  });
  if (
    row === null ||
    row.userId !== userId ||
    row.agentRemoteIdentityId === null
  )
    return { ok: false };
  return { ok: true, agentRemoteIdentityId: row.agentRemoteIdentityId };
}

async function loadPrisma(): Promise<typeof import('@/lib/prisma').prisma> {
  const { prisma } = await import('@/lib/prisma');
  return prisma;
}

export const CHANNEL_SLACK_LINK_STORE: SlackLinkStore = {
  createAttempt: async (attempt, now) => {
    const prisma = await loadPrisma();
    return retrySlackWrite(() =>
      prisma.$transaction(
        (tx) => createChannelSlackLinkAttempt(tx, attempt, now),
        LINK_TRANSACTION,
      ),
    );
  },
  findAttempt: async (stateHash) =>
    findChannelSlackLinkAttempt(await loadPrisma(), stateHash),
  consumeAttempt: async (id, now) => {
    const prisma = await loadPrisma();
    return retrySlackWrite(() =>
      prisma.$transaction(async (tx) => {
        const consumed = await tx.channelLinkAttempt.updateMany({
          where: {
            id,
            channel: SLACK_CHANNEL,
            flow: SLACK_OIDC_FLOW,
            consumedAt: null,
            expiresAt: { gt: now },
          },
          data: { consumedAt: now },
        });
        return consumed.count === 1;
      }, LINK_TRANSACTION),
    );
  },
  redeemIntent: async (userId, intent, now) => {
    const prisma = await loadPrisma();
    return retrySlackWrite(() =>
      prisma.$transaction(
        (tx) => redeemChannelSlackConnectIntent(tx, userId, intent, now),
        LINK_TRANSACTION,
      ),
    );
  },
  ...SLACK_LINK_HOST_READS,
  transaction: async (fn) => {
    const prisma = await loadPrisma();
    return retrySlackWrite(() =>
      prisma.$transaction((tx) => fn(channelLinkTx(tx)), LINK_TRANSACTION),
    );
  },
};

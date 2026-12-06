// ---------------------------------------------------------------------------
// Slack's account links, link attempts and connect intents on the channel
// tables (CAN-9008), for when `canopy-web-slack-channel-tables` is on: the
// reads the resolver, Settings and the thread-context route make, and the
// writes of the link flows, each mirrored back onto the `slack_*` tables in
// the same transaction.
//
// A Slack link is a `channel_account_links` row with `channel` `slack`,
// `realm` `<install team>:<app>` and `external_user_id`
// `<user team>:<user>` (`keys.ts`). The link commit applies Slack's own
// rules, which are stricter than the channel table's partial indexes: one
// active link per app, user team and user, across install teams, and one per
// account and install team. So the mirrored `slack_account_links` row never
// meets a conflict the channel row didn't, and the two advisory locks are
// the ones the `slack_*` commit takes, so commits in either mode serialize.
//
// A link's numeric id is the `channel_account_links` id here; a unit of work
// that reads links from this module writes them through it too (`mode.ts`).
// ---------------------------------------------------------------------------

import 'server-only';
import { Prisma } from '../../../../generated/client';
import { CHANNEL_LINK_EVALUATION_SELECT } from '@/lib/messaging-channels/core/link-evaluation';
import { unlinkChannelLinkInTx } from '@/lib/messaging-channels/channel-links';
import type { OAuthDb } from '@/lib/oauth-server/contract';
import type {
  CreateSlackLinkAttemptResult,
  NewSlackLinkAttempt,
  SlackLinkAttemptRecord,
} from '../link/attempts';
import {
  SLACK_INTENT_TRANSACTION,
  type MintSlackConnectIntentResult,
  type SlackConnectIntentDb,
} from '../link/intents';
import {
  createSlackLinkConnection,
  LINK_TRANSACTION,
  lockSlackAccountTeamKey,
  lockSlackUserKey,
  PRISMA_SLACK_LINK_STORE,
  readSlackFirstPartyClient,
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
import { mirrorLinks, mirrorUserLinkAttempts } from './mirror-sql';
import type { SlackTableMode } from './mode';

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Everything a Slack link's evaluation reads, from `channel_account_links`. */
export const CHANNEL_SLACK_LINK_SELECT = {
  ...CHANNEL_LINK_EVALUATION_SELECT,
  realmName: true,
} as const satisfies Prisma.ChannelAccountLinkSelect;

type ChannelSlackLinkRow = Prisma.ChannelAccountLinkGetPayload<{
  select: typeof CHANNEL_SLACK_LINK_SELECT;
}>;

/**
 * A channel link row in the shape Slack's code reads, or null when it isn't
 * a well-formed Slack link (which the resolver then treats as no link).
 */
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

/** The resolver's read: the Slack user's active link, across install teams. */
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

/** Settings' read: the account's active Slack links, newest first. */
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

/** One Slack link by its `channel_account_links` id, ended or not. */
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

/** The caller's active Slack link by its external id, with its connection. */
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

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** Ends a Slack link and revokes its connection, mirroring the end. */
export async function unlinkChannelSlackLinkInTx(
  tx: OAuthDb,
  input: {
    readonly linkId: number;
    readonly reason: 'unlinked' | 'superseded' | 'connection_removed';
    readonly now: Date;
  },
): Promise<boolean> {
  const ended = await unlinkChannelLinkInTx(tx, input);
  await mirrorLinks(tx, 'channel', Prisma.sql`s."id" = ${input.linkId}`);
  return ended;
}

/** Points a Slack link at another computer, mirroring the move. */
export async function moveChannelSlackLinkInTx(
  tx: OAuthDb,
  linkId: number,
  agentRemoteIdentityId: number,
): Promise<boolean> {
  const moved = await tx.channelAccountLink.updateMany({
    where: { id: linkId, channel: SLACK_CHANNEL, unlinkedAt: null },
    data: { agentRemoteIdentityId },
  });
  await mirrorLinks(tx, 'channel', Prisma.sql`s."id" = ${linkId}`);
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
      // Slack's two rules, as `slack_account_links`' partial indexes hold
      // them: the Slack user across install teams, and the account in the
      // install team whatever the app.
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
      await unlinkChannelSlackLinkInTx(tx, {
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
        select: { id: true, externalId: true },
      });
      await mirrorLinks(tx, 'channel', Prisma.sql`s."id" = ${link.id}`);
      return { externalId: link.externalId };
    },
  };
}

// ---------------------------------------------------------------------------
// Attempts and intents
// ---------------------------------------------------------------------------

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
    await mirrorUserLinkAttempts(tx, 'channel', attempt.userId);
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
  await mirrorUserLinkAttempts(tx, 'channel', attempt.userId);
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

/** A desktop Connect Slack intent, on the channel tables. */
export async function mintChannelSlackConnectIntent(
  db: SlackConnectIntentDb,
  input: {
    readonly userId: number;
    readonly agentRemoteIdentityId: number;
    readonly now?: Date;
  },
  ttlMs: number,
): Promise<MintSlackConnectIntentResult> {
  const now = input.now ?? new Date();
  const intent = mintLinkSecret();
  const expiresAt = new Date(now.getTime() + ttlMs);
  const scope = {
    userId: input.userId,
    channel: SLACK_CHANNEL,
    flow: SLACK_CONNECT_INTENT_FLOW,
  };
  return db.$transaction(async (tx) => {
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
      await mirrorUserLinkAttempts(tx, 'channel', input.userId);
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
    await mirrorUserLinkAttempts(tx, 'channel', input.userId);
    return { ok: true, intent, expiresAt } as const;
  }, SLACK_INTENT_TRANSACTION);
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
  await mirrorUserLinkAttempts(tx, 'channel', userId);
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

/** Sign in with Slack's store on the channel tables. */
export const CHANNEL_SLACK_LINK_STORE: SlackLinkStore = {
  createAttempt: async (attempt, now) =>
    (await loadPrisma()).$transaction(
      (tx) => createChannelSlackLinkAttempt(tx, attempt, now),
      LINK_TRANSACTION,
    ),
  findAttempt: async (stateHash) =>
    findChannelSlackLinkAttempt(await loadPrisma(), stateHash),
  consumeAttempt: async (id, now) =>
    (await loadPrisma()).$transaction(async (tx) => {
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
      const attempt = await tx.channelLinkAttempt.findUnique({
        where: { id },
        select: { userId: true },
      });
      if (attempt !== null) {
        await mirrorUserLinkAttempts(tx, 'channel', attempt.userId);
      }
      return consumed.count === 1;
    }, LINK_TRANSACTION),
  redeemIntent: async (userId, intent, now) =>
    (await loadPrisma()).$transaction(
      (tx) => redeemChannelSlackConnectIntent(tx, userId, intent, now),
      LINK_TRANSACTION,
    ),
  findComputer: (userId, lookup) =>
    PRISMA_SLACK_LINK_STORE.findComputer(userId, lookup),
  isInstallEnabled: (teamId, appId) =>
    PRISMA_SLACK_LINK_STORE.isInstallEnabled(teamId, appId),
  ensureFirstPartyClient: () =>
    PRISMA_SLACK_LINK_STORE.ensureFirstPartyClient(),
  transaction: async (fn) =>
    (await loadPrisma()).$transaction(
      (tx) => fn(channelLinkTx(tx)),
      LINK_TRANSACTION,
    ),
};

/** Sign in with Slack's store for one request's table set. */
export function slackLinkStoreFor(mode: SlackTableMode): SlackLinkStore {
  return mode === 'channel'
    ? CHANNEL_SLACK_LINK_STORE
    : PRISMA_SLACK_LINK_STORE;
}

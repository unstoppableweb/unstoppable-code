// ---------------------------------------------------------------------------
// Where Sign in with Slack keeps its state (CAN-7606): Postgres outside
// tests. The link service only sees these two ports, so its golden runs over
// an in-memory store; the Prisma adapter below is outside jest's reach (the
// generated client is mocked).
// ---------------------------------------------------------------------------

import { Prisma } from '../../../../generated/client';
import { createAgentConnection } from '@/lib/oauth-server/connections';
import type {
  ConnectionPolicy,
  OAuthDb,
  PolicyToolCatalog,
} from '@/lib/oauth-server/contract';
import { listHostedPairingLinks } from '@/lib/mcp-server/remotes/direct/hosted-linkage';
import {
  consumeSlackLinkAttempt,
  createSlackLinkAttempt,
  findSlackLinkAttempt,
  type CreateSlackLinkAttemptResult,
  type NewSlackLinkAttempt,
  type SlackLinkAttemptRecord,
} from './attempts';
import {
  SLACK_FIRST_PARTY_CLIENT_ID,
  ensureSlackFirstPartyClient,
} from './first-party-client';
import { redeemSlackConnectIntent } from './intents';
import { unlinkSlackLinkInTx } from './unlink';
import {
  mirrorLinks,
  mirrorUserLinkAttempts,
} from '../channel-tables/mirror-sql';

/** One of the account's computers, as Connect Slack needs it. */
export interface SlackLinkComputer {
  readonly agentRemoteIdentityId: number;
  /** `AgentRemoteIdentity.externalId`, as connection policies store it. */
  readonly remoteId: string;
  /**
   * In the account's hosted pairing links: paired for agents, not pending
   * removal, with a pinned host key.
   */
  readonly paired: boolean;
}

export type SlackLinkComputerLookup =
  | { readonly remoteId: string }
  | { readonly agentRemoteIdentityId: number };

/** The Slack identity and computer one link commit writes. */
export interface SlackLinkCommitInput {
  readonly userId: number;
  readonly userExternalId: string;
  readonly appId: string;
  readonly installTeamId: string;
  readonly userTeamId: string;
  readonly slackUserId: string;
  readonly enterpriseId: string | null;
  readonly teamName: string;
  readonly computer: {
    readonly agentRemoteIdentityId: number;
    readonly remoteId: string;
  };
  readonly connection: {
    readonly brand: string;
    readonly resourceUrl: string;
    readonly issuerUrl: string;
    readonly redirectUri: string;
    readonly policy: ConnectionPolicy;
    readonly catalog: PolicyToolCatalog;
  };
  readonly now: Date;
}

/** The writes inside one link transaction. */
export interface SlackLinkTx {
  /** `pg_advisory_xact_lock` on the app + Slack user key. Always taken first. */
  lockSlackUser(
    appId: string,
    userTeamId: string,
    slackUserId: string,
  ): Promise<void>;
  /** `pg_advisory_xact_lock` on the account + install team key. Always second. */
  lockAccountTeam(userId: number, installTeamId: string): Promise<void>;
  readFirstPartyClient(): Promise<{
    readonly id: number;
    readonly isEnabled: boolean;
  } | null>;
  /** Active links holding either unique key of the new link. */
  findActiveLinks(keys: {
    readonly appId: string;
    readonly userTeamId: string;
    readonly slackUserId: string;
    readonly userId: number;
    readonly installTeamId: string;
  }): Promise<readonly { readonly id: number }[]>;
  /** Ends the link as `superseded` and revokes its connection (any owner). */
  supersede(linkId: number, now: Date): Promise<void>;
  /** The "Slack" connection; `ok: false` when the store refuses it. */
  createConnection(input: {
    readonly oauthClientId: number;
    readonly commit: SlackLinkCommitInput;
  }): Promise<
    | { readonly ok: true; readonly id: number; readonly externalId: string }
    | { readonly ok: false; readonly error: string }
  >;
  createLink(input: {
    readonly agentConnectionId: number;
    readonly commit: SlackLinkCommitInput;
  }): Promise<{ readonly externalId: string }>;
}

export interface SlackLinkStore {
  createAttempt(
    attempt: NewSlackLinkAttempt,
    now: Date,
  ): Promise<CreateSlackLinkAttemptResult>;
  findAttempt(stateHash: string): Promise<SlackLinkAttemptRecord | null>;
  consumeAttempt(id: number, now: Date): Promise<boolean>;
  redeemIntent(
    userId: number,
    intent: string,
    now: Date,
  ): Promise<
    | { readonly ok: true; readonly agentRemoteIdentityId: number }
    | { readonly ok: false }
  >;
  /** The account's computer, or `null` when it isn't the account's. */
  findComputer(
    userId: number,
    lookup: SlackLinkComputerLookup,
  ): Promise<SlackLinkComputer | null>;
  isInstallEnabled(teamId: string, appId: string): Promise<boolean>;
  /** Insert-if-missing of the `canopy:slack` client row, outside the link transaction. */
  ensureFirstPartyClient(): Promise<void>;
  transaction<T>(fn: (tx: SlackLinkTx) => Promise<T>): Promise<T>;
}

/** Distinct two-key advisory lock classes, so the keys never collide. */
const LOCK_CLASS_SLACK_USER = 760_601;
const LOCK_CLASS_ACCOUNT_TEAM = 760_602;
/** Shared by every transaction over the link and connection rows. */
export const LINK_TRANSACTION = { maxWait: 5_000, timeout: 15_000 } as const;

/**
 * The link transaction's two advisory locks, shared by both table sets
 * (CAN-9008), so link commits serialize however the table flag reads.
 */
export async function lockSlackUserKey(
  tx: OAuthDb,
  appId: string,
  userTeamId: string,
  slackUserId: string,
): Promise<void> {
  const key = `${appId}:${userTeamId}:${slackUserId}`;
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS_SLACK_USER}::int4, hashtext(${key}))`,
  );
}

export async function lockSlackAccountTeamKey(
  tx: OAuthDb,
  userId: number,
  installTeamId: string,
): Promise<void> {
  const key = `${userId}:${installTeamId}`;
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS_ACCOUNT_TEAM}::int4, hashtext(${key}))`,
  );
}

/** The `canopy:slack` client row, read inside a link transaction. */
export function readSlackFirstPartyClient(
  tx: OAuthDb,
): Promise<{ readonly id: number; readonly isEnabled: boolean } | null> {
  return tx.oAuthClient.findUnique({
    where: { clientId: SLACK_FIRST_PARTY_CLIENT_ID },
    select: { id: true, isEnabled: true },
  });
}

/** The "Slack" connection a link commit creates, in either table set. */
export async function createSlackLinkConnection(
  tx: OAuthDb,
  oauthClientId: number,
  commit: SlackLinkCommitInput,
): Promise<
  | { readonly ok: true; readonly id: number; readonly externalId: string }
  | { readonly ok: false; readonly error: string }
> {
  const created = await createAgentConnection(tx, {
    userId: commit.userId,
    oauthClientId,
    brand: commit.connection.brand,
    server: 'tasks',
    resourceUrl: commit.connection.resourceUrl,
    issuerUrl: commit.connection.issuerUrl,
    clientName: 'Slack',
    label: null,
    verified: true,
    redirectUri: commit.connection.redirectUri,
    metadataDocumentHost: null,
    policy: commit.connection.policy,
    catalog: commit.connection.catalog,
    audit: {
      userExternalId: commit.userExternalId,
      clientId: SLACK_FIRST_PARTY_CLIENT_ID,
    },
    now: commit.now,
  });
  return created.ok
    ? { ok: true, id: created.value.id, externalId: created.value.externalId }
    : { ok: false, error: created.error };
}

function prismaLinkTx(tx: OAuthDb): SlackLinkTx {
  return {
    lockSlackUser: (appId, userTeamId, slackUserId) =>
      lockSlackUserKey(tx, appId, userTeamId, slackUserId),
    lockAccountTeam: (userId, installTeamId) =>
      lockSlackAccountTeamKey(tx, userId, installTeamId),
    readFirstPartyClient: () => readSlackFirstPartyClient(tx),
    findActiveLinks: (keys) =>
      tx.slackAccountLink.findMany({
        where: {
          unlinkedAt: null,
          OR: [
            {
              slackAppId: keys.appId,
              slackUserTeamId: keys.userTeamId,
              slackUserId: keys.slackUserId,
            },
            { userId: keys.userId, slackInstallTeamId: keys.installTeamId },
          ],
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      }),
    supersede: async (linkId, now) => {
      await unlinkSlackLinkInTx(tx, { linkId, reason: 'superseded', now });
    },
    createConnection: ({ oauthClientId, commit }) =>
      createSlackLinkConnection(tx, oauthClientId, commit),
    createLink: async ({ agentConnectionId, commit }) => {
      const link = await tx.slackAccountLink.create({
        data: {
          userId: commit.userId,
          slackInstallTeamId: commit.installTeamId,
          slackUserTeamId: commit.userTeamId,
          slackUserId: commit.slackUserId,
          slackEnterpriseId: commit.enterpriseId,
          slackAppId: commit.appId,
          slackTeamName: commit.teamName,
          agentRemoteIdentityId: commit.computer.agentRemoteIdentityId,
          agentConnectionId,
          linkedAt: commit.now,
        },
        select: { externalId: true },
      });
      // The link's copy on the channel tables (CAN-9008).
      await mirrorLinks(
        tx,
        'slack',
        Prisma.sql`s."external_id" = ${link.externalId}::uuid`,
      );
      return link;
    },
  };
}

async function loadPrisma(): Promise<typeof import('@/lib/prisma').prisma> {
  const { prisma } = await import('@/lib/prisma');
  return prisma;
}

export const PRISMA_SLACK_LINK_STORE: SlackLinkStore = {
  createAttempt: async (attempt, now) =>
    createSlackLinkAttempt(await loadPrisma(), attempt, now),
  findAttempt: async (stateHash) =>
    findSlackLinkAttempt(await loadPrisma(), stateHash),
  consumeAttempt: async (id, now) => {
    const prisma = await loadPrisma();
    return prisma.$transaction(async (tx) => {
      const consumed = await consumeSlackLinkAttempt(tx, id, now);
      const attempt = await tx.slackLinkAttempt.findUnique({
        where: { id },
        select: { userId: true },
      });
      if (attempt !== null) {
        await mirrorUserLinkAttempts(tx, 'slack', attempt.userId);
      }
      return consumed;
    }, LINK_TRANSACTION);
  },
  redeemIntent: async (userId, intent, now) => {
    const prisma = await loadPrisma();
    const redeemed = await prisma.$transaction(async (tx) => {
      const result = await redeemSlackConnectIntent(tx, {
        userId,
        intent,
        now,
      });
      await mirrorUserLinkAttempts(tx, 'slack', userId);
      return result;
    }, LINK_TRANSACTION);
    return redeemed.ok
      ? { ok: true, agentRemoteIdentityId: redeemed.agentRemoteIdentityId }
      : { ok: false };
  },
  findComputer: async (userId, lookup) => {
    const prisma = await loadPrisma();
    const row = await prisma.agentRemoteIdentity.findFirst({
      where:
        'remoteId' in lookup
          ? { userId, externalId: lookup.remoteId }
          : { userId, id: lookup.agentRemoteIdentityId },
      select: { id: true, externalId: true },
    });
    if (!row) return null;
    const links = await listHostedPairingLinks(userId);
    const paired = links.some(
      (link) =>
        link.remoteId === row.externalId &&
        !link.removalPending &&
        link.hostPublicKey !== null,
    );
    return { agentRemoteIdentityId: row.id, remoteId: row.externalId, paired };
  },
  isInstallEnabled: async (teamId, appId) => {
    const prisma = await loadPrisma();
    const row = await prisma.slackBotInstall.findUnique({
      where: { teamId_appId: { teamId, appId } },
      select: { disabledAt: true },
    });
    return row !== null && row.disabledAt === null;
  },
  ensureFirstPartyClient: async () =>
    ensureSlackFirstPartyClient(await loadPrisma()),
  transaction: async (fn) => {
    const prisma = await loadPrisma();
    return prisma.$transaction((tx) => fn(prismaLinkTx(tx)), LINK_TRANSACTION);
  },
};

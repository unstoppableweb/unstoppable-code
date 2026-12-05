// ---------------------------------------------------------------------------
// Where Discord linking keeps its state (CAN-9007): the channel-neutral
// `channel_link_attempts` and `channel_account_links`, and the first-party
// "Discord" agent connection. The link service only sees this port, so its
// golden runs over an in-memory store.
// ---------------------------------------------------------------------------

import 'server-only';
import { Prisma } from '../../../../generated/client';
import { listHostedPairingLinks } from '@/lib/mcp-server/remotes/direct/hosted-linkage';
import type {
  ChannelLinkAttempt,
  NewChannelLinkAttempt,
} from '@/lib/messaging-channels/core/ports';
import { PRISMA_CHANNEL_LINK_ATTEMPT_STORE } from '@/lib/messaging-channels/stores/prisma-channel-stores';
import {
  createAgentConnection,
  revokeConnectionInTx,
} from '@/lib/oauth-server/connections';
import type {
  ConnectionPolicy,
  OAuthDb,
  PolicyToolCatalog,
} from '@/lib/oauth-server/contract';
import {
  DISCORD_FIRST_PARTY_CLIENT_ID,
  DISCORD_FIRST_PARTY_CLIENT_NAME,
  ensureDiscordFirstPartyClient,
} from '../first-party-client';

/** One of the account's computers, as linking needs it. */
export interface DiscordLinkComputer {
  readonly agentRemoteIdentityId: number;
  /** `AgentRemoteIdentity.externalId`, as connection policies store it. */
  readonly remoteId: string;
  /** Paired for agents, not pending removal, with a pinned host key. */
  readonly paired: boolean;
}

export type DiscordLinkComputerLookup =
  | { readonly remoteId: string }
  | { readonly agentRemoteIdentityId: number };

/** What one link commit writes. */
export interface DiscordLinkCommit {
  readonly userId: number;
  readonly userExternalId: string;
  readonly applicationId: string;
  readonly discordUserId: string;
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

export type DiscordLinkCommitResult =
  | { readonly ok: true; readonly superseded: number }
  | { readonly ok: false; readonly reason: 'client_disabled' | 'refused' };

export interface DiscordLinkStore {
  countPendingAttempts(userId: number, now: Date): Promise<number>;
  createAttempt(attempt: NewChannelLinkAttempt, now: Date): Promise<void>;
  /** Consumes the attempt once; null when unknown, spent or expired. */
  consumeAttempt(
    stateHash: string,
    now: Date,
  ): Promise<ChannelLinkAttempt | null>;
  findComputer(
    userId: number,
    lookup: DiscordLinkComputerLookup,
  ): Promise<DiscordLinkComputer | null>;
  ensureFirstPartyClient(): Promise<void>;
  /**
   * In one transaction: ends every active link on the Discord user or on the
   * account (revoking their connections), then creates the connection and
   * the link. Anything else rolls back.
   */
  commitLink(commit: DiscordLinkCommit): Promise<DiscordLinkCommitResult>;
}

/** Two-key advisory lock classes, apart from Slack's. */
const LOCK_CLASS_DISCORD_USER = 900_701;
const LOCK_CLASS_ACCOUNT = 900_702;
export const DISCORD_LINK_TRANSACTION = {
  maxWait: 5_000,
  timeout: 15_000,
} as const;

export type DiscordLinkUnlinkReason =
  | 'unlinked'
  | 'superseded'
  | 'connection_removed';

/**
 * Ends one active Discord link and revokes its connection, in the caller's
 * transaction, connection row first (the order External agents' Remove
 * takes). Answers whether an active link ended.
 */
export async function unlinkDiscordLinkInTx(
  tx: OAuthDb,
  input: {
    readonly linkId: number;
    readonly reason: DiscordLinkUnlinkReason;
    readonly now: Date;
  },
): Promise<boolean> {
  const link = await tx.channelAccountLink.findUnique({
    where: { id: input.linkId },
    select: {
      channel: true,
      unlinkedAt: true,
      agentConnection: { select: { externalId: true, userId: true } },
    },
  });
  if (!link || link.channel !== 'discord' || link.unlinkedAt !== null)
    return false;
  const revoked = await revokeConnectionInTx(tx, {
    connectionExternalId: link.agentConnection.externalId,
    ownerUserId: link.agentConnection.userId,
    now: input.now,
  });
  if (!revoked.ok)
    throw new Error(`Discord link connection revoke failed: ${revoked.error}`);
  const ended = await tx.channelAccountLink.updateMany({
    where: { id: input.linkId, unlinkedAt: null },
    data: { unlinkedAt: input.now, unlinkReason: input.reason },
  });
  return ended.count === 1;
}

class CommitRefusal extends Error {
  constructor(readonly code: string) {
    super('Discord link connection was refused');
    this.name = 'DiscordLinkCommitRefusal';
  }
}

async function loadPrisma(): Promise<typeof import('@/lib/prisma').prisma> {
  const { prisma } = await import('@/lib/prisma');
  return prisma;
}

export const PRISMA_DISCORD_LINK_STORE: DiscordLinkStore = {
  countPendingAttempts: async (userId, now) => {
    const prisma = await loadPrisma();
    return prisma.channelLinkAttempt.count({
      where: {
        userId,
        channel: 'discord',
        consumedAt: null,
        expiresAt: { gt: now },
      },
    });
  },
  createAttempt: (attempt, now) =>
    PRISMA_CHANNEL_LINK_ATTEMPT_STORE.create(attempt, now),
  consumeAttempt: (stateHash, now) =>
    PRISMA_CHANNEL_LINK_ATTEMPT_STORE.consume('discord', stateHash, now),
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
  ensureFirstPartyClient: async () =>
    ensureDiscordFirstPartyClient(await loadPrisma()),
  commitLink: async (commit) => {
    const prisma = await loadPrisma();
    try {
      return await prisma.$transaction(async (tx) => {
        const userKey = `${commit.applicationId}:${commit.discordUserId}`;
        const accountKey = `${commit.userId}:${commit.applicationId}`;
        await tx.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS_DISCORD_USER}::int4, hashtext(${userKey}))`,
        );
        await tx.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS_ACCOUNT}::int4, hashtext(${accountKey}))`,
        );
        const client = await tx.oAuthClient.findUnique({
          where: { clientId: DISCORD_FIRST_PARTY_CLIENT_ID },
          select: { id: true, isEnabled: true },
        });
        if (!client || !client.isEnabled)
          return { ok: false, reason: 'client_disabled' } as const;
        const active = await tx.channelAccountLink.findMany({
          where: {
            channel: 'discord',
            realm: commit.applicationId,
            unlinkedAt: null,
            OR: [
              { externalUserId: commit.discordUserId },
              { userId: commit.userId },
            ],
          },
          select: { id: true },
          orderBy: { id: 'asc' },
        });
        for (const link of active) {
          await unlinkDiscordLinkInTx(tx, {
            linkId: link.id,
            reason: 'superseded',
            now: commit.now,
          });
        }
        const created = await createAgentConnection(tx, {
          userId: commit.userId,
          oauthClientId: client.id,
          brand: commit.connection.brand,
          server: 'tasks',
          resourceUrl: commit.connection.resourceUrl,
          issuerUrl: commit.connection.issuerUrl,
          clientName: DISCORD_FIRST_PARTY_CLIENT_NAME,
          label: null,
          verified: true,
          redirectUri: commit.connection.redirectUri,
          metadataDocumentHost: null,
          policy: commit.connection.policy,
          catalog: commit.connection.catalog,
          audit: {
            userExternalId: commit.userExternalId,
            clientId: DISCORD_FIRST_PARTY_CLIENT_ID,
          },
          now: commit.now,
        });
        // Throwing rolls back the supersede as well.
        if (!created.ok) throw new CommitRefusal(created.error);
        await tx.channelAccountLink.create({
          data: {
            userId: commit.userId,
            channel: 'discord',
            realm: commit.applicationId,
            externalUserId: commit.discordUserId,
            agentRemoteIdentityId: commit.computer.agentRemoteIdentityId,
            agentConnectionId: created.value.id,
            linkedAt: commit.now,
          },
        });
        return { ok: true, superseded: active.length } as const;
      }, DISCORD_LINK_TRANSACTION);
    } catch (error) {
      if (error instanceof CommitRefusal)
        return { ok: false, reason: 'refused' };
      throw error;
    }
  },
};

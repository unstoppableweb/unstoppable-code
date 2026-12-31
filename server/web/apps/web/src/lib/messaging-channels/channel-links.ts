import 'server-only';
import { Prisma } from '../../../generated/client';
import { listHostedPairingLinks } from '@/lib/mcp-server/remotes/direct/hosted-linkage';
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
  CHANNEL_LINK_FIRST_PARTY_CLIENTS,
  type ChannelLinkFirstPartyChannel,
} from './first-party-clients';

export const CHANNEL_LINK_TRANSACTION = {
  maxWait: 5_000,
  timeout: 15_000,
} as const;

const LOCK_CLASS_IDENTITY = 900_501;
const LOCK_CLASS_ACCOUNT = 900_502;

export type ChannelLinkUnlinkReason =
  | 'unlinked'
  | 'superseded'
  | 'connection_removed';

export async function unlinkChannelLinkInTx(
  tx: OAuthDb,
  input: {
    readonly linkId: number;
    readonly reason: ChannelLinkUnlinkReason;
    readonly now: Date;
    readonly revokeConnection?: boolean;
  },
): Promise<boolean> {
  const link = await tx.channelAccountLink.findUnique({
    where: { id: input.linkId },
    select: {
      unlinkedAt: true,
      agentConnection: { select: { externalId: true, userId: true } },
    },
  });
  if (link === null || link.unlinkedAt !== null) return false;
  if (input.revokeConnection !== false) {
    const revoked = await revokeConnectionInTx(tx, {
      connectionExternalId: link.agentConnection.externalId,
      ownerUserId: link.agentConnection.userId,
      now: input.now,
    });
    if (!revoked.ok)
      throw new Error(
        `Channel link connection revoke failed: ${revoked.error}`,
      );
  }
  const ended = await tx.channelAccountLink.updateMany({
    where: { id: input.linkId, unlinkedAt: null },
    data: { unlinkedAt: input.now, unlinkReason: input.reason },
  });
  return ended.count === 1;
}

export async function unlinkChannelLinkForConnectionInTx(
  tx: OAuthDb,
  input: {
    readonly agentConnectionId: number;
    readonly reason: ChannelLinkUnlinkReason;
    readonly now: Date;
    readonly revokeConnection?: boolean;
  },
): Promise<boolean> {
  const link = await tx.channelAccountLink.findUnique({
    where: { agentConnectionId: input.agentConnectionId },
    select: { id: true },
  });
  if (link === null) return false;
  return unlinkChannelLinkInTx(tx, { ...input, linkId: link.id });
}

export interface ChannelLinkComputer {
  readonly agentRemoteIdentityId: number;
  readonly remoteId: string;
  readonly paired: boolean;
}

export async function findChannelLinkComputer(
  userId: number,
  lookup:
    | { readonly remoteId: string }
    | { readonly agentRemoteIdentityId: number },
): Promise<ChannelLinkComputer | null> {
  const { prisma } = await import('@/lib/prisma');
  const row = await prisma.agentRemoteIdentity.findFirst({
    where:
      'remoteId' in lookup
        ? { userId, externalId: lookup.remoteId }
        : { userId, id: lookup.agentRemoteIdentityId },
    select: { id: true, externalId: true },
  });
  if (row === null) return null;
  const links = await listHostedPairingLinks(userId);
  const paired = links.some(
    (link) =>
      link.remoteId === row.externalId &&
      !link.removalPending &&
      link.hostPublicKey !== null,
  );
  return { agentRemoteIdentityId: row.id, remoteId: row.externalId, paired };
}

export interface ChannelLinkCommit {
  readonly channel: ChannelLinkFirstPartyChannel;
  readonly realm: string;
  readonly realmName: string | null;
  readonly externalUserId: string;
  readonly userId: number;
  readonly userExternalId: string;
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

export type ChannelLinkCommitResult =
  | {
      readonly ok: true;
      readonly linkExternalId: string;
      readonly superseded: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'client_disabled' | 'linked_elsewhere';
    };

export class ChannelLinkCommitRefusal extends Error {
  readonly code: string;

  constructor(code: string) {
    super('Channel link connection was refused');
    this.name = 'ChannelLinkCommitRefusal';
    this.code = code;
  }
}

export async function commitChannelLinkInTx(
  tx: OAuthDb,
  commit: ChannelLinkCommit,
): Promise<ChannelLinkCommitResult> {
  const identityKey = `${commit.channel}:${commit.realm}:${commit.externalUserId}`;
  const accountKey = `${commit.userId}:${commit.channel}:${commit.realm}`;
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS_IDENTITY}::int4, hashtext(${identityKey}))`,
  );
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS_ACCOUNT}::int4, hashtext(${accountKey}))`,
  );
  const { clientId, name } = CHANNEL_LINK_FIRST_PARTY_CLIENTS[commit.channel];
  const client = await tx.oAuthClient.findUnique({
    where: { clientId },
    select: { id: true, isEnabled: true },
  });
  if (client === null || !client.isEnabled)
    return { ok: false, reason: 'client_disabled' };
  const active = await tx.channelAccountLink.findMany({
    where: {
      channel: commit.channel,
      realm: commit.realm,
      unlinkedAt: null,
      OR: [
        { externalUserId: commit.externalUserId },
        { userId: commit.userId },
      ],
    },
    select: { id: true, userId: true },
    orderBy: { id: 'asc' },
  });
  if (active.some((link) => link.userId !== commit.userId))
    return { ok: false, reason: 'linked_elsewhere' };
  for (const link of active)
    await unlinkChannelLinkInTx(tx, {
      linkId: link.id,
      reason: 'superseded',
      now: commit.now,
    });
  const created = await createAgentConnection(tx, {
    userId: commit.userId,
    oauthClientId: client.id,
    brand: commit.connection.brand,
    server: 'tasks',
    resourceUrl: commit.connection.resourceUrl,
    issuerUrl: commit.connection.issuerUrl,
    clientName: name,
    label: null,
    verified: true,
    redirectUri: commit.connection.redirectUri,
    metadataDocumentHost: null,
    policy: commit.connection.policy,
    catalog: commit.connection.catalog,
    audit: { userExternalId: commit.userExternalId, clientId },
    now: commit.now,
  });
  if (!created.ok) throw new ChannelLinkCommitRefusal(created.error);
  const link = await tx.channelAccountLink.create({
    data: {
      userId: commit.userId,
      channel: commit.channel,
      realm: commit.realm,
      externalUserId: commit.externalUserId,
      realmName: commit.realmName,
      agentRemoteIdentityId: commit.computer.agentRemoteIdentityId,
      agentConnectionId: created.value.id,
      linkedAt: commit.now,
    },
    select: { externalId: true },
  });
  return {
    ok: true,
    linkExternalId: link.externalId,
    superseded: active.length,
  };
}

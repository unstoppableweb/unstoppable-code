// ---------------------------------------------------------------------------
// Links on the channel-neutral table (`channel_account_links`, CAN-9003),
// written by a channel's own link flow (CAN-9005 Telegram first).
//
// A link joins one app identity to one account and one computer through a
// first-party agent connection, and the two always change together, inside
// the caller's transaction:
// - commit: lock the identity key, then the account's key for the channel
//   and realm; refuse a disabled client; refuse an identity another account
//   holds (it must be disconnected there first, so a link someone else made
//   can never move it silently); supersede the account's own active link
//   and the identity's (revoking its connection); create the connection,
//   then the link. One identity reaches one computer, and an account holds
//   one link per channel and realm (CAN-9002 decision);
// - unlink: revoke the connection, then end the link, in the lock order
//   External agents' Remove takes (connection row, then link row).
// Slack's links are rows here too; its stricter link commit lives in
// `lib/slack/channel-tables/links.ts`.
// ---------------------------------------------------------------------------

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

/** Shared by every transaction over the link and connection rows. */
export const CHANNEL_LINK_TRANSACTION = {
  maxWait: 5_000,
  timeout: 15_000,
} as const;

/** Distinct two-key advisory lock classes (Slack's are 760_601 and 760_602). */
const LOCK_CLASS_IDENTITY = 900_501;
const LOCK_CLASS_ACCOUNT = 900_502;

export type ChannelLinkUnlinkReason =
  | 'unlinked'
  | 'superseded'
  | 'connection_removed';

/**
 * Ends an active link and revokes its connection. With `revokeConnection:
 * false` (the caller is already revoking it, as External agents' Remove
 * does) only the link changes. Returns whether an active link was ended.
 */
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

/** Ends the active link that owns `agentConnectionId`, if there is one. */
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

/** One of the account's computers, as a link needs it. */
export interface ChannelLinkComputer {
  readonly agentRemoteIdentityId: number;
  /** `AgentRemoteIdentity.externalId`, as connection policies store it. */
  readonly remoteId: string;
  /** Paired for agents, not pending removal, with a pinned host key. */
  readonly paired: boolean;
}

/** The account's computer, or null when it isn't the account's. */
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
  /** The display name of the realm when linked (a bot's username). */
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
    /** Informational: where the link was made (a `t.me` address). */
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

/** A store refusal inside the commit; rolls the transaction back. */
export class ChannelLinkCommitRefusal extends Error {
  readonly code: string;

  constructor(code: string) {
    super('Channel link connection was refused');
    this.name = 'ChannelLinkCommitRefusal';
    this.code = code;
  }
}

/**
 * Writes one link and its connection inside the caller's transaction. Throws
 * on a store refusal, which rolls back the supersede as well.
 */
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
  // Under the identity lock: another account's link is never superseded.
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

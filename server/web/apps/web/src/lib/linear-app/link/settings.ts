// ---------------------------------------------------------------------------
// A member's Linear account link (CAN-10227): where it is stored, and the
// `account.linear.link.read` / `.remove` settings operations.
//
// Links live on the channel-neutral `channel_account_links` with
// `channel = 'linear'`, realm = the Linear organization id and external user
// id = the Linear user id, committed by `commitChannelLinkInTx`. The read
// reports each active link with the status `evaluateChannelLink` gives it,
// the evaluation delivery will run (CAN-10220 R6), so the Triggers tab and
// delivery can't disagree. Only the caller's own active link ever changes; a
// path names it and a body can't.
// ---------------------------------------------------------------------------

import 'server-only';
import type {
  AccountLinearLinks,
  LinearAccountLink,
  LinearLinkComputer,
  LinearLinkAttentionReason,
  LinearLinkUnavailableReason,
} from '@canopy/protocol/settings/account-linear-link';
import { LINEAR_LINK_ATTENTION_REASONS } from '@canopy/protocol/settings/account-linear-link';
import { checkHostedRemoteControlAdmission } from '@/lib/device-relay/hosted-token';
import { listHostedComputers } from '@/lib/external-agents/computers';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import { getHostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';
import {
  CHANNEL_LINK_TRANSACTION,
  commitChannelLinkInTx,
  findChannelLinkComputer,
  unlinkChannelLinkInTx,
} from '@/lib/messaging-channels/channel-links';
import { CHANNEL_UNNAMED_COMPUTER } from '@/lib/messaging-channels/core/contract';
import {
  CHANNEL_LINK_EVALUATION_SELECT,
  evaluateChannelLink,
  signedInChannelGate,
} from '@/lib/messaging-channels/core/link-evaluation';
import {
  CHANNEL_LINK_FIRST_PARTY_CLIENTS,
  ensureChannelLinkFirstPartyClient,
} from '@/lib/messaging-channels/first-party-clients';
import { PRISMA_CHANNEL_LINK_ATTEMPT_STORE } from '@/lib/messaging-channels/stores/prisma-channel-stores';
import { readLinearAppConfig } from '../config';
import {
  hasEnabledLinearInstall,
  PRISMA_LINEAR_APP_INSTALL_STORE,
} from '../installs';
import type { LinearLinkStore } from './link-service';

const CLIENT_ID = CHANNEL_LINK_FIRST_PARTY_CLIENTS.linear.clientId;

async function loadPrisma(): Promise<typeof import('@/lib/prisma').prisma> {
  const { prisma } = await import('@/lib/prisma');
  return prisma;
}

export const PRISMA_LINEAR_LINK_STORE: LinearLinkStore = {
  countPendingAttempts: async (userId, now) =>
    (await loadPrisma()).channelLinkAttempt.count({
      where: {
        userId,
        channel: 'linear',
        consumedAt: null,
        expiresAt: { gt: now },
      },
    }),
  createAttempt: (attempt, now) =>
    PRISMA_CHANNEL_LINK_ATTEMPT_STORE.create(attempt, now),
  consumeAttempt: (stateHash, now) =>
    PRISMA_CHANNEL_LINK_ATTEMPT_STORE.consume('linear', stateHash, now),
  findComputer: findChannelLinkComputer,
  commitLink: async (commit) => {
    const prisma = await loadPrisma();
    // Outside the transaction: an insert that ignores a conflict.
    await ensureChannelLinkFirstPartyClient(prisma, 'linear');
    return prisma.$transaction(
      (tx) => commitChannelLinkInTx(tx, commit),
      CHANNEL_LINK_TRANSACTION,
    );
  },
};

const ATTENTION: ReadonlySet<string> = new Set(LINEAR_LINK_ATTENTION_REASONS);

function isAttentionReason(value: string): value is LinearLinkAttentionReason {
  return ATTENTION.has(value);
}

async function unavailableReasonFor(
  userId: number,
): Promise<LinearLinkUnavailableReason | null> {
  const prisma = await loadPrisma();
  const client = await prisma.oAuthClient.findUnique({
    where: { clientId: CLIENT_ID },
    select: { isEnabled: true },
  });
  if (client !== null && !client.isEnabled) return 'client_disabled';
  const admissionUser = await loadHostedAdmissionUser(userId);
  if (admissionUser === null) return 'personal_account_required';
  return checkHostedRemoteControlAdmission(admissionUser);
}

/** The person's computers paired for agents, which Connect may use. */
async function pairedComputers(
  userId: number,
): Promise<readonly LinearLinkComputer[]> {
  const admissionUser = await loadHostedAdmissionUser(userId);
  if (admissionUser === null) return [];
  const list = await listHostedComputers(
    admissionUser,
    getHostedRemoteRuntime(),
  );
  return list.computers.flatMap((computer) =>
    computer.agents === 'connected' && computer.remoteId !== null
      ? [
          {
            remoteId: computer.remoteId,
            name: computer.name,
            online: computer.online,
            deviceId: computer.deviceId,
          },
        ]
      : [],
  );
}

/** Whether the workspace has the Unstoppable app installed and enabled. */
async function appInstalledIn(organizationId: string): Promise<boolean> {
  const config = readLinearAppConfig();
  return (
    config !== null &&
    hasEnabledLinearInstall(
      PRISMA_LINEAR_APP_INSTALL_STORE,
      organizationId,
      config.clientId,
    )
  );
}

/**
 * The Linear organizations the person has an active link to with the app
 * installed and enabled: where Bot trigger labels are read and created
 * (CAN-10221).
 */
export async function linkedLinearWorkspaces(
  userId: number,
): Promise<readonly string[]> {
  const prisma = await loadPrisma();
  const rows = await prisma.channelAccountLink.findMany({
    where: { userId, channel: 'linear', unlinkedAt: null },
    select: { realm: true },
  });
  const realms = [...new Set(rows.map((row) => row.realm))];
  const installed = await Promise.all(realms.map(appInstalledIn));
  return realms.filter((_, index) => installed[index] === true);
}

/**
 * `account.linear.link.read`. Where linking isn't offered the person's links
 * are still listed, so they can always be disconnected. Computers are listed
 * only where it is offered.
 */
export async function readAccountLinearLinks(
  userId: number,
  offered: boolean,
): Promise<AccountLinearLinks> {
  const prisma = await loadPrisma();
  const [unavailableReason, computers, pendingAttempts, rows] =
    await Promise.all([
      offered
        ? unavailableReasonFor(userId)
        : Promise.resolve('not_offered' as const),
      // Left out when they can't be read, so a tab never reads "not paired"
      // from a failed read.
      offered ? pairedComputers(userId).catch(() => null) : Promise.resolve([]),
      // Whether a Connect is still open in the browser (CAN-10457); left out
      // when it can't be read, so a waiting tab never reads "over" from a
      // failed count.
      PRISMA_LINEAR_LINK_STORE.countPendingAttempts(userId, new Date()).catch(
        () => null,
      ),
      prisma.channelAccountLink.findMany({
        where: { userId, channel: 'linear', unlinkedAt: null },
        select: {
          ...CHANNEL_LINK_EVALUATION_SELECT,
          realmName: true,
        },
        orderBy: { linkedAt: 'desc' },
      }),
    ]);
  // One install read per workspace; one that fails leaves `appInstalled`
  // out, which reads as installed, so the read still answers.
  const realms = [...new Set(rows.map((row) => row.realm))];
  const installed = new Map(
    await Promise.all(
      realms.map(
        async (realm): Promise<[string, boolean | null]> => [
          realm,
          await appInstalledIn(realm).catch(() => null),
        ],
      ),
    ),
  );
  const viewed = await Promise.all(
    rows.map(async (row): Promise<LinearAccountLink | null> => {
      const evaluation = await evaluateChannelLink(row, {
        firstPartyClientId: CLIENT_ID,
        // The Bot triggers gate is the route's; the link itself answers for
        // its account, connection and computer.
        deps: { isGateOnFor: signedInChannelGate },
      });
      let attentionReason: LinearLinkAttentionReason | null = null;
      if (!evaluation.ok) {
        // A revoked or expired connection is a link that ended.
        if (
          evaluation.reason === 'connection_revoked' ||
          evaluation.reason === 'connection_expired'
        )
          return null;
        attentionReason = isAttentionReason(evaluation.reason)
          ? evaluation.reason
          : 'connection_invalid';
      }
      return {
        linkId: row.externalId,
        workspaceName: row.realmName ?? '',
        computer: {
          remoteId: row.agentRemoteIdentity.externalId,
          name:
            row.agentRemoteIdentity.hostedDeviceName ??
            CHANNEL_UNNAMED_COMPUTER,
        },
        status: attentionReason === null ? 'active' : 'needs_attention',
        attentionReason,
        linkedAt: row.linkedAt.toISOString(),
        ...(typeof installed.get(row.realm) === 'boolean'
          ? { appInstalled: installed.get(row.realm) === true }
          : {}),
      };
    }),
  );
  return {
    available: unavailableReason === null,
    unavailableReason,
    links: viewed.filter((link) => link !== null),
    ...(computers === null ? {} : { computers: [...computers] }),
    ...(pendingAttempts === null
      ? {}
      : { connectPending: pendingAttempts > 0 }),
  };
}

/**
 * `account.linear.link.remove`: unlink and revoke the connection together.
 * False when the caller holds no such active link.
 */
export async function removeAccountLinearLink(
  userId: number,
  linkExternalId: string,
): Promise<boolean> {
  const prisma = await loadPrisma();
  const link = await prisma.channelAccountLink.findFirst({
    where: {
      externalId: linkExternalId,
      userId,
      channel: 'linear',
      unlinkedAt: null,
    },
    select: { id: true, agentConnection: { select: { userId: true } } },
  });
  if (link === null || link.agentConnection.userId !== userId) return false;
  const now = new Date();
  return prisma.$transaction(
    (tx) =>
      unlinkChannelLinkInTx(tx, { linkId: link.id, reason: 'unlinked', now }),
    CHANNEL_LINK_TRANSACTION,
  );
}

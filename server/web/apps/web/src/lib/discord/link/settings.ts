// ---------------------------------------------------------------------------
// Settings → Connections → Discord (CAN-9007): `account.discord.link.read`,
// `.remove`, `.pause` and `.move`.
//
// The read reports the person's active link with the status the channel
// core's `evaluateChannelLink` gives it, the same evaluation the message
// resolver runs, so the panel can't show a link as working that the
// resolver would refuse. Only the caller's own active link ever changes; a
// path names it and a body can't.
// ---------------------------------------------------------------------------

import 'server-only';
import type {
  AccountDiscordLinkMoveResult,
  AccountDiscordLinks,
  DiscordAccountLink,
  DiscordLinkAttentionReason,
  DiscordLinkComputer,
  DiscordLinkUnavailableReason,
} from '@canopy/protocol/settings/account-discord-link';
import { AgentConnectionStatus } from '../../../../generated/client';
import { checkHostedRemoteControlAdmission } from '@/lib/device-relay/hosted-token';
import { listHostedComputers } from '@/lib/external-agents/computers';
import { isDiscordRequestsEnabledFor } from '@/lib/feature-flags/discord-requests';
import { loggerFor } from '@/lib/logger';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import { getHostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import { discordInstallUrl } from '@/lib/messaging-channels/adapters/discord/adapter';
import { discordRest } from '@/lib/messaging-channels/adapters/discord/rest';
import { CHANNEL_UNNAMED_COMPUTER } from '@/lib/messaging-channels/core/contract';
import {
  CHANNEL_LINK_EVALUATION_SELECT,
  evaluateChannelLink,
  type ChannelLinkForEvaluation,
} from '@/lib/messaging-channels/core/link-evaluation';
import { lockAndLoadAgentConnection } from '@/lib/oauth-server/connection-lock';
import {
  OrganizationInclusionRefusal,
  pauseConnection,
  replaceConnectionPolicy,
  resumeConnection,
} from '@/lib/oauth-server/connections';
import { prisma } from '@/lib/prisma';
import { buildSlackConnectionPolicy } from '@/lib/slack/link/connection-policy';
import { readDiscordConfig, type DiscordConfig } from '../config';
import { DISCORD_FIRST_PARTY_CLIENT_ID } from '../first-party-client';
import {
  DISCORD_LINK_TRANSACTION,
  PRISMA_DISCORD_LINK_STORE,
  unlinkDiscordLinkInTx,
} from './link-store';

const log = loggerFor('discord/link-settings');

const USERNAME_TIMEOUT_MS = 2_000;
const USERNAME_CACHE_MS = 10 * 60_000;
const USERNAME_CACHE_MAX = 1_000;
const usernames = new Map<string, { name: string; at: number }>();

function rememberUsername(discordUserId: string, name: string): void {
  usernames.delete(discordUserId);
  if (usernames.size >= USERNAME_CACHE_MAX) {
    const oldest = usernames.keys().next();
    if (oldest.done !== true) usernames.delete(oldest.value);
  }
  usernames.set(discordUserId, { name, at: Date.now() });
}

async function unavailableReasonFor(
  userId: number,
  config: DiscordConfig | null,
): Promise<DiscordLinkUnavailableReason | null> {
  if (config === null) return 'not_configured';
  const client = await prisma.oAuthClient.findUnique({
    where: { clientId: DISCORD_FIRST_PARTY_CLIENT_ID },
    select: { isEnabled: true },
  });
  if (client !== null && !client.isEnabled) return 'client_disabled';
  const admissionUser = await loadHostedAdmissionUser(userId);
  if (admissionUser === null) return 'personal_account_required';
  return checkHostedRemoteControlAdmission(admissionUser);
}

async function pairedComputers(
  userId: number,
): Promise<readonly DiscordLinkComputer[]> {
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

/**
 * The Discord account's name, as the bot can read it now; '' when it
 * can't. Read live rather than stored: a person renames themselves.
 */
async function discordUsername(
  config: DiscordConfig,
  discordUserId: string,
): Promise<string> {
  const cached = usernames.get(discordUserId);
  if (cached !== undefined) {
    if (Date.now() - cached.at < USERNAME_CACHE_MS) return cached.name;
    usernames.delete(discordUserId);
  }
  const result = await discordRest((input, init) => fetch(input, init), {
    method: 'GET',
    path: `/users/${discordUserId}`,
    auth: { kind: 'bot', token: config.botToken },
    timeoutMs: USERNAME_TIMEOUT_MS,
  });
  if (!result.ok || typeof result.body !== 'object' || result.body === null) {
    log.warn('discord.link.username_unreadable', {
      error: result.ok ? 'malformed' : result.error,
    });
    return '';
  }
  const globalName: unknown = Reflect.get(result.body, 'global_name');
  const username: unknown = Reflect.get(result.body, 'username');
  const name =
    typeof globalName === 'string' && globalName.trim() !== ''
      ? globalName.trim()
      : typeof username === 'string'
        ? username
        : '';
  rememberUsername(discordUserId, name);
  return name;
}

function linkComputer(
  link: ChannelLinkForEvaluation,
  computers: readonly DiscordLinkComputer[],
): DiscordLinkComputer {
  const remoteId = link.agentRemoteIdentity.externalId;
  return (
    computers.find((computer) => computer.remoteId === remoteId) ?? {
      remoteId,
      name:
        link.agentRemoteIdentity.hostedDeviceName ?? CHANNEL_UNNAMED_COMPUTER,
      online: false,
      deviceId: link.agentRemoteIdentity.relayDeviceId,
    }
  );
}

const ATTENTION: ReadonlySet<string> = new Set<DiscordLinkAttentionReason>([
  'not_enabled',
  'account_inactive',
  'connection_invalid',
  'client_disabled',
  'desktop_unpaired',
]);

function isAttentionReason(value: string): value is DiscordLinkAttentionReason {
  return ATTENTION.has(value);
}

/** `account.discord.link.read` for an account Discord is offered to. */
export async function readAccountDiscordLinks(
  userId: number,
): Promise<AccountDiscordLinks> {
  const config = readDiscordConfig();
  const [unavailableReason, computers, rows] = await Promise.all([
    unavailableReasonFor(userId, config),
    pairedComputers(userId),
    config === null
      ? Promise.resolve([])
      : prisma.channelAccountLink.findMany({
          where: {
            userId,
            channel: 'discord',
            realm: config.applicationId,
            unlinkedAt: null,
          },
          select: CHANNEL_LINK_EVALUATION_SELECT,
          orderBy: { linkedAt: 'desc' },
        }),
  ]);
  const viewed = await Promise.all(
    rows.map(async (row): Promise<DiscordAccountLink | null> => {
      const evaluation = await evaluateChannelLink(row, {
        firstPartyClientId: DISCORD_FIRST_PARTY_CLIENT_ID,
        deps: { isGateOnFor: isDiscordRequestsEnabledFor },
      });
      let status: DiscordAccountLink['status'] = 'active';
      let attentionReason: DiscordLinkAttentionReason | null = null;
      if (!evaluation.ok) {
        // A revoked or expired connection is a link that ended.
        if (
          evaluation.reason === 'connection_revoked' ||
          evaluation.reason === 'connection_expired'
        )
          return null;
        if (evaluation.reason === 'connection_paused') status = 'paused';
        else if (isAttentionReason(evaluation.reason)) {
          status = 'needs_attention';
          attentionReason = evaluation.reason;
        }
      }
      return {
        linkId: row.externalId,
        username:
          config === null
            ? ''
            : await discordUsername(config, row.externalUserId),
        computer: linkComputer(row, computers),
        status,
        attentionReason,
        linkedAt: row.linkedAt.toISOString(),
      };
    }),
  );
  return {
    available: unavailableReason === null,
    unavailableReason,
    installUrl:
      config === null ? null : discordInstallUrl(config.applicationId),
    links: viewed.filter((link) => link !== null),
    computers: [...computers],
  };
}

async function findActiveLink(
  userId: number,
  linkExternalId: string,
): Promise<{
  readonly id: number;
  readonly agentConnectionId: number;
  readonly connection: {
    readonly externalId: string;
    readonly status: AgentConnectionStatus;
    readonly revision: number;
  };
} | null> {
  const link = await prisma.channelAccountLink.findFirst({
    where: {
      externalId: linkExternalId,
      userId,
      channel: 'discord',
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
  if (link === null || link.agentConnection.userId !== userId) return null;
  return {
    id: link.id,
    agentConnectionId: link.agentConnectionId,
    connection: link.agentConnection,
  };
}

export type DiscordLinkWriteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: 'not_found' | 'conflict' | 'ended' };

/** `account.discord.link.remove`: unlink and revoke the connection together. */
export async function removeAccountDiscordLink(
  userId: number,
  linkExternalId: string,
): Promise<DiscordLinkWriteResult> {
  const link = await findActiveLink(userId, linkExternalId);
  if (link === null) return { ok: false, error: 'not_found' };
  const now = new Date();
  const ended = await prisma.$transaction(
    (tx) =>
      unlinkDiscordLinkInTx(tx, { linkId: link.id, reason: 'unlinked', now }),
    DISCORD_LINK_TRANSACTION,
  );
  return ended ? { ok: true } : { ok: false, error: 'not_found' };
}

/**
 * `account.discord.link.pause`: pauses or resumes the link's own "Discord"
 * connection, the transition External agents runs. Asking for the state it
 * is already in succeeds with no write.
 */
export async function setAccountDiscordLinkPaused(
  userId: number,
  linkExternalId: string,
  paused: boolean,
): Promise<DiscordLinkWriteResult> {
  const link = await findActiveLink(userId, linkExternalId);
  if (link === null) return { ok: false, error: 'not_found' };
  const target = paused
    ? AgentConnectionStatus.PAUSED
    : AgentConnectionStatus.ACTIVE;
  if (link.connection.status === target) return { ok: true };
  if (
    link.connection.status !== AgentConnectionStatus.ACTIVE &&
    link.connection.status !== AgentConnectionStatus.PAUSED
  )
    return { ok: false, error: 'not_found' };
  const transition = paused ? pauseConnection : resumeConnection;
  const result = await transition({
    connectionExternalId: link.connection.externalId,
    ownerUserId: userId,
    expectedRevision: link.connection.revision,
    now: new Date(),
  });
  if (result.ok) return { ok: true };
  switch (result.error) {
    case 'not_found':
      return { ok: false, error: 'not_found' };
    case 'failed_precondition':
      return { ok: false, error: 'ended' };
    default:
      return { ok: false, error: 'conflict' };
  }
}

class MoveRefused extends Error {
  constructor(readonly reason: 'not_found' | 'failed') {
    super(`Discord link move refused: ${reason}`);
    this.name = 'DiscordMoveRefused';
  }
}

/**
 * `account.discord.link.move`: Change computer, with no new Discord sign-in
 * (the Discord user stays proven, and both computers are the person's own).
 * In one transaction: the connection's policy now names the new computer,
 * then the link points at it. A paused link stays where it is.
 */
export async function moveAccountDiscordLink(
  userId: number,
  linkExternalId: string,
  remoteId: string,
): Promise<
  | AccountDiscordLinkMoveResult
  | { readonly ok: false; readonly reason: 'not_found' }
> {
  const computer = await PRISMA_DISCORD_LINK_STORE.findComputer(userId, {
    remoteId,
  });
  if (computer === null || !computer.paired)
    return { ok: false, reason: 'computer_not_paired' };
  const policy = buildSlackConnectionPolicy(
    computer.remoteId,
    MCP_POLICY_CATALOG,
  );
  if (policy === null) return { ok: false, reason: 'failed' };
  const now = new Date();
  try {
    await prisma.$transaction(async (tx) => {
      const link = await tx.channelAccountLink.findFirst({
        where: {
          externalId: linkExternalId,
          userId,
          channel: 'discord',
          unlinkedAt: null,
        },
        select: { id: true, agentConnectionId: true },
      });
      if (link === null) throw new MoveRefused('not_found');
      const connection = await lockAndLoadAgentConnection(
        tx,
        link.agentConnectionId,
      );
      if (connection === null || connection.userId !== userId)
        throw new MoveRefused('not_found');
      if (connection.status === AgentConnectionStatus.PAUSED)
        throw new MoveRefused('failed');
      const replaced = await replaceConnectionPolicy(tx, {
        connection,
        policy,
        catalog: MCP_POLICY_CATALOG,
        now,
      });
      if (!replaced.ok)
        throw new MoveRefused(
          replaced.error === 'failed_precondition' ? 'not_found' : 'failed',
        );
      const moved = await tx.channelAccountLink.updateMany({
        where: { id: link.id, unlinkedAt: null },
        data: { agentRemoteIdentityId: computer.agentRemoteIdentityId },
      });
      if (moved.count !== 1) throw new MoveRefused('not_found');
    }, DISCORD_LINK_TRANSACTION);
  } catch (error) {
    if (error instanceof OrganizationInclusionRefusal)
      return { ok: false, reason: 'failed' };
    if (!(error instanceof MoveRefused)) throw error;
    return { ok: false, reason: error.reason };
  }
  return { ok: true };
}

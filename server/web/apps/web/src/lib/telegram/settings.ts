import 'server-only';
import type {
  AccountTelegramLinkMoveResult,
  AccountTelegramLinks,
  TelegramAccountLink,
  TelegramLinkAttentionReason,
  TelegramLinkComputer,
  TelegramLinkUnavailableReason,
} from '@canopy/protocol/settings/account-telegram-link';
import { checkHostedRemoteControlAdmission } from '@/lib/device-relay/hosted-token';
import { listHostedComputers } from '@/lib/external-agents/computers';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { loggerFor } from '@/lib/logger';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import { getHostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';
import {
  CHANNEL_LINK_TRANSACTION,
  findChannelLinkComputer,
  unlinkChannelLinkInTx,
} from '@/lib/messaging-channels/channel-links';
import {
  CHANNEL_LINK_EVALUATION_SELECT,
  evaluateChannelLink,
  signedInChannelGate,
  type ChannelLinkEvaluation,
  type ChannelLinkForEvaluation,
} from '@/lib/messaging-channels/core/link-evaluation';
import { CHANNEL_LINK_FIRST_PARTY_CLIENTS } from '@/lib/messaging-channels/first-party-clients';
import { PRISMA_CHANNEL_LINK_ATTEMPT_STORE } from '@/lib/messaging-channels/stores/prisma-channel-stores';
import { lockAndLoadAgentConnection } from '@/lib/oauth-server/connection-lock';
import {
  OrganizationInclusionRefusal,
  pauseConnection,
  replaceConnectionPolicy,
  resumeConnection,
} from '@/lib/oauth-server/connections';
import { prisma } from '@/lib/prisma';
import { buildSlackConnectionPolicy } from '@/lib/slack/link/connection-policy';
import { AgentConnectionStatus } from '../../../generated/client';
import { readTelegramConfig } from './config';
import { startTelegramLink } from './link';
import { telegramBotApi, telegramCredentialOf } from './runtime';

const log = loggerFor('telegram/link-settings');

const UNNAMED_COMPUTER = 'Computer';
const CLIENT_ID = CHANNEL_LINK_FIRST_PARTY_CLIENTS.telegram.clientId;

const ACCOUNT_NAME_TIMEOUT_MS = 2_000;
const ACCOUNT_NAME_TTL_MS = 10 * 60_000;
const accountNames = new Map<string, { name: string; at: number }>();
const ACCOUNT_NAMES_MAX = 1_000;

function rememberAccountName(externalUserId: string, name: string): void {
  const now = Date.now();
  for (const [key, entry] of accountNames)
    if (now - entry.at >= ACCOUNT_NAME_TTL_MS) accountNames.delete(key);
  accountNames.delete(externalUserId);
  accountNames.set(externalUserId, { name, at: now });
  while (accountNames.size > ACCOUNT_NAMES_MAX) {
    const oldest = accountNames.keys().next();
    if (oldest.done === true) break;
    accountNames.delete(oldest.value);
  }
}

export async function telegramOffered(
  user: BrowserFeatureFlagUser & { readonly isAnonymous?: boolean },
): Promise<boolean> {
  if (readTelegramConfig() === null) return false;
  return user.isAnonymous !== true;
}

async function unavailableReasonFor(
  userId: number,
): Promise<TelegramLinkUnavailableReason | null> {
  if (readTelegramConfig() === null) return 'not_configured';
  const client = await prisma.oAuthClient.findUnique({
    where: { clientId: CLIENT_ID },
    select: { isEnabled: true },
  });
  if (client !== null && !client.isEnabled) return 'client_disabled';
  const admissionUser = await loadHostedAdmissionUser(userId);
  if (admissionUser === null) return 'personal_account_required';
  return checkHostedRemoteControlAdmission(admissionUser);
}

async function pairedComputers(
  userId: number,
): Promise<readonly TelegramLinkComputer[]> {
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

function linkComputer(
  link: ChannelLinkForEvaluation,
  computers: readonly TelegramLinkComputer[],
): TelegramLinkComputer {
  const remoteId = link.agentRemoteIdentity.externalId;
  return (
    computers.find((computer) => computer.remoteId === remoteId) ?? {
      remoteId,
      name: link.agentRemoteIdentity.hostedDeviceName ?? UNNAMED_COMPUTER,
      online: false,
      deviceId: link.agentRemoteIdentity.relayDeviceId,
    }
  );
}

type LinkView =
  | { readonly kind: 'hidden' }
  | {
      readonly kind: 'shown';
      readonly status: TelegramAccountLink['status'];
      readonly attentionReason: TelegramLinkAttentionReason | null;
    };

export function telegramLinkViewOf(
  evaluation: ChannelLinkEvaluation,
): LinkView {
  if (evaluation.ok)
    return { kind: 'shown', status: 'active', attentionReason: null };
  switch (evaluation.reason) {
    case 'connection_revoked':
    case 'connection_expired':
      return { kind: 'hidden' };
    case 'connection_paused':
      return { kind: 'shown', status: 'paused', attentionReason: null };
    case 'not_enabled':
    case 'account_inactive':
    case 'connection_invalid':
    case 'client_disabled':
    case 'desktop_unpaired':
      return {
        kind: 'shown',
        status: 'needs_attention',
        attentionReason: evaluation.reason,
      };
  }
}

async function accountName(externalUserId: string): Promise<string> {
  const cached = accountNames.get(externalUserId);
  if (cached !== undefined && Date.now() - cached.at < ACCOUNT_NAME_TTL_MS)
    return cached.name;
  const config = readTelegramConfig();
  if (config === null) return '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const name = await Promise.race([
    telegramBotApi()
      .chatName(telegramCredentialOf(config), externalUserId)
      .catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ACCOUNT_NAME_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  if (name === null) return cached?.name ?? '';
  rememberAccountName(externalUserId, name);
  return name;
}

export async function readAccountTelegramLinks(
  userId: number,
  options: { readonly now?: Date } = {},
): Promise<AccountTelegramLinks> {
  const now = options.now ?? new Date();
  const config = readTelegramConfig();
  const [unavailableReason, computers, rows] = await Promise.all([
    unavailableReasonFor(userId),
    pairedComputers(userId),
    config === null
      ? Promise.resolve([])
      : prisma.channelAccountLink.findMany({
          where: {
            userId,
            channel: 'telegram',
            realm: config.botId,
            unlinkedAt: null,
          },
          select: CHANNEL_LINK_EVALUATION_SELECT,
          orderBy: { linkedAt: 'desc' },
        }),
  ]);
  const viewed = await Promise.all(
    rows.map(async (row): Promise<TelegramAccountLink | null> => {
      const view = telegramLinkViewOf(
        await evaluateChannelLink(row, {
          firstPartyClientId: CLIENT_ID,
          deps: { isGateOnFor: signedInChannelGate },
          now,
        }),
      );
      if (view.kind === 'hidden') return null;
      return {
        linkId: row.externalId,
        accountName: await accountName(row.externalUserId),
        computer: linkComputer(row, computers),
        status: view.status,
        attentionReason: view.attentionReason,
        linkedAt: row.linkedAt.toISOString(),
      };
    }),
  );
  return {
    available: unavailableReason === null,
    unavailableReason,
    botUsername: config?.username ?? '',
    links: viewed.filter((link) => link !== null),
    computers: [...computers],
  };
}

export function startAccountTelegramLink(input: {
  readonly user: BrowserFeatureFlagUser & { readonly isAnonymous?: boolean };
  readonly userId: number;
  readonly sessionId: string | null;
  readonly remoteId: string;
}): ReturnType<typeof startTelegramLink> {
  return startTelegramLink(
    {
      userId: input.userId,
      sessionId: input.sessionId,
      remoteId: input.remoteId,
    },
    {
      config: () => readTelegramConfig(),
      gateEnabled: () => telegramOffered(input.user),
      findComputer: findChannelLinkComputer,
      countPending: (userId, now) =>
        prisma.channelLinkAttempt.count({
          where: {
            userId,
            channel: 'telegram',
            consumedAt: null,
            expiresAt: { gt: now },
          },
        }),
      attempts: PRISMA_CHANNEL_LINK_ATTEMPT_STORE,
    },
  );
}

export type TelegramLinkWriteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: 'not_found' | 'conflict' | 'ended' };

async function findOwnActiveLink(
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
      channel: 'telegram',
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

export async function removeAccountTelegramLink(
  userId: number,
  linkExternalId: string,
): Promise<TelegramLinkWriteResult> {
  const link = await findOwnActiveLink(userId, linkExternalId);
  if (link === null) return { ok: false, error: 'not_found' };
  const ended = await prisma.$transaction(
    (tx) =>
      unlinkChannelLinkInTx(tx, {
        linkId: link.id,
        reason: 'unlinked',
        now: new Date(),
      }),
    CHANNEL_LINK_TRANSACTION,
  );
  return ended ? { ok: true } : { ok: false, error: 'not_found' };
}

export async function setAccountTelegramLinkPaused(
  userId: number,
  linkExternalId: string,
  paused: boolean,
): Promise<TelegramLinkWriteResult> {
  const link = await findOwnActiveLink(userId, linkExternalId);
  if (link === null) return { ok: false, error: 'not_found' };
  const { connection } = link;
  const target = paused
    ? AgentConnectionStatus.PAUSED
    : AgentConnectionStatus.ACTIVE;
  if (connection.status === target) return { ok: true };
  if (
    connection.status !== AgentConnectionStatus.ACTIVE &&
    connection.status !== AgentConnectionStatus.PAUSED
  )
    return { ok: false, error: 'not_found' };
  const transition = paused ? pauseConnection : resumeConnection;
  const result = await transition({
    connectionExternalId: connection.externalId,
    ownerUserId: userId,
    expectedRevision: connection.revision,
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
    super(`Telegram link move refused: ${reason}`);
    this.name = 'MoveRefused';
  }
}

export async function moveAccountTelegramLink(
  userId: number,
  linkExternalId: string,
  remoteId: string,
): Promise<
  | AccountTelegramLinkMoveResult
  | { readonly ok: false; readonly reason: 'not_found' }
> {
  const computer = await findChannelLinkComputer(userId, { remoteId });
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
          channel: 'telegram',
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
    }, CHANNEL_LINK_TRANSACTION);
  } catch (error) {
    if (error instanceof OrganizationInclusionRefusal) {
      log.warn('telegram.link.move_failed', { reason: 'policy_refused' });
      return { ok: false, reason: 'failed' };
    }
    if (!(error instanceof MoveRefused)) throw error;
    return { ok: false, reason: error.reason };
  }
  return { ok: true };
}

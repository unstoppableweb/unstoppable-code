import 'server-only';
import type {
  AccountSlackLinkIntentResult,
  AccountSlackLinks,
  SlackAccountLink,
  SlackLinkComputer,
  SlackLinkUnavailableReason,
} from '@canopy/protocol/settings/account-slack-link';
import { checkHostedRemoteControlAdmission } from '@/lib/device-relay/hosted-token';
import { listHostedComputers } from '@/lib/external-agents/computers';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import { getHostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { saveSlackInstallTeamNameIfMissing } from '@/lib/slack/bot-installs';
import { peekSlackBotToken } from '@/lib/slack/bot-token';
import { readSlackLinkConfig } from '@/lib/slack/config';
import { readAuthTestTeamName } from '@/lib/slack/team-name';
import { callSlackApi } from '@/lib/slack/web-api';
import { unlinkChannelLinkInTx } from '@/lib/messaging-channels/channel-links';
import { SLACK_FIRST_PARTY_CLIENT_ID } from './first-party-client';
import { evaluateSlackLink, type SlackLinkForEvaluation } from './resolve';
import { slackLinkViewOf } from './link-view';
import { SLACK_LINK_HOST_READS, type SlackLinkStore } from './link-store';
import {
  findActiveChannelSlackLink,
  mintChannelSlackConnectIntent,
  readActiveChannelSlackLinks,
} from '../channel-tables/links';

const log = loggerFor('slack/link-settings');

const UNNAMED_COMPUTER = 'Computer';

const TEAM_NAME_FILL_TIMEOUT_MS = 3_000;
const TEAM_NAME_FILL_RETRY_AFTER_MS = 5 * 60_000;

const teamNameFillsInFlight = new Map<string, Promise<string | null>>();
const teamNameFillFailedAt = new Map<string, number>();

async function unavailableReasonFor(
  userId: number,
): Promise<SlackLinkUnavailableReason | null> {
  if (readSlackLinkConfig() === null) return 'not_configured';
  const client = await prisma.oAuthClient.findUnique({
    where: { clientId: SLACK_FIRST_PARTY_CLIENT_ID },
    select: { isEnabled: true },
  });
  if (client !== null && !client.isEnabled) return 'client_disabled';
  const admissionUser = await loadHostedAdmissionUser(userId);
  if (admissionUser === null) return 'personal_account_required';
  return checkHostedRemoteControlAdmission(admissionUser);
}

async function pairedComputers(
  userId: number,
): Promise<readonly SlackLinkComputer[]> {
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
  link: SlackLinkForEvaluation,
  computers: readonly SlackLinkComputer[],
): SlackLinkComputer {
  const remoteId = link.agentRemoteIdentity.externalId;
  const listed = computers.find((computer) => computer.remoteId === remoteId);
  return (
    listed ?? {
      remoteId,
      name: link.agentRemoteIdentity.hostedDeviceName ?? UNNAMED_COMPUTER,
      online: false,
      deviceId: link.agentRemoteIdentity.relayDeviceId,
    }
  );
}

async function fillInstallTeamName(
  teamId: string,
  appId: string,
): Promise<string | null> {
  try {
    const token = await peekSlackBotToken(teamId, appId);
    if (token === null) return null;
    const result = await callSlackApi(
      token.botToken,
      'auth.test',
      {},
      { timeoutMs: TEAM_NAME_FILL_TIMEOUT_MS },
    );
    if (!result.ok) {
      log.warn('Slack workspace name lookup failed', {
        teamId,
        slackError: result.error,
      });
      return null;
    }
    const teamName = readAuthTestTeamName(result.body, teamId);
    if (teamName !== null) {
      await saveSlackInstallTeamNameIfMissing(teamId, appId, teamName);
    }
    return teamName;
  } catch (error: unknown) {
    log.warn('Slack workspace name lookup failed', { teamId, error });
    return null;
  }
}

function fillInstallTeamNameOnce(
  teamId: string,
  appId: string,
): Promise<string | null> {
  const key = `${teamId}/${appId}`;
  const failedAt = teamNameFillFailedAt.get(key);
  if (failedAt !== undefined) {
    if (Date.now() - failedAt < TEAM_NAME_FILL_RETRY_AFTER_MS) {
      return Promise.resolve(null);
    }
    teamNameFillFailedAt.delete(key);
  }
  const pending = teamNameFillsInFlight.get(key);
  if (pending !== undefined) return pending;
  const fill = fillInstallTeamName(teamId, appId)
    .then((teamName) => {
      if (teamName === null) teamNameFillFailedAt.set(key, Date.now());
      else teamNameFillFailedAt.delete(key);
      return teamName;
    })
    .finally(() => {
      teamNameFillsInFlight.delete(key);
    });
  teamNameFillsInFlight.set(key, fill);
  return fill;
}

async function readLinkInstall(
  teamId: string,
  appId: string,
): Promise<{ readonly enabled: boolean; readonly teamName: string | null }> {
  const row = await prisma.slackBotInstall.findUnique({
    where: { teamId_appId: { teamId, appId } },
    select: { disabledAt: true, teamName: true },
  });
  if (row === null) return { enabled: false, teamName: null };
  const enabled = row.disabledAt === null;
  return {
    enabled,
    teamName:
      row.teamName ??
      (enabled ? await fillInstallTeamNameOnce(teamId, appId) : null),
  };
}

export async function readAccountSlackLinks(
  userId: number,
  options: { readonly now?: Date } = {},
): Promise<AccountSlackLinks> {
  const now = options.now ?? new Date();
  const [unavailableReason, computers, rows] = await Promise.all([
    unavailableReasonFor(userId),
    pairedComputers(userId),
    readActiveChannelSlackLinks(userId),
  ]);
  const viewed = await Promise.all(
    rows.map(async (row): Promise<SlackAccountLink | null> => {
      const [install, evaluation] = await Promise.all([
        readLinkInstall(row.slackInstallTeamId, row.slackAppId),
        evaluateSlackLink(row, { now }),
      ]);
      const view = slackLinkViewOf(install.enabled, evaluation);
      if (view.kind === 'hidden') return null;
      return {
        linkId: row.externalId,
        workspaceName: install.teamName ?? row.slackTeamName,
        workspaceId: row.slackInstallTeamId,
        computer: linkComputer(row, computers),
        status: view.status,
        attentionReason: view.attentionReason,
        linkedAt: row.linkedAt.toISOString(),
      };
    }),
  );
  const links = viewed.filter((link) => link !== null);
  return {
    available: unavailableReason === null,
    unavailableReason,
    links,
    computers: [...computers],
  };
}

export type SlackLinkWriteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: 'not_found' | 'conflict' };

async function findActiveLink(
  userId: number,
  linkExternalId: string,
): Promise<{ readonly id: number } | null> {
  const link = await findActiveChannelSlackLink(prisma, userId, linkExternalId);
  if (link === null || link.agentConnection.userId !== userId) return null;
  return { id: link.id };
}

export async function removeAccountSlackLink(
  userId: number,
  linkExternalId: string,
): Promise<SlackLinkWriteResult> {
  const link = await findActiveLink(userId, linkExternalId);
  if (link === null) return { ok: false, error: 'not_found' };
  const now = new Date();
  const ended = await prisma.$transaction((tx) =>
    unlinkChannelLinkInTx(tx, { linkId: link.id, reason: 'unlinked', now }),
  );
  return ended ? { ok: true } : { ok: false, error: 'not_found' };
}

export async function mintAccountSlackLinkIntent(
  userId: number,
  remoteId: string,
  given?: {
    readonly store: Pick<SlackLinkStore, 'findComputer'>;
    readonly mint: typeof mintChannelSlackConnectIntent;
  },
): Promise<AccountSlackLinkIntentResult> {
  const deps = given ?? {
    store: SLACK_LINK_HOST_READS,
    mint: mintChannelSlackConnectIntent,
  };
  const computer = await deps.store.findComputer(userId, { remoteId });
  if (computer === null || !computer.paired)
    return { ok: false, reason: 'computer_not_paired' };
  const minted = await deps.mint(prisma, {
    userId,
    agentRemoteIdentityId: computer.agentRemoteIdentityId,
  });
  return minted.ok
    ? { ok: true, intent: minted.intent }
    : { ok: false, reason: minted.reason };
}

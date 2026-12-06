// ---------------------------------------------------------------------------
// Account → Integrations → Slack settings operations (CAN-7606):
// `account.slack.link.read`, `.remove` and `.intent`.
//
// The read reports each active link with the status `evaluateSlackLink`
// gives it, the same evaluation the mention resolver runs, so the panel can't
// show a link as working that the resolver would refuse. Remove unlinks and
// revokes in one transaction. Pause and Resume are the Slack connection's
// own lifecycle, on External agents.
// ---------------------------------------------------------------------------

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
import { SLACK_FIRST_PARTY_CLIENT_ID } from './first-party-client';
import {
  evaluateSlackLink,
  SLACK_LINK_EVALUATION_SELECT,
  type SlackLinkForEvaluation,
} from './resolve';
import { unlinkSlackLinkInTx } from './unlink';
import { slackLinkViewOf } from './link-view';
import { mintSlackConnectIntent, SLACK_CONNECT_INTENT_TTL_MS } from './intents';
import { PRISMA_SLACK_LINK_STORE, type SlackLinkStore } from './link-store';
import {
  findActiveChannelSlackLink,
  mintChannelSlackConnectIntent,
  readActiveChannelSlackLinks,
  unlinkChannelSlackLinkInTx,
} from '../channel-tables/links';
import {
  readSlackTableMode,
  type SlackTableMode,
} from '../channel-tables/mode';

const log = loggerFor('slack/link-settings');

const UNNAMED_COMPUTER = 'Computer';

/** Short: the settings read waits on the `auth.test` call. */
const TEAM_NAME_FILL_TIMEOUT_MS = 3_000;
/** After a fill finds no name, the reads skip it for this long. */
const TEAM_NAME_FILL_RETRY_AFTER_MS = 5 * 60_000;

/** One fill per install at a time, in this process. */
const teamNameFillsInFlight = new Map<string, Promise<string | null>>();
/** When each install's last fill found no name, in this process. */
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

/**
 * Names an enabled install saved before installs kept the workspace's name
 * (CAN-8455): asks Slack's `auth.test` with the bot token and saves the
 * answer. `null` when Slack can't say now. It only uses a token that is
 * still valid and never refreshes one, so a settings read never rotates a
 * token or disables an install; a token due for refresh waits for the bot's
 * next call to renew it.
 */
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

/**
 * {@link fillInstallTeamName}, shared by concurrent reads of one install and
 * skipped for a while after it finds no name.
 */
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

/**
 * The link's bot install: whether it is enabled, and the workspace's name,
 * saved at install or filled in from Slack here (CAN-8455).
 */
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

/** `account.slack.link.read` for an account the Slack section is offered to. */
export async function readAccountSlackLinks(
  userId: number,
  options: { readonly now?: Date } = {},
): Promise<AccountSlackLinks> {
  const now = options.now ?? new Date();
  const [unavailableReason, computers, rows] = await Promise.all([
    unavailableReasonFor(userId),
    pairedComputers(userId),
    readActiveSlackLinks(userId, await readSlackTableMode()),
  ]);
  // In parallel, so links waiting on a name fill wait together.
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
        // The install's name first: the link's own, from sign-in, is empty
        // under the `openid` scope alone.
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

/** The account's active Slack links from one table set (CAN-9008). */
async function readActiveSlackLinks(
  userId: number,
  mode: SlackTableMode,
): Promise<SlackLinkForEvaluation[]> {
  if (mode === 'channel') return readActiveChannelSlackLinks(userId);
  return prisma.slackAccountLink.findMany({
    where: { userId, unlinkedAt: null },
    select: SLACK_LINK_EVALUATION_SELECT,
    orderBy: { linkedAt: 'desc' },
  });
}

async function findActiveLink(
  userId: number,
  linkExternalId: string,
  mode: SlackTableMode,
): Promise<{ readonly id: number } | null> {
  const link =
    mode === 'channel'
      ? await findActiveChannelSlackLink(prisma, userId, linkExternalId)
      : await prisma.slackAccountLink.findFirst({
          where: { externalId: linkExternalId, userId, unlinkedAt: null },
          select: { id: true, agentConnection: { select: { userId: true } } },
        });
  if (link === null || link.agentConnection.userId !== userId) return null;
  return { id: link.id };
}

/** `account.slack.link.remove`: unlink and revoke the connection together. */
export async function removeAccountSlackLink(
  userId: number,
  linkExternalId: string,
): Promise<SlackLinkWriteResult> {
  // One table set for the read and the write: the link id is that set's.
  const mode = await readSlackTableMode();
  const link = await findActiveLink(userId, linkExternalId, mode);
  if (link === null) return { ok: false, error: 'not_found' };
  const now = new Date();
  const input = { linkId: link.id, reason: 'unlinked', now } as const;
  const ended = await prisma.$transaction((tx) =>
    mode === 'channel'
      ? unlinkChannelSlackLinkInTx(tx, input)
      : unlinkSlackLinkInTx(tx, input),
  );
  return ended ? { ok: true } : { ok: false, error: 'not_found' };
}

/**
 * `account.slack.link.intent`: a single-use connect intent for one of the
 * person's computers paired for agents, so a desktop can connect Slack to
 * another computer. The hand-off page redeems it through the link start
 * route, which checks the computer again.
 */
export async function mintAccountSlackLinkIntent(
  userId: number,
  remoteId: string,
  given?: {
    readonly store: Pick<SlackLinkStore, 'findComputer'>;
    readonly mint: typeof mintSlackConnectIntent;
  },
): Promise<AccountSlackLinkIntentResult> {
  const deps = given ?? {
    store: PRISMA_SLACK_LINK_STORE,
    // The intent is written to the request's table set and mirrored
    // (CAN-9008); the start route redeems it by its hash in either.
    mint:
      (await readSlackTableMode()) === 'channel'
        ? (db, input) =>
            mintChannelSlackConnectIntent(
              db,
              input,
              SLACK_CONNECT_INTENT_TTL_MS,
            )
        : mintSlackConnectIntent,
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

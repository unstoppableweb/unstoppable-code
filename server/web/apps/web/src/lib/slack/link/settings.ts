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
import { prisma } from '@/lib/prisma';
import { readSlackLinkConfig } from '@/lib/slack/config';
import { SLACK_FIRST_PARTY_CLIENT_ID } from './first-party-client';
import {
  evaluateSlackLink,
  isSlackInstallEnabled,
  SLACK_LINK_EVALUATION_SELECT,
  type SlackLinkForEvaluation,
} from './resolve';
import { unlinkSlackLinkInTx } from './unlink';
import { slackLinkViewOf } from './link-view';
import { mintSlackConnectIntent } from './intents';
import { PRISMA_SLACK_LINK_STORE, type SlackLinkStore } from './link-store';

const UNNAMED_COMPUTER = 'Computer';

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

/** `account.slack.link.read` for an account the Slack section is offered to. */
export async function readAccountSlackLinks(
  userId: number,
  options: { readonly now?: Date } = {},
): Promise<AccountSlackLinks> {
  const now = options.now ?? new Date();
  const [unavailableReason, computers, rows] = await Promise.all([
    unavailableReasonFor(userId),
    pairedComputers(userId),
    prisma.slackAccountLink.findMany({
      where: { userId, unlinkedAt: null },
      select: SLACK_LINK_EVALUATION_SELECT,
      orderBy: { linkedAt: 'desc' },
    }),
  ]);
  const links: SlackAccountLink[] = [];
  for (const row of rows) {
    const [installEnabled, evaluation] = await Promise.all([
      isSlackInstallEnabled(row.slackInstallTeamId, row.slackAppId),
      evaluateSlackLink(row, { now }),
    ]);
    const view = slackLinkViewOf(installEnabled, evaluation);
    if (view.kind === 'hidden') continue;
    links.push({
      linkId: row.externalId,
      workspaceName: row.slackTeamName,
      workspaceId: row.slackInstallTeamId,
      computer: linkComputer(row, computers),
      status: view.status,
      attentionReason: view.attentionReason,
      linkedAt: row.linkedAt.toISOString(),
    });
  }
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
  const link = await prisma.slackAccountLink.findFirst({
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
  const link = await findActiveLink(userId, linkExternalId);
  if (link === null) return { ok: false, error: 'not_found' };
  const now = new Date();
  const ended = await prisma.$transaction((tx) =>
    unlinkSlackLinkInTx(tx, { linkId: link.id, reason: 'unlinked', now }),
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
  deps: {
    readonly store: Pick<SlackLinkStore, 'findComputer'>;
    readonly mint: typeof mintSlackConnectIntent;
  } = { store: PRISMA_SLACK_LINK_STORE, mint: mintSlackConnectIntent },
): Promise<AccountSlackLinkIntentResult> {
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

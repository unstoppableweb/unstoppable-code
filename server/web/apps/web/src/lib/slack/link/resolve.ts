// ---------------------------------------------------------------------------
// Whose computer may this Slack user's mention run on? (CAN-7606, for CAN-7607)
//
// `resolveSlackMentionTarget` is the one answer the Slack dispatch worker
// asks for, or a typed refusal. It reads everything live and refuses on any
// miss, in this order:
//   1. the Slack app config is present (`slack_unavailable`);
//   2. the bot install the mention arrived through is enabled (`not_installed`);
//   3. an active link exists for the Slack user (`not_linked`);
//   4. the team rule: the mention's install team is the link's install team,
//      or both carry the same non-empty Enterprise Grid id (`team_mismatch`);
//   5. on the enterprise path, the link's own install is also enabled
//      (`not_installed`);
//   6–12. `evaluateSlackLink`: the gate, the account, the connection, its
//      client, its status and policy, and the computer's pairing;
//   13. presence: `online` from relay presence. A failed or slow presence
//      read is `online: false`, never a refusal.
//
// Contract for CAN-7607:
// - Call this at checkout, immediately before `openSlackOrchestratorSession`,
//   not when the job is enqueued, so pause and remove stop the next dispatch.
//   They don't cancel a turn already running.
// - Each refusal reason maps one-to-one to a setup message.
// - The caller's process needs the feature flag client: the gate is
//   evaluated on every resolve.
// - Disconnect in the Slack section and Remove on External agents both
//   unlink, so they answer `not_linked`. `connection_revoked` comes only from
//   a path that revokes the connection without unlinking.
//
// Enterprise Grid is not tested against a real Grid workspace. The rule fails
// closed: on Grid the event's sender team may differ from the team in the
// person's sign-in token, in which case step 3 answers `not_linked` and the
// enterprise rule is never reached.
//
// The Slack dispatch worker (`lib/slack/dispatch.ts`, CAN-7607) is the caller.
// A gate that can't be evaluated answers the flag's unavailable value, which
// reads as `not_enabled`; the worker waits for the flag client before its
// first mention so a cold start doesn't judge mentions against defaults.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  AgentConnectionStatus,
  OAuthClientKind,
  type Prisma,
} from '../../../../generated/client';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isSlackMentionsEnabledFor } from '@/lib/feature-flags/slack-mentions';
import { parseStoredConnectionPolicy } from '@/lib/oauth-server/connection-policy-shape';
import {
  fromPrismaMcpServer,
  isConnectionEffectivelyExpired,
} from '@/lib/oauth-server/contract';
import {
  isSlackId,
  PRISMA_SLACK_BOT_INSTALL_STORE,
} from '@/lib/slack/bot-installs';
import { readSlackLinkConfig } from '@/lib/slack/config';
import { SLACK_UNNAMED_COMPUTER } from './computer-name';
import { SLACK_FIRST_PARTY_CLIENT_ID } from './first-party-client';

export { SLACK_UNNAMED_COMPUTER };

/** How long the presence read may take before the computer reads offline. */
export const SLACK_MENTION_PRESENCE_TIMEOUT_MS = 1_500;

export interface SlackMentionInput {
  readonly appId: string;
  /** The workspace the mention arrived in, whose bot token the reply uses. */
  readonly installTeamId: string;
  /** The sender's own team, from the event. */
  readonly userTeamId: string;
  readonly slackUserId: string;
  /** The sender's Enterprise Grid id; `null` outside Enterprise Grid. */
  readonly enterpriseId: string | null;
}

/** Steps 6 to 12: why an active link can't carry a mention. */
export type SlackLinkRefusalReason =
  | 'not_enabled'
  | 'account_inactive'
  | 'connection_invalid'
  | 'client_disabled'
  | 'connection_paused'
  | 'connection_revoked'
  | 'connection_expired'
  | 'desktop_unpaired';

export type SlackMentionRefusalReason =
  | 'slack_unavailable'
  | 'not_installed'
  | 'not_linked'
  | 'team_mismatch'
  | SlackLinkRefusalReason;

export type SlackMentionTarget =
  | {
      readonly ok: true;
      readonly userId: number;
      readonly linkId: number;
      readonly connection: { readonly id: number; readonly externalId: string };
      readonly desktop: {
        readonly remoteId: string;
        readonly relayDeviceId: string;
        readonly name: string;
        readonly online: boolean;
      };
    }
  | {
      readonly ok: false;
      readonly reason: Exclude<SlackMentionRefusalReason, 'connection_paused'>;
    }
  /** Paused: the connection's id, for a direct link to Resume it. */
  | {
      readonly ok: false;
      readonly reason: 'connection_paused';
      readonly connectionExternalId: string;
    };

/** Everything `evaluateSlackLink` reads, loaded with the link in one query. */
export const SLACK_LINK_EVALUATION_SELECT = {
  id: true,
  externalId: true,
  userId: true,
  slackInstallTeamId: true,
  slackUserTeamId: true,
  slackUserId: true,
  slackEnterpriseId: true,
  slackAppId: true,
  slackTeamName: true,
  linkedAt: true,
  user: {
    select: {
      id: true,
      externalId: true,
      email: true,
      name: true,
      role: true,
      status: true,
      isAnonymous: true,
      isServiceAccount: true,
      // personal-org-memberships: authorization -- the Slack gate targets flags with the same membership projection API authentication uses.
      organizationUsers: {
        orderBy: { organizationId: 'asc' },
        include: {
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      },
      organizationTeamUsers: {
        include: {
          organizationTeam: {
            select: { id: true, organizationId: true, externalId: true },
          },
        },
      },
    },
  },
  agentConnection: {
    select: {
      id: true,
      externalId: true,
      userId: true,
      server: true,
      status: true,
      expiresAt: true,
      policy: true,
      oauthClient: {
        select: { clientId: true, kind: true, isEnabled: true },
      },
    },
  },
  agentRemoteIdentity: {
    select: {
      externalId: true,
      userId: true,
      relayDeviceId: true,
      hostedPairedAt: true,
      hostedRemovalRequestedAt: true,
      hostedDeviceName: true,
      hostedHostPublicKey: true,
    },
  },
} satisfies Prisma.SlackAccountLinkSelect;

export type SlackLinkForEvaluation = Prisma.SlackAccountLinkGetPayload<{
  select: typeof SLACK_LINK_EVALUATION_SELECT;
}>;

export type SlackLinkEvaluation =
  | {
      readonly ok: true;
      readonly desktop: {
        readonly remoteId: string;
        readonly relayDeviceId: string;
        readonly storedName: string | null;
      };
    }
  | { readonly ok: false; readonly reason: SlackLinkRefusalReason };

export interface SlackLinkEvaluationDeps {
  readonly isGateOnFor: (
    user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
  ) => Promise<boolean>;
}

const DEFAULT_EVALUATION_DEPS: SlackLinkEvaluationDeps = {
  isGateOnFor: isSlackMentionsEnabledFor,
};

function flagUserOf(
  user: SlackLinkForEvaluation['user'],
): BrowserFeatureFlagUser & { readonly isAnonymous: boolean } {
  return {
    id: user.id,
    externalId: user.externalId,
    email: user.email,
    name: user.name,
    role: user.role,
    isAnonymous: user.isAnonymous,
    ...projectUserOrganizationContext(user),
  };
}

function policySelectsRemote(
  link: SlackLinkForEvaluation,
  remoteId: string,
): boolean {
  const connection = link.agentConnection;
  const server = fromPrismaMcpServer(connection.server);
  if (server !== 'tasks') return false;
  const parsed = parseStoredConnectionPolicy(connection.policy, server);
  if (!parsed.ok) return false;
  const connected = parsed.value.hosts.connected;
  return connected.mode === 'all' || connected.remoteIds.includes(remoteId);
}

/**
 * Steps 6 to 12 over one loaded link. The settings read calls this for each
 * link, so the panel and the resolver always agree about a link's state.
 */
export async function evaluateSlackLink(
  link: SlackLinkForEvaluation,
  options: {
    readonly now?: Date;
    readonly deps?: SlackLinkEvaluationDeps;
  } = {},
): Promise<SlackLinkEvaluation> {
  const now = options.now ?? new Date();
  const deps = options.deps ?? DEFAULT_EVALUATION_DEPS;
  const {
    user,
    agentConnection: connection,
    agentRemoteIdentity: identity,
  } = link;

  // 6. The gate, for the link's own account.
  if (!(await deps.isGateOnFor(flagUserOf(user)))) {
    return { ok: false, reason: 'not_enabled' };
  }
  // 7. An active, personal account.
  if (user.status !== 'ACTIVE' || user.isAnonymous || user.isServiceAccount) {
    return { ok: false, reason: 'account_inactive' };
  }
  // 8. The connection and the computer both belong to the link's account.
  if (connection.userId !== link.userId || identity.userId !== link.userId) {
    return { ok: false, reason: 'connection_invalid' };
  }
  // 9. The first-party Slack client, enabled.
  const client = connection.oauthClient;
  if (
    client.clientId !== SLACK_FIRST_PARTY_CLIENT_ID ||
    client.kind !== OAuthClientKind.FIRST_PARTY
  ) {
    return { ok: false, reason: 'connection_invalid' };
  }
  if (!client.isEnabled) return { ok: false, reason: 'client_disabled' };
  // 10. Active and not effectively expired.
  if (
    connection.status === AgentConnectionStatus.EXPIRED ||
    isConnectionEffectivelyExpired(connection, now)
  ) {
    return { ok: false, reason: 'connection_expired' };
  }
  if (connection.status === AgentConnectionStatus.REVOKED) {
    return { ok: false, reason: 'connection_revoked' };
  }
  if (connection.status === AgentConnectionStatus.PAUSED) {
    return { ok: false, reason: 'connection_paused' };
  }
  if (connection.status !== AgentConnectionStatus.ACTIVE) {
    return { ok: false, reason: 'connection_invalid' };
  }
  // 11. The policy parses and still selects the linked computer.
  if (!policySelectsRemote(link, identity.externalId)) {
    return { ok: false, reason: 'connection_invalid' };
  }
  // 12. The computer is still paired for agents.
  if (
    identity.hostedPairedAt === null ||
    identity.hostedRemovalRequestedAt !== null ||
    identity.relayDeviceId === null ||
    identity.hostedHostPublicKey === null
  ) {
    return { ok: false, reason: 'desktop_unpaired' };
  }
  return {
    ok: true,
    desktop: {
      remoteId: identity.externalId,
      relayDeviceId: identity.relayDeviceId,
      storedName: identity.hostedDeviceName,
    },
  };
}

/** Whether the bot install for `(teamId, appId)` exists and is enabled. */
export async function isSlackInstallEnabled(
  teamId: string,
  appId: string,
): Promise<boolean> {
  const row = await PRISMA_SLACK_BOT_INSTALL_STORE.read(teamId, appId);
  return row !== null && row.disabledAt === null;
}

/** The live reads the resolver makes; Postgres and the relay outside tests. */
export interface SlackMentionResolverDeps extends SlackLinkEvaluationDeps {
  readonly readConfig: () => { readonly appId: string } | null;
  readonly isInstallEnabled: (
    teamId: string,
    appId: string,
  ) => Promise<boolean>;
  readonly loadActiveLink: (key: {
    readonly appId: string;
    readonly userTeamId: string;
    readonly slackUserId: string;
  }) => Promise<SlackLinkForEvaluation | null>;
  /** Never rejects; the computers online now, by relay device id and name. */
  readonly readPresence: (
    userId: number,
    timeoutMs: number,
  ) => Promise<readonly { readonly deviceId: string; readonly name: string }[]>;
}

async function loadActiveLinkFromPrisma(key: {
  readonly appId: string;
  readonly userTeamId: string;
  readonly slackUserId: string;
}): Promise<SlackLinkForEvaluation | null> {
  const { prisma } = await import('@/lib/prisma');
  return prisma.slackAccountLink.findFirst({
    where: {
      slackAppId: key.appId,
      slackUserTeamId: key.userTeamId,
      slackUserId: key.slackUserId,
      unlinkedAt: null,
    },
    select: SLACK_LINK_EVALUATION_SELECT,
  });
}

async function readPresenceFromRelay(
  userId: number,
  timeoutMs: number,
): Promise<readonly { readonly deviceId: string; readonly name: string }[]> {
  try {
    const { readComputerPresence } =
      await import('@/lib/mcp-server/remotes/direct/presence');
    return await readComputerPresence(userId, { timeoutMs });
  } catch {
    return [];
  }
}

const PRISMA_RESOLVER_DEPS: SlackMentionResolverDeps = {
  ...DEFAULT_EVALUATION_DEPS,
  readConfig: readSlackLinkConfig,
  isInstallEnabled: isSlackInstallEnabled,
  loadActiveLink: loadActiveLinkFromPrisma,
  readPresence: readPresenceFromRelay,
};

function nonEmptySlackId(value: string | null): string | null {
  return value !== null && isSlackId(value) ? value : null;
}

/** The team rule (decision 10): same install team, or a shared Grid id. */
function passesTeamRule(
  link: SlackLinkForEvaluation,
  input: SlackMentionInput,
): 'same_team' | 'enterprise' | false {
  if (input.installTeamId === link.slackInstallTeamId) return 'same_team';
  const linkEnterprise = nonEmptySlackId(link.slackEnterpriseId);
  const eventEnterprise = nonEmptySlackId(input.enterpriseId);
  if (
    linkEnterprise !== null &&
    eventEnterprise !== null &&
    linkEnterprise === eventEnterprise
  ) {
    return 'enterprise';
  }
  return false;
}

/**
 * Whose computer this Slack user's mention may run on, or why not. See the
 * module comment for the order of checks and the CAN-7607 contract.
 */
export async function resolveSlackMentionTarget(
  input: SlackMentionInput,
  options: {
    readonly now?: Date;
    readonly presenceTimeoutMs?: number;
    readonly deps?: SlackMentionResolverDeps;
  } = {},
): Promise<SlackMentionTarget> {
  const now = options.now ?? new Date();
  const deps = options.deps ?? PRISMA_RESOLVER_DEPS;
  const timeoutMs =
    options.presenceTimeoutMs ?? SLACK_MENTION_PRESENCE_TIMEOUT_MS;

  // 1. Config, and a mention for the app we trust.
  const config = deps.readConfig();
  if (config === null) return { ok: false, reason: 'slack_unavailable' };
  if (input.appId !== config.appId) {
    return { ok: false, reason: 'slack_unavailable' };
  }
  // 2. The install the mention arrived through.
  if (
    !isSlackId(input.installTeamId) ||
    !(await deps.isInstallEnabled(input.installTeamId, input.appId))
  ) {
    return { ok: false, reason: 'not_installed' };
  }
  // 3. The sender's active link.
  if (!isSlackId(input.userTeamId) || !isSlackId(input.slackUserId)) {
    return { ok: false, reason: 'not_linked' };
  }
  const link = await deps.loadActiveLink({
    appId: input.appId,
    userTeamId: input.userTeamId,
    slackUserId: input.slackUserId,
  });
  if (link === null) return { ok: false, reason: 'not_linked' };
  // 4. The team rule.
  const team = passesTeamRule(link, input);
  if (team === false) return { ok: false, reason: 'team_mismatch' };
  // 5. On the enterprise path, the install that authorized the link.
  if (
    team === 'enterprise' &&
    !(await deps.isInstallEnabled(link.slackInstallTeamId, input.appId))
  ) {
    return { ok: false, reason: 'not_installed' };
  }
  // 6–12.
  const evaluation = await evaluateSlackLink(link, { now, deps });
  if (!evaluation.ok) {
    return evaluation.reason === 'connection_paused'
      ? {
          ok: false,
          reason: 'connection_paused',
          connectionExternalId: link.agentConnection.externalId,
        }
      : { ok: false, reason: evaluation.reason };
  }
  // 13. Presence; a failed or slow read is offline, not a refusal.
  const peers = await deps.readPresence(link.userId, timeoutMs).catch(() => []);
  const peer = peers.find(
    (candidate) => candidate.deviceId === evaluation.desktop.relayDeviceId,
  );
  return {
    ok: true,
    userId: link.userId,
    linkId: link.id,
    connection: {
      id: link.agentConnection.id,
      externalId: link.agentConnection.externalId,
    },
    desktop: {
      remoteId: evaluation.desktop.remoteId,
      relayDeviceId: evaluation.desktop.relayDeviceId,
      name:
        peer?.name ?? evaluation.desktop.storedName ?? SLACK_UNNAMED_COMPUTER,
      online: peer !== undefined,
    },
  };
}

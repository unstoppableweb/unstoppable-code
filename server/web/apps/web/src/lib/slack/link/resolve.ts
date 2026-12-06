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
// Steps 6 to 13 are the channel core's (`messaging-channels/core/
// link-evaluation.ts`, CAN-9003); steps 1 to 5 are Slack's own.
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
import type { Prisma } from '../../../../generated/client';
import { isSlackMentionsEnabledFor } from '@/lib/feature-flags/slack-mentions';
import {
  evaluateChannelLink,
  resolveLinkTarget,
  type ChannelLinkEvaluation,
  type ChannelLinkEvaluationDeps,
  type ChannelLinkRefusalReason,
} from '@/lib/messaging-channels/core/link-evaluation';
import {
  isSlackId,
  PRISMA_SLACK_BOT_INSTALL_STORE,
} from '@/lib/slack/bot-installs';
import { readSlackLinkConfig } from '@/lib/slack/config';
import { loadActiveChannelSlackLink } from '../channel-tables/links';
import type { SlackTableMode } from '../channel-tables/mode';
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
export type SlackLinkRefusalReason = ChannelLinkRefusalReason;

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

export type SlackLinkEvaluation = ChannelLinkEvaluation;

export type SlackLinkEvaluationDeps = ChannelLinkEvaluationDeps;

const DEFAULT_EVALUATION_DEPS: SlackLinkEvaluationDeps = {
  isGateOnFor: isSlackMentionsEnabledFor,
};

/**
 * Steps 6 to 12 over one loaded link, run by the channel core
 * (`evaluateChannelLink`) for the Slack first-party client. The settings read
 * calls this for each link, so the panel and the resolver always agree about
 * a link's state.
 */
export async function evaluateSlackLink(
  link: SlackLinkForEvaluation,
  options: {
    readonly now?: Date;
    readonly deps?: SlackLinkEvaluationDeps;
  } = {},
): Promise<SlackLinkEvaluation> {
  return evaluateChannelLink(link, {
    firstPartyClientId: SLACK_FIRST_PARTY_CLIENT_ID,
    deps: options.deps ?? DEFAULT_EVALUATION_DEPS,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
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

const CHANNEL_RESOLVER_DEPS: SlackMentionResolverDeps = {
  ...PRISMA_RESOLVER_DEPS,
  loadActiveLink: loadActiveChannelSlackLink,
};

/**
 * The resolver's reads for one job's table set (CAN-9008): the link it
 * answers with carries that set's link id, which the job then writes.
 */
export function slackResolverDepsFor(
  mode: SlackTableMode,
): SlackMentionResolverDeps {
  return mode === 'channel' ? CHANNEL_RESOLVER_DEPS : PRISMA_RESOLVER_DEPS;
}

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
  // 6–13: the channel core's link evaluation and presence read.
  return resolveLinkTarget(link, {
    firstPartyClientId: SLACK_FIRST_PARTY_CLIENT_ID,
    deps,
    now,
    presenceTimeoutMs: timeoutMs,
  });
}

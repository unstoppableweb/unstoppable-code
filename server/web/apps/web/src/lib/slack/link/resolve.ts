import 'server-only';
import { isSlackMentionsEnabledFor } from '@/lib/feature-flags/slack-mentions';
import {
  evaluateChannelLink,
  resolveLinkTarget,
  type ChannelLinkEvaluation,
  type ChannelLinkEvaluationDeps,
  type ChannelLinkEvaluationInput,
  type ChannelLinkRefusalReason,
} from '@/lib/messaging-channels/core/link-evaluation';
import {
  isSlackId,
  PRISMA_SLACK_BOT_INSTALL_STORE,
} from '@/lib/slack/bot-installs';
import { readSlackLinkConfig } from '@/lib/slack/config';
import { loadActiveChannelSlackLink } from '../channel-tables/links';
import { SLACK_UNNAMED_COMPUTER } from './computer-name';
import { SLACK_FIRST_PARTY_CLIENT_ID } from './first-party-client';

export { SLACK_UNNAMED_COMPUTER };

export const SLACK_MENTION_PRESENCE_TIMEOUT_MS = 1_500;

export interface SlackMentionInput {
  readonly appId: string;
  readonly installTeamId: string;
  readonly userTeamId: string;
  readonly slackUserId: string;
  readonly enterpriseId: string | null;
}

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
  | {
      readonly ok: false;
      readonly reason: 'connection_paused';
      readonly connectionExternalId: string;
    };

export type SlackLinkForEvaluation = ChannelLinkEvaluationInput & {
  readonly id: number;
  readonly externalId: string;
  readonly slackInstallTeamId: string;
  readonly slackAppId: string;
  readonly slackUserTeamId: string;
  readonly slackUserId: string;
  readonly slackEnterpriseId: string | null;
  readonly slackTeamName: string;
  readonly linkedAt: Date;
};

export type SlackLinkEvaluation = ChannelLinkEvaluation;

export type SlackLinkEvaluationDeps = ChannelLinkEvaluationDeps;

const DEFAULT_EVALUATION_DEPS: SlackLinkEvaluationDeps = {
  isGateOnFor: isSlackMentionsEnabledFor,
};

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

export async function isSlackInstallEnabled(
  teamId: string,
  appId: string,
): Promise<boolean> {
  const row = await PRISMA_SLACK_BOT_INSTALL_STORE.read(teamId, appId);
  return row !== null && row.disabledAt === null;
}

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
  readonly readPresence: (
    userId: number,
    timeoutMs: number,
  ) => Promise<readonly { readonly deviceId: string; readonly name: string }[]>;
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

const RESOLVER_DEPS: SlackMentionResolverDeps = {
  ...DEFAULT_EVALUATION_DEPS,
  readConfig: readSlackLinkConfig,
  isInstallEnabled: isSlackInstallEnabled,
  loadActiveLink: loadActiveChannelSlackLink,
  readPresence: readPresenceFromRelay,
};

function nonEmptySlackId(value: string | null): string | null {
  return value !== null && isSlackId(value) ? value : null;
}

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

export async function resolveSlackMentionTarget(
  input: SlackMentionInput,
  options: {
    readonly now?: Date;
    readonly presenceTimeoutMs?: number;
    readonly deps?: SlackMentionResolverDeps;
  } = {},
): Promise<SlackMentionTarget> {
  const now = options.now ?? new Date();
  const deps = options.deps ?? RESOLVER_DEPS;
  const timeoutMs =
    options.presenceTimeoutMs ?? SLACK_MENTION_PRESENCE_TIMEOUT_MS;

  const config = deps.readConfig();
  if (config === null) return { ok: false, reason: 'slack_unavailable' };
  if (input.appId !== config.appId) {
    return { ok: false, reason: 'slack_unavailable' };
  }
  if (
    !isSlackId(input.installTeamId) ||
    !(await deps.isInstallEnabled(input.installTeamId, input.appId))
  ) {
    return { ok: false, reason: 'not_installed' };
  }
  if (!isSlackId(input.userTeamId) || !isSlackId(input.slackUserId)) {
    return { ok: false, reason: 'not_linked' };
  }
  const link = await deps.loadActiveLink({
    appId: input.appId,
    userTeamId: input.userTeamId,
    slackUserId: input.slackUserId,
  });
  if (link === null) return { ok: false, reason: 'not_linked' };
  const team = passesTeamRule(link, input);
  if (team === false) return { ok: false, reason: 'team_mismatch' };
  if (
    team === 'enterprise' &&
    !(await deps.isInstallEnabled(link.slackInstallTeamId, input.appId))
  ) {
    return { ok: false, reason: 'not_installed' };
  }
  return resolveLinkTarget(link, {
    firstPartyClientId: SLACK_FIRST_PARTY_CLIENT_ID,
    deps,
    now,
    presenceTimeoutMs: timeoutMs,
  });
}

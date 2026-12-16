// ---------------------------------------------------------------------------
// Whose computer may a channel identity's message run on? (CAN-7606,
// generalized by CAN-9003.)
//
// A link joins one app identity to one account and one computer, through a
// first-party agent connection. The evaluation reads everything live and
// refuses on any miss, in this order:
//   1. the channel's gate, for the link's own account (`not_enabled`);
//   2. an active, personal account (`account_inactive`);
//   3. the connection and computer belong to the link's account, the
//      connection's client is the channel's first-party client, enabled,
//      active, unexpired and not paused or revoked, and its policy still
//      selects the linked computer (`connection_*`, `client_disabled`);
//   4. the computer is still paired for agents (`desktop_unpaired`).
// Presence then sets `online`; a failed or slow presence read is offline,
// never a refusal. An adapter adds only its own precondition checks (Slack:
// the app config, the install and the team rule) before these.
//
// Call it immediately before opening the Orchestrator session, not when the
// job is enqueued, so pause and remove stop the next dispatch.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  AgentConnectionStatus,
  OAuthClientKind,
  type Prisma,
} from '../../../../generated/client';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { parseStoredConnectionPolicy } from '@/lib/oauth-server/connection-policy-shape';
import {
  fromPrismaMcpServer,
  isConnectionEffectivelyExpired,
} from '@/lib/oauth-server/contract';
import { CHANNEL_UNNAMED_COMPUTER } from './contract';
import type { ChannelTarget } from './ports';

/** How long the presence read may take before the computer reads offline. */
export const CHANNEL_PRESENCE_TIMEOUT_MS = 1_500;

/** Why an active link can't carry a message. */
export type ChannelLinkRefusalReason =
  | 'not_enabled'
  | 'account_inactive'
  | 'connection_invalid'
  | 'client_disabled'
  | 'connection_paused'
  | 'connection_revoked'
  | 'connection_expired'
  | 'desktop_unpaired';

/** Everything the evaluation reads, loaded with a link in one query. */
export const CHANNEL_LINK_EVALUATION_SELECT = {
  id: true,
  externalId: true,
  userId: true,
  channel: true,
  realm: true,
  externalUserId: true,
  enterpriseId: true,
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
      // personal-org-memberships: authorization -- the channel gate targets flags with the same membership projection API authentication uses.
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
} satisfies Prisma.ChannelAccountLinkSelect;

export type ChannelLinkForEvaluation = Prisma.ChannelAccountLinkGetPayload<{
  select: typeof CHANNEL_LINK_EVALUATION_SELECT;
}>;

/**
 * The parts of a link the evaluation reads. Slack's own link row, loaded
 * with the same relation selections, has the same shape.
 */
export type ChannelLinkEvaluationInput = Pick<
  ChannelLinkForEvaluation,
  'userId' | 'user' | 'agentConnection' | 'agentRemoteIdentity'
>;

export type ChannelLinkEvaluation =
  | {
      readonly ok: true;
      readonly desktop: {
        readonly remoteId: string;
        readonly relayDeviceId: string;
        readonly storedName: string | null;
      };
    }
  | { readonly ok: false; readonly reason: ChannelLinkRefusalReason };

export interface ChannelLinkEvaluationDeps {
  readonly isGateOnFor: (
    user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
  ) => Promise<boolean>;
}

/**
 * The gate for a channel with no rollout flag (Telegram, Discord): any
 * signed-in account. A guest never uses a channel.
 */
export function signedInChannelGate(user: {
  readonly isAnonymous: boolean;
}): Promise<boolean> {
  return Promise.resolve(!user.isAnonymous);
}

/** The flag user of a link's account, as the channel gate reads it. */
export function flagUserOf(
  user: ChannelLinkEvaluationInput['user'],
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
  connection: ChannelLinkEvaluationInput['agentConnection'],
  remoteId: string,
): boolean {
  const server = fromPrismaMcpServer(connection.server);
  if (server !== 'tasks') return false;
  const parsed = parseStoredConnectionPolicy(connection.policy, server);
  if (!parsed.ok) return false;
  const connected = parsed.value.hosts.connected;
  return connected.mode === 'all' || connected.remoteIds.includes(remoteId);
}

/**
 * The account, connection and computer checks over one loaded link. A
 * settings read calls this for each link, so the panel and the resolver
 * always agree about a link's state.
 */
export async function evaluateChannelLink(
  link: ChannelLinkEvaluationInput,
  options: {
    /** The channel's first-party OAuth client id. */
    readonly firstPartyClientId: string;
    readonly deps: ChannelLinkEvaluationDeps;
    readonly now?: Date;
  },
): Promise<ChannelLinkEvaluation> {
  const now = options.now ?? new Date();
  const {
    user,
    agentConnection: connection,
    agentRemoteIdentity: identity,
  } = link;

  // The gate, for the link's own account.
  if (!(await options.deps.isGateOnFor(flagUserOf(user)))) {
    return { ok: false, reason: 'not_enabled' };
  }
  // An active, personal account.
  if (user.status !== 'ACTIVE' || user.isAnonymous || user.isServiceAccount) {
    return { ok: false, reason: 'account_inactive' };
  }
  // The connection and the computer both belong to the link's account.
  if (connection.userId !== link.userId || identity.userId !== link.userId) {
    return { ok: false, reason: 'connection_invalid' };
  }
  // The channel's first-party client, enabled.
  const client = connection.oauthClient;
  if (
    client.clientId !== options.firstPartyClientId ||
    client.kind !== OAuthClientKind.FIRST_PARTY
  ) {
    return { ok: false, reason: 'connection_invalid' };
  }
  if (!client.isEnabled) return { ok: false, reason: 'client_disabled' };
  // Active and not effectively expired.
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
  // The policy parses and still selects the linked computer.
  if (!policySelectsRemote(connection, identity.externalId)) {
    return { ok: false, reason: 'connection_invalid' };
  }
  // The computer is still paired for agents.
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

/** The computers online now, by relay device id and name. Never rejects. */
export type ChannelPresenceRead = (
  userId: number,
  timeoutMs: number,
) => Promise<readonly { readonly deviceId: string; readonly name: string }[]>;

/** A channel resolver's answer over the channel-neutral link table. */
export type ChannelLinkTarget =
  | Extract<ChannelTarget, { ok: true }>
  | {
      readonly ok: false;
      readonly reason: Exclude<
        ChannelLinkRefusalReason | 'not_linked',
        'connection_paused'
      >;
    }
  | {
      readonly ok: false;
      readonly reason: 'connection_paused';
      readonly connectionExternalId: string;
    };

/**
 * Evaluates one loaded link and reads presence: the linked computer, or why
 * not. `link` is null when the identity has no active link.
 */
export async function resolveLinkTarget(
  link: (ChannelLinkEvaluationInput & { readonly id: number }) | null,
  options: {
    readonly firstPartyClientId: string;
    readonly deps: ChannelLinkEvaluationDeps & {
      readonly readPresence: ChannelPresenceRead;
    };
    readonly now?: Date;
    readonly presenceTimeoutMs?: number;
  },
): Promise<ChannelLinkTarget> {
  if (link === null) return { ok: false, reason: 'not_linked' };
  const evaluation = await evaluateChannelLink(link, options);
  if (!evaluation.ok) {
    return evaluation.reason === 'connection_paused'
      ? {
          ok: false,
          reason: 'connection_paused',
          connectionExternalId: link.agentConnection.externalId,
        }
      : { ok: false, reason: evaluation.reason };
  }
  // Presence; a failed or slow read is offline, not a refusal.
  const peers = await options.deps
    .readPresence(
      link.userId,
      options.presenceTimeoutMs ?? CHANNEL_PRESENCE_TIMEOUT_MS,
    )
    .catch(() => []);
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
        peer?.name ?? evaluation.desktop.storedName ?? CHANNEL_UNNAMED_COMPUTER,
      online: peer !== undefined,
    },
  };
}

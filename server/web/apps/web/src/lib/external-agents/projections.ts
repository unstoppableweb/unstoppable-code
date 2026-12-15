import type {
  ExternalAgentAccessGroup,
  ExternalAgentActivityItem,
  ExternalAgentConfirmationClass,
  ExternalAgentConfirmationMode,
  ExternalAgentConnectionDetail,
  ExternalAgentConnectionSummary,
  ExternalAgentNotice,
  ExternalAgentOrganization,
} from '@canopy/protocol/external-agents';
import { CONFIRMATION_CLASSES_BY_SERVER } from './confirmation-classes';
import {
  AgentConnectionEventType,
  type Prisma,
} from '../../../generated/client';
import {
  fromPrismaConnectionStatus,
  fromPrismaMcpServer,
  isCanonicalUuid,
  isConnectionEffectivelyExpired,
  MAX_TOOLS_PER_CONNECTION,
  SERVER_TOOL_GROUPS,
  type ConnectionPolicy,
} from '@/lib/oauth-server/contract';
import { catalogForServer } from '@/lib/mcp-server/catalog';
import {
  findPreRegisteredClient,
  textContentCompatibilityEnabled,
} from '@/lib/oauth-server/pre-registered-clients';
import { channelLinkFirstPartyChannelOf } from '@/lib/messaging-channels/first-party-clients';
import { externalAgentAccessFromPolicy } from './policy';

export { CONFIRMATION_CLASSES_BY_SERVER };

export const EXTERNAL_AGENT_CONNECTION_INCLUDE = {
  oauthClient: { select: { clientId: true, domain: true, kind: true } },
} satisfies Prisma.AgentConnectionInclude;

export type ExternalAgentConnectionRecord = Prisma.AgentConnectionGetPayload<{
  include: typeof EXTERNAL_AGENT_CONNECTION_INCLUDE;
}>;

export type ExternalAgentEventRecord = {
  eventType: AgentConnectionEventType;
  agentConnectionId: number;
  createdAt: Date;
  toolName: string | null;
  details: Prisma.JsonValue;
};

export type ExternalAgentOrganizationRecord = {
  id: string;
  name: string;
  role: string;
  personal: boolean;
};

const GROUP_COPY: Record<
  (typeof SERVER_TOOL_GROUPS)[keyof typeof SERVER_TOOL_GROUPS][number],
  { label: string; description: string }
> = {
  account: {
    label: 'Account',
    description: 'Your profile, public profile and notification settings.',
  },
  digests: {
    label: 'Digests',
    description:
      'Digests and digest settings. Requesting a new digest spends AI credits.',
  },
  usage: {
    label: 'Usage',
    description:
      'Usage and cost, AI credit balance, and what your plan allows.',
  },
  billing: {
    label: 'Billing',
    description: 'Plan, invoices and payment history.',
  },
  org: {
    label: 'Organizations',
    description:
      'Members, teams, invitations, settings and projects. Inviting someone sends them an email.',
  },
  library: {
    label: 'Library',
    description: 'Skills, agents, pipelines, plugins and collections.',
  },
  work: {
    label: 'Work records',
    description: 'The Feed, plans, shared runs and their comments.',
  },
  memory: {
    label: 'Memory',
    description: 'Search organization memory and read what it holds.',
  },
  tasks: {
    label: 'Tasks',
    description:
      'Projects and tasks in the cloud or on the devices you choose below. Starting or continuing a task spends AI credits.',
  },
};

function dashboardStatus(
  connection: Pick<ExternalAgentConnectionRecord, 'status' | 'expiresAt'>,
  now: Date,
): ExternalAgentConnectionSummary['status'] | null {
  const status = fromPrismaConnectionStatus(connection.status);
  if (status === 'revoked') return null;
  if (status === 'expired' || isConnectionEffectivelyExpired(connection, now)) {
    return 'expired';
  }
  return status;
}

function policyAccessSummary(
  policy: ConnectionPolicy,
  server: ReturnType<typeof fromPrismaMcpServer>,
): ExternalAgentConnectionSummary['access'] {
  const groups = SERVER_TOOL_GROUPS[server];
  const read = groups.filter((group) => policy.groups[group] === 'read');
  const write = groups.filter(
    (group) =>
      policy.groups[group] === 'write' ||
      policy.groups[group] === 'destructive',
  );
  const destructive = groups.filter(
    (group) => policy.groups[group] === 'destructive',
  );

  return {
    read,
    write,
    destructive,
    organizations:
      server === 'tasks'
        ? null
        : policy.organizations.mode === 'all'
          ? 'all'
          : policy.organizations.organizationIds.length,
    desktops:
      server === 'account'
        ? null
        : policy.hosts.connected.mode === 'all'
          ? 'all'
          : policy.hosts.connected.remoteIds.length,
    managed: server === 'account' ? null : policy.hosts.managed,
  };
}

function firstPartyClientField(
  connection: Pick<ExternalAgentConnectionRecord, 'oauthClient'>,
): Pick<ExternalAgentConnectionSummary, 'firstPartyClient'> {
  const channel = channelLinkFirstPartyChannelOf(connection.oauthClient);
  return channel === null ? {} : { firstPartyClient: channel };
}

export function projectExternalAgentConnectionSummary(input: {
  connection: ExternalAgentConnectionRecord;
  policy: ConnectionPolicy;
  now: Date;
}): ExternalAgentConnectionSummary | null {
  const status = dashboardStatus(input.connection, input.now);
  const server = fromPrismaMcpServer(input.connection.server);
  if (
    status === null ||
    externalAgentAccessFromPolicy(input.policy, server) === null
  ) {
    return null;
  }

  return {
    id: input.connection.externalId,
    server,
    clientName: input.connection.clientName,
    label: input.connection.label,
    verified: input.connection.verified,
    status,
    createdAt: input.connection.createdAt.toISOString(),
    lastUsedAt: input.connection.lastUsedAt?.toISOString() ?? null,
    expiresAt: input.connection.expiresAt?.toISOString() ?? null,
    access: policyAccessSummary(input.policy, server),
    ...firstPartyClientField(input.connection),
  };
}

/**
 * A connection the product itself owns (CAN-7606 `canopy:slack`, CAN-9005
 * `canopy:telegram`): its access is fixed, so the access editor is hidden
 * and an access update is refused.
 */
export function isFirstPartyExternalAgentConnection(
  connection: Pick<ExternalAgentConnectionRecord, 'oauthClient'>,
): boolean {
  return channelLinkFirstPartyChannelOf(connection.oauthClient) !== null;
}

export function projectExternalAgentAccessGroups(
  server: ReturnType<typeof fromPrismaMcpServer>,
): ExternalAgentAccessGroup[] {
  const catalog = catalogForServer(server);
  return SERVER_TOOL_GROUPS[server].map((id) => {
    const copy = GROUP_COPY[id];
    const destructiveTools = catalog
      .filter((entry) => entry.group === id && entry.access === 'destructive')
      .map((entry) => entry.name);
    const tools = catalog.flatMap((entry) => {
      if (entry.group !== id || entry.access === 'destructive') return [];
      return [
        {
          name: entry.name,
          title: entry.title,
          access: entry.access,
          defaultOff: entry.markers.defaultOff,
          markers: {
            spendsCredits: entry.markers.spendsCredits,
            sendsEmail: entry.markers.sendsEmail,
            publicEffect: entry.markers.publicEffect,
            actsOnRemote: entry.markers.actsOnRemote,
          },
          hosts: entry.hostSupport,
        },
      ];
    });
    return {
      id,
      label: copy.label,
      description: copy.description,
      writable: catalog.some(
        (entry) => entry.group === id && entry.access === 'write',
      ),
      destructive: destructiveTools.length > 0,
      destructiveTools,
      writeUnavailableReason:
        id === 'billing' ? 'Agents can never change billing' : null,
      minimum: id === 'account' ? 'read' : 'off',
      unavailableReason: null,
      tools,
    };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(
  record: Record<string, unknown>,
  field: string,
): string | null {
  const value = record[field];
  return typeof value === 'string' && isCanonicalUuid(value) ? value : null;
}

function projectActivityTargets(
  value: unknown,
  visibleOrganizationNames: ReadonlyMap<string, string>,
): ExternalAgentActivityItem['targets'] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((target): ExternalAgentActivityItem['targets'] => {
    if (!isRecord(target) || typeof target.kind !== 'string') return [];
    switch (target.kind) {
      case 'organization': {
        const id = stringField(target, 'organizationId');
        return id === null
          ? []
          : [
              {
                kind: 'organization',
                id,
                label: visibleOrganizationNames.get(id) ?? null,
              },
            ];
      }
      case 'project': {
        const id = stringField(target, 'projectId');
        return id === null ? [] : [{ kind: 'project', id, label: null }];
      }
      case 'remote': {
        const id = stringField(target, 'remoteId');
        return id === null ? [] : [{ kind: 'remote', id, label: null }];
      }
      case 'task': {
        const id = stringField(target, 'taskId');
        return id === null ? [] : [{ kind: 'task', id, label: null }];
      }
      default:
        return [];
    }
  });
}

export function projectExternalAgentActivity(input: {
  events: readonly ExternalAgentEventRecord[];
  server: ReturnType<typeof fromPrismaMcpServer>;
  organizations: readonly ExternalAgentOrganizationRecord[];
}): ExternalAgentActivityItem[] {
  const titles = new Map(
    catalogForServer(input.server).map((entry) => [entry.name, entry.title]),
  );
  const visibleOrganizationNames = new Map(
    input.organizations.map((organization) => [
      organization.id,
      organization.name,
    ]),
  );

  return input.events.flatMap((event): ExternalAgentActivityItem[] => {
    if (event.toolName === null) return [];
    const details = isRecord(event.details) ? event.details : {};
    const outcomeCode =
      typeof details.outcomeCode === 'string' ? details.outcomeCode : null;
    return [
      {
        at: event.createdAt.toISOString(),
        tool: event.toolName,
        toolTitle: titles.get(event.toolName) ?? null,
        targets: projectActivityTargets(
          details.targets,
          visibleOrganizationNames,
        ),
        outcome: outcomeCode === 'ok' ? 'success' : 'error',
        outcomeCode: outcomeCode === 'ok' ? null : outcomeCode,
      },
    ];
  });
}

function projectConfirmation(
  policy: ConnectionPolicy,
): Record<ExternalAgentConfirmationClass, ExternalAgentConfirmationMode> {
  return {
    profile: policy.confirmation.profile,
    settings: policy.confirmation.settings,
    membership: policy.confirmation.membership,
    sharing: policy.confirmation.sharing,
    content: policy.confirmation.content,
    task: policy.confirmation.task,
    pipeline: policy.confirmation.pipeline,
  };
}

export function projectExternalAgentConnectionDetail(input: {
  connection: ExternalAgentConnectionRecord;
  policy: ConnectionPolicy;
  organizations: readonly ExternalAgentOrganization[];
  activity: ExternalAgentActivityItem[];
  now: Date;
}): ExternalAgentConnectionDetail | null {
  const summary = projectExternalAgentConnectionSummary(input);
  const current = externalAgentAccessFromPolicy(
    input.policy,
    fromPrismaMcpServer(input.connection.server),
  );
  const curatedClient = findPreRegisteredClient(
    input.connection.oauthClient.clientId,
  );
  const callback = URL.canParse(input.connection.redirectUri)
    ? new URL(input.connection.redirectUri)
    : null;
  if (summary === null || current === null || callback === null) return null;

  return {
    ...summary,
    revision: input.connection.revision,
    from:
      input.connection.metadataDocumentHost ?? curatedClient?.domain ?? null,
    returnsTo: callback.host,
    loopback:
      callback.hostname === '127.0.0.1' ||
      callback.hostname.toLowerCase() === 'localhost',
    groups: projectExternalAgentAccessGroups(summary.server),
    current,
    organizations: summary.server === 'account' ? [...input.organizations] : [],
    // Always true; kept on the wire so older clients keep parsing it.
    remoteControlEnabled: true,
    maxTools: MAX_TOOLS_PER_CONNECTION,
    activity: input.activity.slice(0, 50),
    confirmationClasses: [...CONFIRMATION_CLASSES_BY_SERVER[summary.server]],
    confirmation: projectConfirmation(input.policy),
    waiting: [],
    textContentCompatibility: textContentCompatibilityEnabled(
      input.policy.textContentCompatibility,
      input.connection.oauthClient.clientId,
    ),
  };
}

type ExternalAgentNoticeConnection = Pick<
  ExternalAgentConnectionRecord,
  'id' | 'externalId' | 'server' | 'clientName' | 'label'
>;

export function projectExternalAgentNotices(input: {
  events: readonly ExternalAgentEventRecord[];
  connections: readonly ExternalAgentNoticeConnection[];
  now: Date;
}): ExternalAgentNotice[] {
  const connectionById = new Map(
    input.connections.map((connection) => [connection.id, connection]),
  );
  const cutoff = input.now.getTime() - 24 * 60 * 60 * 1000;

  return input.events.flatMap((event): ExternalAgentNotice[] => {
    const connection = connectionById.get(event.agentConnectionId);
    const timestamp = event.createdAt.getTime();
    if (!connection || timestamp < cutoff || timestamp > input.now.getTime()) {
      return [];
    }

    let kind: ExternalAgentNotice['kind'];
    if (event.eventType === AgentConnectionEventType.CONNECTION_CREATED) {
      kind = 'connected';
    } else if (event.eventType === AgentConnectionEventType.POLICY_CHANGED) {
      const details = isRecord(event.details) ? event.details : {};
      if (details.accessWidened !== true) return [];
      kind = 'widened';
    } else {
      return [];
    }

    return [
      {
        kind,
        connectionId: connection.externalId,
        clientName: connection.clientName,
        label: connection.label,
        server: fromPrismaMcpServer(connection.server),
        at: event.createdAt.toISOString(),
      },
    ];
  });
}

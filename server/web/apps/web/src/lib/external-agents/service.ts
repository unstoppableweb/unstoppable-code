import type {
  ExternalAgentAccessUpdate,
  ExternalAgentConnectionDetail,
  ExternalAgentConnectionSummary,
  ExternalAgentServer,
  ExternalAgentsOverview,
} from '@canopy/protocol/external-agents';
import { EXTERNAL_AGENT_ORGANIZATION_NOT_ALLOWED_REASON } from '@canopy/protocol/external-agents';
import {
  AgentConnectionEventType,
  AgentConnectionStatus,
} from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isMcpRemoteControlEnabledForBrowserUser } from '@/lib/feature-flags/mcp-server';
import {
  CONNECTION_POLICY_SCHEMA_VERSION,
  fromPrismaMcpServer,
  isAgentConnectionBrand,
  isCanonicalUuid,
  isConnectionEffectivelyExpired,
  storeError,
  type ConnectionPolicy,
  type OAuthStoreErrorCode,
} from '@/lib/oauth-server/contract';
import { findPreRegisteredClient } from '@/lib/oauth-server/pre-registered-clients';
import { parseStoredConnectionPolicy } from '@/lib/oauth-server/connection-policy-shape';
import { validateConnectionPolicy } from '@/lib/oauth-server/connection-policy';
import {
  pauseConnection,
  resumeConnection,
  revokeConnectionInTx,
  updateConnectionPolicy as storeUpdateConnectionPolicy,
} from '@/lib/oauth-server/connections';
import { unlinkSlackLinkForConnectionInTx } from '@/lib/slack/link/unlink';
import { unlinkChannelLinkForConnectionInTx } from '@/lib/messaging-channels/channel-links';
import { listOrganizationsForUser } from '@/lib/teams/team-service';
import { readExternalAgentAccess } from '@/lib/oauth-server/organization-inclusions';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import { boundedExternalAgentName } from '@/lib/mcp-server/sender-name';
import { externalAgentsEnabledForBrowserUser } from './access';
import {
  isExternalAgentAccessWidened,
  replaceExternalAgentPolicy,
} from './policy';
import {
  EXTERNAL_AGENT_CONNECTION_INCLUDE,
  isFirstPartyExternalAgentConnection,
  projectExternalAgentActivity,
  projectExternalAgentConnectionDetail,
  projectExternalAgentConnectionSummary,
  projectExternalAgentNotices,
  type ExternalAgentConnectionRecord,
  type ExternalAgentEventRecord,
} from './projections';
import { sendExternalAgentNotice } from './notices';
import { listExternalAgentWaitingActions } from './pending-actions';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('external-agents');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLegacyTasksPolicy(
  server: ExternalAgentServer,
  value: unknown,
): boolean {
  if (server !== 'tasks' || !isRecord(value)) return false;
  return (
    typeof value.schemaVersion === 'number' &&
    value.schemaVersion < CONNECTION_POLICY_SCHEMA_VERSION
  );
}

export type ExternalAgentsUser = BrowserFeatureFlagUser & {
  id: number;
  externalId: string;
};

export type ExternalAgentsServiceResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: ExternalAgentsServiceError;
    };

/**
 * `failed_precondition`: the connection's access is fixed, because the
 * product itself owns it (the CAN-7606 Slack connection).
 */
type ExternalAgentsServiceError =
  | 'not_found'
  | 'conflict'
  | 'expired'
  | 'invalid_policy'
  | 'failed_precondition';

function success<T>(value: T): ExternalAgentsServiceResult<T> {
  return { ok: true, value };
}

function failure<T>(
  error: ExternalAgentsServiceError,
): ExternalAgentsServiceResult<T> {
  return { ok: false, error };
}

function serviceErrorForStore(
  error: OAuthStoreErrorCode,
): 'not_found' | 'conflict' | 'expired' | 'invalid_policy' {
  switch (error) {
    case 'not_found':
      return 'not_found';
    case 'conflict':
      return 'conflict';
    case 'failed_precondition':
      return 'expired';
    default:
      return 'invalid_policy';
  }
}

async function findOwnedConnection(
  user: ExternalAgentsUser,
  connectionId: string,
): Promise<ExternalAgentConnectionRecord | null> {
  // externalId is a @db.Uuid column; a malformed path id would raise instead
  // of matching nothing.
  if (!isCanonicalUuid(connectionId)) return null;
  const connection = await prisma.agentConnection.findFirst({
    where: {
      externalId: connectionId,
      userId: user.id,
      status: { not: AgentConnectionStatus.REVOKED },
    },
    include: EXTERNAL_AGENT_CONNECTION_INCLUDE,
  });
  if (
    connection === null ||
    isLegacyTasksPolicy(
      fromPrismaMcpServer(connection.server),
      connection.policy,
    )
  ) {
    return null;
  }
  return connection;
}

function parsedPolicy(
  connection: ExternalAgentConnectionRecord,
): { server: ExternalAgentServer; policy: ConnectionPolicy } | null {
  const server = fromPrismaMcpServer(connection.server);
  const result = parseStoredConnectionPolicy(connection.policy, server);
  return result.ok ? { server, policy: result.value } : null;
}

function projectedSummary(
  connection: ExternalAgentConnectionRecord,
  policy: ConnectionPolicy,
  now: Date,
): ExternalAgentConnectionSummary | null {
  return projectExternalAgentConnectionSummary({ connection, policy, now });
}

async function detailForConnection(input: {
  user: ExternalAgentsUser;
  connection: ExternalAgentConnectionRecord;
  now: Date;
}): Promise<ExternalAgentsServiceResult<ExternalAgentConnectionDetail>> {
  const parsed = parsedPolicy(input.connection);
  if (!parsed) return failure('invalid_policy');

  const [remoteControlEnabled, memberships, activityEvents] = await Promise.all(
    [
      isMcpRemoteControlEnabledForBrowserUser(input.user),
      parsed.server === 'account'
        ? listOrganizationsForUser({ id: input.user.id })
        : Promise.resolve([]),
      prisma.agentConnectionEvent.findMany({
        where: {
          agentConnectionId: input.connection.id,
          eventType: AgentConnectionEventType.MCP_CALL_COMPLETED,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 50,
      }),
    ],
  );

  const externalAgentAccess =
    parsed.server === 'account' && memberships.length > 0
      ? await readExternalAgentAccess(
          prisma,
          memberships.map((membership) => membership.id),
        )
      : new Map<string, 'allowed' | 'read_only' | 'not_allowed'>();
  const organizations = memberships.map((membership) => ({
    id: membership.id,
    name: membership.name,
    roleLine:
      membership.role === 'OWNER'
        ? 'You are the owner.'
        : membership.role === 'ADMIN'
          ? 'You are an admin.'
          : 'You are a member.',
    personal:
      input.user.personalOrganizationExternalId !== undefined &&
      input.user.personalOrganizationExternalId !== null &&
      membership.id === input.user.personalOrganizationExternalId,
    unavailableReason:
      membership.id !== input.user.personalOrganizationExternalId &&
      externalAgentAccess.get(membership.id) === 'not_allowed'
        ? EXTERNAL_AGENT_ORGANIZATION_NOT_ALLOWED_REASON
        : null,
  }));
  const activity = projectExternalAgentActivity({
    events: activityEvents,
    server: parsed.server,
    organizations: memberships.map((membership) => ({
      id: membership.id,
      name: membership.name,
      role: membership.role,
      personal:
        input.user.personalOrganizationExternalId !== undefined &&
        input.user.personalOrganizationExternalId !== null &&
        membership.id === input.user.personalOrganizationExternalId,
    })),
  });
  const detail = projectExternalAgentConnectionDetail({
    connection: input.connection,
    policy: parsed.policy,
    remoteControlEnabled,
    organizations,
    activity,
    now: input.now,
  });
  return detail === null ? failure('invalid_policy') : success(detail);
}

/** The signed-in owner’s canonical dashboard overview for the active brand. */
export async function getExternalAgentsOverview(input: {
  user: ExternalAgentsUser;
  identity: import('@/lib/oauth-server/issuer').OAuthServerIdentity;
  now?: Date;
}): Promise<ExternalAgentsServiceResult<ExternalAgentsOverview>> {
  if (!(await externalAgentsEnabledForBrowserUser(input.user))) {
    return failure('not_found');
  }

  const now = input.now ?? new Date();
  const storedConnections = await prisma.agentConnection.findMany({
    where: {
      userId: input.user.id,
      brand: input.identity.brand,
      issuerUrl: input.identity.issuer.issuerUrl,
      status: { not: AgentConnectionStatus.REVOKED },
    },
    include: EXTERNAL_AGENT_CONNECTION_INCLUDE,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  const connections = storedConnections.filter(
    (connection) =>
      !isLegacyTasksPolicy(
        fromPrismaMcpServer(connection.server),
        connection.policy,
      ),
  );
  const summaries: ExternalAgentConnectionSummary[] = [];
  for (const connection of connections) {
    const parsed = parsedPolicy(connection);
    if (!parsed) return failure('invalid_policy');
    const summary = projectedSummary(connection, parsed.policy, now);
    if (summary === null) return failure('invalid_policy');
    summaries.push(summary);
  }

  const events: ExternalAgentEventRecord[] =
    connections.length === 0
      ? []
      : await prisma.agentConnectionEvent.findMany({
          where: {
            agentConnectionId: { in: connections.map(({ id }) => id) },
            eventType: {
              in: [
                AgentConnectionEventType.CONNECTION_CREATED,
                AgentConnectionEventType.POLICY_CHANGED,
              ],
            },
            createdAt: {
              gte: new Date(now.getTime() - 24 * 60 * 60 * 1000),
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });
  const cursorClient = findPreRegisteredClient('cursor');
  if (cursorClient === null) return failure('invalid_policy');
  const waiting = await listExternalAgentWaitingActions({
    user: input.user,
    now,
  });
  if (!waiting.ok) return failure(waiting.error);

  return success({
    notices: projectExternalAgentNotices({ events, connections, now }),
    waiting: waiting.value,
    servers: [
      { server: 'account', url: input.identity.resources.account },
      { server: 'tasks', url: input.identity.resources.tasks },
    ],
    cursorClientId: cursorClient.clientId,
    connections: summaries,
  });
}

export async function getExternalAgentConnection(input: {
  user: ExternalAgentsUser;
  connectionId: string;
  now?: Date;
}): Promise<ExternalAgentsServiceResult<ExternalAgentConnectionDetail>> {
  if (!(await externalAgentsEnabledForBrowserUser(input.user))) {
    return failure('not_found');
  }
  const connection = await findOwnedConnection(input.user, input.connectionId);
  if (connection === null) return failure('not_found');
  const now = input.now ?? new Date();
  const detail = await detailForConnection({
    user: input.user,
    connection,
    now,
  });
  if (!detail.ok) return detail;
  const waiting = await listExternalAgentWaitingActions({
    user: input.user,
    connectionId: connection.id,
    now,
  });
  if (!waiting.ok) return failure(waiting.error);
  return success({ ...detail.value, waiting: waiting.value });
}

function expiryForUpdate(
  update: ExternalAgentAccessUpdate,
  existing: string | null,
  now: Date,
): string | null | undefined {
  switch (update.expiry.kind) {
    case 'keep':
      return existing;
    case 'never':
      return null;
    case 'days':
      if (!Number.isInteger(update.expiry.days)) return undefined;
      return new Date(
        now.getTime() + update.expiry.days * 24 * 60 * 60 * 1000,
      ).toISOString();
  }
}

function policyForUpdate(input: {
  current: ConnectionPolicy;
  server: ExternalAgentServer;
  update: ExternalAgentAccessUpdate;
  remoteControlEnabled: boolean;
  now: Date;
}): ConnectionPolicy | null {
  const expiresAt = expiryForUpdate(
    input.update,
    input.current.duration.expiresAt,
    input.now,
  );
  if (expiresAt === undefined) return null;
  const policy = replaceExternalAgentPolicy({
    current: input.current,
    server: input.server,
    access: input.update.access,
    confirmation: input.update.confirmation,
    expiresAt,
    remoteControlEnabled: input.remoteControlEnabled,
  });
  if (policy === null || input.update.textContentCompatibility === undefined) {
    return policy;
  }
  return {
    ...policy,
    textContentCompatibility: input.update.textContentCompatibility,
  };
}

export async function updateExternalAgentAccess(input: {
  user: ExternalAgentsUser;
  connectionId: string;
  update: ExternalAgentAccessUpdate;
  now?: Date;
}): Promise<ExternalAgentsServiceResult<ExternalAgentConnectionDetail>> {
  if (!(await externalAgentsEnabledForBrowserUser(input.user))) {
    return failure('not_found');
  }
  const now = input.now ?? new Date();
  const connection = await findOwnedConnection(input.user, input.connectionId);
  if (connection === null) return failure('not_found');
  // A first-party connection's access is fixed (CAN-7606 Slack): the access
  // editor is hidden and a hand-made update is refused.
  if (isFirstPartyExternalAgentConnection(connection)) {
    return failure('failed_precondition');
  }
  if (
    connection.status === AgentConnectionStatus.EXPIRED ||
    isConnectionEffectivelyExpired(connection, now)
  ) {
    return failure('expired');
  }
  if (connection.revision !== input.update.revision) {
    return failure('conflict');
  }

  const parsed = parsedPolicy(connection);
  if (!parsed) return failure('invalid_policy');
  const remoteControlEnabled = await isMcpRemoteControlEnabledForBrowserUser(
    input.user,
  );
  const nextPolicy = policyForUpdate({
    current: parsed.policy,
    server: parsed.server,
    update: input.update,
    remoteControlEnabled,
    now,
  });
  if (nextPolicy === null) return failure('invalid_policy');
  const validated = validateConnectionPolicy(nextPolicy, {
    server: parsed.server,
    catalog: MCP_POLICY_CATALOG,
    now,
    existingExpiresAt: parsed.policy.duration.expiresAt,
  });
  if (!validated.ok) return failure('invalid_policy');

  const accessWidened = isExternalAgentAccessWidened(
    parsed.policy,
    validated.value,
    { server: parsed.server, catalog: MCP_POLICY_CATALOG },
  );
  const result = await storeUpdateConnectionPolicy({
    connectionExternalId: input.connectionId,
    ownerUserId: input.user.id,
    expectedRevision: input.update.revision,
    policy: validated.value,
    catalog: MCP_POLICY_CATALOG,
    now,
    accessWidened,
    label: input.update.label,
  });
  if (!result.ok) return failure(serviceErrorForStore(result.error));

  const changed = result.value.revision !== connection.revision;
  if (changed && accessWidened && isAgentConnectionBrand(result.value.brand)) {
    try {
      await sendExternalAgentNotice({
        kind: 'widened',
        userId: input.user.id,
        connectionId: result.value.externalId,
        revision: result.value.revision,
        clientName: boundedExternalAgentName(result.value),
        server: fromPrismaMcpServer(result.value.server),
        brand: result.value.brand,
      });
    } catch {
      // The policy is committed; the helper normally logs its own failure,
      // but keep a defensive failure non-fatal without leaking its details.
      logger.error('External agent notice failed');
    }
  }

  return getExternalAgentConnection({
    user: input.user,
    connectionId: input.connectionId,
    now,
  });
}

async function transitionExternalAgentConnection(input: {
  user: ExternalAgentsUser;
  connectionId: string;
  revision: number;
  now: Date;
  transition: typeof pauseConnection | typeof resumeConnection;
}): Promise<ExternalAgentsServiceResult<ExternalAgentConnectionDetail>> {
  if (!(await externalAgentsEnabledForBrowserUser(input.user))) {
    return failure('not_found');
  }
  const connection = await findOwnedConnection(input.user, input.connectionId);
  if (connection === null) return failure('not_found');
  if (
    connection.status === AgentConnectionStatus.EXPIRED ||
    isConnectionEffectivelyExpired(connection, input.now)
  ) {
    return failure('expired');
  }
  if (connection.revision !== input.revision) return failure('conflict');

  const result = await input.transition({
    connectionExternalId: input.connectionId,
    ownerUserId: input.user.id,
    expectedRevision: input.revision,
    now: input.now,
  });
  if (!result.ok) return failure(serviceErrorForStore(result.error));

  return getExternalAgentConnection({
    user: input.user,
    connectionId: input.connectionId,
    now: input.now,
  });
}

export function pauseExternalAgentConnection(input: {
  user: ExternalAgentsUser;
  connectionId: string;
  revision: number;
  now?: Date;
}): Promise<ExternalAgentsServiceResult<ExternalAgentConnectionDetail>> {
  return transitionExternalAgentConnection({
    ...input,
    now: input.now ?? new Date(),
    transition: pauseConnection,
  });
}

export function resumeExternalAgentConnection(input: {
  user: ExternalAgentsUser;
  connectionId: string;
  revision: number;
  now?: Date;
}): Promise<ExternalAgentsServiceResult<ExternalAgentConnectionDetail>> {
  return transitionExternalAgentConnection({
    ...input,
    now: input.now ?? new Date(),
    transition: resumeConnection,
  });
}

export async function removeExternalAgentConnection(input: {
  user: ExternalAgentsUser;
  connectionId: string;
  now?: Date;
}): Promise<ExternalAgentsServiceResult<null>> {
  if (!(await externalAgentsEnabledForBrowserUser(input.user))) {
    return failure('not_found');
  }
  const connection = await findOwnedConnection(input.user, input.connectionId);
  if (connection === null) return failure('not_found');

  // Do not pre-reject effective expiry: ACTIVE/PAUSED rows can still be
  // revoked by the store. A materialized EXPIRED row is terminal there.
  const now = input.now ?? new Date();
  const firstParty = isFirstPartyExternalAgentConnection(connection);
  const result = await prisma.$transaction(async (tx) => {
    // `revokeConnectionInTx` treats an already ended connection as done; a
    // Remove of a connection that had already ended keeps reporting it as
    // `expired`. This read takes no row lock, so a revoke that lands between
    // it and `revokeConnectionInTx` makes this Remove succeed as a no-op
    // instead. Either way the connection ends revoked.
    const current = await tx.agentConnection.findUnique({
      where: { id: connection.id },
      select: { status: true },
    });
    if (
      current === null ||
      current.status === AgentConnectionStatus.REVOKED ||
      current.status === AgentConnectionStatus.EXPIRED
    ) {
      return storeError<null>(
        current === null ? 'not_found' : 'failed_precondition',
      );
    }
    const revoked = await revokeConnectionInTx(tx, {
      connectionExternalId: input.connectionId,
      ownerUserId: input.user.id,
      now,
    });
    // Removing the Slack connection here also disconnects Slack, so the two
    // surfaces agree (CAN-7606); a channel-table channel's link ends the same
    // way (CAN-9005). Each finds no link for another channel's connection.
    if (revoked.ok && firstParty) {
      await unlinkSlackLinkForConnectionInTx(tx, {
        agentConnectionId: connection.id,
        reason: 'connection_removed',
        now,
        revokeConnection: false,
      });
      await unlinkChannelLinkForConnectionInTx(tx, {
        agentConnectionId: connection.id,
        reason: 'connection_removed',
        now,
        revokeConnection: false,
      });
    }
    return revoked;
  });
  return result.ok
    ? success(null)
    : failure(serviceErrorForStore(result.error));
}

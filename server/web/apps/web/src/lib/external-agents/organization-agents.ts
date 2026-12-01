import {
  AgentConnectionEventType,
  AgentConnectionStatus,
  Prisma,
} from '../../../generated/client';
import { loggerFor } from '@/lib/logger';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import { prisma } from '@/lib/prisma';
import {
  CONNECTION_POLICY_SCHEMA_VERSION,
  fromPrismaConnectionStatus,
  fromPrismaMcpServer,
  isCanonicalUuid,
  isConnectionEffectivelyExpired,
  type HostedMcpServer,
} from '@/lib/oauth-server/contract';
import { parseStoredConnectionPolicy } from '@/lib/oauth-server/connection-policy-shape';
import { lockAndLoadAgentConnection } from '@/lib/oauth-server/connection-lock';
import {
  lifecycleAuditDetails,
  recordConnectionEvent,
} from '@/lib/oauth-server/audit-events';
import {
  ensureOrganizationInclusion,
  readExternalAgentAccess,
} from '@/lib/oauth-server/organization-inclusions';
import {
  organizationToolAccess,
  policyCoversOrganization,
  policyReachesOrganizations,
} from '@/lib/oauth-server/organization-reach';
import { TeamServiceError, requireMembership } from '@/lib/teams/team-service';
import {
  ORGANIZATION_AGENT_CONNECTIONS_DEFAULT_LIMIT,
  organizationAgentConnectionsQuerySchema,
  type OrganizationAgentConnectionRow,
  type OrganizationAgentConnectionsResult,
  type RemoveOrganizationFromAgentConnectionResult,
} from './organization-agents-contract';

const logger = loggerFor('external-agent-organization-agents');

export type OrganizationAgentUser = {
  id: number;
  externalId: string;
};

export type OrganizationAgentServiceResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: 'not_found' | 'forbidden' | 'invalid_request' | 'conflict';
    };

function success<T>(value: T): OrganizationAgentServiceResult<T> {
  return { ok: true, value };
}

function failure<T>(
  error: 'not_found' | 'forbidden' | 'invalid_request' | 'conflict',
): OrganizationAgentServiceResult<T> {
  return { ok: false, error };
}

type ResolvedOrganizationAccess = {
  orgId: number;
  orgExternalId: string;
};

async function requireOrganizationOwner(input: {
  userId: number;
  organizationId: string;
}): Promise<OrganizationAgentServiceResult<ResolvedOrganizationAccess>> {
  if (!isCanonicalUuid(input.organizationId)) return failure('not_found');

  let membership;
  try {
    membership = await requireMembership(input.userId, input.organizationId);
  } catch (error) {
    if (error instanceof TeamServiceError && error.status === 404) {
      return failure('not_found');
    }
    throw error;
  }

  if (membership.isPersonal) return failure('not_found');
  if (membership.role !== 'OWNER') return failure('forbidden');
  return success({
    orgId: membership.orgId,
    orgExternalId: membership.orgExternalId,
  });
}

function currentMemberLabel(input: {
  nameOverride: string | null;
  user: { name: string | null; email: string };
}): string {
  const currentName = input.nameOverride ?? input.user.name;
  const trimmedName = currentName?.trim() ?? '';
  const label = trimmedName.length > 0 ? trimmedName : input.user.email.trim();
  // Cut by character so a long name never splits a surrogate pair.
  return Array.from(label).slice(0, 120).join('');
}

function connectionStatus(
  connection: { status: AgentConnectionStatus; expiresAt: Date | null },
  now: Date,
): OrganizationAgentConnectionRow['status'] {
  const status = fromPrismaConnectionStatus(connection.status);
  if (status === 'revoked') return 'revoked';
  if (status === 'expired' || isConnectionEffectivelyExpired(connection, now)) {
    return 'expired';
  }
  return status;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLegacyTasksPolicy(server: HostedMcpServer, value: unknown): boolean {
  if (server !== 'tasks' || !isRecord(value)) return false;
  const schemaVersion = value.schemaVersion;
  return (
    typeof schemaVersion === 'number' &&
    schemaVersion < CONNECTION_POLICY_SCHEMA_VERSION
  );
}

export async function listOrganizationAgentConnections(input: {
  user: OrganizationAgentUser;
  organizationId: string;
  cursor?: string | null;
  limit?: number;
  now?: Date;
}): Promise<
  OrganizationAgentServiceResult<OrganizationAgentConnectionsResult>
> {
  const query = organizationAgentConnectionsQuerySchema.safeParse({
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  });
  if (!query.success) return failure('invalid_request');

  const access = await requireOrganizationOwner({
    userId: input.user.id,
    organizationId: input.organizationId,
  });
  if (!access.ok) return access;

  const members = await prisma.organizationUser.findMany({
    where: { organizationId: access.value.orgId },
    select: {
      userId: true,
      role: true,
      nameOverride: true,
      user: { select: { externalId: true, name: true, email: true } },
    },
  });
  const requesterMembership = members.find(
    (member) => member.userId === input.user.id,
  );
  if (!requesterMembership) return failure('not_found');
  if (requesterMembership.role !== 'OWNER') return failure('forbidden');

  const memberUserIds = members.map((member) => member.userId);
  const now = input.now ?? new Date();
  const cursor = query.data.cursor ?? null;

  if (cursor === null) {
    const candidates = await prisma.agentConnection.findMany({
      where: {
        userId: { in: memberUserIds },
        status: {
          in: [AgentConnectionStatus.ACTIVE, AgentConnectionStatus.PAUSED],
        },
        organizationAccess: { none: { organizationId: access.value.orgId } },
      },
      select: {
        id: true,
        userId: true,
        server: true,
        policy: true,
        user: { select: { externalId: true } },
        oauthClient: { select: { clientId: true } },
      },
    });

    for (const candidate of candidates) {
      const server = fromPrismaMcpServer(candidate.server);
      if (isLegacyTasksPolicy(server, candidate.policy)) continue;
      const parsedPolicy = parseStoredConnectionPolicy(
        candidate.policy,
        server,
      );
      if (!parsedPolicy.ok) {
        logger.warn(
          'Skipping organization agent connection with invalid stored policy',
        );
        continue;
      }
      if (
        policyCoversOrganization(
          parsedPolicy.value,
          access.value.orgExternalId,
        ) === null ||
        !policyReachesOrganizations(
          parsedPolicy.value,
          server,
          MCP_POLICY_CATALOG,
        )
      ) {
        continue;
      }

      await ensureOrganizationInclusion({
        connectionId: candidate.id,
        organizationId: access.value.orgId,
        organizationExternalId: access.value.orgExternalId,
        subject: {
          userExternalId: candidate.user.externalId,
          clientId: candidate.oauthClient.clientId,
        },
        now,
      });
    }
  }

  let cursorRow: { externalId: string; firstIncludedAt: Date } | null = null;
  if (cursor !== null) {
    cursorRow = await prisma.agentConnectionOrganizationAccess.findFirst({
      where: { externalId: cursor, organizationId: access.value.orgId },
      select: { externalId: true, firstIncludedAt: true },
    });
    if (cursorRow === null) return failure('invalid_request');
  }

  const afterCursor =
    cursorRow === null
      ? {}
      : {
          OR: [
            { firstIncludedAt: { lt: cursorRow.firstIncludedAt } },
            {
              firstIncludedAt: cursorRow.firstIncludedAt,
              externalId: { lt: cursorRow.externalId },
            },
          ],
        };
  const rows = await prisma.agentConnectionOrganizationAccess.findMany({
    where: {
      organizationId: access.value.orgId,
      agentConnection: { userId: { in: memberUserIds } },
      ...afterCursor,
    },
    orderBy: [{ firstIncludedAt: 'desc' }, { externalId: 'desc' }],
    take:
      (query.data.limit ?? ORGANIZATION_AGENT_CONNECTIONS_DEFAULT_LIMIT) + 1,
    include: {
      agentConnection: {
        select: {
          id: true,
          externalId: true,
          userId: true,
          server: true,
          clientName: true,
          verified: true,
          status: true,
          revision: true,
          policy: true,
          expiresAt: true,
        },
      },
    },
  });
  const limit =
    query.data.limit ?? ORGANIZATION_AGENT_CONNECTIONS_DEFAULT_LIMIT;
  const pageRows = rows.slice(0, limit);
  const membersById = new Map(members.map((member) => [member.userId, member]));
  const externalAgentAccess = await readExternalAgentAccess(undefined, [
    access.value.orgExternalId,
  ]);
  const items: OrganizationAgentConnectionRow[] = [];

  for (const row of pageRows) {
    const connection = row.agentConnection;
    const member = membersById.get(connection.userId);
    if (member === undefined) continue;

    const server = fromPrismaMcpServer(connection.server);
    const legacyTasksPolicy = isLegacyTasksPolicy(server, connection.policy);
    const parsedPolicy = legacyTasksPolicy
      ? null
      : parseStoredConnectionPolicy(connection.policy, server);
    if (parsedPolicy !== null && !parsedPolicy.ok) {
      logger.warn(
        'Skipping organization agent connection with invalid stored policy',
      );
      continue;
    }
    const policy = parsedPolicy?.ok ? parsedPolicy.value : null;

    items.push({
      connectionId: connection.externalId,
      server,
      connectionRevision: connection.revision,
      memberUserId: member.user.externalId,
      memberDisplayName: currentMemberLabel(member),
      clientName: connection.clientName,
      verified: connection.verified,
      status: legacyTasksPolicy ? 'revoked' : connectionStatus(connection, now),
      inclusionMode: policy?.organizations.mode ?? 'selected',
      organizationToolAccess: policy
        ? organizationToolAccess(
            policy,
            server,
            MCP_POLICY_CATALOG,
            access.value.orgExternalId,
          )
        : [],
      externalAgentAccess:
        externalAgentAccess.get(access.value.orgExternalId) ?? 'allowed',
      firstIncludedAt: row.firstIncludedAt.toISOString(),
      ownerRemovedAt: row.ownerRemovedAt?.toISOString() ?? null,
    });
  }

  const nextCursor =
    rows.length > limit ? (pageRows.at(-1)?.externalId ?? null) : null;
  return success({
    organizationId: access.value.orgExternalId,
    items,
    nextCursor,
  });
}

export async function removeOrganizationFromAgentConnection(input: {
  user: OrganizationAgentUser;
  organizationId: string;
  connectionId: string;
  expectedRevision: number;
  now: Date;
}): Promise<
  OrganizationAgentServiceResult<RemoveOrganizationFromAgentConnectionResult>
> {
  if (
    !isCanonicalUuid(input.organizationId) ||
    !isCanonicalUuid(input.connectionId)
  ) {
    return failure('not_found');
  }
  if (
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 1
  ) {
    return failure('invalid_request');
  }
  // Only an owner may learn whether a connection includes this organization;
  // the transaction below re-checks authority on locked rows.
  const access = await requireOrganizationOwner({
    userId: input.user.id,
    organizationId: input.organizationId,
  });
  if (!access.ok) return access;

  return prisma.$transaction(async (tx) => {
    const organization = await tx.organization.findUnique({
      where: { externalId: input.organizationId },
      select: {
        id: true,
        externalId: true,
        personalOwnerUserId: true,
        deletedAt: true,
      },
    });
    if (
      organization === null ||
      organization.personalOwnerUserId !== null ||
      organization.deletedAt !== null
    ) {
      return failure('not_found');
    }

    const connectionReference = await tx.agentConnection.findUnique({
      where: { externalId: input.connectionId },
      select: { id: true },
    });
    if (connectionReference === null) return failure('not_found');

    const connection = await lockAndLoadAgentConnection(
      tx,
      connectionReference.id,
    );
    if (connection === null) return failure('not_found');

    const inclusionLock = await tx.$queryRaw<Array<{ id: number }>>(Prisma.sql`
      SELECT id
      FROM agent_connection_organization_accesses
      WHERE agent_connection_id = ${connection.id}
        AND organization_id = ${organization.id}
      FOR UPDATE
    `);
    const lockedInclusion = inclusionLock[0];
    if (lockedInclusion === undefined) return failure('not_found');

    const inclusion = await tx.agentConnectionOrganizationAccess.findUnique({
      where: { id: lockedInclusion.id },
      select: { id: true, ownerRemovedAt: true },
    });
    if (inclusion === null) return failure('not_found');

    const userIds = [...new Set([input.user.id, connection.userId])];
    const memberships = await tx.$queryRaw<
      Array<{ user_id: number; role: string }>
    >(Prisma.sql`
      SELECT user_id, role
      FROM organization_users
      WHERE organization_id = ${organization.id}
        AND user_id IN (${Prisma.join(userIds)})
      ORDER BY user_id ASC
      FOR UPDATE
    `);
    const requesterMembership = memberships.find(
      (membership) => membership.user_id === input.user.id,
    );
    if (requesterMembership === undefined) return failure('not_found');
    if (requesterMembership.role !== 'OWNER') return failure('forbidden');
    const connectionOwnerMembership = memberships.find(
      (membership) => membership.user_id === connection.userId,
    );
    if (connectionOwnerMembership === undefined) return failure('not_found');

    if (inclusion.ownerRemovedAt !== null) {
      return success({
        organizationId: organization.externalId,
        connectionId: connection.externalId,
        connectionRevision: connection.revision,
        ownerRemovedAt: inclusion.ownerRemovedAt.toISOString(),
      });
    }
    if (connection.revision !== input.expectedRevision) {
      return failure('conflict');
    }

    await tx.agentConnectionOrganizationAccess.update({
      where: { id: inclusion.id },
      data: { ownerRemovedAt: input.now },
    });
    const updatedConnection = await tx.agentConnection.update({
      where: { id: connection.id },
      data: { revision: { increment: 1 } },
      select: { revision: true },
    });
    await recordConnectionEvent(tx, {
      agentConnectionId: connection.id,
      eventType: AgentConnectionEventType.ORGANIZATION_ACCESS_REMOVED,
      revision: updatedConnection.revision,
      details: lifecycleAuditDetails(
        {
          userExternalId: connection.user.externalId,
          clientId: connection.oauthClient.clientId,
        },
        'ok',
        {
          actorUserId: input.user.externalId,
          targets: [
            { kind: 'organization', organizationId: organization.externalId },
          ],
        },
      ),
    });

    return success({
      organizationId: organization.externalId,
      connectionId: connection.externalId,
      connectionRevision: updatedConnection.revision,
      ownerRemovedAt: input.now.toISOString(),
    });
  });
}

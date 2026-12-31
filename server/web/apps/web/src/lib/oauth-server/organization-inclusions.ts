import {
  AgentConnectionEventType,
  AgentConnectionStatus,
} from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { VISIBLE_ORGANIZATION_WHERE } from '@/lib/teams/personal-organization';
import { lifecycleAuditDetails, recordConnectionEvent } from './audit-events';
import {
  fromPrismaMcpServer,
  type AuditSubject,
  type ConnectionPolicy,
  type HostedMcpServer,
  type OAuthDb,
  type PolicyToolCatalog,
} from './contract';
import { parseStoredConnectionPolicy } from './connection-policy-shape';
import {
  EXTERNAL_AGENT_ACCESS_TO_WIRE,
  policyCoversOrganization,
  policyReachesOrganizations,
  type OrganizationExternalAgentAccessWire,
} from './organization-reach';

export async function readExternalAgentAccess(
  db: Pick<OAuthDb, 'organizationConfig'> | undefined,
  organizationExternalIds: readonly string[],
): Promise<Map<string, OrganizationExternalAgentAccessWire>> {
  const access = new Map<string, OrganizationExternalAgentAccessWire>(
    organizationExternalIds.map((id) => [id, 'allowed'] as const),
  );
  if (organizationExternalIds.length === 0) return access;
  const rows = await (db ?? prisma).organizationConfig.findMany({
    where: {
      organization: { externalId: { in: [...organizationExternalIds] } },
    },
    select: {
      externalAgentAccess: true,
      organization: { select: { externalId: true } },
    },
  });
  for (const row of rows) {
    access.set(
      row.organization.externalId,
      EXTERNAL_AGENT_ACCESS_TO_WIRE[row.externalAgentAccess],
    );
  }
  return access;
}

function newlySelectedOrganizations(
  policy: ConnectionPolicy,
  previousPolicy: ConnectionPolicy | null,
): string[] {
  if (policy.organizations.mode !== 'selected') return [];
  if (previousPolicy?.organizations.mode === 'all') return [];
  const before = new Set(previousPolicy?.organizations.organizationIds ?? []);
  return policy.organizations.organizationIds.filter((id) => !before.has(id));
}

async function recordIncluded(
  tx: OAuthDb,
  connectionId: number,
  subject: AuditSubject,
  organizationExternalId: string,
): Promise<void> {
  await recordConnectionEvent(tx, {
    agentConnectionId: connectionId,
    eventType: AgentConnectionEventType.ORGANIZATION_INCLUDED,
    details: lifecycleAuditDetails(subject, 'ok', {
      targets: [
        { kind: 'organization', organizationId: organizationExternalId },
      ],
    }),
  });
}

async function insertInclusions(
  tx: OAuthDb,
  input: {
    connectionId: number;
    subject: AuditSubject;
    organizations: ReadonlyArray<{ id: number; externalId: string }>;
    now: Date;
  },
): Promise<void> {
  if (input.organizations.length === 0) return;
  const inserted =
    await tx.agentConnectionOrganizationAccess.createManyAndReturn({
      data: input.organizations.map((organization) => ({
        agentConnectionId: input.connectionId,
        organizationId: organization.id,
        firstIncludedAt: input.now,
        noticeQueuedAt: input.now,
      })),
      skipDuplicates: true,
      select: { organizationId: true },
    });
  const externalIdById = new Map(
    input.organizations.map((organization) => [
      organization.id,
      organization.externalId,
    ]),
  );
  for (const row of inserted) {
    const externalId = externalIdById.get(row.organizationId);
    if (externalId !== undefined) {
      await recordIncluded(tx, input.connectionId, input.subject, externalId);
    }
  }
}

export async function stageOrganizationInclusions(
  tx: OAuthDb,
  input: {
    connection: { id: number; userId: number; server: HostedMcpServer };
    subject: AuditSubject;
    policy: ConnectionPolicy;
    previousPolicy: ConnectionPolicy | null;
    catalog: PolicyToolCatalog;
    now: Date;
  },
): Promise<{ ok: true } | { ok: false; error: 'organization_not_allowed' }> {
  const newlySelected = new Set(
    newlySelectedOrganizations(input.policy, input.previousPolicy),
  );
  const reaches = policyReachesOrganizations(
    input.policy,
    input.connection.server,
    input.catalog,
  );
  if (newlySelected.size === 0 && !reaches) return { ok: true };

  const memberships = await tx.organizationUser.findMany({
    where: {
      userId: input.connection.userId,
      organization: {
        ...VISIBLE_ORGANIZATION_WHERE,
        ...(input.policy.organizations.mode === 'selected'
          ? { externalId: { in: input.policy.organizations.organizationIds } }
          : {}),
      },
    },
    select: { organization: { select: { id: true, externalId: true } } },
  });
  const organizations = memberships.map(({ organization }) => organization);

  const newlySelectedMemberships = organizations
    .map((organization) => organization.externalId)
    .filter((externalId) => newlySelected.has(externalId));
  if (newlySelectedMemberships.length > 0) {
    const access = await readExternalAgentAccess(tx, newlySelectedMemberships);
    if ([...access.values()].includes('not_allowed')) {
      return { ok: false, error: 'organization_not_allowed' };
    }
  }

  if (reaches) {
    await insertInclusions(tx, {
      connectionId: input.connection.id,
      subject: input.subject,
      organizations,
      now: input.now,
    });
  }
  return { ok: true };
}

export async function stageMembershipInclusions(
  tx: OAuthDb,
  input: {
    userId: number;
    organization: { id: number; externalId: string };
    catalog: PolicyToolCatalog;
    now: Date;
  },
): Promise<void> {
  const connections = await tx.agentConnection.findMany({
    where: {
      userId: input.userId,
      status: {
        in: [AgentConnectionStatus.ACTIVE, AgentConnectionStatus.PAUSED],
      },
    },
    select: {
      id: true,
      server: true,
      policy: true,
      user: { select: { externalId: true } },
      oauthClient: { select: { clientId: true } },
    },
  });
  for (const connection of connections) {
    const server = fromPrismaMcpServer(connection.server);
    const policy = parseStoredConnectionPolicy(connection.policy, server);
    if (
      !policy.ok ||
      policyCoversOrganization(policy.value, input.organization.externalId) ===
        null ||
      !policyReachesOrganizations(policy.value, server, input.catalog)
    ) {
      continue;
    }
    await insertInclusions(tx, {
      connectionId: connection.id,
      subject: {
        userExternalId: connection.user.externalId,
        clientId: connection.oauthClient.clientId,
      },
      organizations: [input.organization],
      now: input.now,
    });
  }
}

type EnsureInclusionInput = {
  connectionId: number;
  organizationId: number;
  organizationExternalId: string;
  subject: AuditSubject;
  now: Date;
};

const INCLUSION_SELECT = { ownerRemovedAt: true } as const;

function inclusionKey(input: EnsureInclusionInput) {
  return {
    agentConnectionId_organizationId: {
      agentConnectionId: input.connectionId,
      organizationId: input.organizationId,
    },
  };
}

async function ensureInclusionIn(
  tx: OAuthDb,
  input: EnsureInclusionInput,
): Promise<{ ownerRemovedAt: Date | null }> {
  const where = inclusionKey(input);
  const existing = await tx.agentConnectionOrganizationAccess.findUnique({
    where,
    select: INCLUSION_SELECT,
  });
  if (existing !== null) return existing;
  await insertInclusions(tx, {
    connectionId: input.connectionId,
    subject: input.subject,
    organizations: [
      { id: input.organizationId, externalId: input.organizationExternalId },
    ],
    now: input.now,
  });
  const row = await tx.agentConnectionOrganizationAccess.findUnique({
    where,
    select: INCLUSION_SELECT,
  });
  if (row === null) throw new Error('Organization inclusion not found');
  return row;
}

export async function ensureOrganizationInclusion(
  input: EnsureInclusionInput & { db?: OAuthDb },
): Promise<{ ownerRemovedAt: Date | null }> {
  if (input.db !== undefined) return ensureInclusionIn(input.db, input);
  const existing = await prisma.agentConnectionOrganizationAccess.findUnique({
    where: inclusionKey(input),
    select: INCLUSION_SELECT,
  });
  if (existing !== null) return existing;
  return prisma.$transaction((tx) => ensureInclusionIn(tx, input));
}

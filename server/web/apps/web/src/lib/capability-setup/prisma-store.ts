import 'server-only';
import { isOrganizationShareableMcpServer } from '@canopy/protocol/mcp-catalog';
import { canUseProjectSharedConnections } from '@/lib/shared-connections/use-policy';
import { prisma } from '@/lib/prisma';
import { resolveTrackedWorkspaceAccess } from '@/lib/tracked-workspaces/tracked-workspace-authorizer';
import { isUuid } from '@/lib/uuid';
import { Prisma } from '../../../generated/client';
import type {
  CapabilitySetupStore,
  ConnectorRecord,
  OrganizationItemKind,
  OrganizationItemRecord,
} from './service';

// The hosted store behind the capability setup service (CAN-6236). Every
// revision write is a compare-and-set on its own counter: the organization
// defaults' `revision`, and a project's `capabilitySetupRevision`, never the
// project manifest's `revision`.

const OWNED_ITEMS_LIMIT = 500;

function idsOf(
  refs: readonly { kind: OrganizationItemKind; id: string }[],
  kind: OrganizationItemKind,
): string[] {
  return [
    ...new Set(
      refs
        .filter((ref) => ref.kind === kind && isUuid(ref.id))
        .map((ref) => ref.id),
    ),
  ];
}

/**
 * The store over `db`: the shared client, or a transaction so a write and the
 * outcome its idempotency key replays commit together.
 */
export function createPrismaCapabilitySetupStore(
  db: Prisma.TransactionClient,
): CapabilitySetupStore {
  return {
    // On the root client, one RepeatableRead transaction; a caller that
    // already holds a transaction reads in it.
    snapshot: (read) =>
      db === prisma
        ? prisma.$transaction(
            (tx) => read(createPrismaCapabilitySetupStore(tx)),
            { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
          )
        : read(createPrismaCapabilitySetupStore(db)),
    async organization(externalId) {
      if (!isUuid(externalId)) return null;
      return db.organization.findFirst({
        where: { externalId, deletedAt: null },
        select: { id: true, externalId: true },
      });
    },

    async role(organizationId, userId) {
      const membership = await db.organizationUser.findUnique({
        where: { organizationId_userId: { organizationId, userId } },
        select: { role: true },
      });
      return membership?.role ?? null;
    },

    async projectAccess(userId, projectExternalId) {
      const actor = { id: userId };
      const [read, administer] = await Promise.all([
        resolveTrackedWorkspaceAccess(
          actor,
          projectExternalId,
          'READ_ACTIVITY',
          db,
        ),
        resolveTrackedWorkspaceAccess(
          actor,
          projectExternalId,
          'ADMINISTER',
          db,
        ),
      ]);
      const access = read.ok ? read : administer.ok ? administer : null;
      if (
        access === null ||
        access.workspace.ownerType !== 'ORGANIZATION' ||
        access.membership === null ||
        access.workspace.state === 'DELETED'
      )
        return null;
      return {
        trackedWorkspaceId: access.workspace.id,
        projectExternalId: access.workspace.externalId,
        organization: {
          id: access.membership.organizationId,
          externalId: access.membership.organizationExternalId,
        },
        canRead: read.ok,
        canEdit: administer.ok,
      };
    },

    async readDefaults(organizationId) {
      const row = await db.organizationCapabilityDefaults.findUnique({
        where: { organizationId },
        select: { items: true, connectorItems: true, revision: true },
      });
      return row ?? { items: [], connectorItems: [], revision: 0 };
    },

    async writeDefaults(organizationId, defaults, expectedRevision, userId) {
      const data = {
        items: [...defaults.items],
        connectorItems: [...defaults.connectorItems],
        updatedByUserId: userId,
      };
      const updated = await db.organizationCapabilityDefaults.updateMany({
        where: { organizationId, revision: expectedRevision },
        data: { ...data, revision: { increment: 1 } },
      });
      if (updated.count === 1)
        return { ok: true, revision: expectedRevision + 1 };
      if (expectedRevision !== 0) return { ok: false };
      // No row yet: the first write creates it at revision 1. A concurrent
      // first write loses on the unique organization id.
      try {
        await db.organizationCapabilityDefaults.create({
          data: { organizationId, ...data, revision: 1 },
        });
        return { ok: true, revision: 1 };
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        )
          return { ok: false };
        throw error;
      }
    },

    async readProjectSetup(trackedWorkspaceId) {
      const row = await db.trackedWorkspace.findUnique({
        where: { id: trackedWorkspaceId },
        select: { capabilitySetup: true, capabilitySetupRevision: true },
      });
      return {
        setup: row?.capabilitySetup ?? null,
        revision: row?.capabilitySetupRevision ?? 0,
      };
    },

    async writeProjectSetup(trackedWorkspaceId, setup, expectedRevision) {
      const updated = await db.trackedWorkspace.updateMany({
        where: {
          id: trackedWorkspaceId,
          capabilitySetupRevision: expectedRevision,
        },
        data: {
          capabilitySetup: setup,
          capabilitySetupRevision: { increment: 1 },
        },
      });
      return updated.count === 1
        ? { ok: true, revision: expectedRevision + 1 }
        : { ok: false };
    },

    async items(refs) {
      const select = {
        externalId: true,
        name: true,
        ownerType: true,
        ownerOrganizationId: true,
      } as const;
      const [skills, plugins, agents, pipelines] = await Promise.all([
        db.customSkill.findMany({
          where: { externalId: { in: idsOf(refs, 'skill') } },
          select: { ...select, description: true },
        }),
        db.sharedPlugin.findMany({
          where: { externalId: { in: idsOf(refs, 'plugin') } },
          select: { ...select, description: true },
        }),
        db.customAgent.findMany({
          where: { externalId: { in: idsOf(refs, 'agent') } },
          select,
        }),
        db.pipeline.findMany({
          where: { externalId: { in: idsOf(refs, 'pipeline') } },
          select: { ...select, description: true },
        }),
      ]);
      return records({ skills, plugins, agents, pipelines });
    },

    async ownedItems(organizationId) {
      const where = {
        ownerType: 'ORGANIZATION' as const,
        ownerOrganizationId: organizationId,
      };
      const select = {
        externalId: true,
        name: true,
        ownerType: true,
        ownerOrganizationId: true,
      } as const;
      const page = {
        orderBy: { name: 'asc' as const },
        take: OWNED_ITEMS_LIMIT,
      };
      const [skills, plugins, agents, pipelines] = await Promise.all([
        db.customSkill.findMany({
          where,
          select: { ...select, description: true },
          ...page,
        }),
        db.sharedPlugin.findMany({
          where,
          select: { ...select, description: true },
          ...page,
        }),
        db.customAgent.findMany({ where, select, ...page }),
        db.pipeline.findMany({
          where,
          select: { ...select, description: true },
          ...page,
        }),
      ]);
      return records({ skills, plugins, agents, pipelines });
    },

    async connections(ids) {
      const externalIds = [...new Set(ids.filter(isUuid))];
      if (externalIds.length === 0) return [];
      const rows = await db.mcpConnection.findMany({
        where: { externalId: { in: externalIds } },
        select: CONNECTOR_SELECT,
      });
      return rows
        .filter(
          (row) =>
            row.ownerType !== 'ORGANIZATION' ||
            isOrganizationShareableMcpServer(row.serverKey),
        )
        .map(connectorRecord);
    },

    async ownedConnections(organizationId) {
      const rows = await db.mcpConnection.findMany({
        where: {
          ownerType: 'ORGANIZATION',
          ownerOrganizationId: organizationId,
        },
        select: CONNECTOR_SELECT,
        orderBy: [{ displayName: 'asc' }, { createdAt: 'asc' }],
        take: OWNED_ITEMS_LIMIT,
      });
      return rows
        .filter((row) => isOrganizationShareableMcpServer(row.serverKey))
        .map(connectorRecord);
    },

    async canUseSharedConnections(userId, projectExternalId) {
      return (
        await canUseProjectSharedConnections(userId, projectExternalId, db)
      ).ok;
    },
  };
}

const CONNECTOR_SELECT = {
  externalId: true,
  ownerType: true,
  ownerOrganizationId: true,
  serverKey: true,
  configId: true,
  displayName: true,
  label: true,
  identityKind: true,
  status: true,
} as const;

type ConnectorRow = Prisma.McpConnectionGetPayload<{
  select: typeof CONNECTOR_SELECT;
}>;

const CONNECTOR_STATUS: Record<
  ConnectorRow['status'],
  ConnectorRecord['status']
> = {
  PENDING: 'pending',
  CONNECTED: 'connected',
  REAUTH_REQUIRED: 'needsSignIn',
  DISCONNECTED: 'disconnected',
};

/** A personal connection reads as no organization's. */
function connectorRecord(row: ConnectorRow): ConnectorRecord {
  return {
    id: row.externalId,
    name: row.label ?? row.displayName,
    serverKey: row.serverKey,
    configId: row.configId,
    identityKind: row.identityKind === 'BOT' ? 'bot' : 'user',
    status: CONNECTOR_STATUS[row.status],
    ownerOrganizationId:
      row.ownerType === 'ORGANIZATION' ? row.ownerOrganizationId : null,
  };
}

export const prismaCapabilitySetupStore: CapabilitySetupStore =
  createPrismaCapabilitySetupStore(prisma);

interface Row {
  readonly externalId: string;
  readonly name: string;
  readonly ownerType: string;
  readonly ownerOrganizationId: number | null;
  readonly description?: string | null;
}

function records(rows: {
  readonly skills: readonly Row[];
  readonly plugins: readonly Row[];
  readonly agents: readonly Row[];
  readonly pipelines: readonly Row[];
}): OrganizationItemRecord[] {
  const of = (
    kind: OrganizationItemKind,
    row: Row,
  ): OrganizationItemRecord => ({
    kind,
    id: row.externalId,
    name: row.name,
    description: row.description ? row.description : null,
    ownerOrganizationId:
      row.ownerType === 'ORGANIZATION' ? row.ownerOrganizationId : null,
  });
  return [
    ...rows.skills.map((row) => of('skill', row)),
    ...rows.plugins.map((row) => of('plugin', row)),
    ...rows.agents.map((row) => of('agent', row)),
    ...rows.pipelines.map((row) => of('pipeline', row)),
  ];
}

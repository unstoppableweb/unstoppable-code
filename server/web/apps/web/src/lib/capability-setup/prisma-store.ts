import 'server-only';
import {
  curatedMcpDesktopOnly,
  isOrganizationShareableMcpServer,
} from '@canopy/protocol/mcp-catalog';
import {
  getBrandCuratedMcpConnectionFieldsByKey,
  listBrandCuratedMcpConnectionFields,
} from '@/lib/curated-mcp/catalog-service';
import { canUseProjectSharedConnections } from '@/lib/shared-connections/use-policy';
import { prisma } from '@/lib/prisma';
import { applyOrgNameOverridesByOwningOrg } from '@/lib/teams/profile-overrides';
import { resolveTrackedWorkspaceAccess } from '@/lib/tracked-workspaces/tracked-workspace-authorizer';
import { isUuid } from '@/lib/uuid';
import { visibleMembershipWhere } from '@/lib/teams/personal-organization';
import { Prisma } from '../../../generated/client';
import { CAPABILITY_SETUP_SUGGESTED_BOT_CANDIDATE_LIMIT } from '@canopy/protocol/canopy-core';
import { listConnectionStatuses } from '@/lib/mcp-connections/service';
import { connectionBrandListsServer } from '@/lib/capabilities/connection-brand-eligibility';
import {
  lockOrganizationRecommendations,
  tryLockOrganizationRecommendations,
} from './recommendation-lock';
import {
  recommendationsLeaving,
  type RecommendationsLeavingScope,
  type RecommendedConnectorsStore,
} from './recommended-connectors';
import type {
  CapabilitySetupStore,
  ConnectorRecord,
  OrganizationItemKind,
  OrganizationItemRecord,
  RecommendedConnectorCandidatesStore,
} from './service';

// The hosted store behind the capability setup service (CAN-6236). Every
// revision write is a compare-and-set on its own counter: the organization
// defaults' `revision`, and a project's `capabilitySetupRevision`, never the
// project manifest's `revision`.

const OWNED_ITEMS_LIMIT = 500;

export async function deleteDismissalsLeaving(
  db: Prisma.TransactionClient,
  organizationId: number,
  scopes: readonly RecommendationsLeavingScope[],
): Promise<void> {
  for (const { scopeKey, serverKeys } of scopes)
    await db.recommendedConnectorDismissal.deleteMany({
      where: { organizationId, scopeKey, serverKey: { in: [...serverKeys] } },
    });
}

async function cleanOrganizationDismissals(
  db: Prisma.TransactionClient,
  organizationId: number,
  before: unknown,
  after: unknown,
): Promise<void> {
  const defaults = { before, after };
  // Projects inherit only what leaves the organization's own list.
  if (recommendationsLeaving(defaults, []).length === 0) return;
  const projects = await db.trackedWorkspace.findMany({
    where: { ownerOrganizationId: organizationId },
    select: { externalId: true, recommendedConnectorSetup: true },
  });
  await deleteDismissalsLeaving(
    db,
    organizationId,
    recommendationsLeaving(
      defaults,
      projects.map((project) => ({
        externalId: project.externalId,
        before: project.recommendedConnectorSetup,
        after: project.recommendedConnectorSetup,
      })),
    ),
  );
}

export { lockOrganizationRecommendations, tryLockOrganizationRecommendations };

/** Concurrent project access checks per member read. */
const PROJECT_ACCESS_CONCURRENCY = 8;

export function createPrismaRecommendedConnectorsStore(
  db: Prisma.TransactionClient,
): RecommendedConnectorsStore {
  return {
    setup: createPrismaCapabilitySetupStore(db),
    async organizations(userId) {
      const rows = await db.organizationUser.findMany({
        where: visibleMembershipWhere(userId),
        select: {
          organization: { select: { id: true, externalId: true, name: true } },
        },
      });
      return rows.map((row) => row.organization);
    },
    async projects(userId, organizationIds, projectExternalId) {
      if (projectExternalId !== undefined && !isUuid(projectExternalId))
        return [];
      const rows = await db.trackedWorkspace.findMany({
        where: {
          ownerType: 'ORGANIZATION',
          ownerOrganizationId: { in: [...organizationIds] },
          state: 'ACTIVE',
          ...(projectExternalId === undefined
            ? {}
            : { externalId: projectExternalId }),
        },
        select: { externalId: true },
      });
      const decisions: Awaited<
        ReturnType<typeof canUseProjectSharedConnections>
      >[] = [];
      for (
        let start = 0;
        start < rows.length;
        start += PROJECT_ACCESS_CONCURRENCY
      )
        decisions.push(
          ...(await Promise.all(
            rows
              .slice(start, start + PROJECT_ACCESS_CONCURRENCY)
              .map((row) =>
                canUseProjectSharedConnections(userId, row.externalId, db),
              ),
          )),
        );
      return decisions.flatMap((decision) =>
        decision.ok
          ? [
              {
                trackedWorkspaceId: decision.project.trackedWorkspaceId,
                externalId: decision.project.externalId,
                name: decision.project.name,
                organizationId: decision.project.organizationId,
              },
            ]
          : [],
      );
    },
    lockScope: (organizationId) =>
      lockOrganizationRecommendations(db, organizationId, 'shared'),
    accounts: listConnectionStatuses,
    accountEligible: connectionBrandListsServer,
    async dismissals(userId) {
      return db.recommendedConnectorDismissal.findMany({
        where: { userId },
        select: { organizationId: true, scopeKey: true, serverKey: true },
      });
    },
    async setDismissal(userId, scope, trackedWorkspaceId) {
      // ON CONFLICT DO NOTHING: a concurrent Not now for the same row wins.
      await db.recommendedConnectorDismissal.createMany({
        data: [{ userId, ...scope, trackedWorkspaceId }],
        skipDuplicates: true,
      });
    },
    async clearDismissal(userId, scope, serverKey) {
      if (scope.kind === 'project') {
        await db.recommendedConnectorDismissal.deleteMany({
          where: { userId, scopeKey: `project:${scope.projectId}`, serverKey },
        });
      } else if (isUuid(scope.organizationId)) {
        await db.recommendedConnectorDismissal.deleteMany({
          where: {
            userId,
            organization: { externalId: scope.organizationId },
            scopeKey: 'organization',
            serverKey,
          },
        });
      }
    },
  };
}

export const prismaRecommendedConnectorsStore =
  createPrismaRecommendedConnectorsStore(prisma);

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
): CapabilitySetupStore & RecommendedConnectorCandidatesStore {
  return {
    async listCatalogServers(brandId) {
      const rows = await listBrandCuratedMcpConnectionFields(brandId, db);
      return rows.map((row) => {
        const desktopOnly = curatedMcpDesktopOnly(row);
        return {
          key: row.key,
          name: row.name,
          logoUrl: row.logoUrl,
          desktopOnly,
          available: !desktopOnly,
        };
      });
    },
    async catalogServers(brandId, keys) {
      if (keys.length === 0) return [];
      const [rows, listed] = await Promise.all([
        db.curatedMcpServer.findMany({
          where: { key: { in: [...keys] } },
          select: { key: true, name: true, logoUrl: true },
        }),
        // Brand standing and connection fields in one statement, so one
        // catalog state decides eligibility.
        getBrandCuratedMcpConnectionFieldsByKey(brandId, keys, db),
      ]);
      return rows.map((row) => {
        const entry = listed.get(row.key);
        // The broker's hosted-path rule: desktop-only covers provider-only
        // servers too (`curatedMcpDesktopOnly`).
        const desktopOnly = entry !== undefined && curatedMcpDesktopOnly(entry);
        return {
          ...row,
          desktopOnly,
          available: entry !== undefined && !desktopOnly,
        };
      });
    },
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

    async lockRole(organizationId, userId) {
      // Only a transaction holds the rows until its write commits. The
      // organization row comes first: the first defaults insert takes its
      // key-share lock for the foreign key, and a demotion locks it before
      // the membership row, so every path takes them in that order.
      await db.$queryRaw`
        SELECT id FROM organizations WHERE id = ${organizationId} FOR KEY SHARE`;
      const rows = await db.$queryRaw<{ role: string }[]>`
        SELECT role FROM organization_users
        WHERE organization_id = ${organizationId} AND user_id = ${userId}
        FOR SHARE`;
      const role = rows[0]?.role;
      if (role === 'OWNER' || role === 'ADMIN' || role === 'MEMBER')
        return role;
      return null;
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
        select: {
          items: true,
          connectorItems: true,
          recommendedConnectorItems: true,
          suggestedBotItems: true,
          revision: true,
        },
      });
      return (
        row ?? {
          items: [],
          connectorItems: [],
          recommendedConnectorItems: [],
          suggestedBotItems: [],
          revision: 0,
        }
      );
    },

    async organizationBots(organizationId, viewer, refs) {
      const wanted = refs?.filter((ref) => isUuid(ref.botId));
      if (wanted !== undefined && wanted.length === 0) return [];
      // One statement decides which Bots a caller sees (CAN-9817):
      // rule K joins the caller's membership row, so a membership revoked
      // after an earlier role check, even in another statement of the same
      // request, returns no Bot; rule S matches each ref's share version, so
      // a Bot whose share stopped, moved or started again since the ref was
      // approved is not returned for it.
      const rows = await db.customBot.findMany({
        where: {
          ownerType: 'ORGANIZATION',
          ownerOrganizationId: organizationId,
          ownerOrganization: {
            deletedAt: null,
            users: {
              some: viewer.editor
                ? { userId: viewer.userId, role: { in: ['OWNER', 'ADMIN'] } }
                : { userId: viewer.userId },
            },
          },
          ...(wanted === undefined
            ? {}
            : {
                OR: wanted.map((ref) => ({
                  externalId: ref.botId,
                  shareVersion: ref.shareVersion,
                })),
              }),
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        take: wanted?.length ?? CAPABILITY_SETUP_SUGGESTED_BOT_CANDIDATE_LIMIT,
        select: {
          externalId: true,
          name: true,
          description: true,
          contentHash: true,
          shareVersion: true,
        },
      });
      return rows.map((row) => ({
        id: row.externalId,
        name: row.name,
        description: row.description,
        contentHash: row.contentHash,
        shareVersion: row.shareVersion,
      }));
    },

    async suggestedBotHides(userId, organizationId, botIds) {
      const wanted = botIds.filter(isUuid);
      if (wanted.length === 0) return [];
      const rows = await db.suggestedBotHide.findMany({
        where: {
          userId,
          organizationId,
          customBot: { externalId: { in: wanted } },
        },
        select: { customBot: { select: { externalId: true } } },
      });
      return rows.map((row) => row.customBot.externalId);
    },

    async setSuggestedBotHide(userId, organizationId, botId, hidden) {
      if (!isUuid(botId)) return;
      if (!hidden) {
        await db.suggestedBotHide.deleteMany({
          where: { userId, organizationId, customBot: { externalId: botId } },
        });
        return;
      }
      const bot = await db.customBot.findUnique({
        where: { externalId: botId },
        select: { id: true },
      });
      if (!bot) return;
      // The unique key keeps one row however often or concurrently it is set.
      await db.suggestedBotHide.createMany({
        data: [{ userId, organizationId, customBotId: bot.id }],
        skipDuplicates: true,
      });
    },

    async writeDefaults(organizationId, defaults, expectedRevision, userId) {
      if (db === prisma)
        return prisma.$transaction((tx) =>
          createPrismaCapabilitySetupStore(tx).writeDefaults(
            organizationId,
            defaults,
            expectedRevision,
            userId,
          ),
        );
      await lockOrganizationRecommendations(db, organizationId, 'exclusive');
      const previous = await db.organizationCapabilityDefaults.findUnique({
        where: { organizationId },
        select: { recommendedConnectorItems: true },
      });
      const data = {
        items: [...defaults.items],
        connectorItems: [...defaults.connectorItems],
        recommendedConnectorItems: [...defaults.recommendedConnectorItems],
        suggestedBotItems: [...defaults.suggestedBotItems],
        updatedByUserId: userId,
      };
      const updated = await db.organizationCapabilityDefaults.updateMany({
        where: { organizationId, revision: expectedRevision },
        data: { ...data, revision: { increment: 1 } },
      });
      if (updated.count === 1) {
        await cleanOrganizationDismissals(
          db,
          organizationId,
          previous?.recommendedConnectorItems,
          defaults.recommendedConnectorItems,
        );
        return { ok: true, revision: expectedRevision + 1 };
      }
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
        select: {
          capabilitySetup: true,
          recommendedConnectorSetup: true,
          capabilitySetupRevision: true,
        },
      });
      return {
        setup: row?.capabilitySetup ?? null,
        recommendedConnectorSetup: row?.recommendedConnectorSetup ?? {
          added: [],
          removed: [],
        },
        revision: row?.capabilitySetupRevision ?? 0,
      };
    },

    async writeProjectSetup(
      trackedWorkspaceId,
      setup,
      expectedRevision,
      recommendedConnectorSetup,
    ) {
      if (db === prisma)
        return prisma.$transaction((tx) =>
          createPrismaCapabilitySetupStore(tx).writeProjectSetup(
            trackedWorkspaceId,
            setup,
            expectedRevision,
            recommendedConnectorSetup,
          ),
        );
      const owner = await db.trackedWorkspace.findUnique({
        where: { id: trackedWorkspaceId },
        select: { ownerOrganizationId: true },
      });
      const ownerOrganizationId = owner?.ownerOrganizationId ?? null;
      if (ownerOrganizationId !== null)
        await lockOrganizationRecommendations(
          db,
          ownerOrganizationId,
          'exclusive',
        );
      const previous = await db.trackedWorkspace.findUnique({
        where: { id: trackedWorkspaceId },
        select: {
          externalId: true,
          ownerOrganizationId: true,
          recommendedConnectorSetup: true,
        },
      });
      const updated = await db.trackedWorkspace.updateMany({
        where: {
          id: trackedWorkspaceId,
          capabilitySetupRevision: expectedRevision,
        },
        data: {
          capabilitySetup: setup,
          recommendedConnectorSetup,
          capabilitySetupRevision: { increment: 1 },
        },
      });
      if (
        updated.count === 1 &&
        previous?.ownerOrganizationId !== null &&
        previous?.ownerOrganizationId !== undefined
      ) {
        const defaults = await db.organizationCapabilityDefaults.findUnique({
          where: { organizationId: previous.ownerOrganizationId },
          select: { recommendedConnectorItems: true },
        });
        await deleteDismissalsLeaving(
          db,
          previous.ownerOrganizationId,
          recommendationsLeaving(
            {
              before: defaults?.recommendedConnectorItems,
              after: defaults?.recommendedConnectorItems,
            },
            [
              {
                externalId: previous.externalId,
                before: previous.recommendedConnectorSetup,
                after: recommendedConnectorSetup,
              },
            ],
          ),
        );
      }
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
        sharedByUserId: true,
        sharedByUser: { select: { name: true } },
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
      return records(db, { skills, plugins, agents, pipelines });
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
        sharedByUserId: true,
        sharedByUser: { select: { name: true } },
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
      return records(db, { skills, plugins, agents, pipelines });
    },

    async connections(ids) {
      const externalIds = [...new Set(ids.filter(isUuid))];
      if (externalIds.length === 0) return [];
      const rows = await db.mcpConnection.findMany({
        where: { externalId: { in: externalIds } },
        select: CONNECTOR_SELECT,
      });
      return connectorRecords(
        db,
        rows.filter(
          (row) =>
            row.ownerType !== 'ORGANIZATION' ||
            isOrganizationShareableMcpServer(row.serverKey),
        ),
      );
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
      return connectorRecords(
        db,
        rows.filter((row) => isOrganizationShareableMcpServer(row.serverKey)),
      );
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
  connectedAt: true,
  connectedByUserId: true,
  connectedByUser: { select: { name: true } },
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
async function connectorRecords(
  db: Prisma.TransactionClient,
  rows: readonly ConnectorRow[],
): Promise<ConnectorRecord[]> {
  const mapped = rows.map((row) => {
    // `connectedByUserId` is stamped when OAuth starts; only credit the person
    // once a sign-in has actually succeeded (`connectedAt !== null`).
    const hasConnected = row.connectedAt !== null;
    return {
      id: row.externalId,
      name: row.label ?? row.displayName,
      serverKey: row.serverKey,
      configId: row.configId,
      identityKind:
        row.identityKind === 'BOT' ? ('bot' as const) : ('user' as const),
      status: CONNECTOR_STATUS[row.status],
      ownerOrganizationId:
        row.ownerType === 'ORGANIZATION' ? row.ownerOrganizationId : null,
      connectedByUserId: hasConnected ? row.connectedByUserId : null,
      connectedByName: hasConnected
        ? (row.connectedByUser?.name ?? null)
        : null,
    };
  });
  await applyOrgNameOverridesByOwningOrg(
    mapped,
    (row) => (row.connectedByUserId !== null ? row.ownerOrganizationId : null),
    (row) => row.connectedByUserId ?? -1,
    (row, name) => {
      row.connectedByName = name;
    },
    db,
  );
  return mapped.map((row) => ({
    id: row.id,
    name: row.name,
    serverKey: row.serverKey,
    configId: row.configId,
    identityKind: row.identityKind,
    status: row.status,
    ownerOrganizationId: row.ownerOrganizationId,
    connectedByName: row.connectedByName,
  }));
}

export const prismaCapabilitySetupStore: CapabilitySetupStore &
  RecommendedConnectorCandidatesStore =
  createPrismaCapabilitySetupStore(prisma);

interface Row {
  readonly externalId: string;
  readonly name: string;
  readonly ownerType: string;
  readonly ownerOrganizationId: number | null;
  readonly description?: string | null;
  readonly sharedByUserId: number | null;
  readonly sharedByUser: { readonly name: string } | null;
}

async function records(
  db: Prisma.TransactionClient,
  rows: {
    readonly skills: readonly Row[];
    readonly plugins: readonly Row[];
    readonly agents: readonly Row[];
    readonly pipelines: readonly Row[];
  },
): Promise<OrganizationItemRecord[]> {
  const of = (kind: OrganizationItemKind, row: Row) => {
    const ownerOrganizationId =
      row.ownerType === 'ORGANIZATION' ? row.ownerOrganizationId : null;
    return {
      kind,
      id: row.externalId,
      name: row.name,
      description: row.description ? row.description : null,
      ownerOrganizationId,
      sharedByUserId: ownerOrganizationId !== null ? row.sharedByUserId : null,
      sharedByName:
        ownerOrganizationId !== null ? (row.sharedByUser?.name ?? null) : null,
    };
  };
  const mapped = [
    ...rows.skills.map((row) => of('skill', row)),
    ...rows.plugins.map((row) => of('plugin', row)),
    ...rows.agents.map((row) => of('agent', row)),
    ...rows.pipelines.map((row) => of('pipeline', row)),
  ];
  await applyOrgNameOverridesByOwningOrg(
    mapped,
    (row) => (row.sharedByUserId !== null ? row.ownerOrganizationId : null),
    (row) => row.sharedByUserId ?? -1,
    (row, name) => {
      row.sharedByName = name;
    },
    db,
  );
  return mapped.map((row) => ({
    kind: row.kind,
    id: row.id,
    name: row.name,
    description: row.description,
    ownerOrganizationId: row.ownerOrganizationId,
    sharedByName: row.sharedByName,
  }));
}

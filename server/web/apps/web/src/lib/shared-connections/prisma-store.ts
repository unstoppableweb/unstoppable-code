import 'server-only';
import { isOrganizationShareableMcpServer } from '@canopy/protocol/mcp-catalog';
import { prisma } from '@/lib/prisma';
import { createPrismaCapabilitySetupStore } from '@/lib/capability-setup/prisma-store';
import { projectConnectorsInUse } from '@/lib/capability-setup/service';
import { isUuid } from '@/lib/uuid';
import { Prisma } from '../../../generated/client';
import type { SharedConnectionRecord, SharedConnectionStore } from './service';
import { canUseProjectSharedConnections } from './use-policy';

// The hosted store behind the shared connections service (CAN-6243).

const CONNECTION_SELECT = {
  id: true,
  externalId: true,
  ownerOrganizationId: true,
  serverKey: true,
  configId: true,
  displayName: true,
  label: true,
  identityKind: true,
  status: true,
  routeId: true,
  enabled: true,
  enabledTools: true,
  readOnlyToolsAt: true,
} as const;

type ConnectionRow = Prisma.McpConnectionGetPayload<{
  select: typeof CONNECTION_SELECT;
}>;

const STATUS: Record<
  ConnectionRow['status'],
  SharedConnectionRecord['status']
> = {
  PENDING: 'pending',
  CONNECTED: 'connected',
  REAUTH_REQUIRED: 'needsSignIn',
  DISCONNECTED: 'disconnected',
};

/**
 * The stored tool policy: null allows every tool, a list allows those, and a
 * corrupt value allows none (fails closed, as the proxy reads it).
 */
export function storedEnabledTools(value: unknown): string[] | null {
  if (value === null || value === undefined) return null;
  return Array.isArray(value) &&
    value.every((tool): tool is string => typeof tool === 'string')
    ? value
    : [];
}

function record(row: ConnectionRow): SharedConnectionRecord | null {
  if (
    row.ownerOrganizationId === null ||
    !isOrganizationShareableMcpServer(row.serverKey)
  )
    return null;
  return {
    id: row.id,
    externalId: row.externalId,
    ownerOrganizationId: row.ownerOrganizationId,
    serverKey: row.serverKey,
    configId: row.configId,
    name: row.label ?? row.displayName,
    identityKind: row.identityKind === 'BOT' ? 'bot' : 'user',
    status: STATUS[row.status],
    routeId: row.routeId,
    enabled: row.enabled,
    enabledTools: storedEnabledTools(row.enabledTools),
    readOnlyToolsAt: row.readOnlyToolsAt,
  };
}

/** Runs reads on one database snapshot. */
export type SnapshotRead = <T>(
  read: (tx: Prisma.TransactionClient) => Promise<T>,
) => Promise<T>;

/**
 * The shared connections store over `db`. `snapshot` runs the reads that must
 * agree on one snapshot; without it they run on `db` as it is (a transaction
 * a caller already holds, or a test's client).
 */
export function createPrismaSharedConnectionStore(
  db: Prisma.TransactionClient,
  snapshot: SnapshotRead = (read) => read(db),
): SharedConnectionStore {
  return {
    useDecision: (userId, projectExternalId) =>
      canUseProjectSharedConnections(userId, projectExternalId, db),

    async hasActiveInstance(userId, trackedWorkspaceId) {
      const count = await db.workspaceInstance.count({
        where: {
          trackedWorkspaceId,
          actorUserId: userId,
          state: { in: ['CLAIMED', 'READY'] },
        },
      });
      return count > 0;
    },

    async pinChat(userId, chatId, trackedWorkspaceId) {
      const existing = await db.sharedConnectionChatClaim.findUnique({
        where: { userId_chatId: { userId, chatId } },
        select: { trackedWorkspaceId: true },
      });
      if (existing)
        return existing.trackedWorkspaceId === trackedWorkspaceId
          ? { ok: true }
          : {
              ok: false,
              pinnedToTrackedWorkspaceId: existing.trackedWorkspaceId,
            };
      try {
        await db.sharedConnectionChatClaim.create({
          data: { userId, chatId, trackedWorkspaceId },
        });
        return { ok: true };
      } catch (error) {
        // A concurrent first claim for the chat won; its project decides.
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          const winner = await db.sharedConnectionChatClaim.findUnique({
            where: { userId_chatId: { userId, chatId } },
            select: { trackedWorkspaceId: true },
          });
          if (winner?.trackedWorkspaceId === trackedWorkspaceId)
            return { ok: true };
          if (winner)
            return {
              ok: false,
              pinnedToTrackedWorkspaceId: winner.trackedWorkspaceId,
            };
        }
        throw error;
      }
    },

    // The setup and the defaults from one snapshot: the connector projects
    // update changes both in one commit, so two separate reads could pair
    // its new default with a project's old setup.
    projectConnectors: (project) =>
      snapshot((tx) =>
        projectConnectorsInUse(createPrismaCapabilitySetupStore(tx), project),
      ),

    async refreshReadOnlyTools(userId, connection) {
      // Listing stores the read-only hints on the connection.
      const { listOrganizationUpstreamTools } =
        await import('@/lib/mcp-connections/tool-listing');
      await listOrganizationUpstreamTools(
        { id: userId },
        connection.ownerOrganizationId,
        connection.externalId,
      );
    },

    async formerMember(userId, projectExternalId) {
      if (!isUuid(projectExternalId)) return null;
      const row = await db.trackedWorkspace.findUnique({
        where: { externalId: projectExternalId },
        select: {
          id: true,
          externalId: true,
          name: true,
          state: true,
          ownerType: true,
          ownerOrganization: {
            select: { id: true, externalId: true, deletedAt: true },
          },
        },
      });
      const organization = row?.ownerOrganization;
      if (
        !row ||
        row.ownerType !== 'ORGANIZATION' ||
        row.state !== 'ACTIVE' ||
        !organization ||
        organization.deletedAt !== null
      )
        return null;
      // A chat is pinned only once a claim was issued, which needed a grant.
      const pinned = await db.sharedConnectionChatClaim.findFirst({
        where: { userId, trackedWorkspaceId: row.id },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      if (!pinned) return null;
      const person = await db.user.findUnique({
        where: { id: userId },
        select: { name: true },
      });
      return {
        project: {
          trackedWorkspaceId: row.id,
          externalId: row.externalId,
          name: row.name,
          organizationId: organization.id,
          organizationExternalId: organization.externalId,
        },
        personName: person?.name ?? null,
        lastPinnedAt: pinned.createdAt,
      };
    },

    async noticeAdmins(notice, since) {
      const { queueSharedConnectionAdminNotice } =
        await import('./admin-notices');
      await queueSharedConnectionAdminNotice(notice, new Date(), { since });
    },

    async organizationConnections(organizationId, externalIds) {
      const ids = [...new Set(externalIds.filter(isUuid))];
      if (ids.length === 0) return [];
      const rows = await db.mcpConnection.findMany({
        where: {
          externalId: { in: ids },
          ownerType: 'ORGANIZATION',
          ownerOrganizationId: organizationId,
        },
        select: CONNECTION_SELECT,
      });
      return rows.flatMap((row) => {
        const found = record(row);
        return found ? [found] : [];
      });
    },
  };
}

export const prismaSharedConnectionStore: SharedConnectionStore =
  createPrismaSharedConnectionStore(prisma, (read) =>
    prisma.$transaction(read, {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    }),
  );

import 'server-only';
import { isOrganizationShareableMcpServer } from '@canopy/protocol/mcp-catalog';
import { prisma } from '@/lib/prisma';
import { createPrismaCapabilitySetupStore } from '@/lib/capability-setup/prisma-store';
import { projectConnectorsInUse } from '@/lib/capability-setup/service';
import { isUuid } from '@/lib/uuid';
import { Prisma } from '../../../generated/client';
import type { SharedConnectionRecord, SharedConnectionStore } from './service';
import { canUseProjectSharedConnections } from './use-policy';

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

export type SnapshotRead = <T>(
  read: (tx: Prisma.TransactionClient) => Promise<T>,
) => Promise<T>;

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

    projectConnectors: (project) =>
      snapshot((tx) =>
        projectConnectorsInUse(createPrismaCapabilitySetupStore(tx), project),
      ),

    async refreshReadOnlyTools(userId, connection) {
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

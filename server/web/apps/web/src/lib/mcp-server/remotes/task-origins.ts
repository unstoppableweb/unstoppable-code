import type { TaskOrigin } from '@canopy/protocol/portable-tasks';
import { parseExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { isCanonicalUuid, type OAuthDb } from '@/lib/oauth-server/contract';
import type { RootPrismaClient } from '@/lib/prisma';
import type { ServerAuthorizedToolContext } from '../types';
import type { ResolvedRemote } from './types';
import { boundedExternalAgentName, safeClientName } from '../sender-name';

const DEFAULT_ORIGIN = 'user';

type TaskOriginDatabase = OAuthDb | RootPrismaClient;

async function database(
  context: ServerAuthorizedToolContext,
): Promise<TaskOriginDatabase> {
  if (context.db !== undefined) return context.db;
  const { prisma } = await import('@/lib/prisma');
  return prisma;
}

function hasValidScope(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): boolean {
  return (
    Number.isSafeInteger(context.user.id) &&
    context.user.id > 0 &&
    Number.isSafeInteger(remote.identityId) &&
    remote.identityId > 0 &&
    isCanonicalUuid(context.user.externalId) &&
    isCanonicalUuid(context.connection.externalId) &&
    isCanonicalUuid(remote.remoteId)
  );
}

function requireValidScope(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): void {
  if (!hasValidScope(context, remote)) {
    throw new Error('Task origin operation failed.');
  }
}

function userOrigin(context: ServerAuthorizedToolContext): TaskOrigin {
  return { kind: DEFAULT_ORIGIN, userId: context.user.externalId };
}

/** Persist the authenticated connection snapshot for a newly created remote task. */
export async function recordRemoteTaskOrigin(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  taskId: string,
): Promise<void> {
  requireValidScope(context, remote);
  if (!isCanonicalUuid(taskId)) {
    throw new Error('Task origin operation failed.');
  }

  try {
    const db = await database(context);
    const identity = await db.agentRemoteIdentity.findFirst({
      where: {
        id: remote.identityId,
        userId: context.user.id,
        externalId: remote.remoteId,
      },
      select: { id: true },
    });
    if (identity === null) {
      throw new Error('Task origin operation failed.');
    }

    const taskIdentity = await db.agentRemoteEntityIdentity.findFirst({
      where: {
        agentRemoteIdentityId: identity.id,
        externalId: taskId,
        OR: [
          { entityKind: 'WORKTREE' },
          { entityKind: 'WORK_ENTRY' },
          { entityKind: 'TASK' },
        ],
      },
      select: { externalId: true },
    });
    if (taskIdentity === null) {
      throw new Error('Task origin operation failed.');
    }

    const row = await db.agentRemoteTaskOrigin.upsert({
      where: {
        agentRemoteIdentityId_taskExternalId: {
          agentRemoteIdentityId: identity.id,
          taskExternalId: taskId,
        },
      },
      create: {
        agentRemoteIdentityId: identity.id,
        taskExternalId: taskId,
        connectionExternalId: context.connection.externalId,
        clientName: boundedExternalAgentName(context.connection),
        verified: context.connection.verified,
      },
      // Creation provenance is immutable; a replay must preserve the first sender.
      update: {},
      select: { connectionExternalId: true },
    });
    if (row.connectionExternalId !== context.connection.externalId) {
      throw new Error('Task origin operation failed.');
    }
  } catch {
    throw new Error('Task origin operation failed.');
  }
}

/** Read the creation origin within this authenticated user's remote namespace. */
export async function readRemoteTaskOrigin(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  taskId: string,
): Promise<TaskOrigin> {
  requireValidScope(context, remote);
  if (!isCanonicalUuid(taskId)) {
    throw new Error('Task origin operation failed.');
  }

  try {
    const row = await (
      await database(context)
    ).agentRemoteTaskOrigin.findFirst({
      where: {
        agentRemoteIdentityId: remote.identityId,
        taskExternalId: taskId,
        agentRemoteIdentity: {
          is: { userId: context.user.id, externalId: remote.remoteId },
        },
      },
      select: {
        connectionExternalId: true,
        clientName: true,
        verified: true,
      },
    });
    if (row === null) return userOrigin(context);

    const origin = parseExternalAgentSender({
      kind: 'external_agent',
      connectionId: row.connectionExternalId,
      clientName: safeClientName(row.clientName),
      verified: row.verified,
      userId: context.user.externalId,
    });
    return origin ?? userOrigin(context);
  } catch {
    throw new Error('Task origin operation failed.');
  }
}

/** Return task IDs created by this authenticated connection, scoped to one remote. */
export async function filterRemoteTaskIdsForConnection(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  taskIds: readonly string[],
): Promise<ReadonlySet<string>> {
  requireValidScope(context, remote);
  const uniqueIds = [...new Set(taskIds.filter(isCanonicalUuid))];
  if (uniqueIds.length === 0) return new Set();

  try {
    const rows = await (
      await database(context)
    ).agentRemoteTaskOrigin.findMany({
      where: {
        agentRemoteIdentityId: remote.identityId,
        taskExternalId: { in: uniqueIds },
        connectionExternalId: context.connection.externalId,
        agentRemoteIdentity: {
          is: { userId: context.user.id, externalId: remote.remoteId },
        },
      },
      select: { taskExternalId: true },
    });
    return new Set(
      rows.flatMap((row) =>
        uniqueIds.includes(row.taskExternalId) ? [row.taskExternalId] : [],
      ),
    );
  } catch {
    throw new Error('Task origin operation failed.');
  }
}

import 'server-only';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';

// ---------------------------------------------------------------------------
// The usage record of shared connections (CAN-6249; spec FR-9). The proxy
// records every tool call to an organization connection, allowed or refused,
// with the person and key it authenticated and the project and chat of the
// claim it verified: the server's own knowledge of the call, never what the
// app reports. Payloads and results are never recorded. Kept 180 days.
// ---------------------------------------------------------------------------

const log = loggerFor('shared-connections/usage');

/** How long a use stays listed. */
export const SHARED_CONNECTION_USAGE_RETENTION_DAYS = 180;
const RETENTION_MS = SHARED_CONNECTION_USAGE_RETENTION_DAYS * 24 * 60 * 60_000;

const clip = (text: string, max: number): string =>
  text.length <= max ? text : text.slice(0, max);

export interface SharedConnectionUse {
  readonly organizationId: number;
  readonly connection: { readonly id: number; readonly name: string };
  readonly userId: number;
  /** The claim's project, when the claim was valid. */
  readonly project: {
    readonly trackedWorkspaceId: number;
    readonly name: string;
  } | null;
  readonly chatId: string | null;
  readonly runKind: string | null;
  readonly method: string;
  readonly tool: string | null;
  readonly outcome: 'ALLOWED' | 'REFUSED';
  readonly reason: string | null;
}

/**
 * Records one use. Never throws: a failure to record must not change what the
 * call does, so it is logged and the call goes on.
 */
export async function recordSharedConnectionUse(
  use: SharedConnectionUse,
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  const data = {
    organizationId: use.organizationId,
    connectionId: use.connection.id,
    connectionName: clip(use.connection.name, 256),
    userId: use.userId,
    trackedWorkspaceId: use.project?.trackedWorkspaceId ?? null,
    projectName: use.project ? clip(use.project.name, 256) : null,
    chatId: use.chatId === null ? null : clip(use.chatId, 256),
    runKind: use.runKind,
    method: clip(use.method, 128),
    tool: use.tool === null ? null : clip(use.tool, 256),
    outcome: use.outcome,
    reason: use.reason === null ? null : clip(use.reason, 64),
  };
  try {
    try {
      await db.sharedConnectionUsageEvent.create({ data });
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== 'P2003' ||
        (await db.mcpConnection.findUnique({
          where: { id: data.connectionId },
          select: { id: true },
        })) !== null
      )
        throw error;
      // Match the foreign key's SET NULL behavior when removal won the race.
      await db.sharedConnectionUsageEvent.create({
        data: { ...data, connectionId: null },
      });
    }
  } catch (error) {
    log.error('Recording a shared connection use failed', {
      error: error instanceof Error ? error.message : String(error),
      organizationId: use.organizationId,
      connectionId: use.connection.id,
    });
  }
}

/** Deletes one bounded batch of uses older than the retention period. */
export async function pruneExpiredSharedConnectionUsage(
  options: { batchSize?: number; now?: Date } = {},
  db: Prisma.TransactionClient = prisma,
): Promise<{ deleted: number; hasMore: boolean }> {
  const batchSize = Math.min(5000, Math.max(1, options.batchSize ?? 1000));
  const before = new Date(
    (options.now?.getTime() ?? Date.now()) - RETENTION_MS,
  );
  const rows = await db.sharedConnectionUsageEvent.findMany({
    where: { createdAt: { lt: before } },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
    take: batchSize,
  });
  if (rows.length === 0) return { deleted: 0, hasMore: false };
  const { count } = await db.sharedConnectionUsageEvent.deleteMany({
    where: { id: { in: rows.map((row) => row.id) } },
  });
  return { deleted: count, hasMore: rows.length === batchSize };
}

/** The JSON-RPC method, id and tool of one request body, when it is one. */
export function jsonRpcCall(json: unknown): {
  readonly method: string;
  readonly id: string | number | null;
  readonly tool: string | null;
} | null {
  if (typeof json !== 'object' || json === null || Array.isArray(json))
    return null;
  const method = 'method' in json ? json.method : undefined;
  if (typeof method !== 'string') return null;
  const rawId = 'id' in json ? json.id : null;
  const params = 'params' in json ? json.params : undefined;
  const name =
    typeof params === 'object' && params !== null && 'name' in params
      ? params.name
      : undefined;
  return {
    method,
    id: typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null,
    tool: method === 'tools/call' && typeof name === 'string' ? name : null,
  };
}

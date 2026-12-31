import { loggerFor } from '@/lib/logger';
import {
  refreshExpiringConnections,
  type RefreshConnectionsResult,
} from '@/lib/mcp-connections/refresh-job';
import {
  fillMcpScopeProjects,
  type McpScopeFillCounts,
} from '@/lib/mcp-connections/scope-fill';
import {
  queueSharedConnectionExpiryNotices,
  runSharedConnectionAdminNoticeSweep,
} from '@/lib/shared-connections/admin-notices';
import { pruneExpiredSharedConnectionUsage } from '@/lib/shared-connections/usage';

const log = loggerFor('mcp-connections/refresh');

export type McpConnectionsRefreshRunResult = RefreshConnectionsResult & {
  sharedConnectionUsagePruned: { deleted: number; hasMore: boolean };
  sharedConnectionNotices: {
    delivered: number;
    failed: number;
    dropped: number;
  };
  scopeFills: McpScopeFillCounts;
};

async function pruneUsage(): Promise<{ deleted: number; hasMore: boolean }> {
  try {
    return await pruneExpiredSharedConnectionUsage({ batchSize: 5000 });
  } catch (error) {
    log.error('Shared connection usage pruning failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { deleted: 0, hasMore: true };
  }
}

async function sendNotices(): Promise<{
  delivered: number;
  failed: number;
  dropped: number;
}> {
  try {
    await queueSharedConnectionExpiryNotices({ batchSize: 200 });
  } catch (error) {
    log.error('Shared connection expiry notices failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    return await runSharedConnectionAdminNoticeSweep({ batchSize: 50 });
  } catch (error) {
    log.error('Shared connection admin notices failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { delivered: 0, failed: 0, dropped: 0 };
  }
}

export async function runMcpConnectionsRefresh(): Promise<McpConnectionsRefreshRunResult> {
  const refreshed = await refreshExpiringConnections();
  return {
    ...refreshed,
    sharedConnectionUsagePruned: await pruneUsage(),
    sharedConnectionNotices: await sendNotices(),
    scopeFills: await fillMcpScopeProjects(),
  };
}

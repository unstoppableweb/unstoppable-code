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

// Its own module, not refresh-job.ts, so the refresh job keeps no shared
// connection imports and neither module can import the other.
const log = loggerFor('mcp-connections/refresh');

export type McpConnectionsRefreshRunResult = RefreshConnectionsResult & {
  sharedConnectionUsagePruned: { deleted: number; hasMore: boolean };
  sharedConnectionNotices: {
    delivered: number;
    failed: number;
    dropped: number;
  };
  /** Projects given their "All projects" account (CAN-7661). */
  scopeFills: McpScopeFillCounts;
};

/**
 * One bounded batch of shared connection uses past their retention
 * (CAN-6249), on the connections cron so no new job is needed. A failure is
 * logged and never fails the refresh.
 */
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

/**
 * One bounded batch of shared connection notices to organization admins
 * (CAN-6252), after queueing one for each organization connection that
 * newly needs a sign-in (CAN-6253). A failure is logged and never fails the
 * refresh.
 */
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

/**
 * The connections cron: refresh expiring upstream grants, then prune shared
 * connection usage, send shared connection notices and finish "All projects"
 * fills. Called by the
 * `mcp-connections/refresh` route and the scheduler (CAN-7962). Only the
 * refresh itself can throw.
 */
export async function runMcpConnectionsRefresh(): Promise<McpConnectionsRefreshRunResult> {
  const refreshed = await refreshExpiringConnections();
  return {
    ...refreshed,
    sharedConnectionUsagePruned: await pruneUsage(),
    sharedConnectionNotices: await sendNotices(),
    scopeFills: await fillMcpScopeProjects(),
  };
}

import {
  expirePendingActionsDue,
  scrubPendingActionOutcomes,
} from '@/lib/mcp-server/confirmation';
import { purgeExpiredChatMatches } from '@/lib/memory-sync/cloud-chat-matches';
import { scrubToolCursors } from '@/lib/mcp-server/tool-cursors';
import { scrubToolReceipts } from '@/lib/mcp-server/tool-receipts';
import { purgeExpiredCloudWriteStorage } from '@/lib/mcp-server/cloud-write-retention';
import { purgeExpiredLiveReadWindows } from '@/lib/mcp-server/limits/live-reads';
import { expireConnectionsDue } from '@/lib/oauth-server/connections';
import {
  expireIdleTokenFamilies,
  purgeExpiredCredentialRecords,
} from '@/lib/oauth-server/token-families';

const RETENTION_BATCH_LIMIT = 500;

type CloudWriteStoragePurge = Awaited<
  ReturnType<typeof purgeExpiredCloudWriteStorage>
>;

export type ExternalAgentRetentionResult = CloudWriteStoragePurge & {
  expired: Awaited<ReturnType<typeof expirePendingActionsDue>>;
  scrubbed: Awaited<ReturnType<typeof scrubPendingActionOutcomes>>;
  receipts: Awaited<ReturnType<typeof scrubToolReceipts>>;
  cursors: Awaited<ReturnType<typeof scrubToolCursors>>;
  chatMatches: Awaited<ReturnType<typeof purgeExpiredChatMatches>>;
  liveReadWindows: Awaited<ReturnType<typeof purgeExpiredLiveReadWindows>>;
  connectionsExpired: Awaited<ReturnType<typeof expireConnectionsDue>>;
  tokenFamiliesExpired: Awaited<ReturnType<typeof expireIdleTokenFamilies>>;
  credentials: Awaited<ReturnType<typeof purgeExpiredCredentialRecords>>;
};

/**
 * Enforces MCP and OAuth retention: expires undecided pending actions, materializes
 * expired connections and idle token families, purges expired credential records,
 * scrubs stored arguments and outcomes past 24 hours and tombstones past 90 days,
 * and deletes write receipts past 90 days, expired read cursors, and stale cloud-write
 * admissions, call windows and receipts. It runs whether or not the MCP flag is on,
 * because removing expired data is always safe. Called by the
 * `external-agents/retention` route and the scheduler (CAN-7962).
 */
export async function runExternalAgentRetention(
  now: Date,
): Promise<ExternalAgentRetentionResult> {
  const expired = await expirePendingActionsDue(now);
  const scrubbed = await scrubPendingActionOutcomes(now);
  const receipts = await scrubToolReceipts(now);
  const cursors = await scrubToolCursors(now);
  const chatMatches = await purgeExpiredChatMatches(now);
  const cloudWriteStorage = await purgeExpiredCloudWriteStorage(undefined, now);
  const liveReadWindows = await purgeExpiredLiveReadWindows();
  // Request-time checks already reject expired connections, families, and actions; only retained-row cleanup waits for this sweep.
  const connectionsExpired = await expireConnectionsDue({
    now,
    limit: RETENTION_BATCH_LIMIT,
  });
  const tokenFamiliesExpired = await expireIdleTokenFamilies({
    now,
    limit: RETENTION_BATCH_LIMIT,
  });
  const credentials = await purgeExpiredCredentialRecords({
    now,
    limit: RETENTION_BATCH_LIMIT,
  });
  return {
    expired,
    scrubbed,
    receipts,
    cursors,
    chatMatches,
    ...cloudWriteStorage,
    liveReadWindows,
    connectionsExpired,
    tokenFamiliesExpired,
    credentials,
  };
}

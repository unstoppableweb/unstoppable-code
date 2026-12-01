import { prisma } from '@/lib/prisma';
import { listDesktopOnlyCuratedMcpKeys } from '@/lib/curated-mcp/catalog-service';
import { refreshUpstreamTokenWithin } from './token-resolver';

export interface RefreshConnectionsResult {
  processed: number;
  refreshed: number;
  failed: number;
  skipped: number;
}

export async function refreshExpiringConnections({
  withinMs = 10 * 60_000,
  limit = 100,
}: {
  withinMs?: number;
  limit?: number;
} = {}): Promise<RefreshConnectionsResult> {
  if (
    !Number.isFinite(withinMs) ||
    withinMs < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000
  )
    throw new Error('invalid_refresh_options');
  const now = new Date();
  await prisma.mcpOAuthPendingFlow.deleteMany({
    where: { expiresAt: { lte: now } },
  });
  // The cloud never uses a connection to a desktop-only server, so its grant
  // is not kept alive (REG-3035).
  const desktopOnlyKeys = [...(await listDesktopOnlyCuratedMcpKeys())];
  const rows = await prisma.mcpConnection.findMany({
    where: {
      ...(desktopOnlyKeys.length > 0
        ? { NOT: { kind: 'CURATED', serverKey: { in: desktopOnlyKeys } } }
        : {}),
      status: 'CONNECTED',
      authMode: 'OAUTH',
      refreshTokenEnc: { not: null },
      clientRegistrationId: { not: null },
      expiresAt: { lte: new Date(now.getTime() + withinMs) },
      OR: [{ refreshRetryAt: null }, { refreshRetryAt: { lte: now } }],
    },
    select: { id: true, version: true },
    take: limit,
    orderBy: [
      { lastRefreshAt: { sort: 'asc', nulls: 'first' } },
      { id: 'asc' },
    ],
  });
  let refreshed = 0;
  let failed = 0;
  let skipped = 0;
  // Ten bounded workers keep the maximum 100-row request within the cron deadline.
  let next = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(10, rows.length) },
      async (): Promise<void> => {
        while (next < rows.length) {
          const row = rows[next++];
          let recordAttempt = false;
          try {
            const { outcome } = await refreshUpstreamTokenWithin(
              row.id,
              withinMs,
            );
            recordAttempt = outcome === 'unrefreshable' || outcome === 'failed';
            if (outcome === 'refreshed') refreshed++;
            else if (outcome === 'failed') failed++;
            else skipped++;
          } catch {
            failed++;
            recordAttempt = true;
          }
          if (recordAttempt) {
            await prisma.mcpConnection.updateMany({
              where: { id: row.id, version: row.version, status: 'CONNECTED' },
              data: { lastRefreshAt: new Date() },
            });
          }
        }
      },
    ),
  );
  return { processed: rows.length, refreshed, failed, skipped };
}

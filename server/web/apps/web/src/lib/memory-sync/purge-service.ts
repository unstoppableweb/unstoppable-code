import { loggerFor } from '@/lib/logger';
import { withSerializationRetry } from '@/lib/prisma-serializable';
import { memorySyncError } from './errors';
import { purgeMemoryScope, purgeMemorySyncAccount } from './purge-store';
import { publishMemoryScopeSignal } from './realtime';
import { missingMemoryScopeFailure } from './scope-service';

const logger = loggerFor('memory-sync-purge');

export async function deleteMemoryScopeFromCloud(input: {
  readonly userId: number;
  readonly scopeId: string;
  readonly now?: Date;
}): Promise<void> {
  const now = input.now ?? new Date();
  const purged = await withSerializationRetry(() =>
    purgeMemoryScope({ userId: input.userId, scopeId: input.scopeId, now }),
  );
  if (purged.deleted === null) {
    const missing = await missingMemoryScopeFailure(
      input.userId,
      input.scopeId,
    );
    if (missing.code === 'memory_scope_deleted') return;
    throw memorySyncError(missing.code);
  }
  logger.info('memory_sync.purge.scope', {});
  await publishMemoryScopeSignal({
    userId: input.userId,
    scopeId: purged.deleted.scopeId,
    seq: purged.deleted.seq,
    reason: 'deleted',
    at: now,
  });
}

export async function purgeMemorySyncAccountFromCloud(input: {
  readonly userId: number;
  readonly now?: Date;
}): Promise<void> {
  const now = input.now ?? new Date();
  const purged = await withSerializationRetry(() =>
    purgeMemorySyncAccount({ userId: input.userId, now }),
  );
  logger.info('memory_sync.purge.account', {
    scopes: purged.scopes.length,
    devices: purged.devices,
  });
  for (const scope of purged.scopes) {
    await publishMemoryScopeSignal({
      userId: input.userId,
      scopeId: scope.scopeId,
      seq: scope.seq,
      reason: 'deleted',
      at: now,
    });
  }
}

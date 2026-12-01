import { pruneExpiredOwnerDepartureNotices } from './owner-departure-service';
import {
  createObjectDeletionSweeper,
  type ObjectDeletionDelegate,
  type ObjectDeletionRow,
} from '@/lib/gcp/object-deletion-sweeper';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import {
  deleteSharedContainerObject,
  mapSharedContainerStorageOperations,
} from './storage/shared-container-storage';
import { parseSharedContainerObjectKey } from './storage/shared-container-object-key';
import {
  SHARED_CONTAINER_COMMIT_IDEMPOTENCY_TTL_MS,
  SHARED_CONTAINER_STAGING_SESSION_TTL_MS,
} from './shared-container-retention';

const DEFAULT_BATCH_SIZE = 100;
const MAX_BATCH_SIZE = 500;

export interface ArtifactGcResult {
  examined: number;
  referenced: number;
  deleted: number;
  failed: number;
  expiredSessions: number;
  expiredOwnerDepartureNotices: number;
  dryRun: boolean;
}

const sweepObjectDeletions = createObjectDeletionSweeper({
  delegate(tx): ObjectDeletionDelegate {
    return {
      deleteMany: (args) =>
        tx.sharedContainerObjectDeletion.deleteMany(
          args as Parameters<
            typeof tx.sharedContainerObjectDeletion.deleteMany
          >[0],
        ),
      updateMany: (args) =>
        tx.sharedContainerObjectDeletion.updateMany(
          args as Parameters<
            typeof tx.sharedContainerObjectDeletion.updateMany
          >[0],
        ),
    };
  },
  claimCandidates: (tx, batchSize) =>
    tx.$queryRaw<ObjectDeletionRow[]>(Prisma.sql`
      SELECT id, object_key AS "objectKey", attempts,
             transient_attempts AS "transientAttempts",
             first_transient_failure_at AS "firstTransientFailureAt"
      FROM shared_container_object_deletions
      WHERE eligible_after <= CURRENT_TIMESTAMP
        AND status IN ('PENDING', 'LEASED')
        AND (locked_until IS NULL OR locked_until <= CURRENT_TIMESTAMP)
      ORDER BY eligible_after ASC, id ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `),
  async findLiveKeys(tx, keys) {
    const rows = await tx.sharedContainerArtifact.findMany({
      where: { objectKey: { in: keys } },
      select: { objectKey: true },
    });
    return rows.map((row) => row.objectKey);
  },
  parseKey: (key) => parseSharedContainerObjectKey(key) !== null,
  async deleteObject(key) {
    await mapSharedContainerStorageOperations([key], async (objectKey) =>
      deleteSharedContainerObject(objectKey),
    );
  },
  labels: {
    loggerName: 'shared-container-artifact-gc',
    invalidKey: 'Invalid shared-container object key',
    failureLog: 'Shared-container object deletion failed',
    transientFailure: 'Transient shared-container object deletion failure',
    persistentTransientFailure:
      'Persistent transient shared-container deletion failure',
    permanentFailure: 'Permanent shared-container object deletion failure',
  },
});

export async function runSharedContainerArtifactGc(
  options: { dryRun?: boolean; batchSize?: number } = {},
): Promise<ArtifactGcResult> {
  const batchSize = Math.min(
    MAX_BATCH_SIZE,
    Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_BATCH_SIZE)),
  );
  const dryRun = options.dryRun === true;
  const pruneNow = Date.now();
  const expiredSessionWhere = {
    OR: [
      {
        status: 'OPEN' as const,
        createdAt: {
          lt: new Date(pruneNow - SHARED_CONTAINER_STAGING_SESSION_TTL_MS),
        },
      },
      {
        status: 'COMMITTED' as const,
        committedAt: {
          lt: new Date(pruneNow - SHARED_CONTAINER_COMMIT_IDEMPOTENCY_TTL_MS),
        },
      },
    ],
  };
  let expiredSessions: number;
  if (dryRun) {
    expiredSessions = await prisma.sharedContainerStagingSession.count({
      where: expiredSessionWhere,
    });
  } else {
    const expired = await prisma.sharedContainerStagingSession.findMany({
      where: expiredSessionWhere,
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: batchSize,
    });
    const result =
      expired.length === 0
        ? { count: 0 }
        : await prisma.sharedContainerStagingSession.deleteMany({
            where: {
              id: { in: expired.map(({ id }) => id) },
              ...expiredSessionWhere,
            },
          });
    expiredSessions = result.count;
  }
  return {
    ...(await sweepObjectDeletions({ dryRun, batchSize })),
    expiredSessions,
    expiredOwnerDepartureNotices: (
      await pruneExpiredOwnerDepartureNotices({ dryRun, batchSize })
    ).deleted,
  };
}

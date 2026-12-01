import 'server-only';
import { z } from 'zod';
import {
  createObjectDeletionSweeper,
  type ObjectDeletionDelegate,
  type ObjectDeletionRow,
  type ObjectDeletionSweepResult,
} from '@/lib/gcp/object-deletion-sweeper';
import { WEB_CORE_IDEMPOTENCY_TTL_MS } from '@/lib/web-core/idempotency';
import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  deleteSharedArtifactObject,
  isSharedArtifactObjectKey,
} from './storage';

/**
 * Shared artifact garbage collection (CAN-8016). The object deletion queue
 * is filled by the delete triggers on revisions and uploads; this drains it
 * after the 24 hour grace period, with live revision content and poster keys as the backstop
 * against a wrongly queued key. The same run deletes expired uploads and
 * committed upload rows older than the idempotency window. It runs from the
 * shared-container GC route behind the same switch.
 */

// The sweeper builds exactly these argument shapes; parsing them keeps the
// delegate typed without a cast.
const STATUS = z.enum(['PENDING', 'LEASED', 'QUARANTINED']);
const DELETE_ARGS = z.object({
  where: z.object({
    id: z.object({ in: z.array(z.number().int()) }),
    status: STATUS.optional(),
    lockedUntil: z.date().nullable().optional(),
  }),
});
const UPDATE_ARGS = z.object({
  where: DELETE_ARGS.shape.where,
  data: z.object({
    status: STATUS.optional(),
    lockedUntil: z.date().nullable().optional(),
    lastError: z.string().nullable().optional(),
    attempts: z.object({ increment: z.number().int() }).optional(),
    transientAttempts: z.object({ increment: z.number().int() }).optional(),
    firstTransientFailureAt: z.date().nullable().optional(),
    eligibleAfter: z.date().optional(),
  }),
});

const sweepSharedArtifactObjectDeletions = createObjectDeletionSweeper({
  delegate(tx): ObjectDeletionDelegate {
    return {
      deleteMany: (args) =>
        tx.sharedArtifactObjectDeletion.deleteMany(DELETE_ARGS.parse(args)),
      updateMany: (args) =>
        tx.sharedArtifactObjectDeletion.updateMany(UPDATE_ARGS.parse(args)),
    };
  },
  claimCandidates: (tx, batchSize) =>
    tx.$queryRaw<ObjectDeletionRow[]>(Prisma.sql`
      SELECT id, object_key AS "objectKey", attempts,
             transient_attempts AS "transientAttempts",
             first_transient_failure_at AS "firstTransientFailureAt"
      FROM shared_artifact_object_deletions
      WHERE eligible_after <= CURRENT_TIMESTAMP
        AND status IN ('PENDING', 'LEASED')
        AND (locked_until IS NULL OR locked_until <= CURRENT_TIMESTAMP)
      ORDER BY eligible_after ASC, id ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `),
  async findLiveKeys(tx, keys) {
    // A live revision's content or poster key (CAN-8231) is never deleted.
    const rows = await tx.sharedArtifactRevision.findMany({
      where: {
        OR: [{ objectKey: { in: keys } }, { posterObjectKey: { in: keys } }],
      },
      select: { objectKey: true, posterObjectKey: true },
    });
    const live = new Set(keys);
    return [
      ...new Set(
        rows
          .flatMap((row) => [row.objectKey, row.posterObjectKey])
          .filter((key): key is string => key !== null && live.has(key)),
      ),
    ];
  },
  parseKey: isSharedArtifactObjectKey,
  deleteObject: deleteSharedArtifactObject,
  labels: {
    loggerName: 'shared-artifact-gc',
    invalidKey: 'Invalid shared artifact object key',
    failureLog: 'Shared artifact object deletion failed',
    transientFailure: 'Transient shared artifact object deletion failure',
    persistentTransientFailure:
      'Persistent transient shared artifact deletion failure',
    permanentFailure: 'Permanent shared artifact object deletion failure',
  },
});

export interface SharedArtifactGcResult extends ObjectDeletionSweepResult {
  expiredUploadsDeleted: number;
  committedUploadsDeleted: number;
}

export async function runSharedArtifactGc(
  options: { dryRun?: boolean; batchSize?: number } = {},
): Promise<SharedArtifactGcResult> {
  const dryRun = options.dryRun === true;
  const now = new Date();
  let expiredUploadsDeleted = 0;
  let committedUploadsDeleted = 0;
  if (!dryRun) {
    // One conditional delete each, so it cannot race a commit that just
    // marked a row COMMITTED. The upload trigger queues uncommitted objects.
    expiredUploadsDeleted = (
      await prisma.sharedArtifactUpload.deleteMany({
        where: {
          status: { in: ['OPEN', 'UPLOADED'] },
          expiresAt: { lte: now },
        },
      })
    ).count;
    committedUploadsDeleted = (
      await prisma.sharedArtifactUpload.deleteMany({
        where: {
          status: 'COMMITTED',
          committedAt: {
            lte: new Date(now.getTime() - WEB_CORE_IDEMPOTENCY_TTL_MS),
          },
        },
      })
    ).count;
  }
  const sweep = await sweepSharedArtifactObjectDeletions(options);
  return { ...sweep, expiredUploadsDeleted, committedUploadsDeleted };
}

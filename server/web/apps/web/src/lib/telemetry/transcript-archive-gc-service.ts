import {
  createObjectDeletionSweeper,
  type ObjectDeletionDelegate,
  type ObjectDeletionRow,
} from '@/lib/gcp/object-deletion-sweeper';
import { Prisma } from '../../../generated/client';
import { deleteTranscriptArchiveObject } from './transcript-archive-storage';

function isTranscriptArchiveKey(key: string): boolean {
  const parts = key.split('/');
  return (
    parts.length === 5 &&
    parts[0] === 'transcripts' &&
    parts.slice(1, 4).every((part) => part.length > 0) &&
    /^\d+\.jsonl$/.test(parts[4] ?? '')
  );
}

const sweepTranscriptArchiveDeletions = createObjectDeletionSweeper({
  delegate(tx): ObjectDeletionDelegate {
    return {
      deleteMany: (args) =>
        tx.transcriptArchiveObjectDeletion.deleteMany(
          args as Parameters<
            typeof tx.transcriptArchiveObjectDeletion.deleteMany
          >[0],
        ),
      updateMany: (args) =>
        tx.transcriptArchiveObjectDeletion.updateMany(
          args as Parameters<
            typeof tx.transcriptArchiveObjectDeletion.updateMany
          >[0],
        ),
    };
  },
  claimCandidates: (tx, batchSize) =>
    tx.$queryRaw<ObjectDeletionRow[]>(Prisma.sql`
      SELECT id, object_key AS "objectKey", attempts,
             transient_attempts AS "transientAttempts",
             first_transient_failure_at AS "firstTransientFailureAt"
      FROM transcript_archive_object_deletions
      WHERE eligible_after <= CURRENT_TIMESTAMP
        AND status IN ('PENDING', 'LEASED')
        AND (locked_until IS NULL OR locked_until <= CURRENT_TIMESTAMP)
      ORDER BY eligible_after ASC, id ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `),
  async findLiveKeys(tx, keys) {
    const rows = await tx.transcriptTurn.findMany({
      where: { bodyArchiveKey: { in: keys } },
      select: { bodyArchiveKey: true },
      distinct: ['bodyArchiveKey'],
    });
    return rows.flatMap((row) =>
      row.bodyArchiveKey === null ? [] : [row.bodyArchiveKey],
    );
  },
  parseKey: isTranscriptArchiveKey,
  deleteObject: deleteTranscriptArchiveObject,
  labels: {
    loggerName: 'transcript-archive-gc',
    invalidKey: 'Invalid transcript archive object key',
    failureLog: 'Transcript archive object deletion failed',
    transientFailure: 'Transient transcript archive object deletion failure',
    persistentTransientFailure:
      'Persistent transient transcript archive deletion failure',
    permanentFailure: 'Permanent transcript archive object deletion failure',
  },
});

export const runTranscriptArchiveGc = sweepTranscriptArchiveDeletions;

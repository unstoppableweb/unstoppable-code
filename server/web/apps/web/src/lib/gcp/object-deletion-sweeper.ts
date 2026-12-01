import { createHash } from 'node:crypto';
import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import { mapSharedContainerStorageOperations } from './object-storage';

const LEASE_MS = 2 * 60 * 1000;
const MAX_DELETE_ATTEMPTS = 10;
const TRANSIENT_RETRY_DELAY_MS = 5 * 60 * 1000;
const TRANSIENT_FAILURE_QUARANTINE_MS = 24 * 60 * 60 * 1000;
const RETRY_BASE_MS = 60 * 1000;
const MAX_RETRY_DELAY_MS = 6 * 60 * 60 * 1000;
const TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 30_000 } as const;

export interface ObjectDeletionRow {
  id: number;
  objectKey: string;
  attempts: number;
  transientAttempts: number;
  firstTransientFailureAt: Date | null;
}

export interface ObjectDeletionDelegate {
  deleteMany(args: object): Promise<{ count: number }>;
  updateMany(args: object): Promise<{ count: number }>;
}

export interface ObjectDeletionLabels {
  loggerName: string;
  invalidKey: string;
  failureLog: string;
  transientFailure: string;
  persistentTransientFailure: string;
  permanentFailure: string;
}

export interface ObjectDeletionSweepResult {
  examined: number;
  referenced: number;
  deleted: number;
  failed: number;
  dryRun: boolean;
}

export interface ObjectDeletionSweeperConfig {
  delegate(tx: Prisma.TransactionClient): ObjectDeletionDelegate;
  claimCandidates(
    tx: Prisma.TransactionClient,
    batchSize: number,
  ): Promise<ObjectDeletionRow[]>;
  findLiveKeys(tx: Prisma.TransactionClient, keys: string[]): Promise<string[]>;
  parseKey(key: string): boolean;
  deleteObject(key: string): Promise<void>;
  labels: ObjectDeletionLabels;
}

/**
 * A short, non-reversible tag for correlating a deletion object across logs.
 * Object keys encode owner scope and worktree/chat identifiers, so the raw key
 * is hashed rather than logged: these sweeper logs ship to Datadog.
 */
function objectKeyTag(objectKey: string): string {
  return createHash('sha256').update(objectKey).digest('hex').slice(0, 12);
}

function deletionErrorStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || Array.isArray(error)) {
    return null;
  }
  const record = error as Record<string, unknown>;
  for (const field of ['statusCode', 'status', 'code'] as const) {
    if (!(field in record)) continue;
    const raw = record[field];
    const parsed = typeof raw === 'string' ? Number(raw) : raw;
    if (typeof parsed === 'number' && Number.isInteger(parsed)) return parsed;
  }
  return null;
}

function isPermanentDeletionError(error: unknown): boolean {
  const status = deletionErrorStatus(error);
  return (
    status !== null &&
    status >= 400 &&
    status < 500 &&
    ![408, 409, 425, 429].includes(status)
  );
}

export function createObjectDeletionSweeper(
  config: ObjectDeletionSweeperConfig,
): (options?: {
  dryRun?: boolean;
  batchSize?: number;
}) => Promise<ObjectDeletionSweepResult> {
  const logger = loggerFor(config.labels.loggerName);
  return async (options = {}) => {
    const batchSize = Math.min(
      500,
      Math.max(1, Math.trunc(options.batchSize ?? 100)),
    );
    const dryRun = options.dryRun === true;
    const claimed = await prisma.$transaction(async (tx) => {
      const candidates = await config.claimCandidates(tx, batchSize);
      if (candidates.length === 0) {
        return {
          leased: [] as ObjectDeletionRow[],
          referenced: 0,
          quarantined: 0,
          leaseExpiresAt: null as Date | null,
        };
      }
      const liveKeys = new Set(
        await config.findLiveKeys(
          tx,
          candidates.map((row) => row.objectKey),
        ),
      );
      const delegate = config.delegate(tx);
      const referencedIds = candidates
        .filter((row) => liveKeys.has(row.objectKey))
        .map((row) => row.id);
      if (referencedIds.length > 0 && !dryRun) {
        await delegate.deleteMany({ where: { id: { in: referencedIds } } });
      }
      const invalid = candidates.filter(
        (row) =>
          !liveKeys.has(row.objectKey) && !config.parseKey(row.objectKey),
      );
      if (!dryRun && invalid.length > 0) {
        await delegate.updateMany({
          where: { id: { in: invalid.map((row) => row.id) } },
          data: {
            status: 'QUARANTINED',
            lockedUntil: null,
            lastError: config.labels.invalidKey,
          },
        });
      }
      const leased = candidates.filter(
        (row) => !liveKeys.has(row.objectKey) && config.parseKey(row.objectKey),
      );
      const leaseExpiresAt = new Date(Date.now() + LEASE_MS);
      if (!dryRun && leased.length > 0) {
        await delegate.updateMany({
          where: { id: { in: leased.map((row) => row.id) } },
          data: {
            status: 'LEASED',
            lockedUntil: leaseExpiresAt,
            lastError: null,
          },
        });
      }
      return {
        leased,
        referenced: referencedIds.length,
        quarantined: invalid.length,
        leaseExpiresAt,
      };
    }, TRANSACTION_OPTIONS);

    if (dryRun) {
      return {
        examined:
          claimed.leased.length + claimed.referenced + claimed.quarantined,
        referenced: claimed.referenced,
        deleted: 0,
        failed: claimed.quarantined,
        dryRun: true,
      };
    }

    const outcomes = await mapSharedContainerStorageOperations(
      claimed.leased,
      async (row) => {
        try {
          await config.deleteObject(row.objectKey);
          return { row, ok: true as const };
        } catch (error) {
          // The raw error is carried so the log site can reduce it to
          // message-free metadata; storage error messages can echo object keys.
          return {
            row,
            ok: false as const,
            permanent: isPermanentDeletionError(error),
            error,
          };
        }
      },
    );
    const successful = outcomes
      .filter((outcome) => outcome.ok)
      .map(({ row }) => row.id);
    const failed = outcomes.filter((outcome) => !outcome.ok);
    for (const outcome of failed) {
      // The object key (owner/worktree/chat) is hashed and the raw storage
      // error is reduced to message-free metadata before shipping to Datadog.
      logger.warn(config.labels.failureLog, {
        deletionId: outcome.row.id,
        objectKeyHash: objectKeyTag(outcome.row.objectKey),
        permanent: outcome.permanent,
        ...safeErrorMeta(outcome.error),
      });
    }
    const finalized = await prisma.$transaction(async (tx) => {
      const delegate = config.delegate(tx);
      let deleted = 0;
      if (successful.length > 0) {
        const result = await delegate.deleteMany({
          where: {
            id: { in: successful },
            status: 'LEASED',
            lockedUntil: claimed.leaseExpiresAt,
          },
        });
        deleted = result.count;
      }
      const transientFailures = failed.filter((item) => !item.permanent);
      const cutoff = Date.now() - TRANSIENT_FAILURE_QUARANTINE_MS;
      const firstIds = transientFailures
        .filter(
          (item) =>
            item.row.firstTransientFailureAt === null ||
            item.row.firstTransientFailureAt === undefined,
        )
        .map((item) => item.row.id);
      const retryIds = transientFailures
        .filter(
          (item) =>
            item.row.firstTransientFailureAt instanceof Date &&
            item.row.firstTransientFailureAt.getTime() > cutoff,
        )
        .map((item) => item.row.id);
      const transientQuarantineIds = transientFailures
        .filter(
          (item) =>
            item.row.firstTransientFailureAt instanceof Date &&
            item.row.firstTransientFailureAt.getTime() <= cutoff,
        )
        .map((item) => item.row.id);
      if (firstIds.length > 0) {
        await delegate.updateMany({
          where: {
            id: { in: firstIds },
            status: 'LEASED',
            lockedUntil: claimed.leaseExpiresAt,
          },
          data: {
            status: 'PENDING',
            lockedUntil: null,
            transientAttempts: { increment: 1 },
            firstTransientFailureAt: new Date(),
            eligibleAfter: new Date(Date.now() + TRANSIENT_RETRY_DELAY_MS),
            lastError: config.labels.transientFailure,
          },
        });
      }
      if (retryIds.length > 0) {
        await delegate.updateMany({
          where: {
            id: { in: retryIds },
            status: 'LEASED',
            lockedUntil: claimed.leaseExpiresAt,
          },
          data: {
            status: 'PENDING',
            lockedUntil: null,
            transientAttempts: { increment: 1 },
            eligibleAfter: new Date(Date.now() + TRANSIENT_RETRY_DELAY_MS),
            lastError: config.labels.transientFailure,
          },
        });
      }
      if (transientQuarantineIds.length > 0) {
        await delegate.updateMany({
          where: {
            id: { in: transientQuarantineIds },
            status: 'LEASED',
            lockedUntil: claimed.leaseExpiresAt,
          },
          data: {
            status: 'QUARANTINED',
            lockedUntil: null,
            transientAttempts: { increment: 1 },
            lastError: config.labels.persistentTransientFailure,
          },
        });
      }
      const quarantineIds: number[] = [];
      const retryGroups = new Map<number, number[]>();
      for (const outcome of failed.filter((item) => item.permanent)) {
        const attempts = outcome.row.attempts + 1;
        if (attempts >= MAX_DELETE_ATTEMPTS) {
          quarantineIds.push(outcome.row.id);
        } else {
          const retryDelay = Math.min(
            MAX_RETRY_DELAY_MS,
            RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
          );
          retryGroups.set(retryDelay, [
            ...(retryGroups.get(retryDelay) ?? []),
            outcome.row.id,
          ]);
        }
      }
      if (quarantineIds.length > 0) {
        await delegate.updateMany({
          where: {
            id: { in: quarantineIds },
            status: 'LEASED',
            lockedUntil: claimed.leaseExpiresAt,
          },
          data: {
            status: 'QUARANTINED',
            lockedUntil: null,
            attempts: { increment: 1 },
            lastError: config.labels.permanentFailure,
          },
        });
      }
      for (const [retryDelay, ids] of retryGroups) {
        await delegate.updateMany({
          where: {
            id: { in: ids },
            status: 'LEASED',
            lockedUntil: claimed.leaseExpiresAt,
          },
          data: {
            status: 'PENDING',
            lockedUntil: null,
            attempts: { increment: 1 },
            eligibleAfter: new Date(Date.now() + retryDelay),
            lastError: config.labels.permanentFailure,
          },
        });
      }
      return { deleted };
    }, TRANSACTION_OPTIONS);
    return {
      examined:
        claimed.leased.length + claimed.referenced + claimed.quarantined,
      referenced: claimed.referenced,
      deleted: finalized.deleted,
      failed: failed.length + claimed.quarantined,
      dryRun: false,
    };
  };
}

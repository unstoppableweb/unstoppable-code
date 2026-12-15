import type {
  MemoryFactFeedback,
  MemoryFeedbackRating,
} from '@canopy/protocol';
import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';

export interface FactFeedbackKey {
  organizationId: number;
  userId: number;
  searchId: string;
  factId: string;
}

export interface RecordFactFeedbackInput extends FactFeedbackKey {
  rating?: MemoryFeedbackRating;
  comment?: string;
}

export interface RecordFactFeedbackResult {
  recorded: boolean;
  feedback?: MemoryFactFeedback;
}

export type FactFeedbackCommitResource =
  | { kind: 'memory_feedback'; externalId: string }
  | { kind: 'memory_feedback_existing'; externalId: string };

/**
 * Called inside the insert or replay-receipt transaction, with the answer
 * that transaction settles.
 */
export type FactFeedbackCommitHook = (
  tx: Prisma.TransactionClient,
  resource: FactFeedbackCommitResource,
  result: RecordFactFeedbackResult,
) => Promise<void>;

export interface RecordFactFeedbackOptions {
  onCommit?: FactFeedbackCommitHook;
}

export interface FactFeedbackState {
  feedback?: MemoryFactFeedback;
  canSubmit: boolean;
}

const RATING_TO_ENUM = { like: 'LIKE', dislike: 'DISLIKE' } as const;

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

function serializeFeedback(row: {
  rating: 'LIKE' | 'DISLIKE' | null;
  comment: string | null;
  createdAt: Date;
}): MemoryFactFeedback {
  return {
    ...(row.rating === null
      ? {}
      : { rating: row.rating === 'LIKE' ? 'like' : 'dislike' }),
    ...(row.comment === null ? {} : { comment: row.comment }),
    createdAt: row.createdAt.toISOString(),
  };
}

async function occurrenceExists(key: FactFeedbackKey): Promise<boolean> {
  const search = await prisma.memorySearchLog.findFirst({
    where: {
      id: key.searchId,
      organizationId: key.organizationId,
      userId: key.userId,
      injectedFactIds: { has: key.factId },
    },
    select: { id: true },
  });
  return search !== null;
}

async function findStoredFeedback(
  key: FactFeedbackKey,
): Promise<MemoryFactFeedback | undefined> {
  const row = await prisma.memoryFactFeedback.findFirst({
    where: {
      organizationId: key.organizationId,
      userId: key.userId,
      searchId: key.searchId,
      factId: key.factId,
    },
    select: { rating: true, comment: true, createdAt: true },
  });
  return row === null ? undefined : serializeFeedback(row);
}

async function settleExistingFeedback(
  onCommit: FactFeedbackCommitHook,
  searchId: string,
  feedback: MemoryFactFeedback,
): Promise<void> {
  await prisma.$transaction((tx) =>
    onCommit(
      tx,
      { kind: 'memory_feedback_existing', externalId: searchId },
      { recorded: false, feedback },
    ),
  );
}

/**
 * Records at most one feedback submission per user and injected occurrence.
 * Duplicate attempts return the original row so clients can restore the
 * durable submitted state without creating another signal.
 */
export async function recordFactFeedback(
  input: RecordFactFeedbackInput,
  options: RecordFactFeedbackOptions = {},
): Promise<RecordFactFeedbackResult> {
  const onCommit = options.onCommit;
  const existing = await findStoredFeedback(input);
  if (existing !== undefined) {
    if (onCommit !== undefined) {
      await settleExistingFeedback(onCommit, input.searchId, existing);
    }
    return { recorded: false, feedback: existing };
  }

  if (!(await occurrenceExists(input))) return { recorded: false };

  const data = {
    organizationId: input.organizationId,
    userId: input.userId,
    searchId: input.searchId,
    searchLogId: input.searchId,
    factId: input.factId,
    rating: input.rating === undefined ? null : RATING_TO_ENUM[input.rating],
    comment: input.comment ?? null,
  };

  let commitHookFailed = false;
  try {
    const row =
      onCommit === undefined
        ? await prisma.memoryFactFeedback.create({
            data,
            select: { rating: true, comment: true, createdAt: true },
          })
        : await prisma.$transaction(async (tx) => {
            const created = await tx.memoryFactFeedback.create({
              data,
              select: { rating: true, comment: true, createdAt: true },
            });
            try {
              if (onCommit !== undefined) {
                await onCommit(
                  tx,
                  { kind: 'memory_feedback', externalId: input.searchId },
                  { recorded: true, feedback: serializeFeedback(created) },
                );
              }
            } catch (error) {
              commitHookFailed = true;
              throw error;
            }
            return created;
          });
    return { recorded: true, feedback: serializeFeedback(row) };
  } catch (error) {
    // Concurrent clicks/clients race safely against the database unique index.
    if (isUniqueConstraintError(error) && !commitHookFailed) {
      const raced = await findStoredFeedback(input);
      if (raced === undefined) return { recorded: false };
      if (onCommit !== undefined) {
        await settleExistingFeedback(onCommit, input.searchId, raced);
      }
      return { recorded: false, feedback: raced };
    }
    throw error;
  }
}

/** Retrieves durable feedback and whether an unsubmitted occurrence is eligible. */
export async function getFactFeedbackState(
  key: FactFeedbackKey,
): Promise<FactFeedbackState> {
  const feedback = await findStoredFeedback(key);
  if (feedback !== undefined) return { feedback, canSubmit: false };
  return { canSubmit: await occurrenceExists(key) };
}

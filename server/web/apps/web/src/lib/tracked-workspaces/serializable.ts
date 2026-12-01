import { Prisma } from '../../../generated/client';
import {
  isUniqueConstraintError,
  isWriteConflict,
  runSerializableWrite as runPrismaSerializableWrite,
} from '@/lib/prisma-serializable';
import { TrackedWorkspaceServiceError } from './errors';

/**
 * Run `write` under SERIALIZABLE, absorbing bounded serialization conflicts
 * (mirrors the team service). The callback is re-invoked from scratch on every
 * attempt so every read inside it is fresh on the retry.
 */
export async function runSerializableWrite<T>(
  write: (tx: Prisma.TransactionClient) => Promise<T>,
  conflictMessage: string,
  options: { uniqueViolationRetries?: number } = {},
): Promise<T> {
  let uniqueViolationRetries = options.uniqueViolationRetries ?? 0;
  while (true) {
    try {
      return await runPrismaSerializableWrite(write);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        if (uniqueViolationRetries > 0) {
          uniqueViolationRetries -= 1;
          continue;
        }
        throw new TrackedWorkspaceServiceError(
          409,
          conflictMessage,
          'conflict',
        );
      }
      if (!isWriteConflict(error)) {
        throw error;
      }
      throw new TrackedWorkspaceServiceError(409, conflictMessage, 'conflict');
    }
  }
}

export { isUniqueConstraintError } from '@/lib/prisma-serializable';

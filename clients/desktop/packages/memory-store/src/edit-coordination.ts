import {
  LocalMemoryWriteAdmissionError,
  runWithMemoryWriteAdmission,
  type MemoryWriteAdmission,
} from './memory-files';
import {
  LocalMemoryScopeLockCancelledError,
  withMemoryScopeLock,
} from './scope-lock';
import {
  advanceMemoryScopeRevision,
  memoryScopeNeedsBackfill,
  prepareMemoryScopeForRebuild,
  prepareMemoryScopeForWrite,
  readMemoryScopeRevision,
} from './scope-manifest';
import { resolve } from 'node:path';

const writes = new Map<string, Promise<unknown>>();

export async function waitForMemoryWrites(scopeDir: string): Promise<void> {
  await (writes.get(resolve(scopeDir)) ?? Promise.resolve()).catch(
    () => undefined,
  );
}

export function memoryEditRevision(scopeDir: string): Promise<string> {
  return readMemoryScopeRevision(resolve(scopeDir));
}

export function recordMemoryEdit(
  scopeDir: string,
  shouldContinue?: MemoryWriteAdmission,
): Promise<void> {
  return advanceMemoryScopeRevision(resolve(scopeDir), shouldContinue);
}

async function queueScopeWrite<T>(
  scopeDir: string,
  run: (key: string) => Promise<T>,
): Promise<T> {
  const key = resolve(scopeDir);
  const previous = writes.get(key) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(() => run(key));
  writes.set(key, operation);
  try {
    return await operation;
  } finally {
    if (writes.get(key) === operation) writes.delete(key);
  }
}

export function withMemoryRebuildLock<T>(
  scopeDir: string,
  rebuild: (
    recordEdit: (hasImportLedger: boolean) => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  return queueScopeWrite(scopeDir, (key) =>
    withMemoryScopeLock(key, async () =>
      rebuild(await prepareMemoryScopeForRebuild(key)),
    ),
  );
}

export function withMemoryWriteLock<T>(
  scopeDir: string,
  write: () => Promise<T>,
): Promise<T>;
export function withMemoryWriteLock<T>(
  scopeDir: string,
  write: () => Promise<T>,
  shouldContinue: MemoryWriteAdmission | undefined,
): Promise<T | undefined>;
export function withMemoryWriteLock<T>(
  scopeDir: string,
  write: () => Promise<T>,
  shouldContinue?: MemoryWriteAdmission,
): Promise<T | undefined> {
  return queueScopeWrite(scopeDir, async (key) => {
    if (shouldContinue && !(await shouldContinue())) return undefined;
    const critical = async (): Promise<T | undefined> => {
      if (shouldContinue && !(await shouldContinue())) return undefined;
      const preparedWrite = async (): Promise<T> => {
        await prepareMemoryScopeForWrite(key, shouldContinue);
        return write();
      };
      return shouldContinue
        ? runWithMemoryWriteAdmission(shouldContinue, preparedWrite)
        : preparedWrite();
    };
    if (!shouldContinue) return withMemoryScopeLock(key, critical);
    try {
      return await withMemoryScopeLock(key, critical, { shouldContinue });
    } catch (error) {
      if (
        error instanceof LocalMemoryScopeLockCancelledError ||
        error instanceof LocalMemoryWriteAdmissionError
      ) {
        return undefined;
      }
      throw error;
    }
  });
}

export async function backfillMemoryScopeBeforeRead(
  scopeDir: string,
): Promise<void> {
  try {
    if (!(await memoryScopeNeedsBackfill(scopeDir))) return;
    await withMemoryWriteLock(scopeDir, () => Promise.resolve());
  } catch (error) {
    process.emitWarning(
      error instanceof Error ? error.message : String(error),
      {
        code: 'LOCAL_MEMORY_BACKFILL_DEFERRED',
      },
    );
  }
}

export class LocalMemoryPreconditionError extends Error {}

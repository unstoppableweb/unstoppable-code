export {
  MEMORY_CONTEXT_MAX_RECENT_MESSAGES,
  MEMORY_QUERY_MAX_CHARS,
  buildMemoryQuery,
  composeSubmittedText,
  getMemoryQueryBranchName,
  isMachineGeneratedMemoryText,
  isTrivialMemoryInput,
  joinHiddenBlocks,
  shouldFetchMemory,
  type MemoryQueryContext,
} from '@canopy/core-runtime/node/memory/org-recall-query';
export {
  MEMORY_RACE_FLOOR_MS,
  MEMORY_SLOW_ANSWERS_BEFORE_SHORT_WAIT,
  noteOrgMemoryAnswerTime,
  remainingMemoryBudgetMs,
} from '@canopy/core-runtime/node/memory/org-recall-search';

export async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  if (timeoutMs <= 0) {
    return Promise.race<T | null>([promise, Promise.resolve(null)]).catch(
      (): null => null,
    );
  }
  const safePromise = promise.then(
    (value): T | null => value,
    (): null => null,
  );
  return new Promise<T | null>((resolve) => {
    const timeout = setTimeout(() => resolve(null), timeoutMs);
    if (typeof timeout === 'object' && 'unref' in timeout) timeout.unref();
    void safePromise.then((value) => {
      clearTimeout(timeout);
      resolve(value);
    });
  });
}

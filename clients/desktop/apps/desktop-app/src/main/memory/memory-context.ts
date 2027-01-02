export {
  composeSubmittedText,
  isTrivialMemoryInput,
} from '@canopy/core-runtime/node/memory/org-recall-query';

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

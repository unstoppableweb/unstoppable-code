const STORAGE_CONCURRENCY = 16;

export async function mapSharedContainerStorageOperations<T, R>(
  values: readonly T[],
  fn: (value: T) => Promise<R>,
): Promise<R[]> {
  const output = new Array<R>(values.length);
  const denseValues: Array<{ value: T }> = [];
  values.forEach((value) => denseValues.push({ value }));
  if (denseValues.length !== values.length) {
    throw new Error('Missing shared-container storage operation input.');
  }
  let next = 0;
  let aborted = false;
  const workers = Array.from(
    { length: Math.min(STORAGE_CONCURRENCY, values.length) },
    async () => {
      while (!aborted && next < values.length) {
        const index = next++;
        const entry = denseValues[index];
        if (!entry) {
          throw new Error('Missing shared-container storage operation input.');
        }
        try {
          output[index] = await fn(entry.value);
        } catch (error) {
          aborted = true;
          throw error;
        }
      }
    },
  );
  try {
    await Promise.all(workers);
  } catch (error) {
    // Drain every in-flight request before a caller starts compensation.
    await Promise.allSettled(workers);
    throw error;
  }
  return output;
}

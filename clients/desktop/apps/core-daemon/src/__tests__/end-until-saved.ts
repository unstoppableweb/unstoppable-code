import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

const SAVE_LIMIT_MS = 30_000;

export async function endUntilSaved<T>(end: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + SAVE_LIMIT_MS;
  for (;;) {
    try {
      return await end();
    } catch (error) {
      const retry =
        error instanceof CanopyOperationError &&
        error.payload.kind === 'unavailable'
          ? error.payload.retry
          : undefined;
      const delayMs =
        retry?.kind === 'same_idempotency_key' ? retry.delayMs : undefined;
      if (delayMs === undefined || Date.now() + delayMs >= deadline)
        throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

const STREAM_CAPACITY_RECHECK_MS = 5_000;

export async function openWhenStreamCapacityAvailable<T>(
  signal: AbortSignal,
  open: () => Promise<T>,
): Promise<T> {
  for (;;) {
    signal.throwIfAborted();
    try {
      return await open();
    } catch (error) {
      if (
        signal.aborted ||
        !(
          error instanceof CanopyClientError ||
          error instanceof CanopyOperationError
        ) ||
        error.payload.kind !== 'resource_exhausted' ||
        error.payload.retry.kind !== 'never'
      ) {
        throw error;
      }
    }
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, STREAM_CAPACITY_RECHECK_MS);
      timer.unref?.();
      signal.addEventListener('abort', done, { once: true });
    });
  }
}

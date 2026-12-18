import { canopyCancelledError } from './errors';

/**
 * Settles with `work`, or rejects as cancelled once the call's `signal`
 * fires, so a handler waiting on work it cannot cancel still answers its
 * caller's abort promptly. Use it only where `work` is shared, cached or
 * bounded on its own: the abandoned promise settles unobserved.
 */
export function untilCallAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(canopyCancelledError());
  }
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      void work.catch(() => undefined);
      reject(canopyCancelledError());
    };
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}

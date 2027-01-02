import { canopyCancelledError } from './errors';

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

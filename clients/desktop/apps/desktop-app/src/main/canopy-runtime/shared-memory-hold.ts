import { logMainProcessWarn } from '../lib/main-process-logging';
import { hasMemoryHoldEngaged, isMemoryHoldActive } from '../lib/memory-hold';

function untilSharedOrAborted(
  shared: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!signal) return shared;
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done, { once: true });
    void shared.then(done);
  });
}

export function memoryHoldSharedBeforeSend(
  signal?: AbortSignal,
): Promise<void> | undefined {
  if (!hasMemoryHoldEngaged()) return undefined;
  const shared = import('./daemon-chat-ingest-route')
    .then(({ memoryHoldPublished }) => memoryHoldPublished())
    .catch((error: unknown) => {
      logMainProcessWarn(
        '[memory-hold] Could not publish the hold before sending',
        { error },
      );
    });
  return isMemoryHoldActive()
    ? untilSharedOrAborted(shared, signal)
    : undefined;
}

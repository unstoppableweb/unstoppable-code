import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const HASH_WORKER = join(__dirname, 'cursor-runtime-hash-worker.js');

interface HashRequest {
  path: string;
  kind: 'directory' | 'file';
  maxBytes: number;
  maxEntries: number;
  executables?: readonly string[];
}

let pending: Promise<void> = Promise.resolve();
export async function hashCursorRuntime(
  request: HashRequest,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  let started = false;
  const scheduled = pending.then(() => {
    started = true;
    return runWorker(request, signal);
  });
  pending = scheduled.then(
    () => undefined,
    () => undefined,
  );
  let cancel = (): void => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    cancel = (): void =>
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error('Cursor verification stopped.'),
      );
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    const result = await Promise.race([scheduled, aborted]);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (started) await scheduled.catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function runWorker(
  request: HashRequest,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const worker = new Worker(HASH_WORKER, {
    workerData: request,
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 32 },
  });
  let cancel = (): void => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      cancel = (): void =>
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error('Cursor verification stopped.'),
        );
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      timer = setTimeout(
        () => reject(new Error('Cursor verification timed out.')),
        request.kind === 'directory' ? 180_000 : 60_000,
      );
      worker.once('message', (digest: unknown) => {
        if (typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))
          resolve(digest);
        else reject(new Error('Invalid Cursor verification result.'));
      });
      worker.once('error', reject);
      worker.once('exit', () =>
        reject(new Error('Cursor verification ended without a result.')),
      );
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    await worker.terminate();
  }
}

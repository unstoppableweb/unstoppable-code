import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as WorkerThreads from 'node:worker_threads';

const SOURCE_ENTRY = join(__dirname, 'w5-commit-log-source-worker.ts');
let folder: string | undefined;
let bundledEntry: string | undefined;

export async function buildW5SourceWorker(): Promise<void> {
  const { build: buildWithoutWorkerThread, stop } = await import('esbuild');
  folder = await mkdtemp(join(tmpdir(), 'w5-source-worker-'));
  const outfile = join(folder, 'w5-commit-log-worker.js');
  try {
    await buildWithoutWorkerThread({
      entryPoints: [SOURCE_ENTRY],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['node:*'],
      logLevel: 'error',
    });
  } finally {
    await stop();
  }
  bundledEntry = outfile;
}

export async function removeW5SourceWorker(): Promise<void> {
  bundledEntry = undefined;
  if (folder) await rm(folder, { recursive: true, force: true });
}

export function withBundledW5SourceWorker(
  threads: typeof WorkerThreads,
): typeof WorkerThreads {
  class BundledW5Worker extends threads.Worker {
    constructor(...args: ConstructorParameters<typeof threads.Worker>) {
      const [filename, options] = args;
      if (filename === SOURCE_ENTRY && !bundledEntry)
        throw new Error('The W5 worker was not bundled');
      super(
        filename === SOURCE_ENTRY && bundledEntry ? bundledEntry : filename,
        options,
      );
    }
  }
  return { ...threads, Worker: BundledW5Worker };
}

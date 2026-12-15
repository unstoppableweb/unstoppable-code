import { join } from 'node:path';
import { flushDirectorySync } from '@canopy/core-platform/directory-flush';
import {
  ensurePrivateLockDirectorySync,
  withOwnerLockFileSync,
} from '@canopy/core-platform/owner-lock-file';
import { createPipelineDefinitionStore } from '@canopy/core-runtime/node/pipeline/store';
import { createDaemonPipelineDefinitionStoreEnvironment } from '@canopy/core-runtime/node/pipeline/store/daemon';

// The definitions store as the daemon composes it (CAN-7524), over the data
// root the parent test passes in CANOPY_DATA_DIR.
const dataRoot = process.env.CANOPY_DATA_DIR;
if (!dataRoot) throw new Error('CANOPY_DATA_DIR is not set.');
const { saveStoredPipeline, writeStoredPipeline } =
  createPipelineDefinitionStore(
    createDaemonPipelineDefinitionStoreEnvironment({
      platform: 'darwin',
      dataRoot,
      bundledPipelinesDir: join(dataRoot, 'bundled'),
      lock: { ensurePrivateLockDirectorySync, withOwnerLockFileSync },
      flushDirectorySync,
    }),
  );

if (process.argv[2] === '--save-once') {
  process.once('message', () => {
    const start = Date.now();
    const result = writeStoredPipeline({
      name: 'Review',
      description: '',
      icon: '',
      content: { name: 'Review', on: 'dispatch', jobs: {} },
    });
    process.send?.({ result, elapsed: Date.now() - start }, () =>
      process.disconnect(),
    );
  });
  process.send?.('ready');
} else {
  const [prefix, count, sharedId, startAt] = process.argv.slice(2);
  while (Date.now() < Number(startAt)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  for (let index = 0; index < Number(count); index += 1) {
    const name = `${prefix}-${index}`;
    const input = {
      name,
      description: '',
      icon: '',
      content: { name, on: 'dispatch' as const, jobs: {} },
    };
    for (const result of [
      saveStoredPipeline(input),
      saveStoredPipeline({ ...input, id: sharedId }),
    ]) {
      if (!result.success) throw new Error(result.error);
    }
  }
}

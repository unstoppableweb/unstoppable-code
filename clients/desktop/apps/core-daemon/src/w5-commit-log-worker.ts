import { dirname } from 'node:path';
import { worktreeListProcessLock } from '@canopy/core-platform/w5-process-file-lock';
import { parentPort, workerData } from 'node:worker_threads';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { windowsW5ConfinedFileReader } from '@canopy/core-platform/w5-confined-read';
import { createNodeW5Durability } from '@canopy/core-runtime/node/w5/commit-log/node-durability';
import { runW5CommitLogWorker } from '@canopy/core-runtime/node/w5/commit-log/worker';
import { isDaemonW5CommitLogWorkerData } from './w5-commit-log-worker-data';

const port = parentPort;
if (port === null)
  throw new Error('The W5 commit log worker must run in a worker thread');
const data: unknown = workerData;
const valid = isDaemonW5CommitLogWorkerData(data);
const os = hostOperatingSystem();
void runW5CommitLogWorker(port, valid ? data : undefined, {
  durability: createNodeW5Durability(os, {
    flushDirectory: (folder) => flushDirectory(folder, { os }),
  }),
  os,
  ...(valid
    ? {
        processLock: worktreeListProcessLock(
          data.dataRoot ?? dirname(data.root),
        ),
      }
    : {}),
  confinedReader: windowsW5ConfinedFileReader(
    os,
    valid ? data.confinementAddon : undefined,
  ),
});

import { parentPort, workerData } from 'node:worker_threads';
import {
  buildCodexCompatCopy,
  isCodexCompatBuildInput,
} from './codex-compat-build';

// CAN-9911: the Codex compat build off the daemon's event loop. The compiled
// daemon embeds this bundle (scripts/build-core-daemon.mjs); only
// createOffThreadCodexCompatBuilder starts it, one build per thread.
if (!isCodexCompatBuildInput(workerData)) {
  parentPort?.postMessage({ error: 'Invalid Codex compatibility build.' });
} else {
  try {
    parentPort?.postMessage({ built: buildCodexCompatCopy(workerData) });
  } catch (error) {
    parentPort?.postMessage({
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

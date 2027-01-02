import { parentPort, workerData } from 'node:worker_threads';
import {
  buildCodexCompatCopy,
  buildCodexTurnFolders,
  isCodexCompatBuildInput,
  isCodexTurnBuildInput,
} from './codex-compat-build';

if (
  !isCodexCompatBuildInput(workerData) &&
  !isCodexTurnBuildInput(workerData)
) {
  parentPort?.postMessage({ error: 'Invalid Codex compatibility build.' });
} else {
  try {
    parentPort?.postMessage(
      isCodexTurnBuildInput(workerData)
        ? { folders: buildCodexTurnFolders(workerData) }
        : { built: buildCodexCompatCopy(workerData) },
    );
  } catch (error) {
    parentPort?.postMessage({
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

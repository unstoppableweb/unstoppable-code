import type { BrowserWindow } from 'electron';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { readPreferencesFile } from '../lib/preferences-store';
import { broadcastPipelineExecutionEvent } from './pipeline-execution-event-broadcaster';
import { resumePipelineExecutionFromMain } from './pipeline-resume-service';
import {
  listPipelineExecutionControls,
  listPipelineExecutionInitiatedRuns,
} from './pipeline-worker-dispatch';
import {
  listPausedPipelineExecutions,
  readStoredPipelineExecution,
  sendUnsentPipelineCancels,
} from './pipeline-worker-host';

export function startPipelineTransientRetries(
  runtime: Pick<DesktopCanopyDispatcher, 'pipelineTransientRetries'>,
  getWindow: () => BrowserWindow | null,
): void {
  void sendUnsentPipelineCancels();
  runtime.pipelineTransientRetries.start({
    emitEvent: broadcastPipelineExecutionEvent,
    resume: (request) =>
      resumePipelineExecutionFromMain({ ...request, keepsStarter: true }),
    readPreferences: readPreferencesFile,
    listRetryRuns: listPipelineExecutionInitiatedRuns,
    listExecutionControls: listPipelineExecutionControls,
    readExecution: readStoredPipelineExecution,
    listPausedExecutions: listPausedPipelineExecutions,
    getWindow,
  });
}

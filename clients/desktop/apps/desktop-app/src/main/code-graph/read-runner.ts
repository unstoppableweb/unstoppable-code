import { totalmem } from 'node:os';
import { flushCodeGraphReadDiagnostics } from '../lib/code-graph-telemetry';
import { codeGraphReadRecorders } from './read-recorders';
import { getExecutionHostPort } from '../execution-host/utility-process-host';
import { codeGraphHostBudget } from '@canopy/code-graph/host/budgets';
import {
  createCodeGraphReadScheduler,
  type CodeGraphWorkerReadInput,
} from '@canopy/code-graph/host/read-scheduler';
import type { CodeGraphWorkerReadResponse } from '@canopy/code-graph/host/read-protocol';

export type {
  CodeGraphReadCall,
  CodeGraphWorkerReadTask,
  CodeGraphWorkerReadRequest,
  CodeGraphWorkerReadResult,
  CodeGraphBaseIdentityReadResult,
  CodeGraphWorkerReadResponse,
} from '@canopy/code-graph/host/read-protocol';
export {
  CODE_GRAPH_READ_WORKER_IDLE_TIMEOUT_MS,
  CodeGraphReadFailureError,
  codeGraphReadFailure,
} from '@canopy/code-graph/host/read-scheduler';
export type {
  CodeGraphWorkerReadErrorReason,
  CodeGraphWorkerReadInput,
} from '@canopy/code-graph/host/read-scheduler';

const WORKER_ENTRY_FILENAME = 'code-graph-read-worker.js';
const WORKER_SERVICE_NAME = 'code-graph-read';

const scheduler = createCodeGraphReadScheduler({
  launchReadHost: () =>
    getExecutionHostPort().launch({
      entry: WORKER_ENTRY_FILENAME,
      serviceName: WORKER_SERVICE_NAME,
      budget: codeGraphHostBudget('read', {
        totalMemoryBytes: totalmem(),
      }),
    }),
  ...codeGraphReadRecorders,
  flushTelemetry: flushCodeGraphReadDiagnostics,
});

export function runCodeGraphWorkerRead(
  input: CodeGraphWorkerReadInput,
): Promise<CodeGraphWorkerReadResponse> {
  return scheduler.run(input);
}

export function fenceCodeGraphReads(key: string): () => void {
  return scheduler.fence(key);
}

export function fenceCodeGraphReadsForWorkspace(
  workspaceId: string,
): () => void {
  return scheduler.fenceWorkspace(workspaceId);
}

export function cancelCodeGraphReads(key: string): Promise<void> {
  return scheduler.cancel(key);
}

export function cancelCodeGraphReadsForWorkspace(
  workspaceId: string,
): Promise<void> {
  return scheduler.cancelWorkspace(workspaceId);
}

export function shutdownCodeGraphReadWorkers(): Promise<void> {
  return scheduler.shutdown();
}

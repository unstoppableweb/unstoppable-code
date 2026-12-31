import { totalmem } from 'node:os';
import type {
  CodeGraphQueueEntryStatus,
  CodeGraphReorderGenerationQueueRequest,
} from '@canopy/desktop-shared/types';
import { getCodeGraphWorktreeLifecycle } from '@canopy/desktop-shared/node/code-graph/lifecycle';
import { getWorktreeCodeGraphDbPath } from '@canopy/desktop-shared/node/code-graph/worktree-paths';
import {
  getCodeGraphGenerationTimeoutMs,
  isCodeGraphAvailableForWorkspace,
} from '../lib/code-graph-availability';
import { getBundledCodeGraphDir } from '@canopy/execution-engine/pipelines/config-paths';
import { getExecutionAccounting } from '../execution-accounting';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { resolveWorktreeCodeGraphRepositories } from '../lib/worktree-repo-entries';
import {
  leaveBackgroundProcessPolicy,
  lowerSpawnedProcessPriority,
} from '../lib/background-process';
import { getExecutionHostPort } from '../execution-host/utility-process-host';
import { codeGraphHostBudget } from '@canopy/code-graph/host/budgets';
import {
  CODE_GRAPH_BUILD_CONCURRENCY_CAP,
  CodeGraphWorkerBuildError,
  createCodeGraphBuildScheduler,
  type CodeGraphBuildCancelOptions,
  type CodeGraphBuildQueueStatus,
  type CodeGraphReorderGenerationQueueResult,
  type CodeGraphBuildSchedulingOptions,
  type CodeGraphBuildState,
  type CodeGraphBuildStatusListener,
  type CodeGraphGenerationQueueListener,
  type CodeGraphSummaryRepairRequest,
  type CodeGraphSummaryRepairResult,
  type CodeGraphWorkerBuildHandle,
} from '@canopy/code-graph/host/build-scheduler';
import type { CodeGraphWorkerBuildRequest } from '@canopy/code-graph/host/build-protocol';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
} from '@canopy/core-runtime/storage';

export type { CodeGraphWorkerBuildResponse } from '@canopy/code-graph/host/build-protocol';
export type { CodeGraphBuildStatus } from '@canopy/code-graph/host/build-scheduler';

const WORKER_SERVICE_NAME = 'code-graph-build';
const WORKER_ENTRY_FILENAME = 'code-graph-build-worker.js';

function codeGraphBuildConcurrencyCap(): number {
  return __CANOPY_E2E__ &&
    process.env.CANOPY_PERFORMANCE_CODE_GRAPH_CONCURRENCY === '1'
    ? 1
    : CODE_GRAPH_BUILD_CONCURRENCY_CAP;
}

const scheduler = createCodeGraphBuildScheduler({
  launchBuildHost: () =>
    getExecutionHostPort().launch({
      entry: WORKER_ENTRY_FILENAME,
      serviceName: WORKER_SERVICE_NAME,
      budget: codeGraphHostBudget('build', {
        totalMemoryBytes: totalmem(),
      }),
    }),
  trackBuildHost: (buildId, exited) => {
    getExecutionAccounting()
      .track('codeGraph', buildId)
      .releaseWhenSettled(exited);
  },
  applyProcessPriority: (pid, options) =>
    lowerSpawnedProcessPriority(pid, options),
  leaveBackgroundPolicy: (pid) => leaveBackgroundProcessPolicy(pid),
  isWorkspaceAvailable: (workspaceId) =>
    isCodeGraphAvailableForWorkspace(workspaceId),
  generationTimeoutMs: () => getCodeGraphGenerationTimeoutMs(),
  concurrencyCap: () => codeGraphBuildConcurrencyCap(),
  worktreeDbPath: (workspaceId, worktreeId) =>
    getWorktreeCodeGraphDbPath(workspaceId, worktreeId),
  withWorktreeClosed: (workspaceId, worktreeId, operation) =>
    getCodeGraphWorktreeLifecycle().withWorktreeClosed(
      workspaceId,
      worktreeId,
      operation,
    ),
  resolveSummaryRepairPlace: async (workspaceId, worktreeId) => {
    const worktreeRootPath = resolveWorktreeCwd(workspaceId, worktreeId);
    const repositories = await resolveWorktreeCodeGraphRepositories(
      workspaceId,
      worktreeRootPath,
    );
    return {
      worktreeRootPath,
      repositories,
      resourcesDir: getBundledCodeGraphDir(),
    };
  },
  readSummaryProjection: async ({ key, dbPath, diagnosticOwner }) => {
    const { runCodeGraphWorkerRead, CodeGraphReadFailureError } =
      await import('./read-runner');
    const response = await runCodeGraphWorkerRead({
      key,
      kind: 'base-validation',
      ...(diagnosticOwner === undefined ? {} : { diagnosticOwner }),
      request: { dbPath, task: { kind: 'readonly-summary' } },
    });
    if (!response.ok)
      return { ok: false, error: new CodeGraphReadFailureError(response.code) };
    if (response.result.kind !== 'readonly-summary')
      return {
        ok: false,
        error: new CodeGraphReadFailureError('invalid-response'),
      };
    return { ok: true, value: response.result.value };
  },
});

export function setCodeGraphBuildStatusListener(
  listener: CodeGraphBuildStatusListener | null,
): void {
  scheduler.setBuildStatusListener(listener);
}

export function setCodeGraphGenerationQueueListener(
  listener: CodeGraphGenerationQueueListener | null,
): void {
  scheduler.setQueueListener(listener);
}

export function getCodeGraphBuildQueueStatus(): CodeGraphBuildQueueStatus {
  return scheduler.queueStatus();
}

export function observeCodeGraphBuildStatus(
  observer: CodeGraphBuildStatusListener,
): () => void {
  return scheduler.observeBuildStatus(observer);
}

export function cancelCodeGraphQueueItem(
  queueItemId: string,
): Promise<CodeGraphQueueEntryStatus | null> {
  return scheduler.cancelQueueItem(queueItemId);
}

export function isCodeGraphBuildPending(key: string): boolean {
  return scheduler.isBuildPending(key);
}

export function getCodeGraphSourceBuildState(key: string): CodeGraphBuildState {
  return scheduler.sourceBuildState(key);
}

export function reorderCodeGraphGenerationQueue(
  request: CodeGraphReorderGenerationQueueRequest,
): CodeGraphReorderGenerationQueueResult {
  return scheduler.reorderQueue(request);
}

function worktreeGraphWriteRefusal(): StorageWriteRefusedError | null {
  const decision = evaluateStorageWrite(
    'worktree_code_graph',
    'utility_process',
    STORAGE_OWNERSHIP,
  );
  return decision.allowed
    ? null
    : new StorageWriteRefusedError(
        'worktree_code_graph',
        'utility_process',
        decision.reason,
      );
}

function refusedBuild(
  refusal: StorageWriteRefusedError,
): CodeGraphWorkerBuildError {
  return new CodeGraphWorkerBuildError('unavailable', refusal.message);
}

export function beginCodeGraphWorkerBuild(
  key: string,
  request: CodeGraphWorkerBuildRequest,
  scheduling?: CodeGraphBuildSchedulingOptions,
): CodeGraphWorkerBuildHandle {
  const refusal = worktreeGraphWriteRefusal();
  if (refusal)
    return { attemptId: null, promise: Promise.reject(refusedBuild(refusal)) };
  return scheduler.beginBuild(key, request, scheduling);
}

export function reconcileCodeGraphBuildAvailability(
  isAvailable: (workspaceId: string) => boolean,
): Promise<void> {
  return scheduler.reconcileAvailability(isAvailable);
}

export function isCodeGraphSummaryRepairActive(key: string): boolean {
  return scheduler.isSummaryRepairActive(key);
}

export function requestCodeGraphSummaryRepair(
  input: CodeGraphSummaryRepairRequest,
): Promise<CodeGraphSummaryRepairResult> {
  const refusal = worktreeGraphWriteRefusal();
  if (refusal)
    return Promise.resolve({
      ok: false,
      attemptId: null,
      reason: 'unavailable',
      message: refusal.message,
    });
  return scheduler.requestSummaryRepair(input);
}

export function cancelBuild(
  key: string,
  options?: CodeGraphBuildCancelOptions,
): Promise<void> {
  return scheduler.cancel(key, options);
}

export function killAllBuilds(): Promise<void> {
  return scheduler.cancelAll();
}

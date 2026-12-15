import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { reconcileStoredPipelineIndex } from '@canopy/execution-engine/pipelines/store';
import { isDaemonPipelineDefinitionOwner } from '@canopy/core-runtime/node/pipeline';
import { logMainProcessWarn } from './main-process-logging';
import { join } from 'node:path';
import { forkHelperProcess } from './helper-process';
import { interruptedWorkScanStartMessage } from './interrupted-work-scan-message';
import { getChatStateService } from '../services/chat-state-service';
import { createElectronExecutionRuntime } from '../pipelines/execution-runtime';
import { whenPipelineInstallsRecovered } from '../pipelines/pipeline-install-intents';
import { configureDesktopPipelineOwnerFence } from '../pipelines/pipeline-owner-fence';
import { sweepOrphanedPipelinesThroughLocalWorker } from '../pipelines/pipeline-worker-dispatch';
import { resolvePipelineDaemonRoute } from '../pipelines/daemon-pipeline-route-context';
import type { InterruptedWorkScan } from './interrupted-work-scan-worker';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

function isChatScopeArray(
  value: unknown,
): value is InterruptedWorkScan['chatScopes'] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.projectId === 'string' &&
        typeof entry.worktreeId === 'string',
    )
  );
}

function isInterruptedWorkScan(value: unknown): value is InterruptedWorkScan {
  return (
    isRecord(value) &&
    isChatScopeArray(value.chatScopes) &&
    isStringArray(value.pipelineIds) &&
    isStringArray(value.daemonCommitHookIds) &&
    isStringArray(value.errors)
  );
}

function scan(executionsDir: string): Promise<InterruptedWorkScan> {
  return new Promise((resolve, reject) => {
    const child = forkHelperProcess(
      join(__dirname, 'interrupted-work-scan-worker.js'),
      [],
      { serviceName: 'interrupted-work-scan' },
    );
    let settled = false;
    const timer = setTimeout(
      () => finish(new Error('Interrupted work scan timed out')),
      120_000,
    );
    const finish = (error?: Error, result?: InterruptedWorkScan): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else if (result) resolve(result);
    };
    child.once('exit', (code) =>
      finish(new Error(`Interrupted work scan exited (${code})`)),
    );
    child.once('message', (message: unknown) => {
      const payload = isRecord(message) ? message : undefined;
      if (payload && isInterruptedWorkScan(payload.result)) {
        finish(undefined, payload.result);
      } else {
        const errorMessage =
          payload && typeof payload.error === 'string'
            ? payload.error
            : 'Invalid interrupted work scan result';
        finish(new Error(errorMessage));
      }
    });
    child.postMessage(interruptedWorkScanStartMessage(executionsDir));
  });
}

/** Executions the startup scan found, for the orphan sweep once core runs. */
let interruptedPipelineIds: string[] = [];
let daemonCommitHookIds: string[] = [];

/**
 * Recover interrupted chats before the first window can admit new work, and
 * find the pipeline executions the orphan sweep checks. The sweep runs
 * through core once the desktop runtime exists, still before any pipeline
 * can start (`sweepInterruptedPipelinesAtStartup`). Pipeline installs an
 * exit interrupted are rolled back alongside; installs wait for that
 * themselves, and startup recovery does not (CAN-7302). Each item is
 * retryable.
 */
export async function recoverInterruptedWorkAtStartup(): Promise<void> {
  // Recovered queued chats wait for the core to accept turns (CAN-4112);
  // index.ts releases the hold once the desktop runtime is installed.
  // Once core-daemon owns chats, main builds no queue to hold (CAN-9199 CQ-1).
  const { getChatQueueService, isMainChatQueueAdmitted } =
    await import('../services/chat-queue-service');
  const mainChatQueueAdmitted = isMainChatQueueAdmitted();
  if (mainChatQueueAdmitted) getChatQueueService().holdDrainsForStartup();
  // Once the daemon keeps the definitions, its store reconciles the index.
  if (!isDaemonPipelineDefinitionOwner(hostOperatingSystem())) {
    const reconciled = reconcileStoredPipelineIndex();
    if (!reconciled.ok)
      logMainProcessWarn(
        '[pipelines] Pipeline index reconcile skipped',
        reconciled.message,
      );
  }
  const runtime = createElectronExecutionRuntime();
  // The inspector is installed before recovery; this process's own start
  // identity resolves in the background, and runs that start first record
  // only their PID.
  configureDesktopPipelineOwnerFence().catch(() => undefined);
  void whenPipelineInstallsRecovered();
  const found = await scan(runtime.executionsDir);
  interruptedPipelineIds = found.pipelineIds;
  daemonCommitHookIds = found.daemonCommitHookIds;
  const errors = [...found.errors];
  // Once core-daemon owns chats it recovers each chat scope on first read;
  // main opens none of them (CAN-9199 CQ-1).
  for (const scope of mainChatQueueAdmitted ? found.chatScopes : []) {
    try {
      await getChatStateService().getState(scope);
    } catch (error) {
      errors.push(
        `Chat ${scope.projectId}/${scope.worktreeId}: ${String(error)}`,
      );
    }
  }
  if (errors.length) throw new Error(errors.join('\n'));
}

/**
 * The startup orphan sweep through core and the local worker (CAN-4141),
 * over the executions startup recovery found. `null` when there are none, so
 * a clean start neither waits nor opens a ledger.
 */
export function sweepInterruptedPipelinesAtStartup(): Promise<void> | null {
  const pipelineIds = interruptedPipelineIds;
  const commitHookIds = daemonCommitHookIds;
  interruptedPipelineIds = [];
  daemonCommitHookIds = [];
  if (pipelineIds.length === 0 && commitHookIds.length === 0) return null;
  const swept =
    pipelineIds.length === 0
      ? Promise.resolve(0)
      : sweepOrphanedPipelinesThroughLocalWorker(pipelineIds);
  return swept.then(async (failures) => {
    const { catchUpDaemonCommitHooksFor, followSurvivingDaemonRuns } =
      await resolvePipelineDaemonRoute();
    const executionsDir = createElectronExecutionRuntime().executionsDir;
    // What the sweep left running belongs to a live owner such as the
    // daemon: it stays active work (CAN-5086).
    if (pipelineIds.length > 0)
      await followSurvivingDaemonRuns(pipelineIds, executionsDir);
    // Commit results that settled while nothing followed their run (CAN-6012 D3).
    await catchUpDaemonCommitHooksFor(commitHookIds, executionsDir);
    if (failures)
      throw new Error(
        `Interrupted workflow recovery failed for ${failures} run(s).`,
      );
  });
}

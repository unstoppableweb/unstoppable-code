import { logMainProcessWarn } from './main-process-logging';
import { join } from 'node:path';
import { forkHelperProcess } from './helper-process';
import {
  interruptedWorkScanStartMessage,
  type InterruptedWorkScanPart,
} from './interrupted-work-scan-message';
import { createElectronExecutionRuntime } from '../pipelines/execution-runtime';
import { whenPipelineInstallsRecovered } from '../pipelines/pipeline-install-intents';
import { configureDesktopPipelineOwnerFence } from '../pipelines/pipeline-owner-fence';
import { sweepOrphanedPipelinesThroughLocalWorker } from '../pipelines/pipeline-worker-dispatch';
import { resolvePipelineDaemonRoute } from '../pipelines/daemon-pipeline-route-context';
import type { InterruptedWorkScan } from './interrupted-work-scan-worker';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';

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
    isStringArray(value.errors) &&
    (value.indexProblems === undefined || isStringArray(value.indexProblems))
  );
}

function scan(
  executionsDir: string,
  part: InterruptedWorkScanPart,
): Promise<InterruptedWorkScan> {
  return new Promise((resolve, reject) => {
    const child = forkHelperProcess(
      join(__dirname, 'interrupted-work-scan-worker.js'),
      [],
      { serviceName: 'interrupted-work-scan' },
    );
    const killAtExit = (): void => {
      child.kill();
    };
    process.once('exit', killAtExit);
    let settled = false;
    const timer = setTimeout(
      () => finish(new Error('Interrupted work scan timed out')),
      120_000,
    );
    const finish = (error?: Error, result?: InterruptedWorkScan): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener('exit', killAtExit);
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
    child.postMessage(interruptedWorkScanStartMessage(executionsDir, part));
  });
}

const appStartedAt = Date.now() - Math.round(process.uptime() * 1_000);

let interruptedPipelineIds: string[] = [];
let daemonCommitHookIds: string[] = [];
let scanDaemonChats: (() => Promise<InterruptedWorkScan>) | undefined;

export async function recoverInterruptedWorkAtStartup(): Promise<void> {
  const runtime = createElectronExecutionRuntime();
  configureDesktopPipelineOwnerFence().catch(() => undefined);
  void whenPipelineInstallsRecovered();
  scanDaemonChats = (): Promise<InterruptedWorkScan> =>
    scan(runtime.executionsDir, 'chats');
  const found = await scan(runtime.executionsDir, 'workflows');
  interruptedPipelineIds = found.pipelineIds;
  daemonCommitHookIds = found.daemonCommitHookIds;
  if (found.indexProblems?.length)
    reportFinishedRunIndexProblems(found.indexProblems);
  if (found.errors.length) throw new Error(found.errors.join('\n'));
}

async function tellTerminalWatchers(): Promise<void> {
  try {
    const { recoverTerminalWatchersAtStartup } =
      await import('../terminal/claude-terminal-watcher-recovery');
    recoverTerminalWatchersAtStartup(appStartedAt);
  } catch (error) {
    logMainProcessWarn(
      '[claude-terminal] Could not look for watchers an earlier app run left',
      error,
    );
  }
}

async function settleTerminalTurns(
  scopes: InterruptedWorkScan['chatScopes'],
): Promise<void> {
  try {
    const { recoverClaudeTerminalTurns } =
      await import('../terminal/claude-terminal-turn-recovery');
    await recoverClaudeTerminalTurns(scopes, appStartedAt);
  } catch (error) {
    logMainProcessWarn(
      '[claude-terminal] Could not check the chats an earlier app run left',
      error,
    );
  }
}

function reportFinishedRunIndexProblems(problems: readonly string[]): void {
  const error = new Error(problems.join('\n'));
  logMainProcessWarn(
    'Could not reuse or save the list of finished workflow runs:',
    error,
  );
  reportMainAppError(error, {
    source: 'startup.service.interrupted_work_recovery',
  });
}

function reportChatScanFailure(error: unknown): void {
  logMainProcessWarn('Failed to look for interrupted chats at startup:', error);
  reportMainAppError(error, {
    source: 'startup.service.interrupted_work_recovery',
  });
}

async function settleDaemonChats(
  scanChats: () => Promise<InterruptedWorkScan>,
): Promise<void> {
  try {
    const { chatScopes, errors } = await scanChats();
    if (chatScopes.length > 0) void settleTerminalTurns(chatScopes);
    if (errors.length) reportChatScanFailure(new Error(errors.join('\n')));
  } catch (error) {
    reportChatScanFailure(error);
  }
}

export function sweepInterruptedPipelinesAtStartup(): Promise<void> | null {
  const pipelineIds = interruptedPipelineIds;
  const commitHookIds = daemonCommitHookIds;
  interruptedPipelineIds = [];
  daemonCommitHookIds = [];
  if (scanDaemonChats) void settleDaemonChats(scanDaemonChats);
  scanDaemonChats = undefined;
  void tellTerminalWatchers();
  if (pipelineIds.length === 0 && commitHookIds.length === 0) return null;
  const swept =
    pipelineIds.length === 0
      ? Promise.resolve(0)
      : sweepOrphanedPipelinesThroughLocalWorker(pipelineIds);
  return swept.then(async (failures) => {
    const { catchUpDaemonCommitHooksFor, followSurvivingDaemonRuns } =
      await resolvePipelineDaemonRoute();
    const executionsDir = createElectronExecutionRuntime().executionsDir;
    if (pipelineIds.length > 0)
      await followSurvivingDaemonRuns(pipelineIds, executionsDir);
    await catchUpDaemonCommitHooksFor(commitHookIds, executionsDir);
    if (failures)
      throw new Error(
        `Interrupted workflow recovery failed for ${failures} run(s).`,
      );
  });
}

import { getDesktopExecutionSecrets } from '../execution-secrets/owner';
import { spawn } from 'node:child_process';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { withW5ProcessFileLocks } from '@canopy/core-platform/w5-process-file-lock';
import {
  ScriptExecutionWorker,
  type ScriptChildProcess,
  type ScriptCommandShell,
  type ScriptExecutionWorkerHost,
  type ScriptRunTracking,
  type StoppedScriptRun,
} from '@canopy/core-runtime/node/script/execution';
import { findExecutableOnPath } from '@canopy/execution-engine/node/lib/path-lookup';
import { buildCmdCommandLine } from '@canopy/execution-engine/node/lib/windows-process';
import type { ScriptRunResponse } from '@canopy/desktop-shared/types';
import { MAX_SCRIPT_TIMEOUT_SECONDS } from '@canopy/desktop-shared/scripts';
import { getResolvedCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { CANOPY_IN_PROCESS_WORKER_TARGET_ID } from '@canopy/protocol/canopy-core';
import type { ScriptRunLogRef } from './script-log-store';
import {
  lowerSpawnedProcessPriority,
  prepareBackgroundProcessLaunch,
} from './background-process';
import { writeFileAtomically } from './atomic-file';
import { logMainProcessWarn } from './main-process-logging';
import { buildScriptRunFileStem, resolveScriptRunDir } from './paths';
import { drainOwnedProcess, killChildProcessGroup } from './process-kill';
import { resolveWindowsGitBash } from './windows-git-bash';
import { desktopScriptRunWriterFence } from './script-run-writer-fence';
import { getResourceMonitorService } from '../resource-monitor';
import {
  getExecutionAccounting,
  withExecutionLease,
} from '../execution-accounting';
import { assertWorkspaceTargetRuntimeStartAllowed } from './workspace-target-exclusion';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
} from '@canopy/core-runtime/storage';

function admitRunLogWrite<T>(write: () => Promise<T>): Promise<T> {
  const decision = evaluateStorageWrite(
    'script_runs',
    'electron_main',
    STORAGE_OWNERSHIP,
  );
  return decision.allowed
    ? write()
    : Promise.reject(
        new StorageWriteRefusedError(
          'script_runs',
          'electron_main',
          decision.reason,
        ),
      );
}

const desktopScriptHost: ScriptExecutionWorkerHost = {
  secrets: getDesktopExecutionSecrets(),
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  platform: () => hostPlatformOperatingSystem(),
  findExecutable: (name) => findExecutableOnPath(name),
  windowsGitBash: () => resolveWindowsGitBash(),
  cmdCommandLine: (scriptPath) => buildCmdCommandLine(scriptPath),
  loginShell: () => process.env.SHELL,
  comSpec: () => process.env.ComSpec,
  prepareLaunch: (command, args, background) =>
    prepareBackgroundProcessLaunch(command, args, background),
  lowerPriority: (pid) => lowerSpawnedProcessPriority(pid),
  spawn: (command, args, options): ScriptChildProcess => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: options.detached,
      windowsHide: true,
    });
    return {
      get pid(): number | undefined {
        return child.pid;
      },
      stdout: child.stdout && {
        onData: (listener) => child.stdout?.on('data', listener),
        destroy: () => child.stdout?.destroy(),
      },
      stderr: child.stderr && {
        onData: (listener) => child.stderr?.on('data', listener),
        destroy: () => child.stderr?.destroy(),
      },
      onError: (listener) => child.on('error', listener),
      onClose: (listener) => child.on('close', listener),
      killGroup: (signal) => killChildProcessGroup(child, signal),
    };
  },
  drainOwnedProcess: (pid, isOwned) => drainOwnedProcess(pid, isOwned),
  assertStartAllowed: (projectId, worktreeId) =>
    assertWorkspaceTargetRuntimeStartAllowed(projectId, worktreeId),
  registerProcess: (pid, tracking) => {
    const script = tracking.script;
    if (!script) return undefined;
    const resourceId = `script:${tracking.projectId}:${tracking.worktreeId}:${tracking.scriptKey}:${pid}`;
    const registration = getResourceMonitorService().registerProcess({
      id: resourceId,
      groupId: 'scripts',
      kind: 'script',
      label: script.label,
      pid,
      processGroupId: pid,
      metadata: {
        type: 'script',
        script: {
          projectId: tracking.projectId,
          worktreeId: tracking.worktreeId,
          scriptKey: tracking.scriptKey,
          scriptName: script.scriptName,
          scriptLabel: script.label,
          target: script.target,
          ...(script.repoId ? { repoId: script.repoId } : {}),
          ...(script.repoName ? { repoName: script.repoName } : {}),
          ...(tracking.invocation ? { invocation: tracking.invocation } : {}),
        },
      },
    });
    return withExecutionLease(
      getExecutionAccounting().track('script', resourceId),
      registration,
    );
  },
  logPaths: {
    runDir: (projectId, worktreeId) =>
      resolveScriptRunDir(projectId, worktreeId),
    fileStem: (scriptKey) => buildScriptRunFileStem(scriptKey),
  },
  logFiles: {
    writeFileAtomically: (path, text) =>
      writeFileAtomically(path, text, { encoding: 'utf8' }),
  },
  writerFence: desktopScriptRunWriterFence,
  logLock: {
    run: (runDir, work, access) => {
      const lock = { dataRoot: getResolvedCanopyDataDir().path };
      return access === 'read'
        ? withW5ProcessFileLocks([runDir], lock, work)
        : admitRunLogWrite(() => withW5ProcessFileLocks([runDir], lock, work));
    },
  },
  revealTerminal: (tracking) =>
    tracking.invocation?.startsWith('manual') === true,
  terminals: async () =>
    (await import('../terminal/worker-terminal')).workerTerminal,
  resolvePlace: async (scope, context, secrets) =>
    (await import('./script-execution-place')).resolveScriptExecutionPlace(
      scope,
      context,
      secrets,
    ),
  savedSecrets: async (request) =>
    (await import('../execution-secrets/reader')).readSavedScriptSecrets(
      request,
    ),
  warn: (message, details) => logMainProcessWarn(message, details),
};

export const desktopScriptWorker = new ScriptExecutionWorker(desktopScriptHost);

export type ScriptTrackingInfo = ScriptRunTracking;
export type StoppedTrackedShellScript = StoppedScriptRun;

export interface RunShellScriptOptions {
  script: string;
  cwd: string;
  shell?: ScriptCommandShell;
  timeoutSeconds?: number | null;
  onChunk?: (lines: string[]) => void;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  tracking?: ScriptTrackingInfo;
  backgroundPriority?: boolean;
  interactive?: boolean;
  terminalTitle?: string;
  focusOnSpawn?: boolean;
  onProcessStarted?: () => void;
}

export function scriptTimeoutMs(
  timeoutSeconds: number | null | undefined,
): number | null {
  return typeof timeoutSeconds === 'number' && timeoutSeconds > 0
    ? Math.min(timeoutSeconds, MAX_SCRIPT_TIMEOUT_SECONDS) * 1000
    : null;
}

export interface ExternalScriptRuns {
  list(): ScriptRunTracking[];
  subscribe(listener: () => void): () => void;
  stopRun(
    target: ScriptRunTracking & { runId: string },
  ): Promise<StoppedScriptRun | null>;
  drainMatching(
    target: { projectId: string; worktreeId: string },
    shouldDrain: (tracking: ScriptRunTracking) => boolean,
  ): Promise<StoppedScriptRun[]>;
  drainWorktree(projectId: string, worktreeId: string): Promise<void>;
  stopAll(): void;
}

let external: ExternalScriptRuns | null = null;
let unsubscribeExternal: (() => void) | null = null;
const externalListeners = new Set<() => void>();

function notifyExternalListeners(): void {
  externalListeners.forEach((listener) => listener());
}

export function setExternalScriptRuns(source: ExternalScriptRuns | null): void {
  unsubscribeExternal?.();
  unsubscribeExternal = null;
  external = source;
  if (source) unsubscribeExternal = source.subscribe(notifyExternalListeners);
  notifyExternalListeners();
}

function withExternalListener(
  listener: () => void,
  unsubscribe: () => void,
): () => void {
  externalListeners.add(listener);
  return (): void => {
    unsubscribe();
    externalListeners.delete(listener);
  };
}

export function subscribeTrackedScriptsChanged(
  listener: () => void,
): () => void {
  return withExternalListener(
    listener,
    desktopScriptWorker.registry.subscribe(listener),
  );
}

export function listTrackedShellScripts(): ScriptTrackingInfo[] {
  return [...desktopScriptWorker.registry.list(), ...(external?.list() ?? [])];
}

export function stopAllRunningShellScripts(): void {
  desktopScriptWorker.registry.stopAll();
  external?.stopAll();
}

export async function stopTrackedShellScriptRun(
  target: ScriptTrackingInfo & { logRef: ScriptRunLogRef },
): Promise<StoppedTrackedShellScript | null> {
  return (
    (await desktopScriptWorker.registry.stopRun({
      ...target,
      runId: target.logRef.runId,
    })) ??
    (await external?.stopRun({ ...target, runId: target.logRef.runId })) ??
    null
  );
}

export async function drainTrackedShellScriptRunsForWorktree(
  target: { projectId: string; worktreeId: string },
  shouldDrain: (tracking: ScriptTrackingInfo) => boolean,
): Promise<StoppedTrackedShellScript[]> {
  const [own, others] = await Promise.all([
    desktopScriptWorker.registry.drainMatching(target, shouldDrain),
    external?.drainMatching(target, shouldDrain) ?? Promise.resolve([]),
  ]);
  return [...own, ...others];
}

export async function drainWorktreeShellScripts(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  await Promise.all([
    desktopScriptWorker.registry.drainWorktree(projectId, worktreeId),
    external?.drainWorktree(projectId, worktreeId),
  ]);
}

export function isTrackedShellScriptRunning(
  target: ScriptTrackingInfo,
): boolean {
  return (
    desktopScriptWorker.registry.isRunning(target) ||
    (external?.list() ?? []).some(
      (tracking) =>
        tracking.projectId === target.projectId &&
        tracking.worktreeId === target.worktreeId &&
        tracking.scriptKey === target.scriptKey &&
        (tracking.kind ?? 'script') === (target.kind ?? 'script'),
    )
  );
}

export function listTrackedShellScriptsForWorktree(target: {
  projectId: string;
  worktreeId: string;
}): ScriptTrackingInfo[] {
  return [
    ...desktopScriptWorker.registry.listForWorktree(target),
    ...(external?.list() ?? []).filter(
      (tracking) =>
        tracking.projectId === target.projectId &&
        tracking.worktreeId === target.worktreeId &&
        (tracking.kind ?? 'script') === 'script',
    ),
  ];
}

export function runShellScript(
  options: RunShellScriptOptions,
): Promise<ScriptRunResponse> {
  const common = {
    script: options.script,
    cwd: options.cwd,
    ...(options.shell ? { shell: options.shell } : {}),
    timeoutMs: scriptTimeoutMs(options.timeoutSeconds),
    ...(options.onChunk ? { onChunk: options.onChunk } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.tracking ? { tracking: options.tracking } : {}),
    backgroundPriority: options.backgroundPriority === true,
    ...(options.onProcessStarted
      ? { onProcessStarted: options.onProcessStarted }
      : {}),
  };
  return (
    options.interactive === true
      ? desktopScriptWorker.runTerminal({
          ...common,
          ...(options.terminalTitle ? { title: options.terminalTitle } : {}),
          ...(options.focusOnSpawn !== undefined
            ? { focus: options.focusOnSpawn }
            : {}),
        })
      : desktopScriptWorker.runProcess(common)
  ).then(({ success, exitCode, output, timedOut, durationMs }) => ({
    success,
    exitCode,
    output,
    timedOut,
    durationMs,
  }));
}

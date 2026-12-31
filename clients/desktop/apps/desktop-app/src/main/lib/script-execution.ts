import { buildScriptSecretBindings } from '../execution-secrets/bindings';
import { getDesktopExecutionSecrets } from '../execution-secrets/owner';
import { randomUUID } from 'node:crypto';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type {
  CoreScriptRunResult,
  ScriptProcessOutcome,
} from '@canopy/core-runtime/node/script/execution';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  ExecutionSecretBinding,
  CanopyCallerDescriptor,
  OperationOrigin,
  WorkerScriptContext,
  WorkerScriptExecuteParams,
  WorkerScriptExecuteResult,
  WorkerScriptExecutionCancelResult,
  WorkerScriptExecutionGetResult,
  WorkerScriptExecutionListResult,
} from '@canopy/protocol/canopy-core';
import { WORKER_SCRIPT_GRANTS } from '@canopy/protocol/canopy-core';
import type {
  ScriptDescriptor,
  ScriptRunResponse,
  ScriptStartedEvent,
} from '@canopy/desktop-shared/types';
import type { CommandShellDefinition } from '@canopy/desktop-shared/scripts';
import type { CoreScriptRunLookup } from '@canopy/core-runtime/node/script/execution';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { ScriptRunLogRef } from './script-log-store';
import { mkdir } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { getEnhancedEnv } from '../pipelines/config-paths';
import { getAppAdvisorHomeDir } from './paths';
import { desktopScriptWorker, scriptTimeoutMs } from './script-runner';
import { assertWorkspaceTargetRuntimeStartAllowed } from './workspace-target-exclusion';
import { assertCurrentScheduleStartAllowed } from '../automations/schedule-fail-closed-hold';
import {
  currentDaemonScriptRoute,
  withDaemonScriptRoute,
} from './daemon-script-route-context';

/*
 * Electron main's callers of script execution (CAN-4143). A run is a
 * `core.script.run` operation whose `worker.script.execute` dispatch runs on
 * the local worker; stops and log reads go through `worker.script.*` on the
 * dispatcher. Interactive scripts run the same way, in a terminal the
 * worker owns for the worktree (CAN-5082).
 */

/** The trusted core caller the desktop's script callers act as. */
const SCRIPT_CALLER: CanopyCallerDescriptor = {
  principalId: 'core',
  clientInstanceId: 'desktop-core',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [WORKER_SCRIPT_GRANTS.read, WORKER_SCRIPT_GRANTS.execute],
};

export type ScriptInvocation = ScriptStartedEvent['invocation'];

export interface DesktopScriptRun {
  projectId: string;
  worktreeId: string;
  /** Where in the worktree it runs; the worker projects it to a checkout. */
  context: WorkerScriptContext;
  script: ScriptDescriptor;
  invocation: ScriptInvocation;
  command: string;
  shell?: CommandShellDefinition;
  /** Null runs without a timeout. Interactive runs never time out. */
  timeoutSeconds: number | null;
  interactive: boolean;
  backgroundPriority?: boolean;
  /** Names the run; minted when omitted. */
  runId?: string;
  /**
   * Admit the run under a ledger receipt keyed by `runId`, so a run already
   * started under it, or under it for another script, starts nothing.
   */
  keyed?: boolean;
  origin?: OperationOrigin;
}

export interface DesktopScriptRunObserver {
  /** The process started; a launch failure finishes without it. */
  onProcessStarted?(): void;
  onLines?(lines: string[]): void;
}

export interface DesktopScriptRunOutcome {
  runId: string;
  /** The run log the worker writes, or null when it could not start one. */
  logRef: ScriptRunLogRef | null;
  response: ScriptRunResponse;
}

const pendingDiscoveries = new Set<{
  projectId: string;
  worktreeId: string;
  scriptKey: string;
  runId: string;
  cancelled: boolean;
}>();

function defaultOrigin(invocation: ScriptInvocation): OperationOrigin {
  return invocation === 'manual-run' || invocation === 'manual-lifecycle'
    ? { kind: 'client', sourceId: 'desktop' }
    : { kind: 'system', sourceId: 'worktree-lifecycle' };
}

function toResponse(
  outcome: Pick<
    ScriptProcessOutcome,
    'success' | 'exitCode' | 'output' | 'timedOut' | 'durationMs'
  >,
): ScriptRunResponse {
  return {
    success: outcome.success,
    exitCode: outcome.exitCode,
    output: outcome.output,
    timedOut: outcome.timedOut,
    durationMs: outcome.durationMs,
  };
}

/**
 * Runs `work` with the daemon script route open for main's own lifecycle
 * work (CAN-4737), whoever started it; the route's platform and health
 * checks still apply. Each run inside needs its own call: a route serves one.
 * Teardown stays in process until D1: retrying an uncertain outcome needs the
 * archive journal to keep the run's executionId.
 */
async function runInLifecycleDaemonScriptRoute<T>(
  work: () => Promise<T>,
): Promise<T> {
  const { selectDaemonScripts } = await import('./daemon-script-route');
  return (
    await withDaemonScriptRoute(
      selectDaemonScripts({ localWindow: false, lifecycle: true }),
      work,
    )
  ).value;
}

/**
 * Run a script and keep it in the worktree's run log. Resolves once it ends;
 * a stop or cancellation resolves as cancelled. Throws only when the worker
 * could not run it at all, or when the host's worktree fences refuse it.
 */
export async function runDesktopScript(
  run: DesktopScriptRun,
  options: { signal?: AbortSignal; observer?: DesktopScriptRunObserver } = {},
): Promise<DesktopScriptRunOutcome> {
  const runId = run.runId ?? randomUUID();
  // The host's worktree fences refuse a start before anything is recorded.
  assertWorkspaceTargetRuntimeStartAllowed(run.projectId, run.worktreeId);
  const pending = {
    projectId: run.projectId,
    worktreeId: run.worktreeId,
    scriptKey: run.script.scriptKey,
    runId,
    cancelled: false,
  };
  pendingDiscoveries.add(pending);
  let bindings: ExecutionSecretBinding[];
  try {
    bindings = await buildScriptSecretBindings({
      context: run.context,
      workspaceId: run.projectId,
      worktreeId: run.worktreeId,
    });
  } finally {
    pendingDiscoveries.delete(pending);
  }
  if (pending.cancelled || options.signal?.aborted)
    return {
      runId,
      logRef: null,
      response: {
        success: false,
        exitCode: null,
        output: '',
        timedOut: false,
        durationMs: 0,
      },
    };
  const grant = getDesktopExecutionSecrets().stage(
    { operation: 'worker.script.execute', key: runId },
    bindings,
  );
  const capture: { finished: ScriptProcessOutcome | null } = {
    finished: null,
  };
  const params: WorkerScriptExecuteParams = {
    scope: { workspaceId: run.projectId, worktreeId: run.worktreeId },
    executionId: runId,
    ...(bindings.length ? { secrets: bindings } : {}),
    context: run.context,
    command: run.command,
    ...(run.shell ? { shell: run.shell } : {}),
    shellStartup: 'interactive',
    timeoutMs: run.interactive ? null : scriptTimeoutMs(run.timeoutSeconds),
    priority: run.backgroundPriority === true ? 'background' : 'normal',
    ...(run.interactive ? { terminal: {} } : {}),
    record: { script: run.script, invocation: run.invocation },
  };
  let outcome: CoreScriptRunResult;
  try {
    const dispatch = (): Promise<CoreScriptRunResult> =>
      getActiveDesktopRuntime().scriptRuns.run(
        {
          params,
          origin: run.origin ?? defaultOrigin(run.invocation),
          owner: { kind: 'system', id: LOCAL_DESKTOP_AUTHORITY_ID },
          ...(run.keyed ? { keyed: true } : {}),
        },
        {
          ...(options.signal ? { signal: options.signal } : {}),
          observer: {
            onProcessStarted: () => options.observer?.onProcessStarted?.(),
            onLines: (lines) => options.observer?.onLines?.(lines),
            onFinished: (result) => {
              capture.finished = result;
            },
          },
        },
      );
    // The daemon looks a shell up on its own PATH, not Electron's. Only macOS's
    // default comes from the run's own SHELL, and only an absolute one: without
    // it Electron falls back to bash, the daemon to the account's login shell.
    // So only such a run goes (CAN-4737).
    const namesShell = Object.values(run.script.shell ?? {}).some(
      (shell) => shell !== undefined,
    );
    // The run's SHELL: a secret's is unknown here; otherwise the user's
    // public value, else Electron's own.
    const runShellIsAbsolute = (): boolean =>
      !bindings.some((binding) => binding.name === 'SHELL') &&
      isAbsolute(
        getEnhancedEnv({
          environment: {
            runtime: 'canopy',
            workspaceId: run.projectId,
            values: 'public',
          },
          includeCanopySecrets: false,
        }).SHELL ?? '',
      );
    outcome =
      (run.invocation === 'automatic-setup' ||
        run.invocation === 'workspace-lifecycle') &&
      !namesShell &&
      hostPlatformOperatingSystem() === 'darwin' &&
      runShellIsAbsolute() &&
      currentDaemonScriptRoute() === undefined
        ? await runInLifecycleDaemonScriptRoute(dispatch)
        : await dispatch();
  } finally {
    grant.revoke();
  }
  const finished = capture.finished;
  const logRef: ScriptRunLogRef = {
    projectId: run.projectId,
    worktreeId: run.worktreeId,
    script: run.script,
    runId,
  };
  if (outcome.status === 'failed')
    throw new CanopyOperationError(
      outcome.error ?? {
        kind: 'internal',
        message: 'The script could not run.',
        retry: { kind: 'never' },
      },
    );
  const recorded = outcome.status === 'completed' && outcome.result.recorded;
  const response: ScriptRunResponse = finished
    ? toResponse(finished)
    : {
        success: false,
        exitCode: null,
        output: '',
        timedOut: false,
        durationMs:
          outcome.status === 'completed' ? outcome.result.durationMs : 0,
      };
  return {
    runId,
    logRef: recorded || outcome.status === 'cancelled' ? logRef : null,
    response,
  };
}

const scope = (
  projectId: string,
  worktreeId: string,
): { workspaceId: string; worktreeId: string } => ({
  workspaceId: projectId,
  worktreeId,
});

/**
 * A script key's latest run in the worktree's log, with its last lines. A
 * window's read passes the caller main derived for it, so the daemon route
 * applies (CAN-9913); main's own reads act as core.
 */
export function readScriptRun(
  request: {
    projectId: string;
    worktreeId: string;
    scriptKey: string;
    tailLines: number;
  },
  caller: CanopyCallerDescriptor = SCRIPT_CALLER,
): Promise<WorkerScriptExecutionGetResult> {
  return getActiveDesktopRuntime().query(
    'worker.script.execution.get',
    {
      scope: scope(request.projectId, request.worktreeId),
      scriptKey: request.scriptKey,
      tailLines: request.tailLines,
    },
    { caller },
  );
}

/**
 * The keyed run started under an execution id, if any (CAN-5830): core's
 * in-flight run or its operation found by the ledger receipt, and the run
 * log's record when it is still the script key's latest run. A conflict is
 * the id already used for another script.
 */
export async function findScriptRun(request: {
  projectId: string;
  worktreeId: string;
  executionId: string;
  scriptKey: string;
  tailLines: number;
}): Promise<{
  operation: CoreScriptRunLookup | null;
  run: WorkerScriptExecutionListResult['runs'][number] | null;
}> {
  const runtime = getActiveDesktopRuntime();
  const operation = await runtime.scriptRuns.find({
    workspaceId: request.projectId,
    worktreeId: request.worktreeId,
    executionId: request.executionId,
    scriptKey: request.scriptKey,
  });
  if (!operation || operation.status === 'conflict')
    return { operation, run: null };
  const { runs } = await listScriptRuns(request);
  return {
    operation,
    run:
      runs.find(
        (entry) => entry.execution.executionId === request.executionId,
      ) ?? null,
  };
}

/** Each script key's latest run in the worktree's log; `caller` as for {@link readScriptRun}. */
export function listScriptRuns(
  request: {
    projectId: string;
    worktreeId: string;
    tailLines: number;
  },
  caller: CanopyCallerDescriptor = SCRIPT_CALLER,
): Promise<WorkerScriptExecutionListResult> {
  return getActiveDesktopRuntime().query(
    'worker.script.execution.list',
    {
      scope: scope(request.projectId, request.worktreeId),
      tailLines: request.tailLines,
    },
    { caller },
  );
}

const cancelledRunResult = (
  executionId: string,
): WorkerScriptExecuteResult => ({
  executionId,
  status: 'cancelled',
  exitCode: null,
  timedOut: false,
  durationMs: 0,
  outputBytes: 0,
  outputTruncated: false,
  recorded: false,
});

/** Keys currently resolving secrets before dispatch for one worktree. */
export function listPendingScriptKeysForWorktree(request: {
  projectId: string;
  worktreeId: string;
}): string[] {
  const keys: string[] = [];
  for (const pending of pendingDiscoveries) {
    if (
      pending.projectId === request.projectId &&
      pending.worktreeId === request.worktreeId
    ) {
      keys.push(pending.scriptKey);
    }
  }
  return keys;
}

/**
 * Stop a script key's runs, or one of them, and wait for each to end. Runs
 * still waiting for admission or dispatch stop through core before they
 * reach the worker; the rest stop on the worker.
 */
export async function cancelScriptRuns(request: {
  projectId: string;
  worktreeId: string;
  scriptKey: string;
  runId?: string;
}): Promise<WorkerScriptExecutionCancelResult> {
  const pendingRunIds: string[] = [];
  for (const pending of pendingDiscoveries) {
    if (
      pending.projectId === request.projectId &&
      pending.worktreeId === request.worktreeId &&
      pending.scriptKey === request.scriptKey &&
      (request.runId === undefined || pending.runId === request.runId)
    ) {
      pending.cancelled = true;
      pendingRunIds.push(pending.runId);
    }
  }
  const runtime = getActiveDesktopRuntime();
  const [inFlight, onWorker] = await Promise.all([
    runtime.scriptRuns.cancelInFlight({
      workspaceId: request.projectId,
      worktreeId: request.worktreeId,
      scriptKey: request.scriptKey,
      ...(request.runId !== undefined ? { executionId: request.runId } : {}),
    }),
    runtime.instruction(
      'worker.script.execution.cancel',
      {
        scope: scope(request.projectId, request.worktreeId),
        scriptKey: request.scriptKey,
        ...(request.runId !== undefined ? { executionId: request.runId } : {}),
      },
      { caller: SCRIPT_CALLER, metadata: { idempotencyKey: randomUUID() } },
    ),
  ]);
  const stopped = [...onWorker.stopped];
  const seen = new Set(stopped.map((run) => run.executionId));
  for (const run of inFlight) {
    if (seen.has(run.executionId)) continue;
    stopped.push(
      run.status === 'completed'
        ? run.result
        : cancelledRunResult(run.executionId),
    );
  }
  for (const executionId of pendingRunIds) {
    if (stopped.some((run) => run.executionId === executionId)) continue;
    stopped.push(cancelledRunResult(executionId));
  }
  return { stopped };
}

/** How an automation If Command gate's process ended. */
export interface CommandGateEnd {
  exitCode: number | null;
  /** Combined output, ending with the failure text when it could not start. */
  output: string;
  failure: ScriptProcessOutcome['failure'];
}

/**
 * Run an automation If Command gate on the local worker: a `core.script.run`
 * in the automation home with the login-shell environment and no run log.
 * The gate applies its own timeout and output cap and stops the run through
 * `signal`. An explicit `place` runs it in this process's worker with
 * exactly that directory and environment, without a dispatch record.
 */
export async function runCommandGate(args: {
  command: string;
  place?: { cwd?: string; env?: NodeJS.ProcessEnv };
  signal: AbortSignal;
  onData: (chunk: Buffer, stream: 'stdout' | 'stderr') => void;
}): Promise<CommandGateEnd> {
  if (args.place) {
    const cwd = args.place.cwd ?? getAppAdvisorHomeDir();
    await mkdir(cwd, { recursive: true });
    assertCurrentScheduleStartAllowed();
    if (args.signal.aborted)
      return { exitCode: null, output: '', failure: null };
    const ended = await desktopScriptWorker.runProcess({
      script: args.command,
      cwd,
      env: args.place.env ?? getEnhancedEnv(),
      shellStartup: 'login',
      timeoutMs: null,
      signal: args.signal,
      onData: args.onData,
    });
    return {
      exitCode: ended.exitCode,
      output: ended.output,
      failure: ended.failure,
    };
  }
  const executionId = randomUUID();
  const context = { kind: 'automation-home' } as const;
  const bindings = await buildScriptSecretBindings({
    context,
    workspaceId: undefined,
    worktreeId: undefined,
  });
  // Secret-binding setup awaits and may have yielded to a shared update's
  // rollback hold. Recheck before staging secrets or starting the command.
  assertCurrentScheduleStartAllowed();
  if (args.signal.aborted) return { exitCode: null, output: '', failure: null };
  const grant = getDesktopExecutionSecrets().stage(
    { operation: 'worker.script.execute', key: executionId },
    bindings,
  );
  const capture: { finished: ScriptProcessOutcome | null } = {
    finished: null,
  };
  let outcome: CoreScriptRunResult;
  try {
    outcome = await getActiveDesktopRuntime().scriptRuns.run(
      {
        params: {
          scope: {},
          context,
          executionId,
          ...(bindings.length ? { secrets: bindings } : {}),
          command: args.command,
          shellStartup: 'login',
          timeoutMs: null,
          priority: 'normal',
        },
        origin: { kind: 'automation', sourceId: 'if-command' },
        owner: { kind: 'system', id: LOCAL_DESKTOP_AUTHORITY_ID },
      },
      {
        signal: args.signal,
        observer: {
          onData: args.onData,
          onFinished: (result) => {
            capture.finished = result;
          },
        },
      },
    );
  } finally {
    grant.revoke();
  }
  if (outcome.status === 'failed')
    throw new CanopyOperationError(
      outcome.error ?? {
        kind: 'internal',
        message: 'The If Command could not run.',
        retry: { kind: 'never' },
      },
    );
  const ended = capture.finished;
  return ended
    ? {
        exitCode: ended.exitCode,
        output: ended.output,
        failure: ended.failure,
      }
    : { exitCode: null, output: '', failure: null };
}

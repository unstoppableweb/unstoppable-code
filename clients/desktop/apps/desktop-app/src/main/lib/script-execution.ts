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
  context: WorkerScriptContext;
  script: ScriptDescriptor;
  invocation: ScriptInvocation;
  command: string;
  shell?: CommandShellDefinition;
  timeoutSeconds: number | null;
  interactive: boolean;
  backgroundPriority?: boolean;
  runId?: string;
  keyed?: boolean;
  origin?: OperationOrigin;
}

export interface DesktopScriptRunObserver {
  onProcessStarted?(): void;
  onLines?(lines: string[]): void;
}

export interface DesktopScriptRunOutcome {
  runId: string;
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

export async function runDesktopScript(
  run: DesktopScriptRun,
  options: { signal?: AbortSignal; observer?: DesktopScriptRunObserver } = {},
): Promise<DesktopScriptRunOutcome> {
  const runId = run.runId ?? randomUUID();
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
    const namesShell = Object.values(run.script.shell ?? {}).some(
      (shell) => shell !== undefined,
    );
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

export interface CommandGateEnd {
  exitCode: number | null;
  output: string;
  failure: ScriptProcessOutcome['failure'];
}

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

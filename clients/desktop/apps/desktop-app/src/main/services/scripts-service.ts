import { publishForeignScriptActivity } from './foreign-activity-sources';
import { lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type {
  RemoteControlEntityEnvelope,
  RemoteControlScriptRun,
  RemoteControlScriptSummary,
  ScriptRunSnapshot,
  ScriptDescriptor,
  ScriptCompleteEvent,
  ScriptOutputEvent,
  ScriptRunRequest,
  ScriptRunResponse,
  ScriptStartedEvent,
  ScriptStopRequest,
} from '@canopy/desktop-shared/types';
import {
  type CommandShellDefinition,
  normalizeScriptName,
  resolveEffectiveScriptInteractive,
  resolveEffectiveScriptTimeoutSeconds,
  type ScriptDefinition,
} from '@canopy/desktop-shared/scripts';
import { worktreeScopedParentLocalId } from '@canopy/protocol/remote-control/shell';

function classifyScriptLifecycle(
  scriptName: string,
): 'before' | 'setup' | 'after' | 'teardown' | null {
  if (scriptName === 'setup') return 'setup';
  if (
    scriptName === 'teardown' ||
    scriptName === 'before-teardown' ||
    scriptName === 'after-teardown'
  ) {
    return 'teardown';
  }
  if (scriptName.startsWith('before-')) return 'before';
  if (scriptName.startsWith('after-')) return 'after';
  return null;
}
import {
  readMultiRepoWorkspace,
  readSingleRepoWorkspace,
  readWorkspaceIndexStoredDetailed,
} from '../lib/sidebar-items';
import { isW5ProjectionOnlyView } from '../lib/w5-fallback-read';
import {
  getResolvedScriptDefinition,
  resolveProjectScripts,
  resolveWorkspaceRepoScripts,
  resolveWorkspaceRootScripts,
  type ResolvedScriptMap,
} from '../lib/script-resolver';
import {
  getWorktreeDir,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreeRootRepoDir,
} from '../lib/paths';
import {
  type StoppedTrackedShellScript,
  isTrackedShellScriptRunning,
  listTrackedShellScripts,
  listTrackedShellScriptsForWorktree,
  drainTrackedShellScriptRunsForWorktree,
} from '../lib/script-runner';
import { readPreferencesFile } from '../lib/preferences-store';
import { validateId } from '../lib/validation';
import { cancelWorkspaceTargetRuntimePreparation } from '../lib/workspace-target-exclusion';
import { assertNotSplitLocked } from './split-lock-service';
import { RemoteControlServiceError } from './remote-control-service-error';
import { readSingleRepoProject } from '../lib/script-definition-host';
import {
  type CanopyCallerDescriptor,
  type WorkerScriptContext,
  type WorkerScriptExecution,
} from '@canopy/protocol/canopy-core';
import {
  cancelScriptRuns,
  listPendingScriptKeysForWorktree,
  listScriptRuns as listWorkerScriptRuns,
  readScriptRun,
  runDesktopScript,
} from '../lib/script-execution';
import {
  createProjectScriptDescriptor,
  createScriptCompleteEvent,
  createScriptOutputEvent,
  createScriptStartedEvent,
  createWorkspaceRepoScriptDescriptor,
  createWorkspaceRootScriptDescriptor,
  type ScriptInvocation,
} from '../lib/script-events';
import { readWorkspaceRepoOrThrow } from '../lib/workspace-script-config';
import {
  settleAll,
  settleEach,
} from '@canopy/desktop-shared/node/lib/detached-work';

const NOOP_SUCCESS: ScriptRunResponse = {
  success: true,
  exitCode: 0,
  output: '',
  timedOut: false,
  durationMs: 0,
};
const RUN_TAIL_MAX_BYTES = 8 * 1024;

interface ScriptExecution {
  projectId: string;
  worktreeId: string;
  script: ScriptDescriptor;
  invocation: ScriptInvocation;
  cwd: string;
  context: WorkerScriptContext;
  command: string;
  shell?: CommandShellDefinition;
  timeoutSeconds: number | null;
}

export interface RunScriptOptions {
  expectedScript?: {
    command: string;
    interactive: boolean;
    shell?: CommandShellDefinition;
  };
  runId?: string;
  keyed?: boolean;
  onExecutionStarted?: () => void;
  onRendererStarted?: (event: ScriptStartedEvent) => void;
  onRendererOutput?: (event: ScriptOutputEvent) => void;
  onRendererComplete?: (event: ScriptCompleteEvent) => void;
}

export interface StopScriptOptions {
  onRendererComplete?: (event: ScriptCompleteEvent) => void;
}

function validateWorktree(target: {
  projectId: string;
  worktreeId: string;
}): void {
  validateId(target.projectId, 'projectId');
  validateId(target.worktreeId, 'worktreeId');
}

function emitScriptRun(run: RemoteControlScriptRun): void {
  publishForeignScriptActivity(run);
}

async function resolveScriptExecution(
  request: ScriptRunRequest,
  defaultTimeoutSeconds: number,
): Promise<ScriptExecution | null> {
  const scriptName = normalizeScriptName(request.scriptName);
  if (!scriptName) {
    throw new RemoteControlServiceError(
      'invalid_payload',
      'scriptName is required.',
    );
  }

  if (request.target === 'project') {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    const project = await readSingleRepoProject(request.projectId);
    const cwd = getWorktreeDir(request.projectId, request.worktreeId);
    const scripts = await resolveProjectScripts(project, cwd);
    const definition = getResolvedScriptDefinition(scripts, scriptName);
    if (!definition) return null;
    const command = definition.command;
    return {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      script: createProjectScriptDescriptor(
        scriptName,
        command,
        definition.devServerPattern,
        definition.shell,
        definition.interactive,
      ),
      invocation: 'manual-run',
      cwd,
      context: { kind: 'project' },
      command,
      shell: definition.shell,
      timeoutSeconds: resolveEffectiveScriptTimeoutSeconds({
        scriptName,
        configuredTimeoutSeconds: definition.timeoutSeconds,
        defaultTimeoutSeconds,
      }),
    };
  }

  validateId(request.workspaceId, 'workspaceId');
  validateId(request.worktreeId, 'worktreeId');
  if (request.target === 'workspace-root') {
    const cwd = getWorkspaceWorktreeRootRepoDir(
      request.workspaceId,
      request.worktreeId,
    );
    const scripts = await resolveWorkspaceRootScripts(request.workspaceId, {
      workspaceRootPath: cwd,
    });
    const definition = getResolvedScriptDefinition(scripts, scriptName);
    if (!definition) return null;
    const command = definition.command;
    return {
      projectId: request.workspaceId,
      worktreeId: request.worktreeId,
      script: createWorkspaceRootScriptDescriptor(
        scriptName,
        command,
        definition.devServerPattern,
        definition.shell,
        definition.interactive,
      ),
      invocation: 'manual-lifecycle',
      cwd,
      context: { kind: 'workspace-root' },
      command,
      shell: definition.shell,
      timeoutSeconds: resolveEffectiveScriptTimeoutSeconds({
        scriptName,
        configuredTimeoutSeconds: definition.timeoutSeconds,
        defaultTimeoutSeconds,
      }),
    };
  }

  validateId(request.repoId, 'repoId');
  const repo = await readWorkspaceRepoOrThrow({
    workspaceId: request.workspaceId,
    repoId: request.repoId,
    notFoundMessage: `Repo ${request.repoId} not found in project ${request.workspaceId}`,
  });
  const cwd = getWorkspaceWorktreeRepoDir(
    request.workspaceId,
    request.worktreeId,
    request.repoId,
  );
  const scripts = await resolveWorkspaceRepoScripts(
    request.workspaceId,
    request.repoId,
    {
      workspaceRootPath: getWorkspaceWorktreeRootRepoDir(
        request.workspaceId,
        request.worktreeId,
      ),
      repoPath: cwd,
    },
  );
  const definition = getResolvedScriptDefinition(scripts, scriptName);
  if (!definition) return null;
  const command = definition.command;

  return {
    projectId: request.workspaceId,
    worktreeId: request.worktreeId,
    script: createWorkspaceRepoScriptDescriptor(
      repo.id,
      repo.name,
      scriptName,
      command,
      definition.devServerPattern,
      definition.shell,
      definition.interactive,
    ),
    invocation: 'manual-run',
    cwd,
    context: { kind: 'workspace-repo', repoId: request.repoId },
    command,
    shell: definition.shell,
    timeoutSeconds: resolveEffectiveScriptTimeoutSeconds({
      scriptName,
      configuredTimeoutSeconds: definition.timeoutSeconds,
      defaultTimeoutSeconds,
    }),
  };
}

export async function runScript(
  request: ScriptRunRequest,
  options: RunScriptOptions = {},
): Promise<ScriptRunResponse> {
  const scriptName = normalizeScriptName(request.scriptName);
  if (!scriptName) {
    throw new RemoteControlServiceError(
      'invalid_payload',
      'scriptName is required.',
    );
  }
  const scriptWorkspaceId =
    request.target === 'project' ? request.projectId : request.workspaceId;
  assertNotSplitLocked(
    scriptWorkspaceId,
    request.worktreeId,
    'running a script',
  );
  const prefs = await readPreferencesFile();
  const execution = await resolveScriptExecution(
    request,
    prefs.scriptTimeoutMinutes * 60,
  );
  const expected = options.expectedScript;
  if (
    expected &&
    (!execution ||
      execution.command !== expected.command ||
      JSON.stringify(execution.shell ?? null) !==
        JSON.stringify(expected.shell ?? null) ||
      resolveEffectiveScriptInteractive({
        scriptName: execution.script.scriptName,
        configuredInteractive: execution.script.interactive,
      }) !== expected.interactive)
  )
    throw new RemoteControlServiceError(
      'invalid_target',
      'The script changed after it was checked, so it was not run. Run it again to use the current command.',
    );
  if (!execution) return NOOP_SUCCESS;
  if (classifyScriptLifecycle(execution.script.scriptName) === 'teardown') {
    try {
      await lstat(execution.cwd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return NOOP_SUCCESS;
      }
      throw error;
    }
  }
  let outputTail = '';
  const runId = options.runId ?? randomUUID();
  const ref = {
    projectId: execution.projectId,
    worktreeId: execution.worktreeId,
    script: execution.script,
    runId,
  };
  options.onRendererStarted?.(
    createScriptStartedEvent(
      execution.projectId,
      execution.worktreeId,
      execution.script,
      execution.invocation,
      runId,
    ),
  );
  emitScriptRun(
    buildRemoteControlScriptRun({
      execution,
      runId,
      status: 'running',
      outputTail,
    }),
  );
  let executionError: unknown;
  let response: ScriptRunResponse;
  try {
    const interactive = resolveEffectiveScriptInteractive({
      scriptName: execution.script.scriptName,
      configuredInteractive: execution.script.interactive,
    });
    const completion = runDesktopScript(
      {
        projectId: execution.projectId,
        worktreeId: execution.worktreeId,
        context: execution.context,
        script: execution.script,
        invocation: execution.invocation,
        command: execution.command,
        ...(execution.shell ? { shell: execution.shell } : {}),
        timeoutSeconds: interactive ? null : execution.timeoutSeconds,
        interactive,
        runId,
        ...(options.keyed ? { keyed: true } : {}),
      },
      {
        observer: {
          onLines: (lines) => {
            options.onRendererOutput?.(
              createScriptOutputEvent(
                execution.projectId,
                execution.worktreeId,
                execution.script,
                execution.invocation,
                lines,
                runId,
              ),
            );
            const text = lines.join('\n');
            outputTail = trimUtf8Tail(
              `${outputTail}${outputTail && text ? '\n' : ''}${text}`,
              RUN_TAIL_MAX_BYTES,
            );
            emitScriptRun(
              buildRemoteControlScriptRun({
                execution,
                runId: ref.runId,
                status: 'running',
                outputTail,
              }),
            );
          },
          onProcessStarted: (): void => {
            options.onExecutionStarted?.();
          },
        },
      },
    ).then((outcome) => outcome.response);
    response = await completion;
  } catch (error) {
    executionError = error;
    response = {
      success: false,
      exitCode: 1,
      output: '',
      timedOut: false,
      durationMs: 0,
    };
  }
  emitScriptRun(
    buildRemoteControlScriptRun({
      execution,
      runId: ref.runId,
      status: scriptRunStatus(response),
      outputTail,
      finishedAt: new Date().toISOString(),
    }),
  );
  options.onRendererComplete?.(
    createScriptCompleteEvent(
      execution.projectId,
      execution.worktreeId,
      execution.script,
      execution.invocation,
      response,
      runId,
    ),
  );
  if (executionError !== undefined) {
    throw executionError instanceof Error
      ? executionError
      : new Error('Script execution failed');
  }
  return response;
}

export async function stopWorktreeScripts(
  request: {
    projectId: string;
    worktreeId: string;
  },
  options: StopScriptOptions = {},
): Promise<void> {
  validateWorktree(request);
  const keys = new Set(
    listTrackedShellScriptsForWorktree(request).map(
      (tracking) => tracking.scriptKey,
    ),
  );
  for (const scriptKey of listPendingScriptKeysForWorktree(request)) {
    keys.add(scriptKey);
  }
  await settleAll(
    Array.from(keys, (scriptKey) =>
      stopScript(
        {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          scriptKey,
        },
        options,
      ).catch(() => null),
    ),
  );
}

const SETUP_SCRIPT_ROLES: ReadonlySet<string> = new Set([
  'before-setup',
  'setup',
  'after-setup',
]);

export async function cancelWorktreeSetup(
  request: { projectId: string; worktreeId: string },
  options: StopScriptOptions = {},
): Promise<void> {
  validateWorktree(request);
  cancelWorkspaceTargetRuntimePreparation(
    request.projectId,
    request.worktreeId,
  );
  const setupScriptKeys = new Set(
    listTrackedShellScripts()
      .filter(
        ({ projectId, worktreeId, invocation }) =>
          projectId === request.projectId &&
          worktreeId === request.worktreeId &&
          (invocation === 'automatic-setup' ||
            invocation === 'workspace-lifecycle'),
      )
      .map(({ scriptKey }) => scriptKey),
  );
  const stopped = await drainTrackedShellScriptRunsForWorktree(
    request,
    ({ scriptKey, invocation, script }) =>
      setupScriptKeys.has(scriptKey) ||
      invocation === 'automatic-setup' ||
      invocation === 'workspace-lifecycle' ||
      (script !== undefined && SETUP_SCRIPT_ROLES.has(script.lifecycle)),
  ).catch(() => []);
  await settleEach(
    stopped.map(async (run) => {
      if (!run.tracking) return;
      const stop = { ...request, scriptKey: run.tracking.scriptKey };
      reportStoppedScript(stop, run, options);
      await emitCancelledScriptRun(stop, run.tracking.runId);
    }),
  );
}

export async function stopScript(
  request: ScriptStopRequest,
  options: StopScriptOptions = {},
): Promise<ScriptRunResponse | null> {
  validateWorktree(request);
  const tracked = listTrackedShellScripts().filter(
    (tracking) =>
      tracking.projectId === request.projectId &&
      tracking.worktreeId === request.worktreeId &&
      tracking.scriptKey === request.scriptKey,
  );
  const { stopped } = await cancelScriptRuns({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    scriptKey: request.scriptKey,
  });
  const first = stopped[0];
  if (!first) {
    return null;
  }
  const response: ScriptRunResponse = {
    success: first.status === 'success',
    exitCode: first.exitCode,
    output: '',
    timedOut: first.timedOut,
    durationMs: first.durationMs,
  };
  reportStoppedScript(
    request,
    {
      response,
      tracking: tracked.find(({ runId }) => runId === first.executionId),
    },
    options,
  );
  await emitCancelledScriptRun(request);
  return response;
}

function reportStoppedScript(
  request: ScriptStopRequest,
  stopped: StoppedTrackedShellScript,
  options: StopScriptOptions,
): void {
  const script = stopped.tracking?.logRef?.script ?? stopped.tracking?.script;
  if (script) {
    options.onRendererComplete?.(
      createScriptCompleteEvent(
        request.projectId,
        request.worktreeId,
        script,
        stopped.tracking?.invocation ?? 'manual-run',
        stopped.response,
        stopped.tracking?.runId,
      ),
    );
  }
}

async function emitCancelledScriptRun(
  request: ScriptStopRequest,
  runId?: string,
): Promise<void> {
  const tail = await readScriptRunTail({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    scriptKey: request.scriptKey,
  }).catch(() => null);
  if (!tail?.run || (runId !== undefined && tail.run.runId !== runId)) return;
  emitScriptRun({ ...tail.run, status: 'cancelled' });
}

function resolveScriptRunLogStatus(args: {
  projectId: string;
  worktreeId: string;
  execution: WorkerScriptExecution;
}): {
  snapshotStatus: ScriptRunSnapshot['status'];
  remoteControlRunStatus: RemoteControlScriptRun['status'];
  completedAt?: string;
} {
  const { execution } = args;
  if (execution.status === 'orphaned')
    return {
      snapshotStatus: 'running',
      remoteControlRunStatus: 'running',
      completedAt: execution.completedAt ?? undefined,
    };
  const isStaleRunning =
    execution.status === 'lost' ||
    (execution.status === 'running' &&
      !isTrackedShellScriptRunning({
        projectId: args.projectId,
        worktreeId: args.worktreeId,
        scriptKey: execution.script.scriptKey,
      }));
  const status =
    isStaleRunning || execution.status === 'lost'
      ? 'cancelled'
      : execution.status;
  return {
    snapshotStatus: status,
    remoteControlRunStatus: execution.timedOut ? 'timed_out' : status,
    completedAt: execution.completedAt ?? undefined,
  };
}

export async function readScriptRunTail(
  request: {
    projectId: string;
    worktreeId: string;
    scriptKey: string;
    maxLines?: number;
  },
  caller?: CanopyCallerDescriptor,
): Promise<{ lines: string[]; run?: RemoteControlScriptRun }> {
  validateWorktree(request);
  const { run } = await readScriptRun(
    {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      scriptKey: request.scriptKey,
      tailLines: request.maxLines ?? 500,
    },
    caller,
  );
  if (!run) return { lines: [] };
  const { execution: meta, lines } = run;
  const { remoteControlRunStatus, completedAt } = resolveScriptRunLogStatus({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    execution: meta,
  });
  const outputTail = trimUtf8Tail(lines.join('\n'), RUN_TAIL_MAX_BYTES);
  return {
    lines,
    run: {
      workspaceLocalId: request.projectId,
      worktreeLocalId: request.worktreeId,
      localId: meta.executionId,
      runId: meta.executionId,
      scriptId: meta.script.scriptKey,
      scriptKey: meta.script.scriptKey,
      scriptName: meta.script.scriptName,
      name: meta.script.label,
      target: meta.script.target,
      repoId: meta.script.repoId,
      repoName: meta.script.repoName,
      status: remoteControlRunStatus,
      startedAt: meta.startedAt,
      finishedAt: completedAt,
      outputTail,
    },
  };
}

export async function loadWorktreeScriptRuns(
  request: {
    projectId: string;
    worktreeId: string;
    maxLines?: number;
  },
  caller?: CanopyCallerDescriptor,
): Promise<ScriptRunSnapshot[]> {
  validateWorktree(request);
  const { runs } = await listWorkerScriptRuns(
    {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      tailLines: request.maxLines ?? 1000,
    },
    caller,
  );

  return runs
    .map(({ execution: meta, lines }): ScriptRunSnapshot => {
      const { snapshotStatus, completedAt } = resolveScriptRunLogStatus({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        execution: meta,
      });

      return {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        runId: meta.executionId,
        script: meta.script,
        invocation: meta.invocation,
        status: snapshotStatus,
        ...(meta.status === 'orphaned' && {
          orphan: {
            ...(meta.pid !== undefined && { pid: meta.pid }),
            identity: meta.orphanIdentity ?? 'unverifiable',
          },
        }),
        ...(meta.lostFrom !== undefined && { lostFrom: meta.lostFrom }),
        outputLines: lines,
        exitCode: meta.exitCode,
        timedOut: meta.timedOut,
        durationMs: meta.durationMs,
        startedAt: meta.startedAt,
        ...(completedAt ? { completedAt } : {}),
      };
    })
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
}

function scriptRunStatus(
  response: ScriptRunResponse,
): RemoteControlScriptRun['status'] {
  if (response.timedOut) return 'timed_out';
  if (!response.success && response.exitCode === null) return 'cancelled';
  return response.success ? 'success' : 'failed';
}

function buildRemoteControlScriptRun(input: {
  execution: ScriptExecution;
  runId: string;
  status: RemoteControlScriptRun['status'];
  outputTail: string;
  finishedAt?: string;
}): RemoteControlScriptRun {
  return {
    workspaceLocalId: input.execution.projectId,
    worktreeLocalId: input.execution.worktreeId,
    localId: input.runId,
    runId: input.runId,
    scriptId: input.execution.script.scriptKey,
    scriptKey: input.execution.script.scriptKey,
    scriptName: input.execution.script.scriptName,
    name: input.execution.script.label,
    target: input.execution.script.target,
    repoId: input.execution.script.repoId,
    repoName: input.execution.script.repoName,
    status: input.status,
    startedAt: new Date().toISOString(),
    finishedAt: input.finishedAt,
    outputTail: input.outputTail,
  };
}

function trimUtf8Tail(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.byteLength <= maxBytes) return value;
  let start = bytes.byteLength - maxBytes;
  while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return bytes.subarray(start).toString('utf8');
}

type ScriptWorkspaceItem =
  | NonNullable<Awaited<ReturnType<typeof readSingleRepoWorkspace>>>
  | Awaited<ReturnType<typeof readMultiRepoWorkspace>>;

export async function readScriptWorkspaceItem(
  workspaceId: string,
): Promise<ScriptWorkspaceItem | null> {
  const { entries } = await readWorkspaceIndexStoredDetailed();
  const collector = {
    readOptions: isW5ProjectionOnlyView()
      ? { persistRemovalCleanup: false as const }
      : undefined,
    record: (): void => undefined,
  };
  const candidates = entries
    .filter((entry) => entry.id === workspaceId)
    .sort((left, right) => left.order - right.order);
  for (const entry of candidates) {
    if (entry.type === 'cowork') return null;
    try {
      const item =
        entry.type === 'single-repo'
          ? await readSingleRepoWorkspace(entry, collector)
          : await readMultiRepoWorkspace(entry, collector);
      if (item) return item;
    } catch {}
  }
  return null;
}

export async function listScripts(input?: {
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  workspaceId?: string;
  projectId?: string;
  worktreeId?: string;
}): Promise<RemoteControlScriptSummary[]> {
  const workspaceLocalId =
    input?.workspaceLocalId ?? input?.workspaceId ?? input?.projectId;
  const worktreeLocalId = input?.worktreeLocalId ?? input?.worktreeId;
  if (!workspaceLocalId || !worktreeLocalId) return [];
  const item = await readScriptWorkspaceItem(workspaceLocalId);
  if (!item) return [];
  if (item.type === 'single-repo') {
    const cwd = getWorktreeDir(workspaceLocalId, worktreeLocalId);
    const scripts = await resolveProjectScripts(item, cwd).catch(() => ({}));
    return Object.entries(scripts).flatMap(([name, field]) => {
      const command = field.value;
      if (!command) return [];
      const descriptor = createProjectScriptDescriptor(name, command);
      return [
        {
          workspaceLocalId,
          worktreeLocalId,
          scriptId: descriptor.scriptKey,
          scriptKey: descriptor.scriptKey,
          scriptName: descriptor.scriptName,
          name: descriptor.label,
          target: descriptor.target,
          repoId: descriptor.repoId,
          repoName: descriptor.repoName,
          command,
          source: 'project',
          lifecycle: classifyScriptLifecycle(descriptor.scriptName),
        },
      ];
    });
  }
  const rootPath = getWorkspaceWorktreeRootRepoDir(
    workspaceLocalId,
    worktreeLocalId,
  );
  const rootScripts = await resolveWorkspaceRootScripts(workspaceLocalId, {
    workspaceRootPath: rootPath,
  }).catch(() => ({}));
  const rootRows = Object.entries(rootScripts).flatMap(([name, field]) => {
    const command = field.value;
    if (!command) return [];
    const descriptor = createWorkspaceRootScriptDescriptor(name, command);
    return [
      {
        workspaceLocalId,
        worktreeLocalId,
        scriptId: descriptor.scriptKey,
        scriptKey: descriptor.scriptKey,
        scriptName: descriptor.scriptName,
        name: descriptor.label,
        target: descriptor.target,
        repoId: descriptor.repoId,
        repoName: descriptor.repoName,
        command,
        source: 'workspace-root',
        lifecycle: classifyScriptLifecycle(descriptor.scriptName),
      },
    ];
  });
  const repoRows = await settleAll(
    item.repos.map(async (repo) => {
      const repoPath = getWorkspaceWorktreeRepoDir(
        workspaceLocalId,
        worktreeLocalId,
        repo.id,
      );
      const scripts = await resolveWorkspaceRepoScripts(
        workspaceLocalId,
        repo.id,
        {
          workspaceRootPath: rootPath,
          repoPath,
        },
      ).catch(() => ({}));
      return Object.entries(scripts).flatMap(([name, field]) => {
        const command = field.value;
        if (!command) return [];
        const descriptor = createWorkspaceRepoScriptDescriptor(
          repo.id,
          repo.name,
          name,
          command,
        );
        return [
          {
            workspaceLocalId,
            worktreeLocalId,
            scriptId: descriptor.scriptKey,
            scriptKey: descriptor.scriptKey,
            scriptName: descriptor.scriptName,
            name: descriptor.label,
            target: descriptor.target,
            repoId: descriptor.repoId,
            repoName: descriptor.repoName,
            command,
            source: repo.name,
            lifecycle: classifyScriptLifecycle(descriptor.scriptName),
          },
        ];
      });
    }),
  );
  return [...rootRows, ...repoRows.flat()];
}

export interface WorktreeScriptEntry {
  descriptor: ScriptDescriptor;
  request: ScriptRunRequest;
}

function toScriptEntries(
  scripts: ResolvedScriptMap,
  toEntry: (
    scriptName: string,
    definition: ScriptDefinition,
  ) => WorktreeScriptEntry,
): WorktreeScriptEntry[] {
  return Object.entries(scripts).flatMap(([scriptName, field]) =>
    field.definition?.command ? [toEntry(scriptName, field.definition)] : [],
  );
}

export async function listWorktreeScriptEntries(target: {
  projectId: string;
  worktreeId: string;
}): Promise<WorktreeScriptEntry[]> {
  const { projectId, worktreeId } = target;
  const item = await readScriptWorkspaceItem(projectId);
  if (!item) return [];
  if (item.type === 'single-repo') {
    const scripts = await resolveProjectScripts(
      item,
      getWorktreeDir(projectId, worktreeId),
    ).catch((): ResolvedScriptMap => ({}));
    return toScriptEntries(scripts, (scriptName, definition) => ({
      descriptor: createProjectScriptDescriptor(
        scriptName,
        definition.command,
        definition.devServerPattern,
        definition.shell,
        definition.interactive,
      ),
      request: { target: 'project', scriptName, projectId, worktreeId },
    }));
  }
  const workspaceRootPath = getWorkspaceWorktreeRootRepoDir(
    projectId,
    worktreeId,
  );
  const rootScripts = await resolveWorkspaceRootScripts(projectId, {
    workspaceRootPath,
  }).catch((): ResolvedScriptMap => ({}));
  const rootEntries = toScriptEntries(
    rootScripts,
    (scriptName, definition) => ({
      descriptor: createWorkspaceRootScriptDescriptor(
        scriptName,
        definition.command,
        definition.devServerPattern,
        definition.shell,
        definition.interactive,
      ),
      request: {
        target: 'workspace-root',
        scriptName,
        workspaceId: projectId,
        worktreeId,
      },
    }),
  );
  const repoEntries = await settleAll(
    item.repos.map(async (repo) => {
      const scripts = await resolveWorkspaceRepoScripts(projectId, repo.id, {
        workspaceRootPath,
        repoPath: getWorkspaceWorktreeRepoDir(projectId, worktreeId, repo.id),
      }).catch((): ResolvedScriptMap => ({}));
      return toScriptEntries(scripts, (scriptName, definition) => ({
        descriptor: createWorkspaceRepoScriptDescriptor(
          repo.id,
          repo.name,
          scriptName,
          definition.command,
          definition.devServerPattern,
          definition.shell,
          definition.interactive,
        ),
        request: {
          target: 'workspace-repo',
          scriptName,
          workspaceId: projectId,
          worktreeId,
          repoId: repo.id,
        },
      }));
    }),
  );
  return [...rootEntries, ...repoEntries.flat()];
}

export async function listScriptRuns(input?: {
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  workspaceId?: string;
  projectId?: string;
  worktreeId?: string;
}): Promise<RemoteControlScriptRun[]> {
  const workspaceLocalId =
    input?.workspaceLocalId ?? input?.workspaceId ?? input?.projectId;
  const worktreeLocalId = input?.worktreeLocalId ?? input?.worktreeId;
  if (!workspaceLocalId || !worktreeLocalId) return [];
  const scripts = await listScripts(input);
  const runs = await settleAll(
    scripts.map(async (script) => {
      const { run } = await readScriptRun({
        projectId: workspaceLocalId,
        worktreeId: worktreeLocalId,
        scriptKey: script.scriptId,
        tailLines: 80,
      }).catch(() => ({ run: null }));
      if (!run) return null;
      const { execution: meta, lines } = run;
      const { remoteControlRunStatus, completedAt } = resolveScriptRunLogStatus(
        {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          execution: meta,
        },
      );
      return {
        workspaceLocalId,
        worktreeLocalId,
        localId: meta.executionId,
        runId: meta.executionId,
        scriptId: script.scriptId,
        scriptKey: script.scriptKey,
        scriptName: script.scriptName,
        name: script.name,
        target: script.target,
        repoId: script.repoId,
        repoName: script.repoName,
        status: remoteControlRunStatus,
        startedAt: meta.startedAt,
        finishedAt: completedAt,
        outputTail: lines.join('\n'),
      } satisfies RemoteControlScriptRun;
    }),
  );
  return runs.flatMap((run) => (run ? [run] : []));
}

export function scriptToRemoteControlEntity(
  script: RemoteControlScriptSummary,
): RemoteControlEntityEnvelope {
  return {
    entityType: 'script_descriptor',
    localId: `${script.worktreeLocalId}:${script.scriptId}`,
    parentLocalId: worktreeScopedParentLocalId(
      script.workspaceLocalId,
      script.worktreeLocalId,
    ),
    payload: script,
  };
}

import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  getHookTriggerDisplayName,
  interpolateHookPrompt,
  type PipelineHookAction,
} from '@canopy/desktop-shared/hooks';
import { setBrandEnv } from '@canopy/execution-engine/brand/env';
import type { PersistedPrSnapshotFileV1 } from '@canopy/desktop-shared/types/github';
import { buildPrQueueHookVariables } from '@canopy/desktop-shared/lib/pr-merge-queue';
import type { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  type HookDescriptor,
  type HookRunResponse,
  type HookStopRequest,
} from '@canopy/desktop-shared/types';
import { buildWorktreeDataEnv } from './worktree-data-env';
import type { HookRunLogRef } from './hook-log-store';
import { runShellScript } from './script-runner';
import type { PipelineTriggerSource } from '@canopy/execution-engine/node/pipelines/executor';
import type {
  HookFirePreparation,
  HookFireResult,
  HookPausePolicy,
  InitiatedWorkClientPresence,
  InitiatedWorkRequest,
  InitiatedWorkRunControl,
  InitiatedWorkSkipCode,
  LiveHookRun,
} from '@canopy/core-runtime/node/initiated-work';
import { NO_BOT_MODE_ORIGINS } from '@canopy/protocol/bots/bot-mode-origins';
import {
  initiatedWorkNoClientPolicy,
  type HookRunCause,
  type InitiatedWorkGate,
  type InitiatedWorkRunResult,
} from '@canopy/protocol/canopy-core';
import {
  getHookFiring,
  getHookInitiatedWork,
  getHookQueue,
  hookIdentity,
  type HookIdentity,
} from './hook-initiated-work';
import { hookShutdown, hookShutdownSignal } from './hook-shutdown';
import { sendToWindow } from './window-send';

interface ActiveHookRun {
  projectId: string;
  worktreeId: string;
  hook: HookIdentity;
  running: boolean;
  waitForExit: Promise<HookRunResponse>;
}

export interface RunHookOptions {
  projectId: string;
  worktreeId: string;
  hook: HookDescriptor;
  cwd: string;
  invocation: 'automatic' | 'manual';
  startedByPerson?: true;
  pause: HookPausePolicy;
  cause?: HookRunCause;
  timeoutSeconds?: number | null;
  currentSnapshot?: PersistedPrSnapshotFileV1;
  currentSnapshotPath?: string;
  previousSnapshotPath?: string;
  env?: NodeJS.ProcessEnv;
  occurrenceKey?: string;
  acceptedOperationId?: string;
  clientPresence?: InitiatedWorkClientPresence;
  getWindow: () => BrowserWindow | null;
  onEnqueued?: () => void;
  onStarted?: (hook: HookDescriptor, ref: HookRunLogRef) => void;
  onOutput?: (
    hook: HookDescriptor,
    lines: string[],
    ref?: HookRunLogRef,
    activeActionIndex?: number,
  ) => void;
  onComplete?: (
    hook: HookDescriptor,
    result: HookRunResponse,
    ref: HookRunLogRef,
  ) => void;
}

const activeHookRuns = new Map<string, ActiveHookRun[]>();
const activeHookRunListeners = new Set<() => void>();
const externalActiveHookRunProviders = new Set<
  () => Array<{ projectId: string; worktreeId: string }>
>();

export function isHooksHeldForShutdown(): boolean {
  return hookShutdownSignal.aborted;
}

function notifyActiveHookRunsChanged(): void {
  activeHookRunListeners.forEach((listener): void => {
    try {
      listener();
    } catch {}
  });
}

export function registerExternalActiveHookRunProvider(
  provider: () => Array<{ projectId: string; worktreeId: string }>,
): () => void {
  externalActiveHookRunProviders.add(provider);
  return (): void => {
    externalActiveHookRunProviders.delete(provider);
  };
}

export function notifyExternalActiveHookRunsChanged(): void {
  notifyActiveHookRunsChanged();
}

export function subscribeActiveHookRunsChanged(
  listener: () => void,
): () => void {
  activeHookRunListeners.add(listener);
  return (): void => {
    activeHookRunListeners.delete(listener);
  };
}

export function listActiveHookRunTargets(): Array<{
  projectId: string;
  worktreeId: string;
}> {
  const local = Array.from(activeHookRuns.values()).flatMap((runs) =>
    runs
      .filter((run) => run.running)
      .map((run) => ({
        projectId: run.projectId,
        worktreeId: run.worktreeId,
      })),
  );
  const external = Array.from(externalActiveHookRunProviders).flatMap(
    (provider) => provider(),
  );
  return [...local, ...external];
}

function buildActiveKey(
  projectId: string,
  worktreeId: string,
  hookKey: string,
): string {
  return `${projectId}\0${worktreeId}\0${hookKey}`;
}

function buildCancelledHookRunResponse(message: string): HookRunResponse {
  return {
    success: false,
    stopped: true,
    exitCode: null,
    output: message,
    timedOut: false,
    durationMs: 0,
  };
}

function toHookRunResponse(result: HookRunResponse): HookRunResponse {
  return {
    ...result,
    stopped: result.stopped ?? (result.exitCode === null && !result.timedOut),
  };
}

async function launchPipelineAction(args: {
  projectId: string;
  worktreeId: string;
  hook: HookDescriptor;
  action: PipelineHookAction;
  actionIndex: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
  getWindow: () => BrowserWindow | null;
  control: InitiatedWorkRunControl;
}): Promise<{ response: HookRunResponse; line: string }> {
  const { launchHookPipeline } = await import('./hook-pipeline');
  const startedAt = Date.now();
  const triggerSource: PipelineTriggerSource = {
    kind: 'hook',
    hook_key: args.hook.hookKey,
    hook_label: args.hook.label,
    trigger_name: args.hook.triggerName,
    target: args.hook.target,
    action_index: args.actionIndex,
    triggered_at: new Date().toISOString(),
  };
  if (args.hook.repoId !== undefined) {
    triggerSource.repo_id = args.hook.repoId;
  }
  if (args.hook.repoName !== undefined) {
    triggerSource.repo_name = args.hook.repoName;
  }

  const launched = await launchHookPipeline({
    identity: {
      operationId: args.control.operationId,
      actionIndex: args.actionIndex,
    },
    signal: args.control.signal,
    action: args.action,
    cwd: args.cwd,
    projectId: args.projectId,
    worktreeId: args.worktreeId,
    env: args.env,
    triggerSource,
    getWindow: args.getWindow,
  });
  if (launched.status === 'started')
    args.control.recordArtifact({
      kind: 'pipelineExecution',
      id: launched.executionId,
      actionIndex: args.actionIndex,
    });
  const line =
    launched.status === 'started'
      ? `Started workflow "${launched.pipelineName}".`
      : launched.status === 'ended'
        ? `Workflow "${launched.pipelineName}" was already handled by an earlier attempt.`
        : `Queued workflow "${launched.pipelineName}" — waiting for active workflow runs to finish.`;
  return {
    line,
    response: {
      success: true,
      stopped: false,
      exitCode: 0,
      output: '',
      timedOut: false,
      durationMs: Date.now() - startedAt,
    },
  };
}

export interface DaemonHookTerminal {
  readonly signal: AbortSignal;
  readonly onLines: (lines: readonly string[]) => void;
}

export async function launchDaemonHookAction(
  options: RunHookOptions,
  control: InitiatedWorkRunControl,
  index: number,
  terminal?: DaemonHookTerminal,
  definitionSource?: HookDescriptor['definitionSource'],
): Promise<{ response: HookRunResponse; lines: string[] }> {
  const action = options.hook.actions[index];
  const env = buildHookEnv(
    options.projectId,
    options.worktreeId,
    options.hook,
    options.currentSnapshot,
    options.currentSnapshotPath,
    options.previousSnapshotPath,
    options.env,
  );
  if (terminal) {
    if (action?.type !== 'command' || action.interactive !== true)
      throw new Error('This hook action is not an interactive terminal.');
    terminal.signal.throwIfAborted();
    const response = toHookRunResponse(
      await runShellScript({
        script: action.command,
        cwd: options.cwd,
        shell: action.shell,
        timeoutSeconds: null,
        signal: terminal.signal,
        env,
        interactive: true,
        terminalTitle: options.hook.label,
        focusOnSpawn: options.invocation === 'manual',
        onChunk: terminal.onLines,
        tracking: {
          projectId: options.projectId,
          worktreeId: options.worktreeId,
          scriptKey: options.hook.hookKey,
          kind: 'hook',
        },
      }),
    );
    return { response, lines: [] };
  }
  if (action?.type === 'pipeline') {
    const { response, line } = await launchPipelineAction({
      ...options,
      action,
      actionIndex: index,
      env,
      control,
    });
    return { response, lines: [line] };
  }
  if (action?.type !== 'chat')
    throw new Error('This hook action is not a chat or workflow.');
  if (action['if-command'])
    control.recordGate('commandGate', 'passed', { actionIndex: index });
  const { launchHookChat } = await import('./hook-chat');
  const startedAt = Date.now();
  const references = Boolean(action.promptReferences?.length);
  const { repoId } = options.hook;
  const launched = await launchHookChat({
    identity: { operationId: control.operationId, actionIndex: index },
    projectId: options.projectId,
    worktreeId: options.worktreeId,
    action,
    actions: options.hook.actions,
    definitionSource,
    prompt: references
      ? action.prompt
      : interpolateHookPrompt(action.prompt, env),
    ...(references
      ? {
          interpolateText: (text: string): string =>
            interpolateHookPrompt(text, env),
        }
      : {}),
    triggerName: options.hook.triggerName,
    ...(options.startedByPerson && { botModeOrigins: NO_BOT_MODE_ORIGINS }),
    hookSource: {
      hookKey: options.hook.hookKey,
      triggerName: options.hook.triggerName,
      target: options.hook.target,
      ...(repoId !== undefined && { repoId }),
      pause: options.pause,
    },
    getWindow: options.getWindow,
    ...(options.hook.target === 'workspace-repo' && repoId
      ? { selectedRepoId: repoId }
      : {}),
  });
  if (launched.status !== 'removed')
    control.recordArtifact({
      kind: 'chat',
      id: launched.chatId,
      actionIndex: index,
    });
  return {
    response: {
      success: true,
      stopped: false,
      exitCode: 0,
      output: '',
      timedOut: false,
      durationMs: Date.now() - startedAt,
    },
    lines: [],
  };
}

function buildHookEnv(
  projectId: string,
  worktreeId: string,
  hook: HookDescriptor,
  snapshot: PersistedPrSnapshotFileV1 | undefined,
  currentSnapshotPath: string | undefined,
  previousSnapshotPath: string | undefined,
  env?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const snapshotEnv: NodeJS.ProcessEnv = { ...env };
  if (hook.target === 'workspace-repo' && hook.repoId) {
    setBrandEnv(snapshotEnv, 'WORKSPACE_CHILD_REPO_ID', hook.repoId);
  }
  if (snapshot && currentSnapshotPath) {
    if (previousSnapshotPath) {
      setBrandEnv(snapshotEnv, 'PR_PREV_FILE', previousSnapshotPath);
    }
    setBrandEnv(snapshotEnv, 'PR_CURRENT_FILE', currentSnapshotPath);
    setBrandEnv(snapshotEnv, 'PR_BRANCH', snapshot.branch.headRefName);
    setBrandEnv(snapshotEnv, 'PR_BASE_BRANCH', snapshot.branch.baseRefName);
    setBrandEnv(snapshotEnv, 'PR_REPO_NAME', snapshot.repository.name);
    setBrandEnv(snapshotEnv, 'PR_REPO_OWNER', snapshot.repository.owner);
    setBrandEnv(snapshotEnv, 'PR_NUMBER', String(snapshot.pr.number));
    setBrandEnv(snapshotEnv, 'PR_ID', String(snapshot.pr.number));
    setBrandEnv(snapshotEnv, 'PR_URL', snapshot.pr.htmlUrl);
    for (const [name, value] of Object.entries(
      buildPrQueueHookVariables(snapshot, hook.triggerName),
    )) {
      setBrandEnv(snapshotEnv, name, value);
    }
  }

  return buildWorktreeDataEnv(projectId, worktreeId, snapshotEnv, {
    runtime: 'canopy',
  });
}

function toRunResult(response: HookRunResponse): InitiatedWorkRunResult {
  return {
    status: response.timedOut
      ? 'timedOut'
      : response.success
        ? 'succeeded'
        : response.stopped
          ? 'stopped'
          : 'failed',
    exitCode: response.exitCode,
    durationMs: Math.max(0, Math.round(response.durationMs)),
  };
}

const sharedHookTargetQueues = new Map<string, Promise<void>>();

export function serializeHookTargetExecution<T>(
  scope: {
    projectId: string;
    worktreeId: string;
    target: 'project' | 'workspace-root' | 'workspace-repo';
    repoId?: string;
  },
  run: () => Promise<T>,
): Promise<T> {
  const key = `${scope.projectId}\0${scope.worktreeId}\0${scope.target}\0${scope.target === 'workspace-repo' ? (scope.repoId ?? '') : ''}`;
  const previous = sharedHookTargetQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const nextTail = previous.then(() => gate);
  sharedHookTargetQueues.set(key, nextTail);
  return previous.then(async () => {
    try {
      return await run();
    } finally {
      release();
      if (sharedHookTargetQueues.get(key) === nextTail) {
        sharedHookTargetQueues.delete(key);
      }
    }
  });
}

export interface DaemonHookTeardownHandlers {
  readonly stopForRepoTarget: (args: {
    projectId: string;
    worktreeId: string;
    repoId: string;
  }) => Promise<void>;
  readonly stopForWorktree: (args: {
    projectId: string;
    worktreeId: string;
  }) => Promise<void>;
  readonly stopAll: () => Promise<void>;
}

const daemonHookTeardowns = new Set<DaemonHookTeardownHandlers>();

export type DaemonHookExecutor = (
  options: RunHookOptions,
  control: InitiatedWorkRunControl,
) => Promise<HookRunResponse>;

let daemonHookExecutor: DaemonHookExecutor | null = null;

export function registerDaemonHookExecutor(
  executor: DaemonHookExecutor,
): () => void {
  daemonHookExecutor = executor;
  return (): void => {
    if (daemonHookExecutor === executor) daemonHookExecutor = null;
  };
}

export function registerDaemonHookTeardown(
  handlers: DaemonHookTeardownHandlers,
): () => void {
  daemonHookTeardowns.add(handlers);
  return (): void => {
    daemonHookTeardowns.delete(handlers);
  };
}

async function executeHookActions(
  options: RunHookOptions,
  control: InitiatedWorkRunControl,
  activeRun: ActiveHookRun,
): Promise<HookRunResponse> {
  return serializeHookTargetExecution(
    {
      projectId: options.projectId,
      worktreeId: options.worktreeId,
      target: options.hook.target,
      ...(options.hook.repoId !== undefined
        ? { repoId: options.hook.repoId }
        : {}),
    },
    () => executeHookActionsSerialized(options, control, activeRun),
  );
}

async function executeHookActionsSerialized(
  options: RunHookOptions,
  control: InitiatedWorkRunControl,
  registeredRun: ActiveHookRun,
): Promise<HookRunResponse> {
  registeredRun.running = true;
  notifyActiveHookRunsChanged();
  if (!daemonHookExecutor) {
    throw new CanopyOperationError({
      kind: 'unavailable',
      message:
        "The app's background service is unavailable. Try again in a moment.",
      retry: { kind: 'same_request' },
    });
  }
  return daemonHookExecutor(options, control);
}

async function recordedHookRunResponse(
  operationId: string,
): Promise<HookRunResponse> {
  const operation = await getHookInitiatedWork().waitForRun(operationId);
  const result = operation.result;
  return {
    success: operation.status === 'completed' && result?.status === 'succeeded',
    stopped: operation.status === 'cancelled' || result?.status === 'stopped',
    exitCode: result?.exitCode ?? null,
    output: '',
    timedOut: result?.status === 'timedOut',
    durationMs: result?.durationMs ?? 0,
  };
}

function toHookRunResponseFromFiring(
  firing: HookFireResult<HookRunResponse>,
): Promise<HookRunResponse> {
  switch (firing.disposition) {
    case 'unconfigured':
      return Promise.resolve(firing.value);
    case 'ran':
      return Promise.resolve(firing.value);
    case 'cancelled':
      return Promise.resolve(
        buildCancelledHookRunResponse('Hook run cancelled before start.'),
      );
    case 'refused':
      return Promise.reject(
        firing.cause instanceof Error
          ? firing.cause
          : new Error(firing.failure.message),
      );
    case 'skipped':
      return Promise.resolve({
        success: false,
        stopped: true,
        exitCode: null,
        output: firing.message,
        timedOut: false,
        durationMs: 0,
      });
    case 'duplicate':
      return recordedHookRunResponse(firing.operation.operationId);
    case 'held':
      return Promise.resolve(
        buildCancelledHookRunResponse(
          'Hook run kept queued until the app starts again.',
        ),
      );
  }
}

export function announceHookSkippedPaused(args: {
  projectId: string;
  worktreeId: string;
  hook: HookDescriptor;
  window: BrowserWindow | null;
  skipCode: InitiatedWorkSkipCode | undefined;
}): void {
  if (args.skipCode !== undefined) return;
  sendToWindow(args.window, IPC_CHANNELS.hookSkippedPaused, {
    projectId: args.projectId,
    worktreeId: args.worktreeId,
    hook: args.hook,
    triggerDisplayName: getHookTriggerDisplayName(args.hook.triggerName),
  });
}

function hookNeedsClient(hook: HookDescriptor): boolean {
  return hook.actions.some(
    (action) => initiatedWorkNoClientPolicy('hook', action.type) === 'defer',
  );
}

function hookRunBody(
  options: RunHookOptions,
  registeredRun: ActiveHookRun | null,
): Pick<
  InitiatedWorkRequest<HookRunResponse>,
  'client' | 'onQueued' | 'execute'
> {
  return {
    ...(options.clientPresence && hookNeedsClient(options.hook)
      ? { client: options.clientPresence }
      : {}),
    onQueued: () => {
      options.onEnqueued?.();
    },
    execute: async (control) => {
      if (!registeredRun) throw new Error('This hook run is not registered.');
      const value = await executeHookActions(options, control, registeredRun);
      return { value, result: toRunResult(value) };
    },
  };
}

function hookPreparation(
  options: RunHookOptions,
  registeredRun: ActiveHookRun | null,
): HookFirePreparation<HookRunResponse> {
  return {
    kind: 'ready',
    actions: options.hook.actions,
    ...(options.currentSnapshot
      ? {
          pullRequest: {
            repository: options.currentSnapshot.repository.fullName,
            number: options.currentSnapshot.pr.number,
          },
        }
      : {}),
    ...hookRunBody(options, registeredRun),
  };
}

function registerHookRun(
  base: { projectId: string; worktreeId: string; hook: HookIdentity },
  execution: () => Promise<HookRunResponse>,
): { run: ActiveHookRun; unregister: () => void } {
  const activeKey = buildActiveKey(
    base.projectId,
    base.worktreeId,
    base.hook.hookKey,
  );
  const run: ActiveHookRun = {
    projectId: base.projectId,
    worktreeId: base.worktreeId,
    hook: hookIdentity(base.hook),
    running: false,
    get waitForExit(): Promise<HookRunResponse> {
      return execution();
    },
  };
  const registeredRuns = activeHookRuns.get(activeKey) ?? [];
  registeredRuns.push(run);
  activeHookRuns.set(activeKey, registeredRuns);
  return {
    run,
    unregister: (): void => {
      const runs = activeHookRuns.get(activeKey);
      if (runs) {
        const index = runs.indexOf(run);
        if (index >= 0) runs.splice(index, 1);
      }
      if (runs?.length === 0) activeHookRuns.delete(activeKey);
      if (run.running) notifyActiveHookRunsChanged();
    },
  };
}

interface HookFiringRequest {
  projectId: string;
  worktreeId: string;
  hook: HookIdentity;
  invocation: 'automatic' | 'manual';
  pause: HookPausePolicy;
  cause?: HookRunCause;
  occurrenceKey?: string;
  acceptedOperationId?: string;
  getWindow: () => BrowserWindow | null;
  describedHook?: HookDescriptor;
}

type HookRunPreparation =
  | { kind: 'unconfigured'; response: HookRunResponse }
  | { kind: 'refused'; gate: InitiatedWorkGate; error: Error }
  | { kind: 'ready'; options: RunHookOptions };

function fireHook(
  request: HookFiringRequest,
  prepare: () => Promise<HookRunPreparation>,
): Promise<HookRunResponse> {
  let execution: Promise<HookRunResponse> = Promise.resolve(
    buildCancelledHookRunResponse('Hook run cancelled before start.'),
  );
  const registered = registerHookRun(request, () => execution);
  let firing: Promise<HookFireResult<HookRunResponse>>;
  try {
    firing = getHookFiring().fire<HookRunResponse>({
      workspaceId: request.projectId,
      worktreeId: request.worktreeId,
      hook: hookIdentity(request.hook),
      invocation: request.invocation,
      pause: request.pause,
      ...(request.cause ? { cause: request.cause } : {}),
      ...(request.occurrenceKey !== undefined
        ? { occurrenceKey: request.occurrenceKey }
        : {}),
      ...(request.acceptedOperationId !== undefined
        ? { acceptedOperationId: request.acceptedOperationId }
        : {}),
      prepare: async () => {
        const prepared = await prepare();
        if (prepared.kind === 'unconfigured')
          return { kind: 'unconfigured', value: prepared.response };
        if (prepared.kind === 'refused')
          return {
            kind: 'refused',
            gate: prepared.gate,
            failure: {
              kind: 'failed_precondition',
              message: prepared.error.message,
              retry: { kind: 'never' },
            },
            cause: prepared.error,
          };
        return hookPreparation(prepared.options, registered.run);
      },
    });
  } catch (error) {
    registered.unregister();
    return Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
  execution = firing
    .then((result) => {
      if (
        result.disposition === 'skipped' &&
        result.gate === 'pause' &&
        request.describedHook
      )
        announceHookSkippedPaused({
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          hook: request.describedHook,
          window: request.getWindow(),
          skipCode: result.code,
        });
      return toHookRunResponseFromFiring(result);
    })
    .finally(registered.unregister);
  return execution;
}

export function runHook(options: RunHookOptions): Promise<HookRunResponse> {
  return fireHook({ ...options, describedHook: options.hook }, () =>
    Promise.resolve({ kind: 'ready', options }),
  );
}

export function resumedHookRunBody(
  options: RunHookOptions,
): Pick<
  InitiatedWorkRequest<HookRunResponse>,
  'client' | 'onQueued' | 'execute'
> {
  return {
    ...hookRunBody(options, null),
    execute: async (control) => {
      let execution: Promise<HookRunResponse> = Promise.resolve(
        buildCancelledHookRunResponse('Hook run cancelled.'),
      );
      const registered = registerHookRun(options, () => execution);
      try {
        execution = executeHookActions(options, control, registered.run);
        const value = await execution;
        return { value, result: toRunResult(value) };
      } finally {
        registered.unregister();
      }
    },
  };
}

const HOOK_STOP_PRINCIPAL = 'desktop-core';

async function cancelHookRuns(
  select: (run: LiveHookRun) => boolean,
  runs: readonly ActiveHookRun[],
  reason: string,
): Promise<void> {
  await getHookFiring().cancelWhere(select, {
    reason,
    requestedBy: HOOK_STOP_PRINCIPAL,
  });
  await Promise.all(runs.map((run) => run.waitForExit.catch(() => {})));
}

function registeredRunsWhere(
  select: (run: ActiveHookRun) => boolean,
): ActiveHookRun[] {
  return Array.from(activeHookRuns.values()).flatMap((runs) =>
    runs.filter(select),
  );
}

export async function stopRunningHook(
  request: HookStopRequest,
): Promise<HookRunResponse | null> {
  const activeKey = buildActiveKey(
    request.projectId,
    request.worktreeId,
    request.hookKey,
  );
  const runs = Array.from(activeHookRuns.get(activeKey) ?? []);
  await cancelHookRuns(
    (run) =>
      run.scope.workspaceId === request.projectId &&
      run.scope.worktreeId === request.worktreeId &&
      run.hookKey === request.hookKey,
    runs,
    'Stopped from the hooks panel.',
  );
  if (runs.length === 0) return null;
  const results = await Promise.all(runs.map((run) => run.waitForExit));
  return results[results.length - 1] ?? null;
}

export async function stopHooksForRepoTarget(args: {
  projectId: string;
  worktreeId: string;
  repoId: string;
}): Promise<void> {
  const runs = registeredRunsWhere(
    (run) =>
      run.projectId === args.projectId &&
      run.worktreeId === args.worktreeId &&
      run.hook.repoId === args.repoId,
  );
  await Promise.all([
    cancelHookRuns(
      (run) =>
        run.scope.workspaceId === args.projectId &&
        run.scope.worktreeId === args.worktreeId &&
        run.scope.repoId === args.repoId,
      runs,
      'The repository was removed from this worktree.',
    ),
    ...Array.from(daemonHookTeardowns, (handler) =>
      handler.stopForRepoTarget(args),
    ),
  ]);
}

export async function stopHooksForWorktree(args: {
  projectId: string;
  worktreeId: string;
}): Promise<void> {
  const runs = registeredRunsWhere(
    (run) =>
      run.projectId === args.projectId && run.worktreeId === args.worktreeId,
  );
  await Promise.all([
    cancelHookRuns(
      (run) =>
        run.scope.workspaceId === args.projectId &&
        run.scope.worktreeId === args.worktreeId,
      runs,
      'The worktree is closing.',
    ),
    ...Array.from(daemonHookTeardowns, (handler) =>
      handler.stopForWorktree(args),
    ),
  ]);
}

export function holdHooksForShutdown(): void {
  hookShutdown.abort();
  try {
    getHookInitiatedWork().stopStarting();
    getHookQueue().stopRecovery?.();
  } catch {}
  const runs = registeredRunsWhere((run) => run.running);
  if (runs.length > 0) {
    void cancelHookRuns(
      (run) => run.started,
      runs,
      'The app is shutting down.',
    ).catch(() => {});
  }
  for (const handler of daemonHookTeardowns) {
    void handler.stopAll().catch(() => {});
  }
}

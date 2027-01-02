import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  WorkerScriptContext,
  WorkerScriptDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  createScriptKey,
  DEFAULT_SCRIPT_TIMEOUT_SECONDS,
  resolveEffectiveScriptTimeoutSeconds,
  type CommandShellDefinition,
  type ScriptDefinition,
} from '@canopy/protocol/scripts';
import {
  createProjectScriptDescriptor,
  createWorkspaceRepoScriptDescriptor,
  createWorkspaceRootScriptDescriptor,
} from '../script/descriptors';
import type { ResolvedScriptMap } from '../script/definitions';
import type { ScriptProcessResult, ScriptRunLogRef } from '../script/execution';

export type WorktreeSetupLifecycle = 'before-setup' | 'setup' | 'after-setup';

export interface WorktreeSetupScriptRef {
  scriptKey: string;
  runId: string;
  target: 'project' | 'workspace-root' | 'workspace-repo';
  lifecycle: WorktreeSetupLifecycle;
  repoId?: string;
  logRef: ScriptRunLogRef | null;
}

export interface WorktreeSetupScriptResult extends WorktreeSetupScriptRef {
  status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled';
  exitCode: number | null;
  timedOut: boolean;
}

export interface WorktreeSetupObserver {
  onResolved?(configured: boolean): void;
  onScriptStarted?(script: WorktreeSetupScriptRef): void | Promise<void>;
  onScriptCompleted?(script: WorktreeSetupScriptResult): void | Promise<void>;
}

export interface WorktreeSetupRunResult {
  status: 'completed' | 'failed' | 'skipped';
  scripts: WorktreeSetupScriptResult[];
  detail?: string;
}

export interface ProjectWorktreeSetupResult {
  status: 'completed' | 'failed' | 'skipped';
  detail?: string;
  script?: WorktreeSetupScriptResult;
}

export type WorktreeSetupObserverEvent =
  | 'resolved'
  | 'script-started'
  | 'script-completed';

export interface WorktreeSetupScriptRun {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly runId: string;
  readonly script: WorkerScriptDescriptor;
  readonly invocation: 'automatic-setup' | 'workspace-lifecycle';
  readonly context: WorkerScriptContext;
  readonly command: string;
  readonly shell?: CommandShellDefinition;
  readonly timeoutSeconds: number | null;
  readonly interactive: boolean;
  readonly backgroundPriority: boolean;
}

export interface WorktreeSetupHost {
  assertStartAllowed(): void;
  defaultTimeoutSeconds(): Promise<number>;
  run(run: WorktreeSetupScriptRun): Promise<ScriptProcessResult>;
  notify(
    event: WorktreeSetupObserverEvent,
    invoke: () => void | Promise<void>,
  ): void;
  scriptStarted?(run: WorktreeSetupScriptRun): void;
  scriptCompleted?(
    run: WorktreeSetupScriptRun,
    result: ScriptProcessResult,
  ): void;
}

export interface ProjectWorktreeSetupHost extends WorktreeSetupHost {
  resolveScripts(): Promise<ResolvedScriptMap>;
}

export interface WorktreeSetupRepo {
  readonly id: string;
  readonly name: string;
}

export interface WorkspaceWorktreeSetupHost extends WorktreeSetupHost {
  resolveRootScripts(): Promise<ResolvedScriptMap>;
  resolveRepoScripts(
    repoId: string,
    repoPath: string,
  ): Promise<ResolvedScriptMap>;
  repoCheckoutPath(repoId: string): Promise<string>;
  beforeSetupFailed?(): Promise<void>;
}

interface WorktreeTarget {
  readonly projectId: string;
  readonly worktreeId: string;
}

export function getWorktreeSetupScriptStatus(
  response: Pick<ScriptProcessResult, 'success' | 'exitCode' | 'timedOut'>,
): WorktreeSetupScriptResult['status'] {
  if (response.success) return 'succeeded';
  if (response.timedOut) return 'timed_out';
  return response.exitCode === null ? 'cancelled' : 'failed';
}

export function buildWorktreeSetupScriptResult(
  ref: WorktreeSetupScriptRef,
  response: Pick<ScriptProcessResult, 'success' | 'exitCode' | 'timedOut'>,
): WorktreeSetupScriptResult {
  return {
    ...ref,
    status: getWorktreeSetupScriptStatus(response),
    exitCode: response.exitCode,
    timedOut: response.timedOut,
  };
}

export function getWorktreeSetupRunStatus(
  scripts: readonly WorktreeSetupScriptResult[],
): WorktreeSetupRunResult['status'] {
  if (scripts.length === 0) return 'skipped';
  return scripts.every((script) => script.status === 'succeeded')
    ? 'completed'
    : 'failed';
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const failureOf = (error: unknown): ScriptProcessResult => ({
  success: false,
  exitCode: 1,
  output: errorText(error),
  timedOut: false,
  durationMs: 0,
});

function scriptRunOf(
  target: WorktreeTarget,
  script: WorkerScriptDescriptor,
  definition: ScriptDefinition,
  context: WorkerScriptContext,
  invocation: WorktreeSetupScriptRun['invocation'],
  timeoutSeconds: number | null,
): WorktreeSetupScriptRun {
  const interactive = definition.interactive === true;
  return {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    runId: randomUUID(),
    script,
    invocation,
    context,
    command: definition.command,
    ...(definition.shell ? { shell: definition.shell } : {}),
    timeoutSeconds: interactive ? null : timeoutSeconds,
    interactive,
    backgroundPriority: invocation === 'automatic-setup',
  };
}

function scriptRefOf(
  run: WorktreeSetupScriptRun,
  lifecycle: WorktreeSetupLifecycle,
): WorktreeSetupScriptRef {
  const { projectId, worktreeId, script, runId } = run;
  return {
    scriptKey: script.scriptKey,
    runId,
    target: script.target,
    lifecycle,
    ...(script.repoId !== undefined ? { repoId: script.repoId } : {}),
    logRef: { projectId, worktreeId, script, runId },
  };
}

export async function runProjectWorktreeSetup(
  host: ProjectWorktreeSetupHost,
  target: WorktreeTarget,
  observer?: WorktreeSetupObserver,
): Promise<ProjectWorktreeSetupResult> {
  let run: WorktreeSetupScriptRun | null = null;
  let started: WorktreeSetupScriptRef | null = null;
  let completed: WorktreeSetupScriptResult | null = null;
  try {
    const definition = (await host.resolveScripts())['setup']?.definition;
    host.notify('resolved', () =>
      observer?.onResolved?.(definition !== undefined),
    );
    if (!definition) return { status: 'skipped' };
    const script = createProjectScriptDescriptor(
      'setup',
      definition.command,
      definition.devServerPattern,
      definition.shell,
      definition.interactive,
    );
    run = scriptRunOf(
      target,
      script,
      definition,
      { kind: 'project' },
      'automatic-setup',
      null,
    );
    host.assertStartAllowed();
    const ref = scriptRefOf(run, 'setup');
    started = ref;
    host.notify('script-started', () => observer?.onScriptStarted?.(ref));
    const defaultTimeoutSeconds = await host
      .defaultTimeoutSeconds()
      .catch(() => DEFAULT_SCRIPT_TIMEOUT_SECONDS);
    if (!run.interactive)
      run = {
        ...run,
        timeoutSeconds: resolveEffectiveScriptTimeoutSeconds({
          scriptName: 'setup',
          configuredTimeoutSeconds: definition.timeoutSeconds,
          defaultTimeoutSeconds,
        }),
      };
    host.scriptStarted?.(run);
    const response = await host.run(run);
    const result = buildWorktreeSetupScriptResult(ref, response);
    started = null;
    completed = result;
    host.notify('script-completed', () =>
      observer?.onScriptCompleted?.(result),
    );
    host.scriptCompleted?.(run, response);
    if (response.success) return { status: 'completed', script: result };
    return {
      status: 'failed',
      detail: response.timedOut
        ? 'setup script timed out'
        : `setup script exited with code ${response.exitCode ?? 'null'}`,
      script: result,
    };
  } catch (error) {
    const failure = failureOf(error);
    if (completed)
      return { status: 'failed', detail: failure.output, script: completed };
    const result = started
      ? buildWorktreeSetupScriptResult(started, failure)
      : undefined;
    if (result)
      host.notify('script-completed', () =>
        observer?.onScriptCompleted?.(result),
      );
    if (run) host.scriptCompleted?.(run, failure);
    return {
      status: 'failed',
      detail: failure.output,
      ...(result ? { script: result } : {}),
    };
  }
}

interface SetupTracker {
  readonly observer?: WorktreeSetupObserver;
  resolved: boolean;
  readonly completed: Map<string, WorktreeSetupScriptResult>;
}

const trackerFor = (observer?: WorktreeSetupObserver): SetupTracker => ({
  ...(observer ? { observer } : {}),
  resolved: false,
  completed: new Map(),
});

function markResolved(
  host: WorktreeSetupHost,
  tracker: SetupTracker,
  configured: boolean,
): void {
  if (tracker.resolved) return;
  tracker.resolved = true;
  host.notify('resolved', () => tracker.observer?.onResolved?.(configured));
}

function reportCompleted(
  host: WorktreeSetupHost,
  tracker: SetupTracker,
  result: WorktreeSetupScriptResult,
): void {
  if (tracker.completed.has(result.runId)) return;
  tracker.completed.set(result.runId, result);
  host.notify('script-completed', () =>
    tracker.observer?.onScriptCompleted?.(result),
  );
}

async function runWorkspaceScript(
  host: WorktreeSetupHost,
  tracker: SetupTracker,
  run: WorktreeSetupScriptRun,
  lifecycle: WorktreeSetupLifecycle,
  onStarted?: (ref: WorktreeSetupScriptRef) => void,
): Promise<WorktreeSetupScriptResult> {
  host.assertStartAllowed();
  const ref = scriptRefOf(run, lifecycle);
  onStarted?.(ref);
  markResolved(host, tracker, true);
  host.notify('script-started', () => tracker.observer?.onScriptStarted?.(ref));
  host.scriptStarted?.(run);
  try {
    const response = await host.run(run);
    const result = buildWorktreeSetupScriptResult(ref, response);
    reportCompleted(host, tracker, result);
    host.scriptCompleted?.(run, response);
    return result;
  } catch (error) {
    const reported = tracker.completed.get(run.runId);
    if (reported) return reported;
    const failure = failureOf(error);
    const result = buildWorktreeSetupScriptResult(ref, failure);
    reportCompleted(host, tracker, result);
    host.scriptCompleted?.(run, failure);
    return result;
  }
}

async function runRootScript(
  host: WorkspaceWorktreeSetupHost,
  tracker: SetupTracker,
  target: WorktreeTarget,
  scriptName: 'before-setup' | 'after-setup',
  defaultTimeoutSeconds: number,
): Promise<WorktreeSetupScriptResult | null> {
  const definition = (await host.resolveRootScripts())[scriptName]?.definition;
  if (!definition) return null;
  const run = scriptRunOf(
    target,
    createWorkspaceRootScriptDescriptor(
      scriptName,
      definition.command,
      definition.devServerPattern,
      definition.shell,
      definition.interactive,
    ),
    definition,
    { kind: 'workspace-root' },
    'workspace-lifecycle',
    resolveEffectiveScriptTimeoutSeconds({
      scriptName,
      configuredTimeoutSeconds: definition.timeoutSeconds,
      defaultTimeoutSeconds,
    }),
  );
  return runWorkspaceScript(host, tracker, run, scriptName);
}

async function runRepoScript(
  host: WorkspaceWorktreeSetupHost,
  tracker: SetupTracker,
  target: WorktreeTarget,
  repo: WorktreeSetupRepo,
  repoPath: string,
  defaultTimeoutSeconds: number,
  onStarted?: (ref: WorktreeSetupScriptRef) => void,
): Promise<WorktreeSetupScriptResult | null> {
  const definition = (await host.resolveRepoScripts(repo.id, repoPath))['setup']
    ?.definition;
  if (!definition) return null;
  const run = scriptRunOf(
    target,
    createWorkspaceRepoScriptDescriptor(
      repo.id,
      repo.name,
      'setup',
      definition.command,
      definition.devServerPattern,
      definition.shell,
      definition.interactive,
    ),
    definition,
    { kind: 'workspace-repo', repoId: repo.id },
    'automatic-setup',
    resolveEffectiveScriptTimeoutSeconds({
      scriptName: 'setup',
      configuredTimeoutSeconds: definition.timeoutSeconds,
      defaultTimeoutSeconds,
    }),
  );
  return runWorkspaceScript(host, tracker, run, 'setup', onStarted);
}

export async function runWorkspaceRepoSetup(
  host: WorkspaceWorktreeSetupHost,
  target: WorktreeTarget,
  repo: WorktreeSetupRepo,
): Promise<void> {
  const defaultTimeoutSeconds = await host.defaultTimeoutSeconds();
  await runRepoScript(
    host,
    trackerFor(),
    target,
    repo,
    await host.repoCheckoutPath(repo.id),
    defaultTimeoutSeconds,
  );
}

export async function runWorkspaceWorktreeSetup(
  host: WorkspaceWorktreeSetupHost,
  target: WorktreeTarget,
  repos: readonly WorktreeSetupRepo[],
  observer?: WorktreeSetupObserver,
): Promise<WorktreeSetupRunResult> {
  const tracker = trackerFor(observer);
  const scripts: WorktreeSetupScriptResult[] = [];
  const finish = (): WorktreeSetupRunResult => {
    markResolved(host, tracker, scripts.length > 0);
    return { status: getWorktreeSetupRunStatus(scripts), scripts };
  };
  try {
    const defaultTimeoutSeconds = await host.defaultTimeoutSeconds();
    const before = await runRootScript(
      host,
      tracker,
      target,
      'before-setup',
      defaultTimeoutSeconds,
    );
    if (before) {
      scripts.push(before);
      if (before.status !== 'succeeded') {
        await host.beforeSetupFailed?.();
        return finish();
      }
    }

    const reposByCheckout = new Map<string, WorktreeSetupRepo[]>();
    for (const repo of repos) {
      const repoPath = await host.repoCheckoutPath(repo.id);
      const members = reposByCheckout.get(repoPath);
      if (members) members.push(repo);
      else reposByCheckout.set(repoPath, [repo]);
    }
    const started = new Map<string, WorktreeSetupScriptRef>();
    const outcomes = new Map<
      WorktreeSetupRepo,
      PromiseSettledResult<WorktreeSetupScriptResult | null>
    >();
    await Promise.all(
      Array.from(reposByCheckout, async ([repoPath, members]) => {
        for (const repo of members) {
          const [outcome] = await Promise.allSettled([
            (async (): Promise<WorktreeSetupScriptResult | null> => {
              host.assertStartAllowed();
              await mkdir(dirname(repoPath), { recursive: true });
              return runRepoScript(
                host,
                tracker,
                target,
                repo,
                repoPath,
                defaultTimeoutSeconds,
                (ref) => {
                  started.set(repo.id, ref);
                },
              );
            })(),
          ]);
          outcomes.set(repo, outcome);
        }
      }),
    );
    for (const repo of repos) {
      const outcome = outcomes.get(repo);
      if (!outcome) continue;
      if (outcome.status === 'rejected')
        scripts.push(
          rejectedRepoResult(host, tracker, repo.id, started.get(repo.id)),
        );
      else if (outcome.value) scripts.push(outcome.value);
    }

    const after = await runRootScript(
      host,
      tracker,
      target,
      'after-setup',
      defaultTimeoutSeconds,
    );
    if (after) scripts.push(after);
    return finish();
  } catch (error) {
    return { status: 'failed', scripts, detail: errorText(error) };
  }
}

function rejectedRepoResult(
  host: WorktreeSetupHost,
  tracker: SetupTracker,
  repoId: string,
  startedRef: WorktreeSetupScriptRef | undefined,
): WorktreeSetupScriptResult {
  const ref: WorktreeSetupScriptRef = startedRef ?? {
    scriptKey: createScriptKey('workspace-repo', 'setup', repoId),
    runId: randomUUID(),
    target: 'workspace-repo',
    lifecycle: 'setup',
    repoId,
    logRef: null,
  };
  const reported = startedRef
    ? tracker.completed.get(startedRef.runId)
    : undefined;
  if (reported) return reported;
  const result = buildWorktreeSetupScriptResult(ref, {
    success: false,
    exitCode: 1,
    timedOut: false,
  });
  if (startedRef) reportCompleted(host, tracker, result);
  return result;
}

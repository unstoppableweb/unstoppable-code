import type { BrowserWindow } from 'electron';
import { createHash } from 'node:crypto';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type {
  ExecutionState,
  JobResult,
  StepResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import type { HookRunCause } from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isRecord } from '../lib/type-guards';
import {
  firePrecommitFailureHooks,
  readGitCommitPushResults,
  type GitCommitPushRepoOutput,
} from './execution-runtime-hooks';

const COMMIT_ACTION = 'builtin/git-commit-push';
const MARKER_FILE = 'precommit-failure-hook.json';
const PENDING_FILE = 'commit-hooks-pending.json';
const SETTLED = new Set(['success', 'failure']);
const FOLLOWED = new Set(['running', 'pending']);
const DONE_IN_DAEMON = new Set(['paused', 'success', 'failure', 'cancelled']);

export const DAEMON_COMMIT_HOOK_SKIP_OUTPUTS_UNAVAILABLE =
  'pipeline.precommitHook.outputsUnavailable';

export interface DaemonCommitHookScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface DaemonCommitHookPorts {
  fire(args: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly results: readonly GitCommitPushRepoOutput[];
    readonly cause?: HookRunCause;
    readonly getWindow?: () => BrowserWindow | null;
  }): Promise<void>;
  warn(message: string, details: Record<string, string>): void;
}

const DEFAULT_PORTS: DaemonCommitHookPorts = {
  fire: firePrecommitFailureHooks,
  warn: logMainProcessWarn,
};

export function daemonCommitHookMarkerPath(
  executionsDir: string,
  executionId: string,
  key: string,
): string {
  const digest = createHash('sha256').update(key).digest('hex');
  return path.join(executionsDir, executionId, 'host', digest, MARKER_FILE);
}

export function daemonCommitHooksPendingPath(
  executionsDir: string,
  executionId: string,
): string {
  return path.join(executionsDir, executionId, 'host', PENDING_FILE);
}

export async function markDaemonCommitHooksPending(
  executionsDir: string,
  executionId: string,
): Promise<void> {
  const file = daemonCommitHooksPendingPath(executionsDir, executionId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ version: 1 })}\n`, {
    mode: 0o600,
  });
}

export async function hasDaemonCommitHooksPending(
  executionsDir: string,
  executionId: string,
): Promise<boolean> {
  return access(daemonCommitHooksPendingPath(executionsDir, executionId)).then(
    () => true,
    () => false,
  );
}

export async function clearDaemonCommitHooksPending(
  executionsDir: string,
  executionId: string,
): Promise<void> {
  await rm(daemonCommitHooksPendingPath(executionsDir, executionId), {
    force: true,
  });
}

export function hasDaemonCommitSteps(pipeline: unknown): boolean {
  if (!isRecord(pipeline) || !isRecord(pipeline.jobs)) return false;
  return Object.values(pipeline.jobs).some(
    (job) =>
      isRecord(job) &&
      Array.isArray(job.steps) &&
      job.steps.some((step) => isRecord(step) && step.uses === COMMIT_ACTION),
  );
}

export function daemonCommitHookKey(
  executionId: string,
  jobId: string,
  stepId: string,
  step: Pick<StepResult, 'started_at' | 'completed_at'>,
): string {
  return [
    executionId,
    jobId,
    stepId,
    step.started_at ?? '',
    step.completed_at ?? '',
  ].join('\0');
}

function jobStepResults(job: JobResult): Record<string, StepResult>[] {
  const results = [job.steps];
  for (const iteration of job.iteration_history ?? [])
    results.push(iteration.steps);
  for (const attempt of job.retry_history ?? []) {
    results.push(attempt.steps);
    for (const iteration of attempt.iteration_history ?? [])
      results.push(iteration.steps);
  }
  return results;
}

async function claim(marker: string, key: string): Promise<boolean> {
  await mkdir(path.dirname(marker), { recursive: true });
  try {
    await writeFile(marker, `${JSON.stringify({ version: 1, key })}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === 'EEXIST') return false;
    throw error;
  }
}

interface DaemonCommitHookArgs {
  readonly state: ExecutionState;
  readonly executionsDir: string;
  readonly scope: DaemonCommitHookScope;
  readonly handled: Set<string>;
  readonly getWindow?: () => BrowserWindow | null;
  readonly ports?: DaemonCommitHookPorts;
}

export async function runDaemonCommitHooks(
  args: DaemonCommitHookArgs,
): Promise<void> {
  const ports = args.ports ?? DEFAULT_PORTS;
  const { state } = args;
  for (const [jobId, job] of Object.entries(state.jobs)) {
    const definition =
      state.job_definitions[jobId] ?? state.pipeline_snapshot.jobs[jobId];
    const commitSteps = new Set(
      (definition?.steps ?? []).flatMap((entry) =>
        entry.uses === COMMIT_ACTION && entry.id ? [entry.id] : [],
      ),
    );
    if (commitSteps.size === 0) continue;
    for (const steps of jobStepResults(job))
      for (const [stepId, step] of Object.entries(steps)) {
        if (!commitSteps.has(stepId) || !SETTLED.has(step.status)) continue;
        await fireOnce(args, ports, jobId, stepId, step);
      }
  }
}

async function fireOnce(
  args: DaemonCommitHookArgs,
  ports: DaemonCommitHookPorts,
  jobId: string,
  stepId: string,
  step: StepResult,
): Promise<void> {
  const { state } = args;
  const key = daemonCommitHookKey(state.id, jobId, stepId, step);
  if (args.handled.has(key)) return;
  const marker = daemonCommitHookMarkerPath(args.executionsDir, state.id, key);
  const claimed = await claim(marker, key);
  args.handled.add(key);
  if (!claimed) return;
  const results = readGitCommitPushResults(step.outputs);
  if (results === null) {
    ports.warn('Pipeline precommit-failure hook skipped', {
      code: DAEMON_COMMIT_HOOK_SKIP_OUTPUTS_UNAVAILABLE,
      executionId: state.id,
      jobId,
      stepId,
    });
    return;
  }
  await ports.fire({
    projectId: args.scope.projectId,
    worktreeId: args.scope.worktreeId,
    results,
    ...(state.trigger_source === undefined && {
      cause: { kind: 'workflow' as const, executionId: state.id },
    }),
    ...(args.getWindow && { getWindow: args.getWindow }),
  });
}

export async function fireNestedDaemonCommitHook(args: {
  readonly executionsDir: string;
  readonly executionId: string;
  readonly requestId: string;
  readonly scope: DaemonCommitHookScope;
  readonly results: readonly GitCommitPushRepoOutput[];
  readonly getWindow?: () => BrowserWindow | null;
}): Promise<boolean> {
  const marker = daemonCommitHookMarkerPath(
    args.executionsDir,
    args.executionId,
    args.requestId,
  );
  if (!(await claim(marker, args.requestId))) return false;
  await DEFAULT_PORTS.fire({
    ...args.scope,
    results: args.results,
    ...(args.getWindow && { getWindow: args.getWindow }),
  });
  return true;
}

export async function catchUpDaemonCommitHooks(args: {
  readonly executionIds: readonly string[];
  readonly executionsDir: string;
  readonly load: (executionId: string) => Promise<ExecutionState | null>;
  readonly scopeOf: (state: ExecutionState) => Promise<
    | {
        readonly scope: DaemonCommitHookScope;
        readonly getWindow?: () => BrowserWindow | null;
      }
    | undefined
  >;
  readonly ports?: DaemonCommitHookPorts;
}): Promise<readonly string[]> {
  const ports = args.ports ?? DEFAULT_PORTS;
  const failed: string[] = [];
  for (const executionId of args.executionIds) {
    try {
      if (!(await hasDaemonCommitHooksPending(args.executionsDir, executionId)))
        continue;
      const state = await args.load(executionId);
      if (state && FOLLOWED.has(state.status)) continue;
      const hooks = state ? await args.scopeOf(state) : undefined;
      if (state && hooks)
        await runDaemonCommitHooks({
          state,
          executionsDir: args.executionsDir,
          scope: hooks.scope,
          handled: new Set(),
          ports,
          ...(hooks.getWindow && { getWindow: hooks.getWindow }),
        });
      await clearDaemonCommitHooksPending(args.executionsDir, executionId);
    } catch {
      failed.push(executionId);
      ports.warn('Pipeline precommit-failure hook catch-up failed', {
        executionId,
      });
    }
  }
  return failed;
}

export function daemonCommitHooksDone(state: ExecutionState): boolean {
  return DONE_IN_DAEMON.has(state.status);
}

const scans = new Map<string, Promise<void>>();

export function daemonCommitHookScansSettled(
  executionId: string,
): Promise<void> {
  return scans.get(executionId) ?? Promise.resolve();
}

export class DaemonCommitHookFollower {
  private readonly handled = new Set<string>();

  public constructor(
    private readonly options: {
      readonly executionId: string;
      readonly executionsDir: string;
      readonly scope: DaemonCommitHookScope;
      readonly getWindow?: () => BrowserWindow | null;
      readonly ports?: DaemonCommitHookPorts;
    },
  ) {}

  public scan(state: ExecutionState): Promise<void> {
    const { executionId, executionsDir, scope, getWindow, ports } =
      this.options;
    const chain = daemonCommitHookScansSettled(executionId).then(async () => {
      try {
        await runDaemonCommitHooks({
          state,
          executionsDir,
          scope,
          handled: this.handled,
          ...(getWindow && { getWindow }),
          ...(ports && { ports }),
        });
        if (daemonCommitHooksDone(state))
          await clearDaemonCommitHooksPending(executionsDir, executionId);
      } catch {
        (ports ?? DEFAULT_PORTS).warn(
          'Pipeline precommit-failure hook scan failed',
          { executionId },
        );
      }
    });
    scans.set(executionId, chain);
    void chain.then(() => {
      if (scans.get(executionId) === chain) scans.delete(executionId);
    });
    return chain;
  }
}

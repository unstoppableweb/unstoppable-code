import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { isWorkspaceId } from '@canopy/core-runtime/node/identifiers';
import type { PipelineHostSettlement } from '@canopy/core-runtime/node/pipeline/host';
import { hostArtifactsDir } from '@canopy/core-runtime/node/pipeline/host/step-artifacts';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { fingerprintW5Parameters } from '@canopy/core-runtime/node/w5/keyed-operation';
import {
  WorkerPipelineHostRequestSchema,
  type CoreWorktreeCreateParams,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import { PipelineNoAppRefusal as Refusal } from './pipeline-no-app-refusal';
import {
  assertConfinedNoSymlinkPath,
  atomicWriteFile,
  readConfinedFileUtf8,
  readWorkspaceWorktreesFromDataRoot,
} from './telemetry-sync/data-root-readers';
import {
  SETUP_NEEDS_TERMINAL_MESSAGE,
  type DaemonWorktreeSetups,
  type DaemonWorktreeSetupOutcome,
  type DaemonWorktreeWithSetup,
} from './worktree-setup';

interface SetupStep {
  dataRoot: string;
  request: WorkerPipelineHostRequest;
  worktree: Omit<CoreWorktreeCreateParams, '_meta'>;
  setups: DaemonWorktreeSetups;
  wait: boolean;
  signal: AbortSignal;
  authorize: (signal: AbortSignal, worktreeId?: string) => Promise<void>;
  describe(
    worktreeId: string,
    branchName?: string,
  ): Promise<{ outputs: Record<string, string>; path: string }>;
}

function interrupted(taskId: string): string {
  return `Setup for task \`${taskId}\` was interrupted; check its setup log`;
}

function artifactsDir({ dataRoot, request }: SetupStep): string {
  return hostArtifactsDir(
    join(dataRoot, 'pipeline-executions'),
    request.executionId,
    request.requestId,
  );
}

async function start(
  step: SetupStep,
  signal: AbortSignal,
): Promise<DaemonWorktreeWithSetup> {
  const { request, dataRoot, setups, worktree, authorize } = step;
  const { workspaceId } = worktree;
  const { requestId, owner } = request;
  const file = join(artifactsDir(step), 'attempt.json');
  const fingerprint = fingerprintW5Parameters({
    owner,
    action: request.request,
  });
  const uncertain = (): Refusal =>
    new Refusal(
      'target_not_ready',
      `This step's earlier attempt in project \`${workspaceId}\` can't be checked; check the project`,
    );
  const read = async (): Promise<DaemonWorktreeWithSetup | undefined> => {
    let saved: unknown;
    try {
      saved = JSON.parse(await readConfinedFileUtf8(dataRoot, file, 16384));
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return undefined;
      throw uncertain();
    }
    if (
      !isRecord(saved) ||
      typeof saved.requestId !== 'string' ||
      typeof saved.worktreeId !== 'string' ||
      typeof saved.createdAt !== 'string' ||
      typeof saved.fingerprint !== 'string'
    )
      throw uncertain();
    if (saved.fingerprint !== fingerprint || saved.requestId !== requestId)
      throw new Refusal(
        'authorization_conflict',
        'This step already ran with different inputs',
      );
    const { worktreeId, createdAt } = saved;
    const row = (
      await readWorkspaceWorktreesFromDataRoot(dataRoot, workspaceId)
    ).find((row) => row.uuid === worktreeId);
    if (!row || row.createdAt !== createdAt) throw uncertain();
    const recorded = await setups
      .recorded(workspaceId, worktreeId, requestId)
      .catch(() => {
        throw uncertain();
      });
    if (!recorded) throw uncertain();
    return {
      worktreeId,
      ...(row.branchName && { branchName: row.branchName }),
      ...recorded,
    };
  };
  signal.throwIfAborted();
  const existing = await read();
  if (existing) return existing;
  signal.throwIfAborted();
  return setups.create({
    idempotencyKey: requestId,
    worktree,
    workflow: {
      signal,
      authorize,
      created: async (worktreeId) => {
        const row = (
          await readWorkspaceWorktreesFromDataRoot(dataRoot, workspaceId)
        ).find((row) => row.uuid === worktreeId);
        if (!row?.createdAt) throw uncertain();
        await atomicWriteFile(
          file,
          JSON.stringify({
            requestId,
            fingerprint,
            worktreeId,
            createdAt: row.createdAt,
          }),
          { dataRoot, durable: true },
        );
      },
    },
  });
}

function reportSetupError(error: unknown): void {
  process.stderr.write(
    JSON.stringify({
      level: 'warn',
      message: 'Could not save worktree setup results',
      error: error instanceof Error ? error.name : typeof error,
    }) + '\n',
  );
}

async function artifacts(
  step: SetupStep,
  worktreeId: string,
  state: string,
  outcome: DaemonWorktreeSetupOutcome,
): Promise<Record<string, string>> {
  const {
    dataRoot,
    setups,
    worktree: { workspaceId },
  } = step;
  const dir = artifactsDir(step);
  const files = { setup_log_file: '', setup_results_file: '' };
  if (!outcome.scripts.length) return files;
  const selected =
    outcome.scripts.find((script) => script.status !== 'succeeded') ??
    outcome.scripts.find((script) => script.target === 'project');
  const scripts = await Promise.all(
    outcome.scripts.map(async (script, index) => {
      const repo = script.repoId
        ? '-' +
          script.repoId
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .slice(0, 40)
        : '';
      const name =
        script.target === 'project'
          ? 'setup.log'
          : `${String(index + 1).padStart(2, '0')}-${script.lifecycle}${repo}.log`;
      let copied = false;
      try {
        const path = await assertConfinedNoSymlinkPath(
          dataRoot,
          join(dir, name),
          { allowMissing: true },
        );
        const existing = await lstat(path).catch((error: unknown) => {
          if (isRecord(error) && error.code === 'ENOENT') return undefined;
          throw error;
        });
        copied = existing
          ? existing.isFile() && existing.nlink === 1
          : await setups.snapshot(workspaceId, worktreeId, script, path);
        if (copied && script === selected) files.setup_log_file = path;
      } catch (error) {
        reportSetupError(error);
      }
      return {
        script_key: script.scriptKey,
        run_id: script.runId,
        target: script.target,
        lifecycle: script.lifecycle,
        repo_id: script.repoId ?? null,
        state: script.status,
        exit_code: script.exitCode,
        timed_out: script.timedOut,
        log_file: copied ? name : '',
      };
    }),
  );
  const target = join(dir, 'setup-results.json');
  try {
    await atomicWriteFile(
      target,
      JSON.stringify(
        {
          version: 1,
          project_id: workspaceId,
          task_id: worktreeId,
          setup_state: state,
          scripts,
        },
        null,
        2,
      ) + '\n',
      { dataRoot },
    );
    files.setup_results_file = target;
  } catch (error) {
    reportSetupError(error);
  }
  return files;
}

export async function answerWorktreeSetup(
  step: SetupStep,
): Promise<PipelineHostSettlement> {
  const { request, worktree, setups, wait, signal } = step;
  if (
    !isWorkspaceId(request.executionId) ||
    !WorkerPipelineHostRequestSchema.safeParse(request).success
  )
    throw new Refusal('validation_failed', 'Invalid workflow run.');
  const deadline = Date.parse(request.deadlineAt);
  const expired = new AbortController();
  const remaining = deadline - Date.now();
  if (!(remaining > 0)) expired.abort();
  const timer = setTimeout(
    () => expired.abort(),
    Math.min(2147483647, Math.max(0, remaining)),
  );
  const stop = AbortSignal.any([signal, expired.signal]);
  let cancel: Promise<void> | undefined;
  let made: DaemonWorktreeWithSetup | undefined;
  const abort = (): void => {
    if (made)
      cancel ??= setups.cancel({
        workspaceId: worktree.workspaceId,
        worktreeId: made.worktreeId,
      });
  };
  try {
    try {
      made = await start(step, stop);
    } catch (error) {
      if (expired.signal.aborted)
        return {
          kind: 'settled',
          result: {
            status: 'failure',
            failureReason: 'target_not_ready',
            message: `Task creation in project \`${worktree.workspaceId}\` didn't finish before the step timed out; check the project`,
            outputs: {
              project_id: worktree.workspaceId,
              workspace_id: worktree.workspaceId,
            },
          },
          values: { pathOutputs: {}, timeout: 'finalized' },
        };
      if (error instanceof CanopyOperationError)
        throw new Refusal(
          error.payload.kind === 'capability_unavailable'
            ? 'unsupported_action'
            : error.payload.kind === 'invalid_argument'
              ? 'validation_failed'
              : 'target_not_ready',
          error.message,
        );
      throw error;
    }
    const { worktreeId, branchName, configured, done } = made;
    void done.catch(reportSetupError);
    stop.addEventListener('abort', abort, { once: true });
    if (stop.aborted) abort();
    const { outputs, path } = await step.describe(worktreeId, branchName);
    const started = !wait && (await configured);
    const outcome = started && !stop.aborted ? undefined : await done;
    signal.throwIfAborted();
    const firstBad = outcome?.scripts.find(
      (script) => script.status !== 'succeeded',
    );
    const setupState =
      expired.signal.aborted || firstBad?.timedOut
        ? 'timed_out'
        : !outcome
          ? 'started'
          : outcome.status === 'skipped'
            ? 'none_configured'
            : outcome.status === 'completed'
              ? 'succeeded'
              : 'failed';
    const files = outcome
      ? await artifacts(step, worktreeId, setupState, outcome)
      : { setup_log_file: '', setup_results_file: '' };
    signal.throwIfAborted();
    const state = expired.signal.aborted ? 'timed_out' : setupState;
    const timedOut = state === 'timed_out';
    outputs.setup_state = state;
    outputs.setup_exit_code =
      state === 'succeeded' ? '0' : String(firstBad?.exitCode ?? '');
    const interactive = outcome?.detail === SETUP_NEEDS_TERMINAL_MESSAGE;
    return {
      kind: 'settled',
      result:
        timedOut || state === 'failed'
          ? {
              status: 'failure',
              failureReason: timedOut
                ? 'setup_timed_out'
                : interactive
                  ? 'unsupported_action'
                  : 'setup_failed',
              message: timedOut
                ? `Setup for task \`${worktreeId}\` timed out; check its setup log`
                : interactive
                  ? SETUP_NEEDS_TERMINAL_MESSAGE
                  : outcome?.status === 'interrupted'
                    ? interrupted(worktreeId)
                    : outcome?.status === 'cancelled'
                      ? 'This worktree setup was cancelled.'
                      : `Setup for task \`${worktreeId}\` failed; check its setup log`,
              outputs,
            }
          : { status: 'success', outputs },
      values: {
        pathOutputs: { path, ...files },
        timeout: expired.signal.aborted ? 'finalized' : 'none',
      },
    };
  } catch (error) {
    abort();
    throw error;
  } finally {
    clearTimeout(timer);
    stop.removeEventListener('abort', abort);
    await cancel;
  }
}

import { AsyncLocalStorage } from 'node:async_hooks';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type CanopyInstructionOptions } from '@canopy/core-runtime';
import type {
  WorkerGitCommitParams,
  WorkerGitCommitResult,
  WorkerGitPushParams,
  WorkerGitOperationHandle,
} from '@canopy/protocol/canopy-core';
import {
  createWorkerGitCommitPushHandlers,
  type GitCommitPushPort,
  type WorkerGitCommitPushHandlers,
  type WorkerGitCommitPushHost,
} from '@canopy/core-runtime/node/git';
import {
  commitWithMessage,
  stageAllChanges,
  getCurrentBranch,
  getHeadCommitSha,
  pushCommitToBranch,
  resolveRefSha,
} from '../lib/git';
import { withGitHubPushAuthFailure } from '../lib/github-push';
import { resolveSyncWriteCheckout } from './worker-git-adapter';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

export interface WorkerGitCommitPushDispatcher {
  instruction(
    name: 'worker.git.commit',
    params: WorkerGitCommitParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitCommitResult>;
  instruction(
    name: 'worker.git.push',
    params: WorkerGitPushParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitOperationHandle>;
}

/** Host-local phase wrappers preserve IPC progress, cancellation and telemetry. */
export interface GitCommitPhases {
  stage(run: () => Promise<void>): Promise<void>;
  commit(run: () => Promise<string>): Promise<string>;
}
interface CommitCapture {
  readonly phases?: GitCommitPhases;
  hash?: string;
}
const capture = new AsyncLocalStorage<CommitCapture>();

export async function desktopTrackingHead(
  repoPath: string,
  branch: string,
): Promise<string | null> {
  return resolveRefSha(repoPath, `refs/remotes/origin/${branch}`).catch(
    () => null,
  );
}

export function desktopGitCommitPushPort(repoPath: string): GitCommitPushPort {
  return {
    currentBranch: () => getCurrentBranch(repoPath),
    head: () => getHeadCommitSha(repoPath),
    trackingHead: (branch) => desktopTrackingHead(repoPath, branch),
    stageAll: async () => {
      const run = (): Promise<void> => stageAllChanges(repoPath);
      const phases = capture.getStore()?.phases;
      await (phases ? phases.stage(run) : run());
    },
    commit: async (message) => {
      const run = (): Promise<string> => commitWithMessage(repoPath, message);
      const current = capture.getStore();
      try {
        const hash = await (current?.phases
          ? current.phases.commit(run)
          : run());
        if (current) current.hash = hash;
        return hash;
      } catch (error) {
        if (error instanceof Error && /nothing to commit/i.test(error.message))
          throw new CanopyOperationError(
            {
              kind: 'failed_precondition',
              code: 'worker.git.commit.nothingToCommit',
              message: 'There are no changes to commit.',
              retry: { kind: 'never' },
            },
            error,
          );
        throw error;
      }
    },
    push: async ({ branch, headSha }) => {
      try {
        // The commit the worker checked, not HEAD as it stands by now.
        await withGitHubPushAuthFailure(repoPath, () =>
          pushCommitToBranch(repoPath, branch, headSha),
        );
      } catch (error) {
        throw new CanopyOperationError(
          {
            kind: 'failed_precondition',
            code: 'worker.git.push.rejected',
            message: 'The remote rejected the push; the commits are kept.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
    },
  };
}

export const desktopWorkerGitCommitPushHost: WorkerGitCommitPushHost<string> = {
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  resolveCheckout: (scope) => resolveSyncWriteCheckout(scope),
  port: (repoPath) => desktopGitCommitPushPort(repoPath),
};

export function createWorkerGitCommitPushAdapter(
  host: WorkerGitCommitPushHost<string> = desktopWorkerGitCommitPushHost,
): WorkerGitCommitPushHandlers {
  return createWorkerGitCommitPushHandlers(host);
}

/**
 * Diagnostic error reconstructed from a daemon-routed `worker.git.commit`
 * failure's bounded `details.commitOutput` (CAN-4731). Carries `stderr` and
 * `message` so `triggerWorktreePrecommitFailureHook` and user-facing commit
 * failures surface the pre-commit hook's output just like the in-process path.
 */
export class RoutedGitCommitError extends Error {
  readonly stderr: string;

  constructor(output: string, cause?: unknown) {
    super(output);
    this.name = 'RoutedGitCommitError';
    this.stderr = output;
    if (cause !== undefined) Object.assign(this, { cause });
  }
}

/**
 * Whether a commit failure leaves the commit's outcome unknown, so the
 * pre-commit failure hook must not run for it (CAN-4731). A routed commit
 * refuses this way when its reply is lost, the requesting window or daemon
 * connection goes away after dispatch, or the daemon's reply omits the new
 * commit hash: the commit may well have landed, so treating it as a hook
 * failure would start the user's failure action for a successful commit.
 */
export function isCommitOutcomeUnknown(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  if (error.payload.retry.kind === 'same_idempotency_key') return true;
  const details = error.payload.details;
  return (
    details !== null &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    details.outcomeUnknown === true
  );
}

function committedWithoutHeadSha(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      'The commit completed, but its new commit hash was not returned. Check the repository before trying again.',
    details: { outcomeUnknown: true },
    retry: { kind: 'never' },
  });
}

/**
 * Whether a commit was cancelled before executing (e.g. requesting window
 * closed or reloaded during `phases.stage`, or an in-process `cancelled`
 * `CanopyOperationError`), so the pre-commit failure hook must not run for it
 * (CAN-4731).
 */
export function isCommitCancelled(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError && error.payload.kind === 'cancelled'
  );
}

/**
 * Whether a daemon commit failure happened during `stage-all` (`git add -A`,
 * such as an index lock or permissions error) rather than `git commit`, so the
 * pre-commit failure hook must not run for it (CAN-4731).
 */
export function isCommitStagingFailure(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const details = error.payload.details;
  return (
    details !== null &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    details.phase === 'stage'
  );
}

/**
 * Raw non-`CanopyOperationError` objects rejected by a routed `send()` call
 * (e.g. a local client/transport error before receiving a daemon reply):
 * never produced by `commit-message` on the daemon, so they must not run the
 * pre-commit failure hook.
 */
const nonCommitRoutedErrors = new WeakSet<object>();

/**
 * Whether an error caught in `phases.commit` came from an actual `git commit`
 * attempt (rather than a daemon admission, mutation-fence, scope, HEAD/branch
 * precondition, pre-commit Git read, staging, cancellation, transport, or
 * outcome-unknown refusal), so `triggerWorktreePrecommitFailureHook` should
 * run for it (CAN-4731).
 *
 * - Non-`CanopyOperationError` errors from in-process `commitWithMessage` or
 *   unwrapped `RoutedGitCommitError` diagnostics from a failed daemon
 *   `commit-message` ran `git commit`.
 * - `CanopyOperationError` failures on the routed path ran `git commit` only
 *   when the daemon tagged `details.phase === 'commit'` on an `internal`
 *   write failure or answered `worker.git.commit.nothingToCommit`. Every other
 *   `CanopyOperationError` failed before `commit-message` or left the outcome
 *   unknown, and skips the failure hook.
 */
function isCommitAttemptFailure(error: unknown): boolean {
  if (
    typeof error === 'object' &&
    error !== null &&
    nonCommitRoutedErrors.has(error)
  )
    return false;
  if (
    isCommitCancelled(error) ||
    isCommitOutcomeUnknown(error) ||
    isCommitStagingFailure(error)
  )
    return false;
  if (!(error instanceof CanopyOperationError)) return true;
  if (error.payload.code === 'worker.git.commit.nothingToCommit') return true;
  if (error.payload.kind !== 'internal') return false;
  const details = error.payload.details;
  return (
    details !== null &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    details.phase === 'commit'
  );
}

export interface CreateGitCommitPhasesOptions {
  readonly onStage: () => void;
  readonly onCommit: () => void;
  readonly runGitStep: <T>(run: () => Promise<T>) => Promise<T>;
  readonly onCommitted: () => void;
  readonly isCancelled: (error: unknown) => boolean;
  readonly onPrecommitFailure: (error: unknown) => Promise<void>;
}

/**
 * Builds the IPC commit phase callbacks used by `commitRepoChanges` in
 * `ipc/github.ts`, keeping the pre-commit failure hook boundary identical
 * across the in-process and daemon-routed paths (CAN-4731).
 */
export function createGitCommitPhases(
  options: CreateGitCommitPhasesOptions,
): GitCommitPhases {
  return {
    stage: async (run) => {
      options.onStage();
      await options.runGitStep(run);
    },
    commit: async (run) => {
      options.onCommit();
      try {
        return await options.runGitStep(async () => {
          const hash = await run();
          options.onCommitted();
          return hash;
        });
      } catch (error) {
        if (options.isCancelled(error) || !isCommitAttemptFailure(error))
          throw error;
        await options.onPrecommitFailure(error).catch(() => {});
        throw error;
      }
    },
  };
}

/**
 * Unwraps a routed commit failure's bounded hook-output `RoutedGitCommitError`
 * cause so both phased and unphased `commitForLegacyIpc` callers receive the
 * hook's `stderr`/`message` just like the in-process commit path.
 * Non-commit refusals stay `CanopyOperationError` (or are marked as non-commit
 * routed errors) so `isCommitAttemptFailure` skips the pre-commit hook.
 */
function unwrapRoutedCommitError(error: unknown): never {
  if (
    error instanceof CanopyOperationError &&
    error.runtimeCause instanceof RoutedGitCommitError
  )
    throw error.runtimeCause;
  if (
    !(error instanceof CanopyOperationError) &&
    !(error instanceof RoutedGitCommitError) &&
    typeof error === 'object' &&
    error !== null
  )
    nonCommitRoutedErrors.add(error);
  throw error;
}

/**
 * Runs a daemon-routed `worker.git.commit` inside the active legacy IPC
 * commit phases, if any (CAN-4731): checks cancellation before sending,
 * emits staging/committing progress, records commit telemetry on success, and
 * surfaces daemon failures (including bounded pre-commit hook output when
 * carried in `RoutedGitCommitError`) to the pre-commit failure hook.
 *
 * The daemon stages and commits in one call, so the stage phase here is only
 * the pre-dispatch cancellation checkpoint: the staging and committing
 * progress events fire together before the daemon runs, and once sent a cancel
 * can no longer stop the commit. Staging failures carry `details.phase = 'stage'`
 * (`isCommitStagingFailure`) and outcome-unknown refusals carry either
 * `retry.kind = 'same_idempotency_key'` or `details.outcomeUnknown = true`
 * (`isCommitOutcomeUnknown`); both skip the pre-commit failure hook.
 */
export async function runRoutedCommitPhases(
  send: () => Promise<WorkerGitCommitResult>,
): Promise<WorkerGitCommitResult> {
  const current = capture.getStore();
  const phases = current?.phases;
  if (!phases) {
    let result: WorkerGitCommitResult;
    try {
      result = await send();
    } catch (error) {
      // Unwrap only inside commitForLegacyIpc (`current !== undefined`); raw
      // dispatcher.instruction('worker.git.commit', ...) callers keep the
      // CanopyOperationError envelope with runtimeCause, matching branch.create.
      if (current) unwrapRoutedCommitError(error);
      throw error;
    }
    if (result.headSha === undefined) throw committedWithoutHeadSha();
    if (current) current.hash = result.headSha;
    return result;
  }
  // Check cancellation before dispatching anything to the daemon.
  await phases.stage(() => Promise.resolve());
  let settled: WorkerGitCommitResult | undefined;
  await phases.commit(async () => {
    let result: WorkerGitCommitResult;
    try {
      result = await send();
    } catch (error) {
      unwrapRoutedCommitError(error);
    }
    settled = result;
    // Revision 2 always returns headSha; its absence means the commit landed
    // but cannot be reported, never that it failed. Throwing here aborts
    // before onCommitted (best-effort telemetry) and before downstream steps
    // (commitPrepared, push, PR creation) can proceed without a verified hash,
    // while isCommitOutcomeUnknown keeps the pre-commit failure hook off.
    if (result.headSha === undefined) throw committedWithoutHeadSha();
    if (current) current.hash = result.headSha;
    return result.headSha;
  });
  if (settled === undefined)
    throw new Error('The commit was not captured in this context.');
  return settled;
}

/**
 * Dispatches `worker.git.commit` and returns the new commit hash: from the
 * in-process host capture, or from the daemon's revision 2 `headSha`.
 */
export async function commitForLegacyIpc(
  dispatcher: WorkerGitCommitPushDispatcher,
  params: WorkerGitCommitParams,
  options: CanopyInstructionOptions,
  phases?: GitCommitPhases,
): Promise<string> {
  const current: CommitCapture = { phases };
  const result = await capture.run(current, () =>
    dispatcher.instruction('worker.git.commit', params, options),
  );
  const hash = current.hash ?? result.headSha;
  if (hash === undefined)
    throw new Error('The commit was not captured in this context.');
  return hash;
}

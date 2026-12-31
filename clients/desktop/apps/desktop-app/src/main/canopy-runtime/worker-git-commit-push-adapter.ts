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

export function createWorkerGitCommitPushAdapter(): WorkerGitCommitPushHandlers {
  return createWorkerGitCommitPushHandlers(desktopWorkerGitCommitPushHost);
}

export class RoutedGitCommitError extends Error {
  readonly stderr: string;

  constructor(output: string, cause?: unknown) {
    super(output);
    this.name = 'RoutedGitCommitError';
    this.stderr = output;
    if (cause !== undefined) Object.assign(this, { cause });
  }
}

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

export function isCommitCancelled(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError && error.payload.kind === 'cancelled'
  );
}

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

const nonCommitRoutedErrors = new WeakSet<object>();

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
      if (current) unwrapRoutedCommitError(error);
      throw error;
    }
    if (result.headSha === undefined) throw committedWithoutHeadSha();
    if (current) current.hash = result.headSha;
    return result;
  }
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
    if (result.headSha === undefined) throw committedWithoutHeadSha();
    if (current) current.hash = result.headSha;
    return result.headSha;
  });
  if (settled === undefined)
    throw new Error('The commit was not captured in this context.');
  return settled;
}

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

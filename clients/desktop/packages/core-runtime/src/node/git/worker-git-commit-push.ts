import { randomUUID } from 'node:crypto';
import type {
  CanopyInstructionHandler,
  WORKER_GIT_COMMIT_SCHEMA_REVISION,
  WorkerGitCheckoutScope,
  WorkerGitCommitResult,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyCapabilityUnavailableError,
} from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  GitRepositoryWriteError,
  gitWriteOperationError,
  omitCommitOutput,
} from './repository-writes';
import { WorkerGitScopeError } from './worker-git-branch-list';
import { isWorkerGitWriteCaller } from './worker-git-branch-writes';
import {
  assertWorkerGitServedSelection,
  type WorkerGitServedSelection,
} from './worker-git-selection';

export interface GitCommitPushPort {
  currentBranch(this: void): Promise<string>;
  head(this: void): Promise<string | null>;
  trackingHead(this: void, branch: string): Promise<string | null>;
  stageAll(this: void): Promise<void>;
  commit(this: void, message: string): Promise<string>;
  push(
    this: void,
    target: { readonly branch: string; readonly headSha: string },
  ): Promise<void>;
}

export interface WorkerGitCommitPushHost<
  Checkout,
> extends WorkerGitServedSelection {
  resolveCheckout(
    scope: WorkerGitCheckoutScope,
    context: CanopyHandlerContext,
  ): Promise<Checkout>;
  port(checkout: Checkout, context: CanopyHandlerContext): GitCommitPushPort;
}

export interface WorkerGitCommitPushHandlers {
  'worker.git.commit': CanopyInstructionHandler<
    'worker.git.commit',
    CanopyHandlerContext
  >;
  'worker.git.push': CanopyInstructionHandler<
    'worker.git.push',
    CanopyHandlerContext
  >;
}

type Kind = 'worker.git.commit' | 'worker.git.push';

export interface WorkerGitCommitPushOptions {
  readonly commitRevision?: typeof WORKER_GIT_COMMIT_SCHEMA_REVISION;
}

function refuse(
  kind:
    | 'conflict'
    | 'invalid_argument'
    | 'permission_denied'
    | 'failed_precondition',
  code: `${Kind}.${string}`,
  message: string,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind,
      code,
      message,
      retry:
        kind === 'conflict'
          ? { kind: 'after_refresh', resource: 'worker.git.branch.list' }
          : { kind: 'never' },
    },
    new Error(message),
  );
}

export function createWorkerGitCommitPushHandlers<Checkout>(
  host: WorkerGitCommitPushHost<Checkout>,
  options: WorkerGitCommitPushOptions = {},
): WorkerGitCommitPushHandlers {
  const run = async (
    kind: Kind,
    scope: WorkerGitCheckoutScope,
    context: CanopyHandlerContext,
    effect: (port: GitCommitPushPort) => Promise<string | void>,
  ): Promise<WorkerGitCommitResult> => {
    if (!isWorkerGitWriteCaller(context.caller))
      throw refuse(
        'permission_denied',
        `${kind}.callerRefused`,
        'Git writes are available only from the desktop app on this machine.',
      );
    assertWorkerGitServedSelection(scope, host);
    try {
      const checkout = await host.resolveCheckout(scope, context);
      const headSha = await effect(host.port(checkout, context));
      return {
        operationId: randomUUID(),
        kind,
        status: 'completed',
        ...(headSha !== undefined && { headSha }),
      };
    } catch (error) {
      if (error instanceof WorkerGitScopeError)
        throw new CanopyOperationError(
          {
            kind:
              error.reason === 'invalid'
                ? 'invalid_argument'
                : 'failed_precondition',
            code: `${kind}.${error.reason === 'invalid' ? 'invalidScope' : 'scopeUnsupported'}`,
            message: error.message.slice(0, 4096),
            retry: { kind: 'never' },
          },
          error.hostCause ?? error,
        );
      throw gitWriteOperationError(error);
    }
  };
  return {
    'worker.git.commit': (params, context) =>
      run('worker.git.commit', params.scope, context, async (port) => {
        const { message } = params;
        if (
          params.revision !== undefined &&
          params.revision !== options.commitRevision
        )
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'This worker does not serve this revision.',
            details: { unsupported: ['revision'], reason: 'unserved' },
            retry: {
              kind: 'after_refresh',
              resource: 'core.runtime.manifest.get',
            },
          });
        if (
          params.paths !== undefined ||
          params.amend === true ||
          params.sign === true
        )
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'This worker commits every change as a new commit.',
            retry: { kind: 'never' },
          });
        if (message === undefined)
          throw canopyCapabilityUnavailableError(
            "This worker commits with the caller's message only.",
          );
        if (message === '')
          throw new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'The commit message is empty.',
            retry: { kind: 'never' },
          });
        const branch = await port.currentBranch();
        if (
          (params.expected !== undefined &&
            branch !== params.expected.branch) ||
          (await port.head()) !== params.expectedHeadSha
        )
          throw refuse(
            'conflict',
            'worker.git.commit.headChanged',
            'The branch changed. Start a new push.',
          );
        if (context.signal.aborted) throw canopyCancelledError();
        await port.stageAll();
        if (
          (await port.currentBranch()) !== branch ||
          (await port.head()) !== params.expectedHeadSha
        )
          throw refuse(
            'conflict',
            'worker.git.commit.headChanged',
            'The branch changed. Start a new push.',
          );
        if (context.signal.aborted) throw canopyCancelledError();
        try {
          const headSha = await port.commit(message);
          return params.revision === undefined ? undefined : headSha;
        } catch (error) {
          if (
            params.revision === undefined &&
            error instanceof GitRepositoryWriteError &&
            error.details?.commitOutput !== undefined
          ) {
            throw new GitRepositoryWriteError(
              error.code,
              omitCommitOutput(error.details),
            );
          }
          throw error;
        }
      }),
    'worker.git.push': (params, context) =>
      run('worker.git.push', params.scope, context, async (port) => {
        if (params.remote !== 'origin' || params.setUpstream !== true)
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'This worker pushes HEAD to origin with its upstream.',
            retry: { kind: 'never' },
          });
        if (
          (await port.currentBranch()) !== params.branch ||
          (await port.head()) !== params.expectedLocalHeadSha
        )
          throw refuse(
            'conflict',
            'worker.git.push.headChanged',
            'The branch changed. Start a new push.',
          );
        if (
          params.expectedRemoteHeadSha !== undefined &&
          (await port.trackingHead(params.branch)) !==
            params.expectedRemoteHeadSha
        )
          throw refuse(
            'conflict',
            'worker.git.push.remoteChanged',
            'The remote branch changed. Start a new push.',
          );
        if (context.signal.aborted) throw canopyCancelledError();
        await port.push({
          branch: params.branch,
          headSha: params.expectedLocalHeadSha,
        });
      }),
  };
}

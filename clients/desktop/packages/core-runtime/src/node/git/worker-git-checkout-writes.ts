import type {
  WORKER_GIT_CHECKOUT_WRITE_INSTRUCTION_DEFINITIONS,
  WorkerGitActionCancelParams,
  WorkerGitActionCancelResult,
  WorkerGitCheckoutCleanParams,
  WorkerGitCheckoutFileRevertParams,
  WorkerGitCheckoutPathsRemoveParams,
  WorkerGitCheckoutPathsRestoreParams,
  WorkerGitCheckoutResetParams,
  WorkerGitCheckoutScope,
  WorkerGitCheckoutSnapshotRestoreParams,
  WorkerGitCheckoutTurnRefPersistParams,
  WorkerGitCheckoutWriteErrorCode,
  WorkerGitPatchApplyParams,
  WorkerGitPatchApplyResult,
  WorkerGitRecordedRepositoryScope,
  WorkerGitRemoteAttachParams,
} from '@canopy/protocol/canopy-core';
import {
  canopyCancelledError,
  CanopyOperationError,
} from '../../runtime/errors';
import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyHandlerContext,
} from '../../runtime/types';
import { GitBranchWriteInterrupted } from './branch-writes';
import { gitWriteOperationError } from './repository-writes';
import { WorkerGitScopeError } from './worker-git-branch-list';
import { isWorkerGitWriteCaller } from './worker-git-branch-writes';
import {
  assertWorkerGitServedSelection,
  type WorkerGitServedSelection,
} from './worker-git-selection';

const REFRESH = {
  kind: 'after_refresh',
  resource: 'worker.git.branch.list',
} as const;

export class GitCheckoutWriteRefusal extends Error {
  override readonly name = 'GitCheckoutWriteRefusal';

  constructor(
    readonly kind: 'invalid_argument' | 'failed_precondition',
    readonly code: WorkerGitCheckoutWriteErrorCode,
    message: string,
    readonly hostCause?: unknown,
  ) {
    super(message);
  }
}

export interface WorkerGitCheckoutWritePort {
  revertFile(
    params: Omit<WorkerGitCheckoutFileRevertParams, 'scope'>,
  ): Promise<void>;
  restoreSnapshot(
    params: Omit<WorkerGitCheckoutSnapshotRestoreParams, 'scope'>,
  ): Promise<void>;
  persistTurnRef(
    params: Omit<WorkerGitCheckoutTurnRefPersistParams, 'scope'>,
  ): Promise<void>;
  reset(params: Omit<WorkerGitCheckoutResetParams, 'scope'>): Promise<void>;
  clean(params: Omit<WorkerGitCheckoutCleanParams, 'scope'>): Promise<void>;
  restorePaths(
    params: Omit<WorkerGitCheckoutPathsRestoreParams, 'scope'>,
  ): Promise<void>;
  removePaths(
    params: Omit<WorkerGitCheckoutPathsRemoveParams, 'scope'>,
  ): Promise<void>;
  applyPatch(
    params: Omit<WorkerGitPatchApplyParams, 'scope'>,
  ): Promise<WorkerGitPatchApplyResult>;
}

export interface WorkerGitRemoteAttachPort {
  attachRemote(remoteUrl: string): Promise<void>;
}

export interface WorkerGitCheckoutWriteHost<
  Checkout,
  ReferenceRepo,
> extends WorkerGitServedSelection {
  resolveCheckout(
    scope: WorkerGitCheckoutScope,
    context: CanopyHandlerContext,
  ): Promise<Checkout>;
  checkoutPort(
    checkout: Checkout,
    context: CanopyHandlerContext,
  ): WorkerGitCheckoutWritePort;
  resolveReferenceRepository(
    scope: WorkerGitRecordedRepositoryScope,
    context: CanopyHandlerContext,
  ): Promise<ReferenceRepo>;
  remoteAttachPort(
    repository: ReferenceRepo,
    context: CanopyHandlerContext,
  ): WorkerGitRemoteAttachPort;
  cancelAction(
    params: WorkerGitActionCancelParams,
    context: CanopyHandlerContext,
  ): Promise<WorkerGitActionCancelResult>;
}

export type WorkerGitCheckoutWriteHandlers =
  CanopyDispatcherInstructionHandlerMap<
    typeof WORKER_GIT_CHECKOUT_WRITE_INSTRUCTION_DEFINITIONS
  >;

function assertCaller(context: CanopyHandlerContext): void {
  if (!isWorkerGitWriteCaller(context.caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      code: 'worker.git.checkoutWrite.callerRefused',
      message:
        'Git write operations are available only from the desktop app on this machine.',
      retry: { kind: 'never' },
    });
}

function mapCheckoutWriteError(error: unknown): never {
  if (error instanceof CanopyOperationError) throw error;
  if (error instanceof WorkerGitScopeError)
    throw new CanopyOperationError(
      {
        kind:
          error.reason === 'invalid'
            ? 'invalid_argument'
            : 'failed_precondition',
        code:
          error.reason === 'invalid'
            ? 'worker.git.checkoutWrite.invalidScope'
            : 'worker.git.checkoutWrite.scopeUnsupported',
        message: error.message.slice(0, 4096),
        retry: { kind: 'never' },
      },
      error.hostCause ?? error,
    );
  if (error instanceof GitCheckoutWriteRefusal)
    throw new CanopyOperationError(
      {
        kind: error.kind,
        code: error.code,
        message: error.message.slice(0, 4096),
        retry: { kind: 'never' },
      },
      error.hostCause ?? error,
    );
  if (error instanceof GitBranchWriteInterrupted) {
    if (error.reason === 'cancelled') throw canopyCancelledError();
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message: error.message.slice(0, 4096),
        retry: REFRESH,
      },
      error.hostCause ?? error,
    );
  }
  throw gitWriteOperationError(error);
}

export function createWorkerGitCheckoutWriteHandlers<Checkout, ReferenceRepo>(
  host: WorkerGitCheckoutWriteHost<Checkout, ReferenceRepo>,
): WorkerGitCheckoutWriteHandlers {
  async function withCheckout<Result>(
    scope: WorkerGitCheckoutScope,
    context: CanopyHandlerContext,
    run: (port: WorkerGitCheckoutWritePort) => Promise<Result>,
  ): Promise<Result> {
    assertCaller(context);
    assertWorkerGitServedSelection(scope, host);
    if (context.signal.aborted) throw canopyCancelledError();
    try {
      const checkout = await host.resolveCheckout(scope, context);
      if (context.signal.aborted) throw canopyCancelledError();
      return await run(host.checkoutPort(checkout, context));
    } catch (error) {
      mapCheckoutWriteError(error);
    }
  }

  return {
    'worker.git.checkout.file.revert': async (params, context) => {
      if (params.status === 'renamed' && params.previousPath === undefined) {
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          code: 'worker.git.checkoutWrite.invalidPath',
          message: 'previousPath is required for renamed files.',
          retry: { kind: 'never' },
        });
      }
      await withCheckout(params.scope, context, (port) =>
        port.revertFile({
          filePath: params.filePath,
          status: params.status,
          ...(params.previousPath !== undefined
            ? { previousPath: params.previousPath }
            : {}),
        }),
      );
      return {};
    },
    'worker.git.checkout.snapshot.restore': async (params, context) => {
      await withCheckout(params.scope, context, (port) =>
        port.restoreSnapshot({
          treeSha: params.treeSha,
          ...(params.headCommitSha !== undefined
            ? { headCommitSha: params.headCommitSha }
            : {}),
        }),
      );
      return {};
    },
    'worker.git.checkout.turnRef.persist': async (params, context) => {
      await withCheckout(params.scope, context, (port) =>
        port.persistTurnRef({
          treeSha: params.treeSha,
          ...(params.pairStartTrees !== undefined
            ? { pairStartTrees: params.pairStartTrees }
            : {}),
        }),
      );
      return {};
    },
    'worker.git.checkout.reset': async (params, context) => {
      await withCheckout(params.scope, context, (port) =>
        port.reset({
          ref: params.ref,
          ...(params.disableHooks !== undefined
            ? { disableHooks: params.disableHooks }
            : {}),
        }),
      );
      return {};
    },
    'worker.git.checkout.clean': async (params, context) => {
      await withCheckout(params.scope, context, (port) =>
        port.clean({
          ...(params.disableHooks !== undefined
            ? { disableHooks: params.disableHooks }
            : {}),
        }),
      );
      return {};
    },
    'worker.git.checkout.paths.restore': async (params, context) => {
      await withCheckout(params.scope, context, (port) =>
        port.restorePaths({
          ref: params.ref,
          paths: params.paths,
        }),
      );
      return {};
    },
    'worker.git.checkout.paths.remove': async (params, context) => {
      await withCheckout(params.scope, context, (port) =>
        port.removePaths({
          paths: params.paths,
        }),
      );
      return {};
    },
    'worker.git.patch.apply': async (params, context) =>
      withCheckout(params.scope, context, (port) =>
        port.applyPatch({
          patch: params.patch,
          mode: params.mode,
          ...(params.unidiffZero !== undefined
            ? { unidiffZero: params.unidiffZero }
            : {}),
        }),
      ),
    'worker.git.remote.attach': async (
      params: WorkerGitRemoteAttachParams,
      context,
    ) => {
      assertCaller(context);
      assertWorkerGitServedSelection(params.scope, host);
      if (context.signal.aborted) throw canopyCancelledError();
      try {
        const repository = await host.resolveReferenceRepository(
          params.scope,
          context,
        );
        if (context.signal.aborted) throw canopyCancelledError();
        await host
          .remoteAttachPort(repository, context)
          .attachRemote(params.remoteUrl);
        return {};
      } catch (error) {
        mapCheckoutWriteError(error);
      }
    },
    'worker.git.action.cancel': async (params, context) => {
      assertCaller(context);
      assertWorkerGitServedSelection(params.scope, host);
      try {
        return await host.cancelAction(params, context);
      } catch (error) {
        mapCheckoutWriteError(error);
      }
    },
  };
}

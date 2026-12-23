import type {
  WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS,
  WorkerGitRecordedRepositoryScope,
  WorkerGitWorktreeAddParams,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyHandlerContext,
} from '../../runtime/types';
import { WorkerGitScopeError } from './worker-git-branch-list';
import { GitBranchWriteInterrupted } from './branch-writes';
import { isWorkerGitWriteCaller } from './worker-git-branch-writes';
import {
  assertWorkerGitServedSelection,
  type WorkerGitServedSelection,
} from './worker-git-selection';

/** A full Git object id: the only `commit` revision 5 answers. */
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A revision 2 create mode of `worker.git.worktree.add` (CAN-4097 L5-1). */
export type WorkerGitWorktreeAddMode =
  | {
      readonly kind: 'startPoint';
      readonly startPoint: string;
      readonly trackingRef?: string;
    }
  | {
      readonly kind: 'existingBranch';
      readonly namespace?: 'local' | 'origin';
    };

/** What an add checked out, and whether it made that branch (CAN-10536). */
export interface WorkerGitWorktreeAdded {
  readonly branch: string;
  /** True only for a branch this add created; false for one it checked out. */
  readonly created: boolean;
  /**
   * CAN-10710: with `created`, the commit the add made the branch at, read
   * just before the add; absent when the host could not read it.
   */
  readonly commit?: string;
}
export interface WorkerGitWorktreeWritePort {
  /** No `mode` is revision 1's add. */
  add(
    branch: string,
    backgroundPriority?: boolean,
    mode?: WorkerGitWorktreeAddMode,
  ): Promise<WorkerGitWorktreeAdded>;
  remove(): Promise<void>;
  prune(): Promise<void>;
  /** The checkout folder name an add runs in, from the host's own records (CAN-9221). */
  readonly checkoutName?: string;
}
export type WorkerGitWorktreeScope = WorkerGitRecordedRepositoryScope & {
  worktreeId?: string;
};
export interface WorkerGitWorktreeWriteHost extends WorkerGitServedSelection {
  /**
   * Whether `add` serves revisions 2 and 3: the modes and the expected checkout name.
   * A host without it refuses `revision` and those fields before resolving.
   */
  readonly servesAddRevision?: boolean;
  /** Resolve only trusted records or an owning command's admitted reservation. */
  resolve(
    scope: WorkerGitWorktreeScope,
    context: CanopyHandlerContext,
    operation: 'add' | 'remove' | 'prune',
  ): Promise<WorkerGitWorktreeWritePort>;
}
export type WorkerGitWorktreeWriteHandlers =
  CanopyDispatcherInstructionHandlerMap<
    typeof WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS
  >;
const ADD_REVISION_FIELDS = [
  'revision',
  'startPoint',
  'trackingRef',
  'existingBranch',
  'expectedCheckoutName',
] as const;

function invalidAddMode(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

/** The add's revision 2 mode, refused before resolution when unserved or ill-formed. */
function admitAddMode(
  params: WorkerGitWorktreeAddParams,
  servesAddRevision: boolean,
): WorkerGitWorktreeAddMode | undefined {
  if (!servesAddRevision) {
    const unsupported = ADD_REVISION_FIELDS.filter(
      (field) => params[field] !== undefined,
    );
    if (unsupported.length > 0)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        code: 'worker.git.worktree.scopeUnsupported',
        message: 'This host does not serve worktree add revision 2.',
        details: { unsupported, reason: 'unserved' },
        // As worker.git.commit's unserved revision: the manifest says when it is.
        retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
      });
    return undefined;
  }
  if (
    params.expectedCheckoutName !== undefined &&
    (params.revision === undefined || params.revision < 3)
  )
    throw invalidAddMode('An expected checkout name needs revision 3.');
  const { startPoint, trackingRef, existingBranch } = params;
  if (
    startPoint === undefined &&
    trackingRef === undefined &&
    existingBranch === undefined
  )
    return undefined;
  if (params.revision === undefined)
    throw invalidAddMode('A worktree add mode needs revision 2.');
  if (existingBranch !== undefined) {
    if (startPoint !== undefined || trackingRef !== undefined)
      throw invalidAddMode('An existing-branch add takes no start point.');
    return existingBranch.namespace === undefined
      ? { kind: 'existingBranch' }
      : { kind: 'existingBranch', namespace: existingBranch.namespace };
  }
  if (startPoint === undefined)
    throw invalidAddMode('A tracking ref needs a start point.');
  return trackingRef === undefined
    ? { kind: 'startPoint', startPoint }
    : { kind: 'startPoint', startPoint, trackingRef };
}

/**
 * Revision 3 (CAN-9221): the caller's checkout name must be the one the host's
 * records give for the add, or the add is refused before Git runs.
 */
function assertExpectedCheckout(
  port: WorkerGitWorktreeWritePort,
  expected: string,
): void {
  if (port.checkoutName !== expected)
    throw new WorkerGitScopeError(
      'unsupported',
      'The worktree checkout name differs from the one the caller expects.',
    );
}

export function createWorkerGitWorktreeWriteHandlers(
  host: WorkerGitWorktreeWriteHost,
): WorkerGitWorktreeWriteHandlers {
  const run = async <T>(
    scope: WorkerGitWorktreeScope,
    context: CanopyHandlerContext,
    operation: 'add' | 'remove' | 'prune',
    /** Runs once the caller and selection are admitted, before resolution. */
    admit: () => (port: WorkerGitWorktreeWritePort) => Promise<T>,
  ): Promise<T> => {
    if (!isWorkerGitWriteCaller(context.caller))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        code: 'worker.git.worktree.callerRefused',
        message: 'This Git operation requires a local desktop caller.',
        retry: { kind: 'never' },
      });
    assertWorkerGitServedSelection(scope, host);
    const effect = admit();
    try {
      return await effect(await host.resolve(scope, context, operation));
    } catch (error) {
      if (error instanceof WorkerGitScopeError)
        throw new CanopyOperationError(
          {
            kind:
              error.reason === 'invalid'
                ? 'invalid_argument'
                : 'failed_precondition',
            code:
              error.reason === 'invalid'
                ? 'worker.git.worktree.invalidScope'
                : 'worker.git.worktree.scopeUnsupported',
            message:
              'The worktree scope cannot be resolved from trusted records.',
            retry: { kind: 'never' },
          },
          error.hostCause ?? error,
        );
      if (error instanceof GitBranchWriteInterrupted)
        throw new CanopyOperationError(
          {
            kind: 'unavailable',
            message: error.message,
            retry: {
              kind: 'after_refresh',
              resource: 'worker.git.branch.list',
            },
          },
          error.hostCause ?? error,
        );
      throw error;
    }
  };
  return {
    'worker.git.worktree.add': (params, context) =>
      run(params.scope, context, 'add', () => {
        const mode = admitAddMode(params, host.servesAddRevision === true);
        const expected = params.expectedCheckoutName;
        return async (port) => {
          if (expected !== undefined) assertExpectedCheckout(port, expected);
          const added = await (mode === undefined
            ? port.add(params.branch, params.backgroundPriority)
            : port.add(params.branch, params.backgroundPriority, mode));
          // Revision 4 (CAN-10536): `created` only to a caller that asked for
          // it; an earlier revision's result schema is closed. Revision 5
          // (CAN-10710) adds a made branch's commit, when the host read one.
          if (params.revision === 5)
            return {
              branch: added.branch,
              created: added.created,
              ...(added.created &&
                added.commit !== undefined &&
                OBJECT_ID.test(added.commit) && { commit: added.commit }),
            };
          return params.revision === 4
            ? { branch: added.branch, created: added.created }
            : { branch: added.branch };
        };
      }),
    'worker.git.worktree.remove': (params, context) =>
      run(params.scope, context, 'remove', () => async (port) => {
        await port.remove();
        return {};
      }),
    'worker.git.worktree.prune': (params, context) =>
      run(params.scope, context, 'prune', () => async (port) => {
        await port.prune();
        return {};
      }),
  };
}

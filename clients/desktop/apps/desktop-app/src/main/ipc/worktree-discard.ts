import { canopyPermissionDeniedError } from '@canopy/core-runtime/runtime/errors';
import { isArchiveRecoveryReviewer } from '../canopy-runtime/archive-recovery-reviewer';
import {
  type CanopyCallerDescriptor,
  WorktreeRecoveryListParamsSchema,
  WorktreeRecoveryFinishParamsSchema,
  WorktreeRecoverySetAsideParamsSchema,
  WorktreeRecoveryResolveParamsSchema,
} from '@canopy/protocol/canopy-core';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import type { DesktopIpcCallerResolver } from './file-tree';
import { WorktreeRecoveryRequestSchema } from '@canopy/protocol/remote-control/shell/worktree-discard-schemas';
import {
  IPC_CHANNELS,
  type ProjectDeletionDiscardDescribeRequest,
  type ProjectDeletionDiscardDescription,
  type WorktreeDiscardDescribeRequest,
  type WorktreeDiscardDescription,
  type WorktreeDiscardRequest,
  type WorktreeDiscardResult,
} from '@canopy/desktop-shared/types';
import { describeWorktreeDiscardThroughDaemon } from '../lib/daemon-worktree-discard-route';
import { describeProjectDeletion } from '../lib/managed-folder-confirmation';
import { assertWritableScope } from '../lib/read-only-scope';
import { validateId } from '../lib/validation';
import { withDiscardRecoveryDiagnosis } from '../lib/worktree-discard';
import { discardWorktreeFromInterface } from '../lib/worktree-discard-interface';
import { remoteBridgeRemovalCheck } from '../remote-control/host/removal-authorization';
import { registerIpcHandler } from './register';

function recoveryWriteCaller(
  caller: CanopyCallerDescriptor,
): CanopyCallerDescriptor {
  if (!isArchiveRecoveryReviewer(caller))
    throw canopyPermissionDeniedError(
      'Archive recovery requires a local user review.',
    );
  return { ...caller, grants: ['core.worktree.write'] };
}

export function registerWorktreeDiscardHandlers(runtime: {
  dispatcher: DesktopCanopyDispatcher;
  resolveCaller: DesktopIpcCallerResolver;
}): void {
  registerIpcHandler(
    IPC_CHANNELS.worktreeRecoveryResolve,
    async (event, request: unknown) =>
      runtime.dispatcher.instruction(
        'core.worktree.recovery.resolve',
        WorktreeRecoveryResolveParamsSchema.parse(request),
        { caller: recoveryWriteCaller(runtime.resolveCaller(event)) },
      ),
  );
  registerIpcHandler(
    IPC_CHANNELS.worktreeRecoveryFinish,
    async (event, request: unknown) =>
      runtime.dispatcher.instruction(
        'core.worktree.recovery.finish',
        WorktreeRecoveryFinishParamsSchema.parse(request),
        { caller: recoveryWriteCaller(runtime.resolveCaller(event)) },
      ),
  );
  registerIpcHandler(
    IPC_CHANNELS.worktreeRecoverySetAside,
    async (event, request: unknown) =>
      runtime.dispatcher.instruction(
        'core.worktree.recovery.setAside',
        WorktreeRecoverySetAsideParamsSchema.parse(request),
        { caller: recoveryWriteCaller(runtime.resolveCaller(event)) },
      ),
  );
  registerIpcHandler(
    IPC_CHANNELS.worktreeRecoveryList,
    async (event, request: unknown) =>
      runtime.dispatcher.query(
        'core.worktree.recovery.list',
        WorktreeRecoveryListParamsSchema.parse(request),
        {
          caller: runtime.resolveCaller(event),
        },
      ),
  );
  registerIpcHandler(
    IPC_CHANNELS.worktreeDiscardDescribe,
    async (
      _event,
      request: WorktreeDiscardDescribeRequest,
    ): Promise<WorktreeDiscardDescription> => {
      validateId(request.projectId, 'projectId');
      assertWritableScope(request.projectId);
      validateId(request.worktreeId, 'worktreeId');
      const recovery =
        request.recovery === undefined
          ? undefined
          : WorktreeRecoveryRequestSchema.parse(request.recovery);
      const description = describeWorktreeDiscardThroughDaemon(
        request.projectId,
        request.worktreeId,
        {
          ...(request.retainedArchives === true
            ? { retainedArchives: true }
            : {}),
          ...(recovery?.operationId !== undefined &&
          recovery.expectedCreatedAt !== null
            ? {
                review: {
                  operationId: recovery.operationId,
                  expectedCreatedAt: recovery.expectedCreatedAt,
                },
              }
            : {}),
        },
      );
      return recovery
        ? withDiscardRecoveryDiagnosis(
            request.projectId,
            request.worktreeId,
            recovery,
            description,
          )
        : description;
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.worktreeDiscard,
    async (
      event,
      request: WorktreeDiscardRequest,
    ): Promise<WorktreeDiscardResult> => {
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      validateId(request.projectId, 'projectId');
      assertWritableScope(request.projectId);
      validateId(request.worktreeId, 'worktreeId');
      if (typeof request.confirmation !== 'string' || !request.confirmation)
        throw new Error('A worktree discard requires its confirmation.');
      assertCanRemove?.();
      return discardWorktreeFromInterface({
        ...(assertCanRemove && { assertCanRemove }),
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        confirmation: request.confirmation,
        source: 'desktop-ui',
        ...(request.retainedArchives === true
          ? { retainedArchives: true }
          : {}),
      });
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceDeleteDiscardDescribe,
    async (
      _event,
      request: ProjectDeletionDiscardDescribeRequest,
    ): Promise<ProjectDeletionDiscardDescription> => {
      validateId(request.workspaceId, 'workspaceId');
      assertWritableScope(request.workspaceId);
      return request.retainedArchives === true
        ? describeProjectDeletion(request.workspaceId, {
            retainedArchives: true,
          })
        : describeProjectDeletion(request.workspaceId);
    },
  );
}

import {
  CORE_WORKTREE_SETUP_CALLER_REFUSED_CODE,
  type CORE_WORKTREE_SETUP_INSTRUCTIONS,
  type CoreWorktreeSetupCancelParams,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyDispatcherInstructionHandlerMap } from '../../runtime/types';
import { isCoreWorkspaceLifecycleCaller } from '../workspace/lifecycle-commands';

export type CoreWorktreeSetupHandlers = CanopyDispatcherInstructionHandlerMap<
  typeof CORE_WORKTREE_SETUP_INSTRUCTIONS
>;

export interface CoreWorktreeSetupHost {
  cancelSetup(target: CoreWorktreeSetupCancelParams): Promise<void>;
}

export const CORE_WORKTREE_SETUP_CANCEL_CALLER_REFUSED_MESSAGE =
  "This caller cannot stop a worktree's setup here.";

export function createCoreWorktreeSetupHandlers(
  host: CoreWorktreeSetupHost,
): CoreWorktreeSetupHandlers {
  return {
    'core.worktree.setup.cancel': async (params, context) => {
      if (!isCoreWorkspaceLifecycleCaller(context.caller))
        throw new CanopyOperationError({
          kind: 'permission_denied',
          message: CORE_WORKTREE_SETUP_CANCEL_CALLER_REFUSED_MESSAGE,
          code: CORE_WORKTREE_SETUP_CALLER_REFUSED_CODE,
          details: { reason: 'caller-refused' },
          retry: { kind: 'never' },
        });
      await host.cancelSetup({
        workspaceId: params.workspaceId,
        worktreeId: params.worktreeId,
      });
      return {};
    },
  };
}

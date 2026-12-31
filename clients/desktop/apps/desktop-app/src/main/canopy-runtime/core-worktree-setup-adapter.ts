import {
  createCoreWorktreeSetupHandlers,
  type CoreWorktreeSetupHost,
} from '@canopy/core-runtime/node/worktree/setup-cancel';
import {
  CoreWorktreeSetupCancelParamsSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { ScriptCompleteEvent } from '@canopy/desktop-shared/types';
import type {
  DesktopCanopyDispatcher,
  DesktopDomainAdapter,
} from './desktop-runtime';
import {
  answerWorkspaceLifecycleProjection,
  projectWorkspaceLifecycleCommand,
  takeWorkspaceLifecycleProjection,
} from './workspace-lifecycle-dispatch';

async function cancelSetup(
  target: { workspaceId: string; worktreeId: string },
  onRendererComplete?: (event: ScriptCompleteEvent) => void,
): Promise<void> {
  const { cancelWorktreeSetup } = await import('../services/scripts-service');
  await cancelWorktreeSetup(
    { projectId: target.workspaceId, worktreeId: target.worktreeId },
    onRendererComplete ? { onRendererComplete } : {},
  );
}

export const desktopWorktreeSetupHost: CoreWorktreeSetupHost = {
  async cancelSetup(target) {
    const projection = takeWorkspaceLifecycleProjection(
      'core.worktree.setup.cancel',
    );
    if (projection) await answerWorkspaceLifecycleProjection(projection);
    else await cancelSetup(target);
  },
};

export function createCoreWorktreeSetupAdapter(): DesktopDomainAdapter {
  const handlers = createCoreWorktreeSetupHandlers(desktopWorktreeSetupHost);
  return {
    instructions: {
      'core.worktree.setup.cancel': handlers['core.worktree.setup.cancel'],
    },
  };
}

export function projectWorktreeSetupCancel(
  target: {
    dispatcher: Pick<DesktopCanopyDispatcher, 'instruction'>;
    caller: CanopyCallerDescriptor;
  },
  request: { projectId: string; worktreeId: string },
  onRendererComplete: (event: ScriptCompleteEvent) => void,
): Promise<void> {
  const workspaceTarget = {
    workspaceId: request.projectId,
    worktreeId: request.worktreeId,
  };
  const run = (): Promise<void> =>
    cancelSetup(workspaceTarget, onRendererComplete);
  const params = CoreWorktreeSetupCancelParamsSchema.safeParse(workspaceTarget);
  if (!params.success) return run();
  return projectWorkspaceLifecycleCommand(
    'core.worktree.setup.cancel',
    () =>
      target.dispatcher.instruction('core.worktree.setup.cancel', params.data, {
        caller: { ...target.caller, grants: ['core.worktree.write'] },
      }),
    run,
  );
}

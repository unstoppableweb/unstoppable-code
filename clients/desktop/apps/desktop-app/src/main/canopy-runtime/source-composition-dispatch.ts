import { randomUUID } from 'node:crypto';
import {
  CoreWorkspaceCompositionPromoteParamsSchema,
  CoreWorkspaceSourceChangesApplyParamsSchema,
  CoreWorkspaceTypeConvertParamsSchema,
  CoreWorktreeBranchRenameParamsSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { CoreSourceCompositionCommandName } from '@canopy/core-runtime/node/workspace/source-composition-commands';
import type {
  ProjectApplySourceChangesRequest,
  WorkspaceApplySourceChangesRequest,
} from '@canopy/desktop-shared/types';
import {
  projectWorkspaceLifecycleCommand,
  type WorkspaceLifecycleProjectionTarget,
} from './workspace-lifecycle-dispatch';

type ProjectedOperation = Exclude<
  CoreSourceCompositionCommandName,
  | 'core.workspace.composition.combine'
  | 'core.workspace.composition.split'
  | 'core.workspace.composition.retry'
>;

function project<T>(
  operation: ProjectedOperation,
  run: () => Promise<T>,
  dispatch: () => Promise<unknown>,
): Promise<T> {
  return projectWorkspaceLifecycleCommand(operation, dispatch, run);
}

function withGrant(
  caller: CanopyCallerDescriptor,
  grant: 'core.workspace.write' | 'core.worktree.write',
): CanopyCallerDescriptor {
  return { ...caller, grants: [grant] };
}

export function wireSourceChanges(
  workspaceId: string,
  request:
    | WorkspaceApplySourceChangesRequest
    | ProjectApplySourceChangesRequest,
): Record<string, unknown> {
  const common = {
    workspaceId,
    target: request.target,
    ...(request.startPage !== undefined && { startPage: request.startPage }),
  };
  if ('projectId' in request)
    return {
      ...common,
      ...(request.scripts !== undefined && { scripts: request.scripts }),
      ...(request.hooks !== undefined && { hooks: request.hooks }),
      ...(request.plugins !== undefined && { plugins: request.plugins }),
    };
  return {
    ...common,
    ...(request.workspaceScripts !== undefined && {
      scripts: request.workspaceScripts,
    }),
    ...(request.workspaceHooks !== undefined && {
      hooks: request.workspaceHooks,
    }),
    ...(request.workspacePlugins !== undefined && {
      plugins: request.workspacePlugins,
    }),
    ...(request.claudeMd !== undefined && { claudeMd: request.claudeMd }),
    ...(request.repoScriptChanges !== undefined && {
      repoScriptChanges: request.repoScriptChanges,
    }),
    ...(request.repoHookChanges !== undefined && {
      repoHookChanges: request.repoHookChanges,
    }),
    ...(request.repoAdds !== undefined && {
      repoAdds: request.repoAdds.map((add) => ({
        ...(add.repoId !== undefined && { repoId: add.repoId }),
        repoName: add.repoName,
        remoteUrl: add.remoteUrl,
        ...(add.scripts !== undefined && { scripts: add.scripts }),
        ...(add.hooks !== undefined && { hooks: add.hooks }),
      })),
    }),
    ...(request.repoRemovals !== undefined && {
      repoRemovals: request.repoRemovals,
    }),
  };
}

export interface ProjectedSourceCompositionCommands {
  convertType<T>(
    request: {
      workspaceId: string;
      targetType: 'multi-repo' | 'single-repo';
      claudeMdMode?: 'replace' | 'update' | 'unchanged';
    },
    run: () => Promise<T>,
  ): Promise<T>;
  applySourceChanges<T>(
    workspaceId: string,
    request:
      | WorkspaceApplySourceChangesRequest
      | ProjectApplySourceChangesRequest,
    run: () => Promise<T>,
  ): Promise<T>;
  promote<T>(
    request: { workspaceId: string; name: string },
    run: () => Promise<T>,
  ): Promise<T>;
  renameBranch<T>(
    request: {
      workspaceId: string;
      worktreeId: string;
      repoId?: string;
      newBranchName: string;
    },
    run: () => Promise<T>,
  ): Promise<T>;
}

export function projectedSourceCompositionCommands(
  target: WorkspaceLifecycleProjectionTarget,
): ProjectedSourceCompositionCommands {
  const { dispatcher } = target;
  const workspaceCaller = withGrant(target.caller, 'core.workspace.write');
  return {
    convertType(request, run) {
      const key = randomUUID();
      const params = CoreWorkspaceTypeConvertParamsSchema.safeParse({
        workspaceId: request.workspaceId,
        targetKind:
          request.targetType === 'multi-repo' ? 'multi_repo' : 'single_repo',
        ...(request.claudeMdMode !== undefined && {
          claudeMdMode: request.claudeMdMode,
        }),
        _meta: { idempotencyKey: key },
      });
      if (!params.success) return run();
      return project('core.workspace.type.convert', run, () =>
        dispatcher.instruction('core.workspace.type.convert', params.data, {
          caller: workspaceCaller,
          metadata: { idempotencyKey: key },
        }),
      );
    },
    applySourceChanges(workspaceId, request, run) {
      const key = randomUUID();
      const params = CoreWorkspaceSourceChangesApplyParamsSchema.safeParse({
        ...wireSourceChanges(workspaceId, request),
        _meta: { idempotencyKey: key },
      });
      if (!params.success) return run();
      return project('core.workspace.sourceChanges.apply', run, () =>
        dispatcher.instruction(
          'core.workspace.sourceChanges.apply',
          params.data,
          { caller: workspaceCaller, metadata: { idempotencyKey: key } },
        ),
      );
    },
    promote(request, run) {
      const key = randomUUID();
      const params = CoreWorkspaceCompositionPromoteParamsSchema.safeParse({
        workspaceId: request.workspaceId,
        expectedRevision: 0,
        name: request.name,
        _meta: { idempotencyKey: key },
      });
      if (!params.success) return run();
      return project('core.workspace.composition.promote', run, () =>
        dispatcher.instruction(
          'core.workspace.composition.promote',
          params.data,
          { caller: workspaceCaller, metadata: { idempotencyKey: key } },
        ),
      );
    },
    renameBranch(request, run) {
      const key = randomUUID();
      const params = CoreWorktreeBranchRenameParamsSchema.safeParse({
        workspaceId: request.workspaceId,
        worktreeId: request.worktreeId,
        ...(request.repoId !== undefined && { repoId: request.repoId }),
        branchName: request.newBranchName,
        _meta: { idempotencyKey: key },
      });
      if (!params.success) return run();
      return project('core.worktree.branch.rename', run, () =>
        dispatcher.instruction('core.worktree.branch.rename', params.data, {
          caller: withGrant(target.caller, 'core.worktree.write'),
          metadata: { idempotencyKey: key },
        }),
      );
    },
  };
}

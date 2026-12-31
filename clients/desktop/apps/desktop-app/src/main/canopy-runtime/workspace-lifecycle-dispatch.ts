import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import {
  ArchiveContainerUpdateParamsSchema,
  CORE_WORKSPACE_METADATA_GRANTS,
  CoreArchiveContainerRestoreParamsSchema,
  CoreWorkspaceCreateParamsSchema,
  CoreWorkspaceDeleteParamsSchema,
  CoreWorkspaceImportParamsSchema,
  CoreWorktreeArchiveParamsSchema,
  CoreWorktreeCreateParamsSchema,
  CoreWorktreeDeleteParamsSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { redactRemoteUrlCredentials } from '../lib/git-clone-progress';
import { runWithWorktreeCreateCaller } from '../lib/daemon-worktree-create-route';
import type { DesktopCanopyDispatcher } from './desktop-runtime';

type LifecycleOperation =
  | 'core.workspace.create'
  | 'core.workspace.import'
  | 'core.worktree.create'
  | 'core.worktree.archive'
  | 'core.worktree.delete'
  | 'core.workspace.delete'
  | 'core.archive.container.restore'
  | 'core.archive.container.update'
  | 'core.workspace.type.convert'
  | 'core.workspace.sourceChanges.apply'
  | 'core.workspace.composition.promote'
  | 'core.worktree.branch.rename'
  | 'core.worktree.setup.cancel';

export interface WorkspaceLifecycleProjection {
  readonly run: () => Promise<unknown>;
  failure?: { readonly error: unknown };
}

type ProjectionSlots = Partial<
  Record<LifecycleOperation, WorkspaceLifecycleProjection>
>;

const projections = new AsyncLocalStorage<ProjectionSlots>();

export function takeWorkspaceLifecycleProjection(
  operation: LifecycleOperation,
): WorkspaceLifecycleProjection | undefined {
  const slots = projections.getStore();
  const projection = slots?.[operation];
  if (slots) delete slots[operation];
  return projection;
}

export class WorkspaceLifecycleProjectionAnswered extends Error {
  constructor() {
    super('The IPC projection answered from its host request.');
    this.name = 'WorkspaceLifecycleProjectionAnswered';
  }
}

export async function answerWorkspaceLifecycleProjection(
  projection: WorkspaceLifecycleProjection,
): Promise<never> {
  try {
    await projection.run();
  } catch (error) {
    projection.failure = { error };
    throw error;
  }
  throw new WorkspaceLifecycleProjectionAnswered();
}

function hostError(error: unknown): unknown {
  return error instanceof CanopyOperationError &&
    error.runtimeCause instanceof Error
    ? error.runtimeCause
    : error;
}

export interface WorkspaceLifecycleProjectionTarget {
  dispatcher: Pick<DesktopCanopyDispatcher, 'instruction'>;
  caller: CanopyCallerDescriptor;
}

type LifecycleGrant =
  | 'core.workspace.write'
  | 'core.worktree.write'
  | 'core.archive.write';

function withGrant(
  caller: CanopyCallerDescriptor,
  grant: LifecycleGrant,
): CanopyCallerDescriptor {
  return { ...caller, grants: [grant] };
}

export interface ProjectedArchiveRequest {
  workspaceId: string;
  worktreeId: string;
  lockAfterArchive?: boolean;
  deleteWithoutRetentionIfMissing?: boolean;
}

export interface ProjectedWorkspaceLifecycleCommands {
  createWorkspace<T>(
    request: { name: string; workspaceKind: 'single_repo' | 'multi_repo' },
    run: () => Promise<T>,
  ): Promise<T>;
  importFolder<T>(folderPath: string, run: () => Promise<T>): Promise<T>;
  importRemote<T>(
    request: { remoteUrl: string; name: string },
    run: () => Promise<T>,
  ): Promise<T>;
  createWorktree<T>(
    request: {
      workspaceId: string;
      branchName?: string;
      existingBranch?: string;
      suggestedBranch?: string;
      baseBranch?: string;
      baseWorktreeId?: string;
      sidebarItemGroupId?: string;
      worktreeId?: string;
    },
    run: () => Promise<T>,
  ): Promise<T>;
  archiveWorktree<T>(
    request: ProjectedArchiveRequest,
    run: () => Promise<T>,
  ): Promise<T>;
  deleteWorkspace<T>(
    request: { workspaceId: string },
    run: () => Promise<T>,
  ): Promise<T>;
  restoreArchive<T>(
    request: { workspaceId: string; containerId: string },
    run: () => Promise<T>,
  ): Promise<T>;
}

export async function projectWorkspaceLifecycleCommand<T>(
  operation: LifecycleOperation,
  dispatch: () => Promise<unknown>,
  run: () => Promise<T>,
): Promise<T> {
  let answered: { readonly value: T } | undefined;
  const projection: WorkspaceLifecycleProjection = {
    run: async () => {
      const value = await run();
      answered = { value };
    },
  };
  try {
    await projections.run({ [operation]: projection }, dispatch);
  } catch (error) {
    if (answered) return answered.value;
    if (projection.failure) throw projection.failure.error;
    throw hostError(error);
  }
  throw new Error('The workspace lifecycle projection did not answer.');
}

interface DispatchOptions {
  caller: CanopyCallerDescriptor;
  metadata?: { idempotencyKey: string };
}

export function projectedWorkspaceLifecycleCommands(
  target: WorkspaceLifecycleProjectionTarget,
): ProjectedWorkspaceLifecycleCommands {
  const { dispatcher } = target;
  const options = (
    grant: LifecycleGrant,
    idempotencyKey: string,
  ): DispatchOptions => ({
    caller: withGrant(target.caller, grant),
    metadata: { idempotencyKey },
  });
  return {
    createWorkspace(request, run) {
      const idempotencyKey = randomUUID();
      const params = CoreWorkspaceCreateParamsSchema.safeParse({
        name: request.name,
        source: { kind: 'empty', workspaceKind: request.workspaceKind },
        temporary: false,
        _meta: { idempotencyKey },
      });
      if (!params.success) return run();
      return projectWorkspaceLifecycleCommand(
        'core.workspace.create',
        () =>
          dispatcher.instruction(
            'core.workspace.create',
            params.data,
            options(CORE_WORKSPACE_METADATA_GRANTS.write, idempotencyKey),
          ),
        run,
      );
    },
    importFolder(folderPath, run) {
      const idempotencyKey = randomUUID();
      const params = CoreWorkspaceImportParamsSchema.safeParse({
        source: { kind: 'local_picker_selection', selectionId: randomUUID() },
        name: basename(folderPath),
        _meta: { idempotencyKey },
      });
      if (!params.success) return run();
      return projectWorkspaceLifecycleCommand(
        'core.workspace.import',
        () =>
          dispatcher.instruction(
            'core.workspace.import',
            params.data,
            options(CORE_WORKSPACE_METADATA_GRANTS.write, idempotencyKey),
          ),
        run,
      );
    },
    importRemote(request, run) {
      const idempotencyKey = randomUUID();
      const params = CoreWorkspaceImportParamsSchema.safeParse({
        source: {
          kind: 'git_url',
          value: redactRemoteUrlCredentials(request.remoteUrl),
        },
        name: request.name,
        _meta: { idempotencyKey },
      });
      if (!params.success) return run();
      return projectWorkspaceLifecycleCommand(
        'core.workspace.import',
        () =>
          dispatcher.instruction(
            'core.workspace.import',
            params.data,
            options(CORE_WORKSPACE_METADATA_GRANTS.write, idempotencyKey),
          ),
        run,
      );
    },
    createWorktree(request, run) {
      const idempotencyKey = randomUUID();
      const {
        workspaceId,
        branchName,
        existingBranch,
        suggestedBranch,
        baseBranch,
        baseWorktreeId,
        sidebarItemGroupId,
        worktreeId,
      } = request;
      const params = CoreWorktreeCreateParamsSchema.safeParse({
        workspaceId,
        ...(branchName !== undefined && { branch: branchName }),
        ...(existingBranch !== undefined && { existingBranch }),
        ...(suggestedBranch !== undefined && { suggestedBranch }),
        ...(baseBranch !== undefined && { baseBranch }),
        ...(baseWorktreeId !== undefined && { baseWorktreeId }),
        ...(sidebarItemGroupId !== undefined && { sidebarItemGroupId }),
        ...(worktreeId !== undefined && { worktreeId }),
        _meta: { idempotencyKey },
      });
      if (!params.success) return run();
      return projectWorkspaceLifecycleCommand(
        'core.worktree.create',
        () =>
          dispatcher.instruction(
            'core.worktree.create',
            params.data,
            options('core.worktree.write', idempotencyKey),
          ),
        () => runWithWorktreeCreateCaller(target.caller, run),
      );
    },
    archiveWorktree(request, run) {
      if (
        request.lockAfterArchive !== true ||
        request.deleteWithoutRetentionIfMissing === true
      ) {
        const idempotencyKey = randomUUID();
        const params = CoreWorktreeDeleteParamsSchema.safeParse({
          scope: { workspaceId: request.workspaceId },
          worktreeId: request.worktreeId,
          expectedRevision: 0,
          _meta: { idempotencyKey },
        });
        if (!params.success) return run();
        return projectWorkspaceLifecycleCommand(
          'core.worktree.delete',
          () =>
            dispatcher.instruction(
              'core.worktree.delete',
              params.data,
              options('core.worktree.write', idempotencyKey),
            ),
          run,
        );
      }
      const params = CoreWorktreeArchiveParamsSchema.safeParse({
        scope: { workspaceId: request.workspaceId },
        worktreeId: request.worktreeId,
        expectedRevision: 0,
        archived: true,
      });
      if (!params.success) return run();
      return projectWorkspaceLifecycleCommand(
        'core.worktree.archive',
        () =>
          dispatcher.instruction('core.worktree.archive', params.data, {
            caller: withGrant(target.caller, 'core.worktree.write'),
          }),
        run,
      );
    },
    deleteWorkspace(request, run) {
      const idempotencyKey = randomUUID();
      const params = CoreWorkspaceDeleteParamsSchema.safeParse({
        workspaceId: request.workspaceId,
        expectedRevision: 0,
        _meta: { idempotencyKey },
      });
      if (!params.success) return run();
      return projectWorkspaceLifecycleCommand(
        'core.workspace.delete',
        () =>
          dispatcher.instruction(
            'core.workspace.delete',
            params.data,
            options(CORE_WORKSPACE_METADATA_GRANTS.write, idempotencyKey),
          ),
        run,
      );
    },
    restoreArchive(request, run) {
      const idempotencyKey = randomUUID();
      const params = CoreArchiveContainerRestoreParamsSchema.safeParse({
        archiveId: request.containerId,
        expectedRevision: 0,
        destinationScope: { workspaceId: request.workspaceId },
        conflictPolicy: 'fail',
        _meta: { idempotencyKey },
      });
      if (!params.success) return run();
      return projectWorkspaceLifecycleCommand(
        'core.archive.container.restore',
        () =>
          dispatcher.instruction(
            'core.archive.container.restore',
            params.data,
            options('core.archive.write', idempotencyKey),
          ),
        run,
      );
    },
  };
}

export function projectArchiveContainerUpdate<T>(
  target: WorkspaceLifecycleProjectionTarget,
  request: { workspaceId: string; containerId: string; locked: boolean },
  run: () => Promise<T>,
): Promise<T> {
  const idempotencyKey = randomUUID();
  const params = ArchiveContainerUpdateParamsSchema.safeParse({
    workspaceId: request.workspaceId,
    archiveId: request.containerId,
    locked: request.locked,
    _meta: { idempotencyKey },
  });
  if (!params.success) return run();
  return projectWorkspaceLifecycleCommand(
    'core.archive.container.update',
    () =>
      target.dispatcher.instruction(
        'core.archive.container.update',
        params.data,
        {
          caller: withGrant(target.caller, 'core.archive.write'),
          metadata: { idempotencyKey },
        },
      ),
    run,
  );
}

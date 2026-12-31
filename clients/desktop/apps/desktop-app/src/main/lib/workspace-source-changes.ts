import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { SourceChangeGit } from '../canopy-runtime/worker-git-worktree-adapter';
import type { BrowserWindow } from 'electron';
import { z } from 'zod';
import { runW5BoundaryOperation } from './w5-boundary-operation';
import {
  checkW5CompositionRevisions,
  decodeW5CompositionOutcome,
  type W5CompositionOptions,
} from './w5-composition-operation';
import {
  W5FileWriteRefusedError,
  W5RevisionConflictError,
} from './w5-commit-log-file-store';
import { currentW5CommitScope, type W5CommitOptions } from './w5-commit-scope';
import {
  WORKSPACE_MANIFEST_STORAGE,
  WORKTREE_LIST_STORAGE,
  withStorageAdmission,
} from './w5-storage';
import { WorkspaceSourceChangesRefusedError } from './workspace-source-change-refusal';
import type {
  ProjectApplySourceChangesRequest,
  ProjectApplySourceChangesResponse,
  ProjectSourceChangesAppliedEvent,
  WorkspaceApplySourceChangesRequest,
  WorkspaceApplySourceChangesResponse,
  WorkspaceSourceChangesAppliedEvent,
} from '@canopy/desktop-shared/types';
import { applyProjectSourceChangesToWorktree } from './project-source-change-apply';
import { validateId } from './validation';
import { applyWorkspaceSourceChangesToWorktree } from './workspace-source-change-apply';
import { w5LifecycleReceiptCaller, type W5WireCall } from './w5-wire-call';

export {
  WorkspaceSourceChangesRefusedError,
  type WorkspaceSourceChangesRefusal,
} from './workspace-source-change-refusal';

interface SourceChangesHost<Event> {
  caller?: CanopyCallerDescriptor;
  getWindow: () => BrowserWindow | null;
  git: SourceChangeGit;
  onApplied?: (event: Event) => void;
}

export type WorkspaceSourceChangesRequest = W5CompositionOptions & {
  wireCall?: W5WireCall;
} & (
    | ({
        kind: 'workspace';
        source: 'workspace_settings';
        request: WorkspaceApplySourceChangesRequest;
      } & SourceChangesHost<WorkspaceSourceChangesAppliedEvent>)
    | ({
        kind: 'project';
        source: 'project_settings';
        request: ProjectApplySourceChangesRequest;
      } & SourceChangesHost<ProjectSourceChangesAppliedEvent>)
  );

export interface SourceChangesTransition<Result> {
  commit: W5CommitOptions;
  beforeEffects?: () => void;
  confirmEffectsAbsent?: (error: Error) => Error;
  complete: (result: Result) => Promise<Result>;
}

const projectOutcomeSchema = z.object({
  worktreeId: z.string(),
  branchName: z.string(),
  createdWorktree: z.boolean(),
  referenceRepoPath: z.string().optional(),
});
const workspaceOutcomeSchema = projectOutcomeSchema.extend({
  localRepoBindingsUpdated: z.boolean(),
});

export function applySourceChanges(
  request: Extract<WorkspaceSourceChangesRequest, { kind: 'workspace' }>,
): Promise<WorkspaceApplySourceChangesResponse>;
export function applySourceChanges(
  request: Extract<WorkspaceSourceChangesRequest, { kind: 'project' }>,
): Promise<ProjectApplySourceChangesResponse>;
export async function applySourceChanges(
  request: WorkspaceSourceChangesRequest,
): Promise<
  WorkspaceApplySourceChangesResponse | ProjectApplySourceChangesResponse
> {
  const workspaceId =
    request.kind === 'workspace'
      ? request.request.workspaceId
      : request.request.projectId;
  validateId(
    workspaceId,
    request.kind === 'workspace' ? 'workspaceId' : 'projectId',
  );
  if (request.request.target.mode === 'existing')
    validateId(request.request.target.worktreeId, 'worktreeId');
  if (
    request.idempotencyKey === undefined &&
    request.expectedRevisions === undefined
  )
    return applySourceChangesAdmitted(request);
  if (currentW5CommitScope())
    throw new WorkspaceSourceChangesRefusedError(
      'invalid-request',
      'Standalone source-change revision or retry options cannot join a parent commit',
    );
  return runW5BoundaryOperation<
    WorkspaceApplySourceChangesResponse | ProjectApplySourceChangesResponse
  >(
    {
      operation: 'core.workspace.sourceChanges.apply',
      caller: w5LifecycleReceiptCaller(
        'workspace-source-changes',
        request.wireCall,
      ),
      idempotencyKey: request.idempotencyKey,
      admit: request.wireCall?.admit,
      hold: (run) =>
        withStorageAdmission(
          [WORKSPACE_MANIFEST_STORAGE, WORKTREE_LIST_STORAGE],
          run,
        ),
      parameters: {
        kind: request.kind,
        source: request.source,
        request: request.request,
      },
      recheckAtOutcome: true,
      isPreEffectRefusal: (error) =>
        error instanceof WorkspaceSourceChangesRefusedError ||
        error instanceof W5RevisionConflictError ||
        error instanceof W5FileWriteRefusedError,
    },
    (outcome) =>
      decodeW5CompositionOutcome(
        request.kind === 'workspace'
          ? workspaceOutcomeSchema
          : projectOutcomeSchema,
        outcome,
      ),
    async (commit, attempt, complete) => {
      commit.expectedRevisions = request.expectedRevisions;
      await checkW5CompositionRevisions(commit);
      return applySourceChangesAdmitted(request, {
        commit,
        beforeEffects: attempt?.beforeEffects,
        confirmEffectsAbsent: attempt?.confirmEffectsAbsent,
        complete,
      });
    },
  );
}

async function applySourceChangesAdmitted(
  request: WorkspaceSourceChangesRequest,
  transition?: SourceChangesTransition<
    WorkspaceApplySourceChangesResponse | ProjectApplySourceChangesResponse
  >,
): Promise<
  WorkspaceApplySourceChangesResponse | ProjectApplySourceChangesResponse
> {
  if (request.kind === 'workspace') {
    const change = request.request;
    if (!transition)
      return applyWorkspaceSourceChangesToWorktree(
        change,
        request.getWindow,
        request.git,
        request.onApplied,
        undefined,
        request.caller,
      );
    return applyWorkspaceSourceChangesToWorktree(
      change,
      request.getWindow,
      request.git,
      request.onApplied,
      {
        ...transition,
        complete: async (
          result,
        ): Promise<WorkspaceApplySourceChangesResponse> => {
          const saved = await transition.complete(result);
          return decodeW5CompositionOutcome(workspaceOutcomeSchema, saved);
        },
      },
    );
  }
  const change = request.request;
  if (!transition)
    return applyProjectSourceChangesToWorktree(
      change,
      request.getWindow,
      request.git,
      request.onApplied,
      undefined,
      request.caller,
    );
  return applyProjectSourceChangesToWorktree(
    change,
    request.getWindow,
    request.git,
    request.onApplied,
    transition,
  );
}

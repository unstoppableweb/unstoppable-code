import {
  impliedTargetContexts,
  isAutomationPipelineTargetKind,
  intersectTargetContexts,
  validateSharedAutomationTargetRequirement,
  type AutomationPipelineTargetKind,
  type SharedAutomationActionType,
  type SharedAutomationTargetRequirement,
  type TargetContext,
} from '@canopy/protocol/automations';
import { executionContextSatisfies, normalizePipelineScopes } from './scope';
import type { PipelineExecutionScope } from '@canopy/protocol/pipelines';

export type AutomationPipelineResolution =
  | { status: 'resolved'; scopes: unknown }
  | { status: 'pending' }
  | { status: 'error'; error: string };

export type AutomationTargetResolution =
  | { status: 'resolved'; contexts: TargetContext[] }
  | { status: 'pending'; contexts: TargetContext[] }
  | { status: 'error'; contexts: TargetContext[]; error: string };

export type AutomationDestinationKind = AutomationPipelineTargetKind;
export type AutomationDestinationProjectKind =
  | 'cowork'
  | 'single-repo'
  | 'multi-repo';

export const PIPELINE_TARGET_NO_PROJECT_SCOPE_ERROR =
  "This workflow can't run without a project. Choose a workflow that runs with no project, or choose a project.";
export const PIPELINE_TARGET_REQUIREMENT_GLOBAL_ERROR =
  "A workflow schedule with no project can't limit where it runs. Remove the run restriction or choose a project.";

export const PIPELINE_TARGET_KIND_ERROR =
  'Pipeline automation target.kind must be global, new_worktree, task, or project.';
export const PIPELINE_TARGET_TASK_ID_ERROR =
  'Pipeline automation target task requires a taskId.';
export const PIPELINE_TARGET_WORKSPACE_REQUIRED_ERROR =
  'Worktree pipeline action requires a workspaceId.';
export const PIPELINE_TARGET_GLOBAL_PROJECT_FIELDS_ERROR =
  "A workflow schedule with no project can't name a worktree, repository, or project file.";
export const PIPELINE_TARGET_GLOBAL_PROJECT_PIPELINE_ERROR =
  'Project workflows need a project. Choose another workflow or a project destination.';
export const PIPELINE_TARGET_BASE_WORKTREE_ERROR =
  'baseWorktreeId only applies when each run creates a new worktree.';
export const PIPELINE_TARGET_TASK_MISSING_ERROR =
  'This task is no longer available. Choose another task.';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function automationPipelineTargetError(
  action: Record<string, unknown>,
): string | null {
  const target = action.target;
  if (target === undefined) {
    return isNonEmptyString(action.workspaceId)
      ? null
      : PIPELINE_TARGET_WORKSPACE_REQUIRED_ERROR;
  }
  if (
    !isPlainObject(target) ||
    !isAutomationPipelineTargetKind(target.kind) ||
    Object.keys(target).some(
      (key) => key !== 'kind' && !(target.kind === 'task' && key === 'taskId'),
    )
  ) {
    return PIPELINE_TARGET_KIND_ERROR;
  }
  if (target.kind === 'global') {
    if (
      action.workspaceId !== undefined &&
      typeof action.workspaceId !== 'string'
    ) {
      return PIPELINE_TARGET_WORKSPACE_REQUIRED_ERROR;
    }
    if (
      action.baseWorktreeId !== undefined ||
      action.repoId !== undefined ||
      action.projectPipelineFilename !== undefined
    ) {
      return PIPELINE_TARGET_GLOBAL_PROJECT_FIELDS_ERROR;
    }
    if (action.pipelineSource === 'project') {
      return PIPELINE_TARGET_GLOBAL_PROJECT_PIPELINE_ERROR;
    }
    return null;
  }
  if (target.kind === 'task' && !isNonEmptyString(target.taskId)) {
    return PIPELINE_TARGET_TASK_ID_ERROR;
  }
  if (!isNonEmptyString(action.workspaceId)) {
    return PIPELINE_TARGET_WORKSPACE_REQUIRED_ERROR;
  }
  if (target.kind !== 'new_worktree' && action.baseWorktreeId !== undefined) {
    return PIPELINE_TARGET_BASE_WORKTREE_ERROR;
  }
  return null;
}

export function automationDestinationExecutionScope(
  destination: AutomationDestinationKind | undefined,
  projectKind: AutomationDestinationProjectKind | undefined,
): PipelineExecutionScope {
  switch (destination) {
    case 'global':
      return 'global';
    case 'project':
      return 'directory';
    case 'new_worktree':
      return 'worktree';
    case 'task':
    case undefined:
      return projectKind === 'cowork' ? 'directory' : 'worktree';
  }
}

export function pipelineSupportsAutomationDestination(
  scopes: readonly PipelineExecutionScope[],
  destination: AutomationDestinationKind | undefined,
  projectKind: AutomationDestinationProjectKind | undefined,
): boolean {
  if (destination === 'new_worktree' && projectKind === 'cowork') return false;
  return executionContextSatisfies(
    scopes,
    automationDestinationExecutionScope(destination, projectKind),
  );
}

function globalTargetRequirement(
  requirement: SharedAutomationTargetRequirement | undefined,
  pipeline: AutomationPipelineResolution | undefined,
): AutomationTargetResolution {
  if (requirement !== undefined)
    return {
      status: 'error',
      contexts: [],
      error: PIPELINE_TARGET_REQUIREMENT_GLOBAL_ERROR,
    };
  if (!pipeline || pipeline.status === 'pending')
    return { status: 'pending', contexts: [] };
  if (pipeline.status === 'error') return { ...pipeline, contexts: [] };
  try {
    return pipelineSupportsAutomationDestination(
      normalizePipelineScopes(pipeline.scopes, 'Pipeline'),
      'global',
      undefined,
    )
      ? { status: 'resolved', contexts: [] }
      : {
          status: 'error',
          contexts: [],
          error: PIPELINE_TARGET_NO_PROJECT_SCOPE_ERROR,
        };
  } catch (error) {
    return {
      status: 'error',
      contexts: [],
      error:
        error instanceof Error
          ? error.message
          : 'Workflow scopes could not be verified.',
    };
  }
}

function destinationTargetContexts(
  scopes: readonly PipelineExecutionScope[],
  destination: AutomationDestinationKind | undefined,
): TargetContext[] {
  if (destination === undefined) return pipelineScopeTargetContexts(scopes);
  const contexts: TargetContext[] = [];
  if (pipelineSupportsAutomationDestination(scopes, destination, 'cowork'))
    contexts.push('cowork');
  if (pipelineSupportsAutomationDestination(scopes, destination, 'single-repo'))
    contexts.push('worktree');
  return contexts;
}

export function pipelineScopeTargetContexts(
  scopes: readonly PipelineExecutionScope[],
): TargetContext[] {
  const contexts: TargetContext[] = [];
  if (executionContextSatisfies(scopes, 'directory')) contexts.push('cowork');
  if (executionContextSatisfies(scopes, 'worktree')) contexts.push('worktree');
  return contexts;
}

export function resolveAutomationTargetRequirement(
  action: SharedAutomationActionType,
  requirement?: SharedAutomationTargetRequirement,
  pipeline?: AutomationPipelineResolution,
  destination?: AutomationDestinationKind,
): AutomationTargetResolution {
  if (action === 'worktree_pipeline' && destination === 'global')
    return globalTargetRequirement(requirement, pipeline);
  const implied = impliedTargetContexts(action);
  if (requirement !== undefined) {
    const validated = validateSharedAutomationTargetRequirement(
      requirement,
      action,
    );
    if (!validated.ok)
      return { status: 'error', contexts: [], error: validated.error };
  }
  const contexts = intersectTargetContexts(
    implied,
    requirement?.contexts ?? implied,
    destination === 'new_worktree' ? ['worktree'] : implied,
  );
  if (action !== 'worktree_pipeline') return { status: 'resolved', contexts };
  if (!pipeline || pipeline.status === 'pending')
    return { status: 'pending', contexts };
  if (pipeline.status === 'error') return { ...pipeline, contexts };
  try {
    const effective = intersectTargetContexts(
      contexts,
      destinationTargetContexts(
        normalizePipelineScopes(pipeline.scopes, 'Pipeline'),
        destination,
      ),
    );
    return effective.length > 0
      ? { status: 'resolved', contexts: effective }
      : {
          status: 'error',
          contexts: [],
          error:
            'This workflow has no compatible schedule target. Choose another workflow or edit its target requirement.',
        };
  } catch (error) {
    return {
      status: 'error',
      contexts,
      error:
        error instanceof Error
          ? error.message
          : 'Workflow scopes could not be verified.',
    };
  }
}

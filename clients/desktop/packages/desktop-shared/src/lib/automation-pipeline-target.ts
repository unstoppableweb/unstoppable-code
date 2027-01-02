import { CHAT_LABEL, WORKTREE_UNIT_LABEL } from '@canopy/protocol/ui-labels';
import type { AutomationAction, WorkspaceType } from '../types';

export {
  automationPipelineTargetError,
  PIPELINE_TARGET_BASE_WORKTREE_ERROR,
  PIPELINE_TARGET_GLOBAL_PROJECT_FIELDS_ERROR,
  PIPELINE_TARGET_GLOBAL_PROJECT_PIPELINE_ERROR,
  PIPELINE_TARGET_KIND_ERROR,
  PIPELINE_TARGET_NO_PROJECT_SCOPE_ERROR,
  PIPELINE_TARGET_REQUIREMENT_GLOBAL_ERROR,
  PIPELINE_TARGET_TASK_ID_ERROR,
  PIPELINE_TARGET_TASK_MISSING_ERROR,
  PIPELINE_TARGET_WORKSPACE_REQUIRED_ERROR,
} from '@canopy/pipeline-interop/automation-target';

export type PipelineAutomationAction = Extract<
  AutomationAction,
  { type: 'worktree_pipeline' }
>;

export type ResolvedAutomationPipelineTarget =
  | { kind: 'global' }
  | { kind: 'new_worktree'; workspaceId: string; explicit: boolean }
  | { kind: 'task'; workspaceId: string; taskId: string }
  | { kind: 'project'; workspaceId: string };

export type ProjectAutomationPipelineTarget = Exclude<
  ResolvedAutomationPipelineTarget,
  { kind: 'global' }
>;

export const PIPELINE_TARGET_NEW_WORKTREE_COWORK_ERROR = `${CHAT_LABEL} projects can't create a new ${WORKTREE_UNIT_LABEL.toLowerCase()} each run. Choose the project folder or an existing task.`;
export const PIPELINE_TARGET_OWNER_MISMATCH_ERROR =
  "This workflow belongs to a different owner than this schedule. Choose a workflow from the schedule's owner.";
export const PIPELINE_TARGET_PROJECT_ROOT_REQUIRED_ERROR =
  'This project has no folder to run the workflow in. Choose a repository or another destination.';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function resolveAutomationPipelineTarget(
  action: PipelineAutomationAction,
): ResolvedAutomationPipelineTarget | null {
  const target = action.target;
  if (target?.kind === 'global') return { kind: 'global' };
  const workspaceId = action.workspaceId;
  if (!isNonEmptyString(workspaceId)) return null;
  switch (target?.kind) {
    case undefined:
      return { kind: 'new_worktree', workspaceId, explicit: false };
    case 'new_worktree':
      return { kind: 'new_worktree', workspaceId, explicit: true };
    case 'task':
      return isNonEmptyString(target.taskId)
        ? { kind: 'task', workspaceId, taskId: target.taskId }
        : null;
    case 'project':
      return { kind: 'project', workspaceId };
    default:
      return null;
  }
}

export function savedPipelineTargetMeaning(
  target: ProjectAutomationPipelineTarget,
  projectType: WorkspaceType,
): ProjectAutomationPipelineTarget {
  return target.kind === 'new_worktree' &&
    !target.explicit &&
    projectType === 'cowork'
    ? { kind: 'project', workspaceId: target.workspaceId }
    : target;
}

export function pipelineAutomationWorkspaceId(
  action: PipelineAutomationAction,
): string | undefined {
  const resolved = resolveAutomationPipelineTarget(action);
  return resolved && resolved.kind !== 'global'
    ? resolved.workspaceId
    : undefined;
}

export function pipelineAutomationTaskId(
  action: PipelineAutomationAction,
): string | undefined {
  const resolved = resolveAutomationPipelineTarget(action);
  return resolved?.kind === 'task' ? resolved.taskId : undefined;
}

export function pipelineAutomationTargetSummary(
  action: PipelineAutomationAction,
): string {
  const target = resolveAutomationPipelineTarget(action);
  if (!target) return `pipeline ${action.pipelineId}`;
  switch (target.kind) {
    case 'global':
      return `pipeline ${action.pipelineId} with no project`;
    case 'task':
      return `pipeline ${action.pipelineId} in task ${target.taskId} of project ${target.workspaceId}`;
    case 'project':
      return `pipeline ${action.pipelineId} in project ${target.workspaceId} folder`;
    case 'new_worktree':
      return `pipeline ${action.pipelineId} in project ${target.workspaceId}`;
  }
}

export function isGlobalPipelineAutomationAction(
  action: AutomationAction,
): action is PipelineAutomationAction & { target: { kind: 'global' } } {
  return (
    action.type === 'worktree_pipeline' && action.target?.kind === 'global'
  );
}

export function automationPipelineDestinationKey(
  action: PipelineAutomationAction,
): string {
  const resolved = resolveAutomationPipelineTarget(action);
  if (!resolved) return 'unavailable';
  switch (resolved.kind) {
    case 'global':
      return 'global';
    case 'new_worktree':
      return `${resolved.explicit ? 'new_worktree' : 'legacy'}:${resolved.workspaceId}`;
    case 'task':
      return `task:${resolved.workspaceId}:${resolved.taskId}`;
    case 'project':
      return `project:${resolved.workspaceId}`;
  }
}

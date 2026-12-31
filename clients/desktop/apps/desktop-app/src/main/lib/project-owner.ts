import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  type AutomationAction,
  type ProjectOwnerContext,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isRetiredPlanChatScope } from '@canopy/desktop-shared/lib/retired-chat-scopes';
import {
  agentAutomationTargetProject,
  type AgentAutomationTargetProject,
} from '@canopy/desktop-shared/lib/agent-automation-policy';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  backgroundExecutionContextEnabled,
  captureBackgroundExecutionContext,
  resolveBackgroundWorkspaceTarget,
} from '../services/background-execution-context';
import { getCodeReviewTarget } from './code-review-registry';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { logMainProcessWarn } from './main-process-logging';
import {
  isWorkflowChatScope,
  workflowScopePinnedOwner,
} from '../pipeline-editor/workflow-scope-access';

export type ResolvedProjectOwner =
  | ProjectOwnerContext
  | { kind: 'none' }
  | { kind: 'unknown'; cause?: unknown };

export interface ProjectOwnerTarget {
  projectId: string;
  worktreeId?: string;
}

async function resolveRealTarget(
  target: ProjectOwnerTarget,
): Promise<ProjectOwnerTarget | null> {
  if (isRetiredPlanChatScope(target.projectId)) return null;
  if (target.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    return target.worktreeId ? getCodeReviewTarget(target.worktreeId) : null;
  }
  return target;
}

async function pipelineEditorOwner(): Promise<ResolvedProjectOwner> {
  if (!backgroundExecutionContextEnabled()) return { kind: 'personal' };
  const selected = await captureBackgroundExecutionContext();
  if (selected === undefined) return { kind: 'personal' };
  const owner = parseWorkspaceContext(selected);
  if (!owner) return { kind: 'unknown' };
  return owner.kind === 'organization'
    ? { kind: 'organization', organizationId: owner.organizationId }
    : { kind: 'personal' };
}

export async function resolveProjectSavedOwner(
  target: ProjectOwnerTarget,
): Promise<ResolvedProjectOwner> {
  if (isBotProjectId(target.projectId)) return { kind: 'none' };
  try {
    if (target.projectId === PIPELINE_EDITOR_PROJECT_ID) {
      if (isWorkflowChatScope(target.projectId, target.worktreeId)) {
        const pinned = await workflowScopePinnedOwner(target.worktreeId);
        if (!pinned) return { kind: 'unknown' };
        return pinned.kind === 'organization'
          ? { kind: 'organization', organizationId: pinned.organizationId }
          : { kind: 'personal' };
      }
      return await pipelineEditorOwner();
    }
    const realTarget = await resolveRealTarget(target);
    if (!realTarget) return { kind: 'unknown' };
    if (isBotProjectId(realTarget.projectId)) {
      return { kind: 'none' };
    }
    const { workspaceOwner } = await resolveBackgroundWorkspaceTarget(
      realTarget.projectId,
      realTarget.worktreeId,
    );
    return workspaceOwner.kind === 'organization'
      ? { kind: 'organization', organizationId: workspaceOwner.organizationId }
      : { kind: 'personal' };
  } catch (error) {
    logMainProcessWarn(
      '[project-owner] saved owner resolution failed; treating it as unknown',
      error,
    );
    return { kind: 'unknown', cause: error };
  }
}

export function isSameProjectOwner(
  left: ProjectOwnerContext,
  right: ProjectOwnerContext,
): boolean {
  if (left.kind === 'personal' || right.kind === 'personal') {
    return left.kind === right.kind;
  }
  return (
    left.organizationId.toLowerCase() === right.organizationId.toLowerCase()
  );
}

function manifestWorkspaceId(
  realTarget: ProjectOwnerTarget,
): string | undefined {
  if (realTarget.projectId !== STANDALONE_CHAT_PROJECT_ID)
    return realTarget.projectId;
  return realTarget.worktreeId
    ? resolveCoworkWorkspaceId(realTarget.worktreeId)
    : undefined;
}

export async function resolveProjectOwnerManifestId(
  target: ProjectOwnerTarget,
): Promise<string | undefined> {
  if (
    isBotProjectId(target.projectId) ||
    target.projectId === PIPELINE_EDITOR_PROJECT_ID
  )
    return undefined;
  try {
    const realTarget = await resolveRealTarget(target);
    if (!realTarget || isBotProjectId(realTarget.projectId)) return undefined;
    return manifestWorkspaceId(realTarget);
  } catch {
    return undefined;
  }
}

export async function isMissingProjectTarget(
  target: ProjectOwnerTarget,
): Promise<boolean> {
  try {
    const realTarget = await resolveRealTarget(target);
    if (!realTarget) return true;
    const workspaceId = manifestWorkspaceId(realTarget);
    if (!workspaceId) return true;
    const { readWorkspaceConfigDetailed } =
      await import('./workspace-persistence');
    return (
      (await readWorkspaceConfigDetailed(workspaceId)).authority === 'absent'
    );
  } catch {
    return false;
  }
}

export type SameOwnerDecision =
  | { kind: 'allowed' }
  | { kind: 'hidden' }
  | { kind: 'caller_owner_unknown' }
  | { kind: 'target_owner_unknown' };

export interface SameOwnerAccessDependencies {
  resolveTargetOwner: (
    target: ProjectOwnerTarget,
  ) => Promise<ResolvedProjectOwner>;
  isMissingTarget: (target: ProjectOwnerTarget) => Promise<boolean>;
}

const DEFAULT_SAME_OWNER_DEPENDENCIES: SameOwnerAccessDependencies = {
  resolveTargetOwner: resolveProjectSavedOwner,
  isMissingTarget: isMissingProjectTarget,
};

export async function decideSameOwnerAccess(
  callerOwner: ResolvedProjectOwner,
  target: ProjectOwnerTarget,
  dependencies: SameOwnerAccessDependencies = DEFAULT_SAME_OWNER_DEPENDENCIES,
): Promise<SameOwnerDecision> {
  if (callerOwner.kind === 'none') return { kind: 'allowed' };
  if (callerOwner.kind === 'unknown') return { kind: 'caller_owner_unknown' };
  const targetOwner = await dependencies.resolveTargetOwner(target);
  if (targetOwner.kind === 'none') return { kind: 'hidden' };
  if (targetOwner.kind === 'unknown') {
    return (await dependencies.isMissingTarget(target))
      ? { kind: 'hidden' }
      : { kind: 'target_owner_unknown' };
  }
  return isSameProjectOwner(callerOwner, targetOwner)
    ? { kind: 'allowed' }
    : { kind: 'hidden' };
}

export function resolveAutomationTargetProject(
  action: AutomationAction,
): AgentAutomationTargetProject {
  const target = agentAutomationTargetProject(action);
  if (target.kind !== 'project' || action.type !== 'standalone_prompt') {
    return target;
  }
  return { ...target, projectId: resolveCoworkWorkspaceId(target.projectId) };
}

import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  type ChatTabPluginSelections,
  isPipelineEditorChatScope,
  isWorkflowAssistantScopeId,
} from '@canopy/desktop-shared/types';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isCustomBotWriteAdmitted } from './bot-write-admission';
import { isOneWindowEnabled } from '../oneWindowStore';
import { withRequiredPipelineEditorSkill } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import { canNavigateToWorktreeFromSidebarItems } from '@/lib/worktreeNavigation';
import { isWebCoreScope } from '@/lib/chat-authority';
import { isCoworkChatTarget } from '@/lib/cowork';
import {
  isWorktreeArchiveSuppressedForChatActivity,
  useProjectsStore,
} from '../projectsStore';

export { withRequiredPipelineEditorSkill } from '@canopy/desktop-shared/lib/pipeline-editor-tools';

export function detectChatStoreSurface(): 'main' | 'app-advisor' {
  if (typeof window === 'undefined' || !window.location) return 'main';
  try {
    const params = new URLSearchParams(window.location.search);
    return params.get('surface') === 'app-advisor' ? 'app-advisor' : 'main';
  } catch {
    return 'main';
  }
}

export const __chatStoreSurface: 'main' | 'app-advisor' =
  detectChatStoreSurface();

export function isLegacyAppAdvisorGlobalTarget(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    projectId === APP_ADVISOR_PROJECT_ID &&
    worktreeId === APP_ADVISOR_WORKTREE_ID
  );
}

export function isPipelineEditorChatTarget(
  projectId: string,
  worktreeId: string,
): boolean {
  return isPipelineEditorChatScope(projectId, worktreeId);
}

export function usesDesktopChatService(projectId: string): boolean {
  return (
    !isWebCoreScope(projectId) &&
    !isPairedComputerId(projectId) &&
    projectId !== PIPELINE_EDITOR_PROJECT_ID
  );
}

export function withRequiredPluginSelectionsForTarget(
  projectId: string,
  worktreeId: string,
  selections: ChatTabPluginSelections | undefined,
): ChatTabPluginSelections | undefined {
  return isPipelineEditorChatTarget(projectId, worktreeId)
    ? withRequiredPipelineEditorSkill(selections)
    : selections;
}

export function isSentinelWriteAllowed(
  projectId: string,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  worktreeId: string,
): boolean {
  if (!isBotProjectId(projectId)) return true;
  if (__chatStoreSurface !== 'app-advisor') return false;
  if (projectId === APP_ADVISOR_PROJECT_ID) return true;
  return isCustomBotWriteAdmitted(projectId);
}

export function isReadOnlyAppAdvisorMirrorTarget(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    isBotProjectId(projectId) && !isSentinelWriteAllowed(projectId, worktreeId)
  );
}

export function isSyntheticChatTarget(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    isCoworkChatTarget(projectId) ||
    projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
    isBotProjectId(projectId) ||
    isPipelineEditorChatTarget(projectId, worktreeId)
  );
}

export function shouldArchiveChatTargetOnClose(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    isCoworkChatTarget(projectId) ||
    isWorkflowAssistantChatTarget(projectId, worktreeId) ||
    !isSyntheticChatTarget(projectId, worktreeId)
  );
}

function isWorkflowAssistantChatTarget(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    projectId === PIPELINE_EDITOR_PROJECT_ID &&
    isWorkflowAssistantScopeId(worktreeId)
  );
}

export function canReceiveWorktreeChatActivity(
  projectId: string,
  worktreeId: string,
): boolean {
  if (isSyntheticChatTarget(projectId, worktreeId)) {
    return true;
  }

  if (isPairedComputerId(projectId)) {
    return isOneWindowEnabled();
  }

  if (isWorktreeArchiveSuppressedForChatActivity(projectId, worktreeId)) {
    return true;
  }

  const projectsState = useProjectsStore.getState();
  return canNavigateToWorktreeFromSidebarItems(
    projectsState.projects,
    projectId,
    worktreeId,
    projectsState.hasHydratedProjects,
  );
}

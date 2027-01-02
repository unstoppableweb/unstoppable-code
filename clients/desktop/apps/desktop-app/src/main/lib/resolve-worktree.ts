import { createChatScopePaths } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isSealedChatScopeId } from './chat-scope-file-codec';
import { getCodeReviewTargetSync } from './code-review-registry';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import {
  getMemberCheckoutDirName,
  getWorkspaceType,
  isCoworkWorkspace,
} from './workspace-registry';
import {
  getWorktreeDir,
  getWorkspaceWorktreeDir,
  getWorkspaceWorktreeRepoDir,
  getCoworkWorkspaceRootDir,
  getWorktreeSummaryFilePath,
  getWorkspaceWorktreeSummaryFilePath,
  getBotHomeDirForProjectId,
  getDataDir,
  isAppManagedChatWorkspace,
} from './paths';
import {
  detectedPlansFileUnder,
  trackedPlansFileUnder,
} from '@canopy/core-runtime/node/plans';
import { RetiredChatScopeError } from './retired-chat-scope-guard';
import { isRetiredPlanChatScope } from '@canopy/desktop-shared/lib/retired-chat-scopes';
import { validateOptionalRepoId } from './validation';

const chatScopePaths = createChatScopePaths({
  dataRoot: () => getDataDir(),
  registries: {
    isRegisteredWorkspace: (projectId) => getWorkspaceType(projectId) !== null,
    isAppManagedChatWorkspace: (workspaceId) =>
      isAppManagedChatWorkspace(workspaceId),
    worktreeStorageKey: (workspaceId, worktreeId) =>
      worktreeStorageKey(workspaceId, worktreeId),
    coworkWorkspaceId: (worktreeId) => resolveCoworkWorkspaceId(worktreeId),
    isWorkflowAssistantChatScope: (projectId, worktreeId) =>
      isWorkflowAssistantChatScope(projectId, worktreeId),
    planExploreTarget: () => null,
    codeReviewTarget: (scopeKey) => getCodeReviewTargetSync(scopeKey),
  },
});

function registeredChatWorktree(
  projectId: string,
  worktreeId: string,
): { projectId: string; worktreeId: string } | undefined {
  if (isRetiredPlanChatScope(projectId)) throw new RetiredChatScopeError();
  if (projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    const ref = getCodeReviewTargetSync(worktreeId);
    if (!ref) {
      throw new Error(
        `No code-review target registered for scope ${worktreeId}`,
      );
    }
    return ref;
  }
  return undefined;
}

export function resolveRegisteredChatWorktree(
  projectId: string,
  worktreeId: string,
): WorktreeTargetIds {
  if (isRetiredPlanChatScope(projectId)) throw new RetiredChatScopeError();
  return chatScopePaths.resolveRegisteredChatWorktree(projectId, worktreeId);
}

export function resolveWorkspaceMemberCheckoutDir(
  workspaceId: string,
  worktreeId: string,
  repoId: string,
): string {
  return getWorkspaceWorktreeRepoDir(
    workspaceId,
    worktreeId,
    getMemberCheckoutDirName(workspaceId, worktreeId, repoId),
  );
}

export function resolveWorktreeCwd(
  projectId: string,
  worktreeId: string,
  selectedRepoId?: string,
): string {
  const registered = registeredChatWorktree(projectId, worktreeId);
  if (registered) {
    return resolveWorktreeCwd(
      registered.projectId,
      registered.worktreeId,
      selectedRepoId,
    );
  }
  if (projectId === STANDALONE_CHAT_PROJECT_ID) {
    return getCoworkWorkspaceRootDir(resolveCoworkWorkspaceId(worktreeId));
  }
  if (isBotProjectId(projectId)) {
    return getBotHomeDirForProjectId(projectId);
  }
  if (isCoworkWorkspace(projectId)) {
    return getCoworkWorkspaceRootDir(projectId);
  }
  if (getWorkspaceType(projectId) !== null) {
    validateOptionalRepoId(selectedRepoId, 'selectedRepoId');
    if (selectedRepoId && selectedRepoId !== WORKSPACE_ROOT_REPO_ID) {
      return resolveWorkspaceMemberCheckoutDir(
        projectId,
        worktreeId,
        selectedRepoId,
      );
    }
    return getWorkspaceWorktreeDir(projectId, worktreeId);
  }
  return getWorktreeDir(projectId, worktreeId);
}

export interface WorktreeTargetIds {
  projectId: string;
  worktreeId: string;
}

export function resolveWorktreeTargetIds(
  projectId: string,
  worktreeId: string,
): WorktreeTargetIds | null {
  if (isRetiredPlanChatScope(projectId)) return null;
  if (projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    return getCodeReviewTargetSync(worktreeId);
  }
  if (projectId === STANDALONE_CHAT_PROJECT_ID) {
    const workspaceId = resolveCoworkWorkspaceId(worktreeId);
    return isCoworkWorkspace(workspaceId)
      ? { projectId: workspaceId, worktreeId: COWORK_HOME_WORKTREE_ID }
      : null;
  }
  return { projectId, worktreeId };
}

export function isWorkflowAssistantChatScope(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    projectId === PIPELINE_EDITOR_PROJECT_ID && isSealedChatScopeId(worktreeId)
  );
}

export function resolveChatTabsFilePath(
  projectId: string,
  worktreeId: string,
): string {
  return chatScopePaths.resolveChatTabsFilePath(projectId, worktreeId);
}

export function resolveChatJournalFilePath(
  projectId: string,
  worktreeId: string,
): string {
  return chatScopePaths.resolveChatJournalFilePath(projectId, worktreeId);
}

export function resolveChatArchivesFilePath(
  projectId: string,
  worktreeId: string,
): string {
  return chatScopePaths.resolveChatArchivesFilePath(projectId, worktreeId);
}

export function resolveWorktreeSummaryFilePath(
  projectId: string,
  worktreeId: string,
): string {
  if (projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
    throw new Error('Plan-explore chats do not have worktree summaries');
  }
  if (projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    throw new Error('Code-review chats do not have worktree summaries');
  }
  if (projectId === STANDALONE_CHAT_PROJECT_ID) {
    return getWorkspaceWorktreeSummaryFilePath(
      resolveCoworkWorkspaceId(worktreeId),
      COWORK_HOME_WORKTREE_ID,
    );
  }
  if (getWorkspaceType(projectId) !== null) {
    return getWorkspaceWorktreeSummaryFilePath(projectId, worktreeId);
  }
  return getWorktreeSummaryFilePath(projectId, worktreeId);
}

export function resolveTrackedPlansFilePath(
  projectId: string,
  worktreeId: string,
): string {
  if (projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
    throw new Error('Plan-explore chats do not have tracked plans');
  }
  if (projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    throw new Error('Code-review chats do not have tracked plans');
  }
  if (projectId === STANDALONE_CHAT_PROJECT_ID) {
    throw new Error('Standalone chats do not have tracked plans');
  }
  if (isCoworkWorkspace(projectId)) {
    throw new Error(
      `Tracked plans are not available for cowork project ${projectId}`,
    );
  }
  return trackedPlansFileUnder(getDataDir(), projectId, worktreeId);
}

export function resolveDetectedPlansFilePath(
  projectId: string,
  worktreeId: string,
): string {
  if (projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
    throw new Error('Plan-explore chats do not have detected plans');
  }
  if (projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    throw new Error('Code-review chats do not have detected plans');
  }
  if (projectId === STANDALONE_CHAT_PROJECT_ID) {
    throw new Error('Standalone chats do not have detected plans');
  }
  if (isCoworkWorkspace(projectId)) {
    throw new Error(
      `Detected plans are not available for cowork project ${projectId}`,
    );
  }
  return detectedPlansFileUnder(getDataDir(), projectId, worktreeId);
}

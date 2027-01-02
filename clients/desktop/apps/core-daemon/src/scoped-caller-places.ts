import {
  BOT_PROJECT_ID_PREFIX,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  isReservedProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  DEFAULT_COWORK_WORKSPACE_ID,
  ORG_DEFAULT_COWORK_WORKSPACE_ID_PREFIX,
} from '@canopy/protocol/ui-labels';
import { isDaemonWorkflowChatScope } from './chat-host-events';

export interface ScopedCallerWorktree {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

const UNAPPROVABLE_WORKSPACES: ReadonlySet<string> = new Set([
  STANDALONE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  DEFAULT_COWORK_WORKSPACE_ID,
]);

export function isUnapprovableWorkspace(workspaceId: string): boolean {
  const folded = workspaceId.toLowerCase();
  return (
    folded.length === 0 ||
    folded !== folded.trim() ||
    folded.startsWith(BOT_PROJECT_ID_PREFIX) ||
    folded.startsWith(ORG_DEFAULT_COWORK_WORKSPACE_ID_PREFIX) ||
    isReservedProjectId(folded) ||
    UNAPPROVABLE_WORKSPACES.has(folded)
  );
}

export function isOrdinaryWorktree({
  workspaceId,
  worktreeId,
}: ScopedCallerWorktree): boolean {
  return (
    worktreeId.length > 0 &&
    worktreeId.toLowerCase() !== COWORK_HOME_WORKTREE_ID &&
    !isDaemonWorkflowChatScope(workspaceId, worktreeId)
  );
}

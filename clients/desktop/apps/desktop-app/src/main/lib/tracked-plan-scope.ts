import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isCoworkWorkspace } from './workspace-registry';

/**
 * Sentinel project ids whose chats have no tracked-plan storage of their own.
 * The Code Review sentinel is listed for completeness: callers resolve it to
 * the real scope it acts on before asking. Legacy plan chats reach no plans.
 */
const PROJECT_IDS_WITHOUT_TRACKED_PLANS: ReadonlySet<string> = new Set([
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
]);

/**
 * Whether a real `(projectId, worktreeId)` scope can own tracked plans, and so
 * plan comment threads and materialized plan files. Assistant and app-managed
 * sentinels, the shared-container viewer, and Cowork workspaces cannot.
 */
export function hasTrackedPlanStorage(projectId: string): boolean {
  return (
    !isBotProjectId(projectId) &&
    !PROJECT_IDS_WITHOUT_TRACKED_PLANS.has(projectId) &&
    !isCoworkWorkspace(projectId)
  );
}

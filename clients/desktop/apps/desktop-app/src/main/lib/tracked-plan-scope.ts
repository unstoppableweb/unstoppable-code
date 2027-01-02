import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isCoworkWorkspace } from './workspace-registry';

const PROJECT_IDS_WITHOUT_TRACKED_PLANS: ReadonlySet<string> = new Set([
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
]);

export function hasTrackedPlanStorage(projectId: string): boolean {
  return (
    !isBotProjectId(projectId) &&
    !PROJECT_IDS_WITHOUT_TRACKED_PLANS.has(projectId) &&
    !isCoworkWorkspace(projectId)
  );
}

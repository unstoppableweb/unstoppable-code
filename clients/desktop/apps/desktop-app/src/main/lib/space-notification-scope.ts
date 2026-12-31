import { CODE_REVIEW_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import type { SpaceNotificationScope } from '@canopy/desktop-shared/types';
import { isRetiredPlanChatScope } from '@canopy/desktop-shared/lib/retired-chat-scopes';
import { ADVISORY_WORKSPACE_PROJECT_IDS } from '@canopy/protocol/telemetry';
import { getCodeReviewTarget } from './code-review-registry';

const ADVISORY_PROJECT_IDS: ReadonlySet<string> = new Set(
  ADVISORY_WORKSPACE_PROJECT_IDS,
);

/**
 * The space a chat's notifications belong to (CAN-3615). Code-review chats
 * run under a sentinel project id, with the review scope key in the worktree
 * slot; they count toward the real worktree their registry records, as the
 * renderer's chat scope does. App Advisor, the Pipeline Assistant and legacy
 * plan chats belong to no space, and an unregistered sentinel has none
 * either; all keep the default.
 */
export async function resolveSpaceNotificationScope(
  target: SpaceNotificationScope,
): Promise<SpaceNotificationScope | null> {
  if (isRetiredPlanChatScope(target.projectId)) return null;
  if (target.projectId === CODE_REVIEW_CHAT_PROJECT_ID)
    return getCodeReviewTarget(target.worktreeId);
  if (ADVISORY_PROJECT_IDS.has(target.projectId)) return null;
  return { projectId: target.projectId, worktreeId: target.worktreeId };
}

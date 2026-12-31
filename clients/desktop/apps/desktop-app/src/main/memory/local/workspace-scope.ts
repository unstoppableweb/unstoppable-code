import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { isRetiredPlanChatScope } from '@canopy/desktop-shared/lib/retired-chat-scopes';
import { getCodeReviewTarget } from '../../lib/code-review-registry';

export async function resolveMemoryWorkspaceId(options: {
  projectId: string;
  worktreeId: string;
}): Promise<string | null> {
  if (isRetiredPlanChatScope(options.projectId)) return null;
  if (options.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    const ref = await getCodeReviewTarget(options.worktreeId);
    return ref === null ? null : ref.projectId;
  }
  if (options.projectId === STANDALONE_CHAT_PROJECT_ID) {
    return options.worktreeId;
  }
  return options.projectId;
}

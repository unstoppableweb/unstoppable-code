import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '../types';

export const LOCAL_MEMORY_CHAT_SCOPE_SENTINELS: ReadonlySet<string> =
  new Set<string>([
    PLAN_EXPLORE_CHAT_PROJECT_ID,
    CODE_REVIEW_CHAT_PROJECT_ID,
    STANDALONE_CHAT_PROJECT_ID,
  ]);

export function isLocalMemoryWorkspaceId(
  projectId: string | undefined,
): projectId is string {
  return (
    typeof projectId === 'string' &&
    projectId !== '' &&
    !LOCAL_MEMORY_CHAT_SCOPE_SENTINELS.has(projectId)
  );
}

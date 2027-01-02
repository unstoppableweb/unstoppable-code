import { isWebCoreScope } from '@/lib/chat-authority';
import { isCoworkChatTarget } from '@/lib/cowork';

export interface SubagentHostScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface SubagentRootChatTarget extends SubagentHostScope {
  readonly chatId: string;
}

export function subagentScopeKey(scope: SubagentHostScope): string {
  return `${scope.projectId}/${scope.worktreeId}`;
}

export function subagentScopeShowsWorkspaceDetails(
  scope: SubagentHostScope,
): boolean {
  return (
    !isCoworkChatTarget(scope.projectId) && !isWebCoreScope(scope.projectId)
  );
}

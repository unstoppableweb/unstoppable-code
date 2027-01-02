import { isWebCoreScope } from '@/lib/chat-authority';
import type { ChatPrefetchTarget } from '@/stores/chat/chat-prefetch';

export function shouldPrefetchWorktreeChat(
  projectId: string,
  worktreeId: string,
  cloudWorktreeKeys: ReadonlySet<string>,
): boolean {
  return (
    !isWebCoreScope(projectId) &&
    !cloudWorktreeKeys.has(`${projectId}/${worktreeId}`)
  );
}

export function sidebarRowPrefetchTarget(
  projectId: string,
  worktreeId: string,
  cloudWorktreeKeys: ReadonlySet<string>,
): ChatPrefetchTarget | null {
  if (shouldPrefetchWorktreeChat(projectId, worktreeId, cloudWorktreeKeys))
    return { kind: 'worktree', projectId, worktreeId };
  if (isWebCoreScope(projectId) && isWebCoreScope(worktreeId))
    return { kind: 'cloudTask', projectId, worktreeId };
  return null;
}

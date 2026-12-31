import type { AgentAuditLinkTarget } from '@canopy/desktop-shared/types';

export function buildStandaloneChatLinkTarget(
  standaloneProjectId: string,
  chatId?: string,
): AgentAuditLinkTarget {
  return {
    page: 'chat',
    kind: 'standalone-chat',
    worktreeId: standaloneProjectId,
    ...(chatId ? { chatId } : {}),
  };
}

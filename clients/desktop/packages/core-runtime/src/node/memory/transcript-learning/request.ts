import type { MemoryChatsLearnParams } from '@canopy/protocol/canopy-core';
import type { LocalMemoryScopeRequest } from '../tools-handlers';

export interface ChatLearningRequestPorts {
  isEnabled(): Promise<boolean>;
  enqueue(task: () => Promise<void>): Promise<void>;
  dispatch(params: MemoryChatsLearnParams): Promise<void>;
}

export async function requestChatLearningWith(
  scope: LocalMemoryScopeRequest,
  ports: ChatLearningRequestPorts,
): Promise<void> {
  if (scope.scope === 'bot') return;
  if (!(await ports.isEnabled())) return;
  const params: MemoryChatsLearnParams = {
    memory: scope.scope,
    ...(scope.scope === 'workspace' ? { workspaceId: scope.workspaceId } : {}),
  };
  await ports.enqueue(() => ports.dispatch(params));
}

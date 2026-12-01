import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import type { LocalMemoryPolicy } from './policy';

export async function resolveChatLearningPolicy(options: {
  projectId: string;
  worktreeId: string;
}): Promise<LocalMemoryPolicy> {
  if (options.projectId === APP_ADVISOR_PROJECT_ID) return { kind: 'unscoped' };
  if (isBotProjectId(options.projectId)) {
    return { kind: 'blocked', workspaceId: options.projectId };
  }
  const { resolveLocalMemoryPolicy } = await import('./policy');
  return resolveLocalMemoryPolicy(options);
}

import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import type { LocalMemoryPolicy } from '../tools-handlers';

/** Matches `LOCAL_MEMORY_HELPER_TIMEOUT_MS` in Electron's structured helper (25 min). */
export const CHAT_LEARNING_HELPER_TIMEOUT_MS = 25 * 60_000;
/** Extra allowance for owner-callback RPC + model admission overhead. */
export const CHAT_LEARNING_FACTS_DEADLINE_OVERHEAD_MS = 60_000;
/** Default daemon owner deadline for `owner.memory.chatsLearn.extractFacts` (26 min). */
export const DEFAULT_CHAT_LEARNING_FACTS_DEADLINE_MS =
  CHAT_LEARNING_HELPER_TIMEOUT_MS + CHAT_LEARNING_FACTS_DEADLINE_OVERHEAD_MS;

export async function resolveChatLearningPolicy(
  options: {
    projectId: string;
    worktreeId: string;
  },
  resolveLocalMemoryPolicy: (options: {
    projectId: string;
    worktreeId: string;
  }) => Promise<LocalMemoryPolicy>,
): Promise<LocalMemoryPolicy> {
  if (options.projectId === APP_ADVISOR_PROJECT_ID) {
    return { kind: 'unscoped' };
  }
  if (isBotProjectId(options.projectId)) {
    return { kind: 'blocked', workspaceId: options.projectId };
  }
  return resolveLocalMemoryPolicy(options);
}

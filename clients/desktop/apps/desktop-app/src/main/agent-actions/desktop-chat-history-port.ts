import type { AgentChatHistoryPort } from '@canopy/agent-actions/families/chat-history';
import { AgentPortError } from '@canopy/agent-actions';
import { ContentLineageUnavailableError } from '../agent-secrets/content-lineage';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import {
  queryChatHistory,
  queryChatExcerpt,
  type ChatHistoryToolScope,
} from '../canopy-tools/session-runtime';

function scopeFor(host: CanopyInjectedToolRuntime): ChatHistoryToolScope {
  const scope = host.worktreeWatcherRuntime;
  if (!scope)
    throw new AgentPortError(
      'surface_unavailable',
      'The calling chat scope is unavailable.',
    );
  return {
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    chatId: scope.chatId,
  };
}
/** A lineage mark that can't be written refuses the read (CAN-10777). */
async function lineageRefused<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ContentLineageUnavailableError)
      throw new AgentPortError('policy_blocked', error.message);
    throw error;
  }
}

/** The same memory-granted operations as the injected tools, with trusted root-chat scope. */
export const desktopChatHistoryPort: AgentChatHistoryPort<CanopyInjectedToolRuntime> =
  {
    search: (input, call) =>
      lineageRefused(() =>
        queryChatHistory({ ...input, ...scopeFor(call.host) }),
      ),
    excerpt: (input, call) =>
      lineageRefused(() =>
        queryChatExcerpt({ ...input, ...scopeFor(call.host) }),
      ),
  };

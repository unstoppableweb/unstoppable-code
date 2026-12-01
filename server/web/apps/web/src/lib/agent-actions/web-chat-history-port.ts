import 'server-only';
import { CORE_MEMORY_QUERY_DEFINITIONS as Q } from '@canopy/protocol/canopy-core';
import type { AgentChatHistoryPort } from '@canopy/agent-actions';
import type { WebAgentActionHost } from './host-context';

// Keep hosted auth/database composition off surfaces that do not offer history.
async function dependencies(): Promise<{
  callWebCoreOperation: (typeof import('@/lib/web-core/in-process'))['callWebCoreOperation'];
  webAgentCoreSession: (typeof import('./agent-core-session'))['webAgentCoreSession'];
}> {
  const [core, identity] = await Promise.all([
    import('@/lib/web-core/in-process'),
    import('./agent-core-session'),
  ]);
  return {
    callWebCoreOperation: core.callWebCoreOperation,
    webAgentCoreSession: identity.webAgentCoreSession,
  };
}

export function createWebChatHistoryPort(): AgentChatHistoryPort<WebAgentActionHost> {
  return {
    search: async (input, call) => {
      const { callWebCoreOperation, webAgentCoreSession } =
        await dependencies();
      return callWebCoreOperation(
        await webAgentCoreSession(call.host),
        'core.memory.chats.search',
        { ...input, scope: call.host.scope },
        Q['core.memory.chats.search'].result,
      );
    },
    excerpt: async (input, call) => {
      const { callWebCoreOperation, webAgentCoreSession } =
        await dependencies();
      return callWebCoreOperation(
        await webAgentCoreSession(call.host),
        'core.memory.chats.excerpt',
        { ...input, scope: call.host.scope },
        Q['core.memory.chats.excerpt'].result,
      );
    },
  };
}

import { runAgentHostRead } from '@canopy/core-client';
import {
  MATCH_TTL_MS,
  memoryChatCallerKey,
  memoryMatchUnavailable,
  type MemoryChatsHandlers,
} from '@canopy/core-runtime/node/chat/search/query';
import {
  MEMORY_GRANTS,
  type CanopyCallerDescriptor,
  type MemoryChatSearchParams,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonMemorySession,
  toMemoryOperationError,
} from '../lib/daemon-memory-session';
import { selectDaemonSearchRoute } from './daemon-search-route';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

const session = createDaemonMemorySession(
  'memory_tools',
  'electron-main:memory-chats',
  [MEMORY_GRANTS.read],
);

function selected(
  scope: MemoryChatSearchParams['scope'],
  caller: CanopyCallerDescriptor,
): boolean {
  return (
    caller.principalId === 'desktop-agent-memory' &&
    caller.clientInstanceId === 'desktop-main' &&
    caller.interfaceKind === 'mcp' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    scope.targetId === undefined &&
    (scope.authorityId === undefined ||
      scope.authorityId === LOCAL_DESKTOP_AUTHORITY_ID) &&
    selectDaemonSearchRoute() === 'daemon'
  );
}

export function routeMemoryChats(
  local: MemoryChatsHandlers,
): MemoryChatsHandlers {
  const owners = new Map<string, { caller: string; expiresAt: number }>();
  return {
    'core.memory.chats.search': async (params, context) => {
      if (!selected(params.scope, context.caller))
        return local['core.memory.chats.search'](params, context);
      const scope = { ...params.scope };
      delete scope.authorityId;
      try {
        const reply = await runAgentHostRead({
          operation: 'core.memory.chats.search',
          daemon: (attempt) =>
            session((client) => {
              attempt.markReached();
              return client.query(
                'core.memory.chats.search',
                { ...params, scope },
                { signal: context.signal },
              );
            }),
        });
        for (const hit of reply.hits) {
          const oldest = owners.keys().next();
          if (owners.size >= 512 && !oldest.done) owners.delete(oldest.value);
          owners.set(hit.matchId, {
            caller: memoryChatCallerKey(params.scope, context.caller),
            expiresAt: Date.now() + MATCH_TTL_MS,
          });
        }
        return reply;
      } catch (error) {
        throw toMemoryOperationError(error);
      }
    },
    'core.memory.chats.excerpt': async (params, context) => {
      if (!selected(params.scope, context.caller))
        return local['core.memory.chats.excerpt'](params, context);
      const owner = owners.get(params.matchId);
      if (owner && owner.expiresAt <= Date.now()) {
        owners.delete(params.matchId);
        throw memoryMatchUnavailable();
      }
      if (owner?.caller !== memoryChatCallerKey(params.scope, context.caller))
        throw memoryMatchUnavailable();
      const scope = { ...params.scope };
      delete scope.authorityId;
      try {
        return await runAgentHostRead({
          operation: 'core.memory.chats.excerpt',
          daemon: (attempt) =>
            session((client) => {
              attempt.markReached();
              return client.query(
                'core.memory.chats.excerpt',
                { ...params, scope },
                { signal: context.signal },
              );
            }),
        });
      } catch (error) {
        throw toMemoryOperationError(error);
      }
    },
  };
}

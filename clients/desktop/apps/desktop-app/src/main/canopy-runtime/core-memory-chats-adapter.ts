import { DEFAULT_COWORK_WORKSPACE_ID } from '@canopy/desktop-shared/types';
import {
  createMemoryChatsHandlers,
  type CoreMemoryChatsHost,
} from '@canopy/core-runtime/node/chat/search/query';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { routeMemoryChats } from './daemon-memory-chats-route';
export type { CoreMemoryChatsHost } from '@canopy/core-runtime/node/chat/search/query';

const desktopHost: CoreMemoryChatsHost = {
  enabled: async () =>
    (await (await import('../lib/preferences-store')).readPreferencesFile())
      .localMemoryEnabled,
  policy: async (location) =>
    (await import('../memory/local/policy')).resolveLocalMemoryPolicy(location),
  query: async (request, context, filter) => {
    const service = (
      await import('../chat-search/service')
    ).getChatSearchService();
    service.ensureInitialScan();
    await service.waitForInitialScan();
    return service.queryForAgent(request, context, filter);
  },
  now: Date.now,
};

export function createCoreMemoryChatsAdapter(
  host: CoreMemoryChatsHost = desktopHost,
): DesktopDomainAdapter {
  const local = createMemoryChatsHandlers(host, {
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    personalWorkspaceId: DEFAULT_COWORK_WORKSPACE_ID,
  });
  return { queries: host === desktopHost ? routeMemoryChats(local) : local };
}

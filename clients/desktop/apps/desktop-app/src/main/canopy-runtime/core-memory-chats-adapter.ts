import { DEFAULT_COWORK_WORKSPACE_ID } from '@canopy/desktop-shared/types';
import {
  createMemoryChatsHandlers,
  type CoreMemoryChatsHost,
} from '@canopy/core-runtime/node/chat/search/query';
import { canopyMemoryEnabled } from '../lib/canopy-memory-setting';
import { canopyCapabilityUnavailableError } from '@canopy/core-runtime/runtime/errors';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { routeMemoryChats } from './daemon-memory-chats-route';
export type { CoreMemoryChatsHost } from '@canopy/core-runtime/node/chat/search/query';

const desktopHost: CoreMemoryChatsHost = {
  enabled: async () =>
    canopyMemoryEnabled(
      await (await import('../lib/preferences-store')).readPreferencesFile(),
    ),
  policy: async (location) =>
    (await import('../memory/local/policy')).resolveLocalMemoryPolicy(location),
  query: () =>
    Promise.reject(
      canopyCapabilityUnavailableError(
        'Only an agent in a chat can search past chats.',
      ),
    ),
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

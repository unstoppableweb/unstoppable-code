import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  botArchiveLifecycle,
  BotRegistryError,
  createBotRegistryStore,
  readBotRegistryLoadState,
  type BotPinScopeSource,
  type BotRegistryCommitListener,
  type BotRegistryStore,
} from '@canopy/core-runtime/node/bots/registry-store';
import { syncDirectory } from '../lib/atomic-file';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getBotsRegistryFilePath } from '../lib/paths';
import { isBotsExperimentEnabled } from './gate';

export const mainBotPinScope: BotPinScopeSource = {
  projectOwner: async (projectId) =>
    (await import('./bot-owner-scope')).botPinScopeSource.projectOwner(
      projectId,
    ),
  memberships: async () =>
    (await import('./bot-owner-scope')).botPinScopeSource.memberships(),
};

export async function savedLocalProjectExists(
  projectId: string,
): Promise<boolean> {
  if (isBotProjectId(projectId)) return false;
  const { getWorkspaceIndexRepository } = await import('../lib/sidebar-items');
  const index = await getWorkspaceIndexRepository().read();
  if (index.entries.some((entry) => entry.id === projectId)) return true;
  if (index.authority === 'unreadable' || index.authority === 'partial') {
    throw new Error('Saved project inventory could not be read.');
  }
  return false;
}

export {
  botArchiveLifecycle,
  BotRegistryError,
  createBotRegistryStore,
  readBotRegistryLoadState,
  type BotRegistryStore,
};

interface MainBotStoreContext {
  readonly filePath: string;
  readonly store: BotRegistryStore;
}

let cachedContext: MainBotStoreContext | null = null;
const commitListeners = new Set<BotRegistryCommitListener>();

function createMainBotStoreContext(filePath: string): MainBotStoreContext {
  const store = createBotRegistryStore({
    filePath,
    now: (): Date => new Date(),
    isEnabled: isBotsExperimentEnabled,
    projectExists: savedLocalProjectExists,
    pinScope: mainBotPinScope,
    useFileLock: true,
    log: (message, error) => logMainProcessWarn(`[bots] ${message}`, error),
    syncDirectory,
  });
  store.onCommitted((records) => {
    for (const listener of Array.from(commitListeners)) {
      try {
        listener(records);
      } catch {}
    }
  });
  return { filePath, store };
}

function getMainBotStoreContext(): MainBotStoreContext {
  const filePath = getBotsRegistryFilePath();
  if (cachedContext === null || cachedContext.filePath !== filePath) {
    cachedContext = createMainBotStoreContext(filePath);
  }
  return cachedContext;
}

export function getBotRegistryStore(): BotRegistryStore {
  return getMainBotStoreContext().store;
}

export function onBotRegistryCommitted(
  listener: BotRegistryCommitListener,
): () => void {
  commitListeners.add(listener);
  return (): void => {
    commitListeners.delete(listener);
  };
}

export function resetMainBotStoreContextForTesting(): void {
  cachedContext = null;
}

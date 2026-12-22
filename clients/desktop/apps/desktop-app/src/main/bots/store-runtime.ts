/**
 * Lightweight Electron-main accessor for `@canopy/core-runtime/node/bots`
 * registry store (used by remaining B2/B3/B4 main-process callers and
 * offline/`win32` fallback without importing daemon transport or pipeline
 * execution modules).
 *
 * Visibility and home services live in `./visibility` and `./bot-home` and
 * call `getBotRegistryStore()` from this module so tests mocking
 * `getBotRegistryStore` continue to intercept them cleanly.
 */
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

/**
 * CAN-10694: main's pinned-project owners and memberships (S1's sources),
 * loaded on first use, for the registry's pin writes and scoped pin reads.
 */
export const mainBotPinScope: BotPinScopeSource = {
  projectOwner: async (projectId) =>
    (await import('./bot-owner-scope')).botPinScopeSource.projectOwner(
      projectId,
    ),
  memberships: async () =>
    (await import('./bot-owner-scope')).botPinScopeSource.memberships(),
};

/** Pins name saved local projects, never app-managed Bot workspaces. */
export async function savedLocalProjectExists(
  projectId: string,
): Promise<boolean> {
  if (isBotProjectId(projectId)) return false;
  const { getWorkspaceIndexRepository } = await import('../lib/sidebar-items');
  const index = await getWorkspaceIndexRepository().read();
  // A partial index still confirms the projects it names. It can't say that
  // another one is gone.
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
  type BotRegistryCommitListener,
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
      } catch {
        // A listener failure must not break registry commits.
      }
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

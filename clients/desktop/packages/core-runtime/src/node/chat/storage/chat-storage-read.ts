import {
  ChatStorageV2,
  type ChatArchiveIndex,
  type ChatLiveIndex,
} from './chat-storage-v2';

/**
 * Read committed indexes without acquiring a scope lease. Archived containers
 * supply the root and scope explicitly because their flat legacy filenames
 * do not identify the V2 scope. Only v1 authority returns null. A newer,
 * sealed or damaged scope rejects without migration, repair or writes.
 */
export async function readCommittedChatIndexes(
  paths: {
    readonly tabs: string;
    readonly archives: string;
    readonly journal: string;
  },
  container?: { readonly containerDir: string; readonly containerId: string },
): Promise<{
  readonly live: ChatLiveIndex;
  readonly archive: ChatArchiveIndex;
} | null> {
  const storage = container
    ? new ChatStorageV2(container.containerDir, container.containerId, [
        paths.tabs,
        paths.archives,
        paths.journal,
      ])
    : ChatStorageV2.fromLegacyPaths(paths);
  if ((await storage.authority()) === 'v1') return null;
  const { live, archive } = await storage.indexes();
  return { live, archive };
}

/**
 * The chat storage directory of a scope named by its legacy file paths, as
 * the store derives it. Pure: no file is read, written or locked, so a host
 * that must never reach the store's write code can key a scope by it.
 */
export function chatStorageDirectoryOfLegacyPaths(paths: {
  readonly tabs: string;
  readonly archives: string;
  readonly journal: string;
}): string {
  return ChatStorageV2.fromLegacyPaths(paths).directory;
}

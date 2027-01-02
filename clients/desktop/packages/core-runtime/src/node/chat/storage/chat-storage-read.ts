import {
  ChatStorageV2,
  type ChatArchiveIndex,
  type ChatLiveIndex,
  type CommittedChatIndexIdentity,
  type CommittedChatIndexMetadata,
} from './chat-storage-v2';

export type { CommittedChatIndexIdentity, CommittedChatIndexMetadata };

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

export async function readCommittedChatIndexMetadata(paths: {
  readonly tabs: string;
  readonly archives: string;
  readonly journal: string;
}): Promise<CommittedChatIndexMetadata | null> {
  return ChatStorageV2.fromLegacyPaths(paths).committedIndexMetadata();
}

export async function committedChatIndexesUnchanged(
  paths: {
    readonly tabs: string;
    readonly archives: string;
    readonly journal: string;
  },
  known: CommittedChatIndexIdentity,
): Promise<boolean> {
  return ChatStorageV2.fromLegacyPaths(paths).committedIndexesUnchanged(known);
}

export function chatStorageDirectoryOfLegacyPaths(paths: {
  readonly tabs: string;
  readonly archives: string;
  readonly journal: string;
}): string {
  return ChatStorageV2.fromLegacyPaths(paths).directory;
}

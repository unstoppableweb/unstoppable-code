import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ChatStorageV2 } from './chat-storage-v2';
import { assertFolderHoldsNoLinks } from '@canopy/core-runtime/node/chat/storage/confined-fs';
import {
  resolveChatArchivesFilePath,
  resolveChatJournalFilePath,
  resolveChatTabsFilePath,
} from './resolve-worktree';
import { isErrnoException } from './type-guards';

async function modifiedAt(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

interface ChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

function legacyPathsOf({ projectId, worktreeId }: ChatScope): {
  tabs: string;
  archives: string;
  journal: string;
} {
  return {
    tabs: resolveChatTabsFilePath(projectId, worktreeId),
    archives: resolveChatArchivesFilePath(projectId, worktreeId),
    journal: resolveChatJournalFilePath(projectId, worktreeId),
  };
}

export async function assertChatStorageHoldsNoLinks(
  scope: ChatScope,
): Promise<void> {
  const { directory } = ChatStorageV2.fromLegacyPaths(legacyPathsOf(scope));
  await assertFolderHoldsNoLinks(directory);
}

export async function readChatScopeCommittedAt(
  scope: ChatScope,
): Promise<number | null> {
  const legacy = legacyPathsOf(scope);
  const store = ChatStorageV2.fromLegacyPaths(legacy);
  if ((await store.format()) === 'v1') {
    const times = await Promise.all(Object.values(legacy).map(modifiedAt));
    if ((await store.format()) === 'v1') {
      const known = times.filter((time): time is number => time !== null);
      return known.length > 0 ? Math.max(...known) : null;
    }
  }
  const journal = await store.journalFile();
  const committedAt = await modifiedAt(
    join(store.directory, journal ?? 'live-index.json'),
  );
  if (committedAt === null)
    throw new Error('The chat store does not hold the file its manifest names');
  return committedAt;
}

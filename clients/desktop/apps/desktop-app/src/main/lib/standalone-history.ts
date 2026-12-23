import { iterateAsync } from './cooperative-json';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { ChatStorageV2 } from './chat-storage-v2';
import {
  ChatStateV2Backend,
  type ChatReadSelection,
} from '../services/chat-state-v2-backend';
import { LegacyChatInput } from './legacy-chat-input';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  StandaloneArchiveSnapshotFile,
  StandaloneChatMetaFile,
} from '@canopy/desktop-shared/types';
import {
  getWorkspaceChatHistoryConversationFilePath,
  getWorkspaceChatHistoryMetaFilePath,
  getWorkspacesRootDir,
} from './paths';
import { readStandaloneHistorySummary } from '@canopy/core-runtime/node/chat/history-archive';
import {
  isHistoryArchiveSnapshot,
  readHistoryArchiveListing,
  readHistoryChatMetaFile,
  type StandaloneArchiveListing,
} from '@canopy/core-runtime/node/chat/history-index';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { isErrnoException, isRecord } from './type-guards';

function isStandaloneChatMetaFile(
  value: unknown,
): value is StandaloneChatMetaFile {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.id === 'string' &&
    typeof value.description === 'string' &&
    typeof value.createdAt === 'string'
  );
}

async function sourceHash(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) {
    if (!Buffer.isBuffer(bytes))
      throw new Error('Archive stream must contain bytes');
    hash.update(bytes);
  }
  return hash.digest('hex');
}

/** Legacy history gets the same manifest, continuous log and artifact closure
 * as live chats. Missing and corrupt archives remain distinct outcomes. */
export async function getStandaloneHistoryStorage(
  projectId: string,
  chatId: string,
): Promise<ChatStorageV2 | null> {
  return openStandaloneHistorySnapshot(
    chatId,
    getWorkspaceChatHistoryConversationFilePath(
      resolveCoworkWorkspaceId(projectId),
      chatId,
    ),
  );
}

export async function openStandaloneHistorySnapshot(
  chatId: string,
  filePath: string,
): Promise<ChatStorageV2 | null> {
  const store = new ChatStorageV2(dirname(filePath), chatId, [filePath]);
  if ((await store.authority()) === 'v1') {
    try {
      await stat(filePath);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return null;
      throw error;
    }
  }
  let input: LegacyChatInput | undefined;
  let scratch: string | undefined;
  try {
    await store.migrate(async () => {
      const digest = await sourceHash(filePath);
      // Spill scratch lives in the OS temp dir, never beside the archive:
      // a scratch directory left inside `chat-history/{chatId}/` would
      // outlive the migration as an empty stray.
      scratch = await mkdtemp(join(tmpdir(), 'canopy-history-migration-'));
      input = await LegacyChatInput.create(scratch);
      const parsed = await input.snapshot(filePath);
      if (
        !isHistoryArchiveSnapshot(parsed) ||
        parsed.chatId !== chatId ||
        parsed.tab.id !== chatId ||
        !Array.isArray(parsed.tab.messages)
      )
        throw new Error(`Invalid standalone archive snapshot: ${filePath}`);
      const rows = input.messages(parsed.tab.messages);
      if (rows.duplicateIds)
        throw new Error('Duplicate standalone archive message identity');
      const metadata = { ...parsed.tab };
      Reflect.deleteProperty(metadata, 'messages');
      return {
        revision: 0,
        index: { activeTabId: '', runtimeByChatId: {} },
        recovery: {
          receipts: [],
          mutationIds: [],
          removedTabIds: [],
          removedArchiveEntryIds: [],
          removedMessageIds: [],
        },
        assertUnchanged: async (): Promise<void> => {
          if ((await sourceHash(filePath)) !== digest)
            throw new Error('Archive changed during migration');
        },
        chats: iterateAsync([
          {
            metadata,
            archive: { archivedAt: parsed.archivedAt, turnCount: 0 },
            messages: rows.iterate(),
          },
        ]),
      };
    });
    return store;
  } finally {
    await input?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

export type { StandaloneArchiveListing } from '@canopy/core-runtime/node/chat/history-index';

/** Desktop shim over the shared listing read (CAN-9908 W-1). */
export async function readArchiveListing(
  projectId: string,
  chatId: string,
): Promise<StandaloneArchiveListing | null> {
  return readHistoryArchiveListing(
    chatId,
    getWorkspaceChatHistoryConversationFilePath(
      resolveCoworkWorkspaceId(projectId),
      chatId,
    ),
  );
}

export async function readArchiveSnapshot(
  projectId: string,
  chatId: string,
  selection: ChatReadSelection = {},
): Promise<StandaloneArchiveSnapshotFile | null> {
  return readArchiveSnapshotForIndex(projectId, chatId, selection);
}

export async function readArchiveSnapshotForIndex(
  projectId: string,
  chatId: string,
  selection: ChatReadSelection = {},
): Promise<StandaloneArchiveSnapshotFile | null> {
  const store = await getStandaloneHistoryStorage(projectId, chatId);
  if (!store) return null;
  const state = await new ChatStateV2Backend(store).state(selection);
  const entry = state.archivesFile.archived.find(
    (entry) => entry.tab.id === chatId,
  );
  if (!entry) throw new Error('Standalone archive index is missing its chat');
  return {
    version: 1,
    projectId,
    chatId,
    archivedAt: entry.archivedAt,
    tab: entry.tab,
  };
}

export async function readArchiveMeta(
  projectId: string,
  chatId: string,
): Promise<StandaloneChatMetaFile | null> {
  try {
    return await readArchiveMetaForIndex(projectId, chatId);
  } catch {
    return null;
  }
}

/** Strict metadata reader used when a failed read must preserve indexed data. */
export async function readArchiveMetaForIndex(
  projectId: string,
  chatId: string,
): Promise<StandaloneChatMetaFile | null> {
  return readHistoryChatMetaFile(
    getWorkspaceChatHistoryMetaFilePath(
      resolveCoworkWorkspaceId(projectId),
      chatId,
    ),
    isStandaloneChatMetaFile,
  );
}

/** Desktop shim over the shared core-runtime summary read (CAN-9199 S37). */
export async function readArchiveSummary(
  projectId: string,
  chatId: string,
): Promise<string> {
  return readStandaloneHistorySummary(
    getWorkspacesRootDir(),
    resolveCoworkWorkspaceId(projectId),
    chatId,
  );
}

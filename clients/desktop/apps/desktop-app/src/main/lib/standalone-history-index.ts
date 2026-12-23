import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
} from '@canopy/core-runtime/storage';
import type { StandaloneArchiveListEntry } from '@canopy/desktop-shared/types';
import {
  buildHistoryEntry as buildSharedHistoryEntry,
  listHistoryChatIdsIn,
} from '@canopy/core-runtime/node/chat/history-index';
import { getWorkspaceChatHistoryRootDir, getWorkspaceDir } from './paths';
import { ensureCoworkDerivedDirInDaemon } from './daemon-cowork-derived-route';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { isRecord } from './type-guards';
import {
  readArchiveListing,
  readArchiveMeta,
  readArchiveSummary,
} from './standalone-history';

function getHistoryIndexFilePath(projectId: string): string {
  return join(
    getWorkspaceDir(resolveCoworkWorkspaceId(projectId)),
    'derived',
    'history-index.json',
  );
}

interface HistoryIndexFile {
  version: 1;
  entries: StandaloneArchiveListEntry[];
}

function isArchiveListEntry(
  value: unknown,
): value is StandaloneArchiveListEntry {
  return (
    isRecord(value) &&
    typeof value.chatId === 'string' &&
    typeof value.title === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.archivedAt === 'string' &&
    typeof value.messageCount === 'number' &&
    typeof value.hasConversationSnapshot === 'boolean' &&
    typeof value.legacySummaryOnly === 'boolean' &&
    (value.summaryPreview === undefined ||
      typeof value.summaryPreview === 'string') &&
    (value.providerType === undefined || typeof value.providerType === 'string')
  );
}

export async function listHistoryChatIds(projectId: string): Promise<string[]> {
  return listHistoryChatIdsIn(
    getWorkspaceChatHistoryRootDir(resolveCoworkWorkspaceId(projectId)),
  );
}

function buildHistoryEntry(
  projectId: string,
  chatId: string,
): Promise<StandaloneArchiveListEntry | null> {
  return buildSharedHistoryEntry(
    chatId,
    () => readArchiveMeta(projectId, chatId),
    () => readArchiveListing(projectId, chatId),
    () => readArchiveSummary(projectId, chatId),
  );
}

export async function rebuildHistoryIndex(
  projectId: string,
): Promise<StandaloneArchiveListEntry[]> {
  const entries = await listHistoryChatIds(projectId);

  // Sequential on purpose: each legacy listing spills its rows to scratch,
  // so a workspace with many archives must not open them all at once.
  const built: StandaloneArchiveListEntry[] = [];
  for (const chatId of entries) {
    const entry = await buildHistoryEntry(projectId, chatId);
    if (entry) built.push(entry);
  }

  built.sort(
    (a, b) =>
      new Date(b.archivedAt).getTime() - new Date(a.archivedAt).getTime(),
  );

  const filePath = getHistoryIndexFilePath(projectId);
  // CAN-9908 fix round 1 (S-I4): the cache has its own legacy row inside the
  // daemon's workspace_derived, so this rebuild stays Electron main's.
  assertStorageWriteAllowed(
    'workspace_derived_history_index',
    'electron_main',
    STORAGE_OWNERSHIP,
  );
  // The cache file stays local. Only the daemon may create its parent.
  // Returning the rebuilt entries without caching keeps history available
  // if the daemon cannot prepare the directory.
  const outcome = await ensureCoworkDerivedDirInDaemon(
    resolveCoworkWorkspaceId(projectId),
  );
  if (outcome !== 'created' && outcome !== 'already_created') return built;
  // eslint-disable-next-line admitted-writers/no-unadmitted-write -- writes the workspace_derived_history_index cache file (its own legacy row) inside the folder the daemon created, never the workspace_derived folder; remove when a daemon history-index writer lands (CAN-9908 S-I4).
  await writeFile(
    filePath,
    JSON.stringify(
      { version: 1, entries: built } satisfies HistoryIndexFile,
      null,
      2,
    ),
    'utf8',
  );
  return built;
}

export async function loadHistoryIndex(
  projectId: string,
): Promise<StandaloneArchiveListEntry[]> {
  try {
    const raw = await readFile(getHistoryIndexFilePath(projectId), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed) &&
      parsed.version === 1 &&
      Array.isArray(parsed.entries)
    ) {
      return parsed.entries.filter(isArchiveListEntry);
    }
  } catch {
    // Rebuild below.
  }

  return rebuildHistoryIndex(projectId);
}

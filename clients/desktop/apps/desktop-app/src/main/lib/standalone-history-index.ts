import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { StandaloneArchiveListEntry } from '@canopy/desktop-shared/types';
import {
  buildHistoryEntry as buildSharedHistoryEntry,
  listHistoryChatIdsIn,
} from '@canopy/core-runtime/node/chat/history-index';
import {
  getWorkspaceChatHistoryRootDir,
  getWorkspaceDerivedDir,
} from './paths';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { isRecord } from './type-guards';
import {
  readArchiveListing,
  readArchiveMeta,
  readArchiveSummary,
} from './standalone-history';

function getHistoryIndexFilePath(projectId: string): string {
  return join(
    getWorkspaceDerivedDir(resolveCoworkWorkspaceId(projectId)),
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
  await mkdir(dirname(filePath), { recursive: true });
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

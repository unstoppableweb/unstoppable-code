import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
} from '@canopy/core-runtime/storage';
import type { StandaloneArchiveListEntry } from '@canopy/desktop-shared/types';
import { historyRecords } from '../canopy-runtime/daemon-chat-history-reads';
import { getWorkspaceDir } from './paths';
import { ensureCoworkDerivedDirInDaemon } from './daemon-cowork-derived-route';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { isRecord } from './type-guards';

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
  const ids: string[] = [];
  for await (const { chatId } of historyRecords(projectId, 'ids'))
    ids.push(chatId);
  return ids;
}

export async function rebuildHistoryIndex(
  projectId: string,
): Promise<StandaloneArchiveListEntry[]> {
  const built: StandaloneArchiveListEntry[] = [];
  for await (const { index } of historyRecords(projectId, 'index')) {
    if (index) built.push(index);
  }

  built.sort(
    (a, b) =>
      new Date(b.archivedAt).getTime() - new Date(a.archivedAt).getTime(),
  );

  const filePath = getHistoryIndexFilePath(projectId);
  assertStorageWriteAllowed(
    'workspace_derived_history_index',
    'electron_main',
    STORAGE_OWNERSHIP,
  );
  const outcome = await ensureCoworkDerivedDirInDaemon(
    resolveCoworkWorkspaceId(projectId),
  );
  if (outcome !== 'created' && outcome !== 'already_created') return built;
  // eslint-disable-next-line admitted-writers/no-unadmitted-write -- writes only the workspace_derived_history_index cache file, never the workspace_derived folder; remove when a daemon history-index writer lands (CAN-9908 S-I4)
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
  } catch {}

  return rebuildHistoryIndex(projectId);
}

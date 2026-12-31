import type { ChatReadSelection } from '../services/chat-state-v2-backend';
import { ChatStorageNewerFormatError } from './chat-delta-journal/format';
import {
  historyMessages,
  historyReadFailure,
  historyRecords,
} from '../canopy-runtime/daemon-chat-history-reads';
import {
  readStandaloneHistoryArchiveOnDaemon,
  standaloneArchiveForDisplay,
} from '../canopy-runtime/daemon-chat-archive-route';
import type {
  StandaloneArchiveSnapshotFile,
  StandaloneChatMetaFile,
} from '@canopy/desktop-shared/types';
import type { StandaloneArchiveListing } from '@canopy/core-runtime/node/chat/history-index';

export type { StandaloneArchiveListing } from '@canopy/core-runtime/node/chat/history-index';

export async function readArchiveListing(
  projectId: string,
  chatId: string,
): Promise<StandaloneArchiveListing | null> {
  for await (const row of historyRecords(projectId, 'listing', chatId)) {
    if (row.newerFormat)
      throw new ChatStorageNewerFormatError(
        'The archive uses a newer chat storage format.',
      );
    if (row.unreadable) throw historyReadFailure();
    return row.listing ?? null;
  }
  return null;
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
  const result = await readStandaloneHistoryArchiveOnDaemon({
    projectId,
    chatId,
  });
  if (!result.transcriptScope.standaloneHistory) return null;
  const { snapshot } = standaloneArchiveForDisplay(result);
  if (!snapshot || !selection.fullTranscript) return snapshot;
  const messages = [];
  for await (const row of historyMessages(projectId, chatId))
    messages.push(row);
  return { ...snapshot, tab: { ...snapshot.tab, messages } };
}

export async function readArchiveMetaForIndex(
  projectId: string,
  chatId: string,
): Promise<StandaloneChatMetaFile | null> {
  for await (const row of historyRecords(projectId, 'metadata', chatId)) {
    if (row.unreadable) throw historyReadFailure();
    return row.metadata ?? null;
  }
  return null;
}

export async function readArchiveSummary(
  projectId: string,
  chatId: string,
): Promise<string> {
  return (await readStandaloneHistoryArchiveOnDaemon({ projectId, chatId }))
    .summary;
}

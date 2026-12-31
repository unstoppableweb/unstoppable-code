import type {
  ArchivedChatEntry,
  ChatTabsFile,
  PersistedChatTab,
  ChatRuntimeState,
  PersistedCommandReceipt,
} from './documents';
import type { VisualOwnerFence } from './chat-visual-contracts';
import { assertTranscriptIdentity } from './chat-transcript-artifacts';
import type { TranscriptDescriptor } from './chat-transcript-log';
import type { ChatTurnLaunchAttemptLedger } from './chat-turn-launch-attempts';
import { isRecord } from '../../type-guards';

export interface ChatIndexEntry extends Omit<
  PersistedChatTab,
  'messages' | 'transcriptLoaded' | 'transcriptWindow'
> {
  transcript: TranscriptDescriptor;
  copiedFrom?: unknown;
}

export interface ChatLiveIndex extends Omit<ChatTabsFile, 'version' | 'tabs'> {
  version: 2;
  revision: number;
  tabs: ChatIndexEntry[];
  runtimeByChatId: Record<string, ChatRuntimeState>;
}

export interface ChatArchiveIndex {
  version: 2;
  revision: number;
  archived: Array<Omit<ArchivedChatEntry, 'tab'> & { tab: ChatIndexEntry }>;
}

export interface ChatRecoveryIndex {
  version: 2;
  activeTabRevision?: number;
  receipts: PersistedCommandReceipt[];
  secretCloseIds?: string[];
  mutationIds: string[];
  removedTabIds: string[];
  removedArchiveEntryIds: string[];
  removedMessageIds: string[];
  removedMessageKeys?: string[];
  visualOwnersByChatId?: Record<string, Record<string, VisualOwnerFence>>;
  turnLaunchAttempts?: ChatTurnLaunchAttemptLedger;
  legacyEvidence?: Array<{
    relativePath: string;
    byteLength: number;
    sha256: string;
  }>;
}

function isChatLiveIndex(value: unknown): value is ChatLiveIndex {
  return (
    isRecord(value) &&
    value.version === 2 &&
    Number.isSafeInteger(value.revision) &&
    typeof value.activeTabId === 'string' &&
    Array.isArray(value.tabs) &&
    value.tabs.every(isRecord) &&
    isRecord(value.runtimeByChatId)
  );
}

function isChatArchiveIndex(value: unknown): value is ChatArchiveIndex {
  return (
    isRecord(value) &&
    value.version === 2 &&
    Number.isSafeInteger(value.revision) &&
    Array.isArray(value.archived) &&
    value.archived.every((entry) => isRecord(entry) && isRecord(entry.tab))
  );
}

function isChatRecoveryIndex(value: unknown): value is ChatRecoveryIndex {
  return (
    isRecord(value) &&
    value.version === 2 &&
    Array.isArray(value.receipts) &&
    (value.secretCloseIds === undefined ||
      (Array.isArray(value.secretCloseIds) &&
        value.secretCloseIds.every((id) => typeof id === 'string'))) &&
    (value.activeTabRevision === undefined ||
      (typeof value.activeTabRevision === 'number' &&
        Number.isSafeInteger(value.activeTabRevision) &&
        value.activeTabRevision >= 0)) &&
    (value.removedMessageKeys === undefined ||
      (Array.isArray(value.removedMessageKeys) &&
        value.removedMessageKeys.every((key) => typeof key === 'string'))) &&
    [
      value.mutationIds,
      value.removedTabIds,
      value.removedArchiveEntryIds,
      value.removedMessageIds,
    ].every(
      (ids) => Array.isArray(ids) && ids.every((id) => typeof id === 'string'),
    )
  );
}

export class ChatStorageIndexRevisionMismatchError extends Error {}

export function assertChatStorageIndexes(
  indexes: unknown,
  options: {
    allowPendingTranscriptDescriptors?: boolean;
    pendingTranscriptChatIds?: ReadonlySet<string>;
  } = {},
): asserts indexes is {
  live: ChatLiveIndex;
  archive: ChatArchiveIndex;
  recovery: ChatRecoveryIndex;
} {
  if (
    !isRecord(indexes) ||
    !isChatLiveIndex(indexes.live) ||
    !isChatArchiveIndex(indexes.archive)
  )
    throw new Error('Invalid v2 chat indexes');
  if (indexes.live.revision !== indexes.archive.revision)
    throw new ChatStorageIndexRevisionMismatchError('Invalid v2 chat indexes');
  if (!isChatRecoveryIndex(indexes.recovery))
    throw new Error('Invalid v2 recovery metadata');
  const ids = new Set<string>();
  for (const tab of [
    ...indexes.live.tabs,
    ...indexes.archive.archived.map((entry) => entry.tab),
  ]) {
    if (typeof tab.id !== 'string')
      throw new Error('Invalid or duplicate chat index entry');
    assertTranscriptIdentity(tab.id);
    if (
      (tab.transcript?.lastMessageRole !== undefined &&
        tab.transcript.lastMessageRole !== 'user' &&
        tab.transcript.lastMessageRole !== 'assistant') ||
      'messages' in tab ||
      ids.has(tab.id) ||
      (!options.allowPendingTranscriptDescriptors &&
        !options.pendingTranscriptChatIds?.has(tab.id) &&
        tab.transcript?.format !== 'complete-message-jsonl-v1')
    )
      throw new Error('Invalid or duplicate chat index entry');
    ids.add(tab.id);
  }
}

export interface ChatIndexSummary {
  revision: number;
  chatIds: ReadonlySet<string>;
}

export const INDEX_FILE_NAMES = [
  'live-index.json',
  'archive-index.json',
  'recovery-index.json',
] as const;

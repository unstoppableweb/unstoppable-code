/** The v2 chat index types and the guards every index read and commit uses. */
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

/** Retained command/replay fences are metadata; never carry v1 message rows. */
export interface ChatRecoveryIndex {
  version: 2;
  /** Revision of the last committed active-tab choice in a workflow scope. */
  activeTabRevision?: number;
  receipts: PersistedCommandReceipt[];
  mutationIds: string[];
  removedTabIds: string[];
  removedArchiveEntryIds: string[];
  removedMessageIds: string[];
  /** JSON [chatId, messageId] tuples; scoped fences for new recovery writes. */
  removedMessageKeys?: string[];
  /** First-block ownership fences for staged visuals; absent when empty. */
  visualOwnersByChatId?: Record<string, Record<string, VisualOwnerFence>>;
  /** The chat turn launch attempts (CAN-9909 8-C D2); absent when none was minted. */
  turnLaunchAttempts?: ChatTurnLaunchAttemptLedger;
  /**
   * Legacy files retained as evidence: unreadable sources, and family files
   * migration read but did not use or never reads (a superseded snapshot, the
   * journal backup), so legacy cleanup may remove the originals.
   */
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

/**
 * The live and archive indexes are each valid but carry different
 * revisions. A lease-free reader of a version 3 scope meets this when a
 * checkpoint publishes the two files between its reads, so it retries; every
 * other caller fails closed on it exactly as on any invalid index. The
 * message and name stay those of the plain error it replaces.
 */
export class ChatStorageIndexRevisionMismatchError extends Error {}

/** Validate the same canonical index contract for disk reads and commits. */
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

/** What a scope transaction needs to know about the committed indexes. */
export interface ChatIndexSummary {
  revision: number;
  /** Every indexed chat, live and archived. */
  chatIds: ReadonlySet<string>;
}

export const INDEX_FILE_NAMES = [
  'live-index.json',
  'archive-index.json',
  'recovery-index.json',
] as const;

import { join } from 'node:path';
import { toAppError } from '@canopy/protocol/app-errors';
import { assertChatStorageIndexes, ChatStorageV2 } from './chat-storage-v2';
import {
  chatIndexRecord,
  isChatScopeRecordEmpty,
  readChatScopeRecordText,
} from './chat-scope-file-codec';
import {
  DELTA_CHECKPOINT_MARKER_NAME,
  DELTA_CHECKPOINT_STAGED_SUFFIX,
  DELTA_JOURNAL_FILE_NAME,
  DELTA_JOURNAL_V2_FILE_NAME,
} from './chat-delta-journal/format';
import {
  assertJournalCovers,
  type DeltaCheckpointState,
  type DeltaJournalContents,
  primaryEffects,
  readCheckpointState,
  readDeltaJournalFile,
  recordsAfter,
  replayIndexMetadataCooperative,
} from './chat-delta-journal/replay';
import {
  readPendingTransactionIndexes,
  type ChatStorageIndexes,
} from './chat-storage-transactions';
import { chatStorageScopeIds } from './chat-storage-discovery';
import { confinedFsAt } from './confined-fs';
import { isRecord } from '../../type-guards';

const absentAsNull = (error: unknown): null => {
  if (isRecord(error) && error.code === 'ENOENT') return null;
  throw error;
};

const journals = [DELTA_JOURNAL_V2_FILE_NAME, DELTA_JOURNAL_FILE_NAME];

function indexedIds({ live, archive }: ChatStorageIndexes): Set<string> {
  return new Set([
    ...live.tabs.map((tab) => tab.id),
    ...archive.archived.map((entry) => entry.tab.id),
  ]);
}

export interface UnlistedChatFolderReport {
  readonly onUnconfirmed: (chatId: string, error?: Error) => void;
  readonly warn: (message: string, detail: unknown) => void;
}

type Warn = UnlistedChatFolderReport['warn'];

function reportDamagedFolder(error: unknown, warn: Warn): Error {
  const failure = toAppError(error);
  const message = 'Could not verify a chat folder without a manifest';
  warn(message, {
    referenceId: failure?.referenceId,
    code: failure?.code,
    errno: failure?.detail.errno,
  });
  return new Error(failure ? `${message} (${failure.referenceId})` : message);
}

function collectIndexIds(
  text: string,
  ids: Set<string>,
  chatIds: ReadonlySet<string>,
  warn: Warn,
): number | undefined {
  let index: unknown;
  try {
    index = JSON.parse(text);
  } catch (error) {
    reportDamagedFolder(error, warn);
    for (const id of chatIds)
      if (text.includes(JSON.stringify(id))) ids.add(id);
    return;
  }
  if (!isRecord(index)) return;
  if (Array.isArray(index.tabs))
    for (const tab of index.tabs)
      if (isRecord(tab) && typeof tab.id === 'string') ids.add(tab.id);
  if (Array.isArray(index.archived))
    for (const entry of index.archived)
      if (
        isRecord(entry) &&
        isRecord(entry.tab) &&
        typeof entry.tab.id === 'string'
      )
        ids.add(entry.tab.id);
  if (
    isRecord(index.liveIndexSegments) &&
    Array.isArray(index.liveIndexSegments.tabOrder)
  )
    for (const id of index.liveIndexSegments.tabOrder)
      if (typeof id === 'string') ids.add(id);
  return typeof index.revision === 'number' &&
    Number.isSafeInteger(index.revision)
    ? index.revision
    : undefined;
}

const couldNotRead = (error: unknown): boolean =>
  isRecord(error) &&
  typeof error.code === 'string' &&
  error.code !== 'ENOENT' &&
  error.code !== 'ENOTDIR';

async function remainingIds(
  store: ChatStorageV2,
  files: readonly string[],
  chatIds: ReadonlySet<string>,
  warn: Warn,
  journal: DeltaJournalContents | undefined,
): Promise<Set<string>> {
  const { directory, sealing } = store;
  const ids = new Set<string>();
  const transcripts = join(directory, 'transcripts');
  for (const dir of [transcripts, join(transcripts, 'message-index')]) {
    const names = await store.files.readdir(dir).catch(absentAsNull);
    for (const name of names ?? []) {
      const id = name.split('.')[0];
      if (id) ids.add(id);
    }
  }
  let revision: number | undefined;
  const confirmed = new Set<string>();
  for (const record of ['live-index.json', 'archive-index.json']) {
    for (const name of [record, record + DELTA_CHECKPOINT_STAGED_SUFFIX]) {
      if (!files.includes(name)) continue;
      const text = await readChatScopeRecordText(
        chatIndexRecord(sealing, record),
        join(directory, name),
      );
      const current = collectIndexIds(text, ids, chatIds, warn);
      if (current === undefined) continue;
      if (revision !== undefined && current !== revision)
        throw new Error('The remaining chat indexes disagree.');
      revision = current;
      if (name === record) confirmed.add(record);
    }
  }
  if (!journal) return ids;
  if (revision !== undefined)
    assertJournalCovers(journal, { revision, transcriptProgress: revision });
  const changes = new Map<string, boolean>();
  for (const record of recordsAfter(
    journal,
    revision ?? journal.segment.baseRevision,
  ))
    for (const effect of primaryEffects(record))
      changes.set(effect.chatId, effect.kind !== 'delete');
  for (const [id, present] of changes) {
    if (present) ids.add(id);
    else if (
      confirmed.has('live-index.json') &&
      confirmed.has('archive-index.json')
    )
      ids.delete(id);
  }
  return ids;
}

async function checkUnlistedFolder(
  store: ChatStorageV2,
  chatIds: ReadonlySet<string>,
  { onUnconfirmed, warn }: UnlistedChatFolderReport,
): Promise<void> {
  const { directory } = store;
  const { scopeId } = store.descriptor();
  const files = await store.files.readdir(directory).catch(absentAsNull);
  if (!files?.length) return;
  const present = journals.filter((name) => files.includes(name));
  if (present.length > 1) {
    const older = await readDeltaJournalFile(
      directory,
      scopeId,
      DELTA_JOURNAL_FILE_NAME,
    );
    if (older.records.length || older.tornTail)
      throw new Error('The chat folder has conflicting journals.');
  }
  const journal = present[0]
    ? await readDeltaJournalFile(directory, scopeId, present[0])
    : undefined;
  if (journal?.tornTail) throw new Error('The chat journal is incomplete.');
  const interrupted = files.includes(DELTA_CHECKPOINT_MARKER_NAME);
  if (!journal && interrupted)
    throw new Error('The chat folder has an unfinished checkpoint.');
  const metadata = 'metadata-journal.jsonl';
  if (
    files.includes(metadata) &&
    !(await isChatScopeRecordEmpty(
      chatIndexRecord(store.sealing, metadata),
      join(directory, metadata),
    ))
  ) {
    if (journal) throw new Error('The chat folder has conflicting journals.');
    const pending = await readPendingTransactionIndexes(store);
    if (!pending)
      throw new Error('The chat folder has an incomplete transaction.');
    for (const id of indexedIds(pending))
      if (chatIds.has(id)) onUnconfirmed(id);
    return;
  }
  let checkpoint: DeltaCheckpointState;
  try {
    checkpoint = await readCheckpointState(
      directory,
      scopeId,
      assertChatStorageIndexes,
    );
  } catch (error) {
    if (couldNotRead(error) || interrupted) throw error;
    const failure = reportDamagedFolder(error, warn);
    const ids = await remainingIds(store, files, chatIds, warn, journal);
    for (const id of ids) if (chatIds.has(id)) onUnconfirmed(id, failure);
    return;
  }
  let { indexes } = checkpoint;
  if (journal) {
    assertJournalCovers(journal, checkpoint);
    const replay = await replayIndexMetadataCooperative(
      indexes,
      recordsAfter(journal, checkpoint.revision),
      assertChatStorageIndexes,
    );
    indexes = replay.indexes;
  } else if (checkpoint.marker) {
    throw new Error('The chat folder has an unfinished checkpoint.');
  }
  for (const id of indexedIds(indexes)) if (chatIds.has(id)) onUnconfirmed(id);
}

export async function chatsHeldInProject(
  root: string,
  chatIds: ReadonlySet<string>,
  unlisted?: UnlistedChatFolderReport,
): Promise<Set<string>> {
  const files = confinedFsAt(root);
  const held = new Set<string>();
  const scopeIds = await chatStorageScopeIds(root);
  for (const scopeId of scopeIds) {
    const { live, archive } = await new ChatStorageV2(root, scopeId).indexes();
    for (const { id } of live.tabs) if (chatIds.has(id)) held.add(id);
    for (const { tab } of archive.archived)
      if (chatIds.has(tab.id)) held.add(tab.id);
  }
  if (unlisted) {
    const listed = new Set(scopeIds);
    const entries = await files
      .readdir(join(root, 'chat-storage-v2'), { withFileTypes: true })
      .catch(absentAsNull);
    for (const entry of entries ?? []) {
      if (
        !entry.isDirectory() ||
        listed.has(entry.name) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(entry.name)
      )
        continue;
      try {
        await checkUnlistedFolder(
          new ChatStorageV2(root, entry.name),
          chatIds,
          unlisted,
        );
      } catch (error) {
        const failure = reportDamagedFolder(error, unlisted.warn);
        for (const id of chatIds)
          if (!held.has(id)) unlisted.onUnconfirmed(id, failure);
      }
    }
  }
  for (const name of (await files
    .readdir(join(root, 'chat-history'))
    .catch(absentAsNull)) ?? [])
    if (chatIds.has(name)) held.add(name);
  for (const folder of ['chats', 'chat-archives', 'chat-journals'])
    for (const name of (await files
      .readdir(join(root, folder))
      .catch(absentAsNull)) ?? []) {
      const older = /^(.+)\.(?:json(?:\.bak)?|jsonl)$/.exec(name)?.[1];
      if (older === undefined || scopeIds.includes(older)) continue;
      const text = await files.readFile(join(root, folder, name), 'utf8');
      for (const id of chatIds) if (text.includes(id)) held.add(id);
    }
  return held;
}

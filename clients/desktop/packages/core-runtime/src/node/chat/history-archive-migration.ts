import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '../../storage';
import type { ChatStorageWriterPrincipal } from '../agent/hosting';
import {
  isMissingFile,
  openMigratedStandaloneHistory,
} from './history-archive-open';
import { isHistoryArchiveSnapshot } from './history-index';
import { LegacyChatInput } from './state/lib/legacy-chat-input';
import { ChatStorageV2 } from './storage/chat-storage-v2';
import { iterateAsync } from './storage/cooperative-json';

/*
 * CAN-6995 (boss ruling 2b, option B): the one writer of a legacy standalone
 * archive's storage. A chat archived before chat storage v2 sits in
 * `chat-history/{chatId}/conversation.json`; the first read migrates it, in
 * place, into the same manifest and continuous log live chats use.
 *
 * The migration is a write to two rows: `chat_history_legacy` (the archive
 * folder) and the chat storage rows `ChatStorageV2.migrate` admits. Only
 * core-daemon runs it (lazily, on first access through
 * `core.chat.history.archive.get`). Electron main never calls this: it reads
 * an archive the daemon has already migrated, and asks the daemon to migrate
 * one that is not.
 */

/** The message a corrupt or mismatched legacy snapshot fails with. */
export const INVALID_STANDALONE_ARCHIVE_SNAPSHOT =
  'Invalid standalone archive snapshot';

/** Thrown, before anything is written, for a snapshot that does not parse. */
export class InvalidStandaloneArchiveSnapshotError extends Error {
  public constructor(public readonly chatId: string) {
    super(`${INVALID_STANDALONE_ARCHIVE_SNAPSHOT}: ${chatId}`);
    this.name = 'InvalidStandaloneArchiveSnapshotError';
  }
}

export interface StandaloneHistoryMigrationAdmission {
  /** The process migrating; only a row that names it admits the write. */
  readonly writerPrincipal: ChatStorageWriterPrincipal;
  /** Test seam: the ownership rows to check; the compiled rows otherwise. */
  readonly ownershipRows?: readonly StorageOwnershipRow[];
}

/**
 * Throws `StorageWriteRefusedError` unless `principal` may write legacy
 * standalone archives under `rows`. Named by literal, so the ownership census
 * sees this module as the row's writer.
 */
export function assertStandaloneHistoryWriteAllowed(
  principal: ChatStorageWriterPrincipal,
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): void {
  const decision = evaluateStorageWrite('chat_history_legacy', principal, rows);
  if (decision.allowed) return;
  throw new StorageWriteRefusedError(
    'chat_history_legacy',
    principal,
    decision.reason,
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

/**
 * The archive's store, migrated on first access. Null when there is neither
 * a migrated store nor a legacy snapshot. A snapshot that does not parse, or
 * names another chat, fails with {@link InvalidStandaloneArchiveSnapshotError}
 * and writes nothing: the source is validated before the store admits a
 * writer.
 */
export async function migrateStandaloneHistorySnapshot(
  chatId: string,
  filePath: string,
  admission: StandaloneHistoryMigrationAdmission,
): Promise<ChatStorageV2 | null> {
  const opened = await openMigratedStandaloneHistory(chatId, filePath);
  if (opened.kind === 'migrated') return opened.store;
  if (opened.kind === 'missing') return null;
  const store = new ChatStorageV2(dirname(filePath), chatId, [filePath]);
  assertStandaloneHistoryWriteAllowed(
    admission.writerPrincipal,
    admission.ownershipRows,
  );
  // Validate the snapshot before the store admits a writer, so a corrupt
  // archive fails closed with nothing written (no lock, manifest or log).
  if ((await store.authority()) === 'v1')
    await assertStandaloneHistorySnapshotValid(chatId, filePath);
  let input: LegacyChatInput | undefined;
  let scratch: string | undefined;
  try {
    await store.migrate(
      async () => {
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
          throw new InvalidStandaloneArchiveSnapshotError(chatId);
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
      },
      undefined,
      {
        writerPrincipal: admission.writerPrincipal,
        ...(admission.ownershipRows
          ? { ownershipRows: admission.ownershipRows }
          : {}),
      },
    );
    return store;
  } finally {
    await input?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Parses the legacy snapshot without writing anything. Throws
 * {@link InvalidStandaloneArchiveSnapshotError} unless it is a version 1
 * snapshot of `chatId` with a message list.
 */
export async function assertStandaloneHistorySnapshotValid(
  chatId: string,
  filePath: string,
): Promise<void> {
  let scratch: string | undefined;
  let input: LegacyChatInput | undefined;
  try {
    scratch = await mkdtemp(join(tmpdir(), 'canopy-history-validate-'));
    input = await LegacyChatInput.create(scratch);
    let parsed: unknown;
    try {
      parsed = await input.snapshot(filePath);
    } catch (error) {
      if (isMissingFile(error)) throw error;
      throw new InvalidStandaloneArchiveSnapshotError(chatId);
    }
    if (
      !isHistoryArchiveSnapshot(parsed) ||
      parsed.chatId !== chatId ||
      parsed.tab.id !== chatId ||
      !Array.isArray(parsed.tab.messages)
    )
      throw new InvalidStandaloneArchiveSnapshotError(chatId);
  } finally {
    await input?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

import { createHash } from 'node:crypto';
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
import { confinedFsFor, rethrowConfinementError } from './storage/confined-fs';
import { iterateAsync } from './storage/cooperative-json';

export const INVALID_STANDALONE_ARCHIVE_SNAPSHOT =
  'Invalid standalone archive snapshot';

export class InvalidStandaloneArchiveSnapshotError extends Error {
  public constructor(public readonly chatId: string) {
    super(`${INVALID_STANDALONE_ARCHIVE_SNAPSHOT}: ${chatId}`);
    this.name = 'InvalidStandaloneArchiveSnapshotError';
  }
}

export interface StandaloneHistoryMigrationAdmission {
  readonly writerPrincipal: ChatStorageWriterPrincipal;
  readonly ownershipRows?: readonly StorageOwnershipRow[];
}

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
  const files = confinedFsFor(dirname(path));
  for await (const bytes of files.createReadStream(path)) {
    if (!Buffer.isBuffer(bytes))
      throw new Error('Archive stream must contain bytes');
    hash.update(bytes);
  }
  return hash.digest('hex');
}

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
  if ((await store.authority()) === 'v1')
    await assertStandaloneHistorySnapshotValid(chatId, filePath);
  let input: LegacyChatInput | undefined;
  let scratch: string | undefined;
  try {
    await store.migrate(
      async () => {
        const digest = await sourceHash(filePath);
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
      rethrowConfinementError(error);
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

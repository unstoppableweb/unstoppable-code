import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  evaluateDaemonStorageWrite,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '../../../storage';
import {
  renameWithRetry,
  WINDOWS_RENAME_ATTEMPTS,
} from '../delegation/private-storage';

/** The host OS the daemon passes in; core-runtime reads no platform itself. */
export type ScopeDeletionRecordsOperatingSystem = string | null;

/*
 * CAN-9908 fix round 1 (S-I1, S-I2): the durable record of a chat scope
 * wipe core-daemon has started; only the daemon chat host
 * (apps/core-daemon/src/chat-host-scope.ts) calls these. A
 * `core.chat.scope.deletion.complete` with
 * `wipe` writes it before it removes anything, bound to the exact storage
 * identity its fence froze, and removes it once the wipe applied or was
 * refused before removing anything. A record left behind (the daemon died
 * mid-wipe, or the wipe failed after it began removing chats) is replayed
 * by the next started chat host before it serves another scope fence: the
 * scope is wiped again under a storage fence if it still resolves to that
 * same storage, and the record is dropped otherwise, so a later scope that
 * reuses the ids is never touched.
 */

/** The ownership row of the records (storage-ownership.yaml). */
export const CHAT_SCOPE_DELETION_RECORDS_NAMESPACE =
  'chat_scope_deletion_records';

const RECORDS_DIRECTORY = 'chat-scope-deletions';

export interface ChatScopeDeletionRecord {
  readonly version: 1;
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  /** The storage the wipe's fence froze (`chatScopeStorageIdentity`). */
  readonly storageIdentity: string;
  readonly recordedAt: string;
}

function recordsDirectory(dataRoot: string): string {
  return join(dataRoot, RECORDS_DIRECTORY);
}

function recordPath(dataRoot: string, storageIdentity: string): string {
  const name = createHash('sha256').update(storageIdentity).digest('hex');
  return join(recordsDirectory(dataRoot), `${name}.json`);
}

function isRecord(value: unknown): value is ChatScopeDeletionRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<ChatScopeDeletionRecord>;
  return (
    record.version === 1 &&
    typeof record.storageIdentity === 'string' &&
    record.storageIdentity.length > 0 &&
    typeof record.recordedAt === 'string' &&
    typeof record.scope === 'object' &&
    record.scope !== null &&
    typeof record.scope.projectId === 'string' &&
    typeof record.scope.worktreeId === 'string'
  );
}

/**
 * Whether the daemon writes the records under `ownership`. Rows that name
 * no records row at all (a host composed with partial test rows) keep no
 * records; any other refusal throws, so a wipe never starts without its
 * record where the row exists.
 */
function admitWrite(ownership: readonly StorageOwnershipRow[]): boolean {
  const decision = evaluateDaemonStorageWrite(
    CHAT_SCOPE_DELETION_RECORDS_NAMESPACE,
    ownership,
  );
  if (decision.allowed) return true;
  if (decision.reason === 'unknown_namespace') return false;
  throw new StorageWriteRefusedError(
    CHAT_SCOPE_DELETION_RECORDS_NAMESPACE,
    'daemon',
    decision.reason,
  );
}

async function syncFolder(
  path: string,
  os: ScopeDeletionRecordsOperatingSystem,
): Promise<void> {
  // Windows cannot open a folder to flush it.
  if (os === 'win32') return;
  const folder = await open(path, 'r');
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}

/** Writes the record durably (a synced sibling renamed into place). */
export async function writeChatScopeDeletionRecord(
  dataRoot: string,
  ownership: readonly StorageOwnershipRow[],
  scope: { readonly projectId: string; readonly worktreeId: string },
  storageIdentity: string,
  os: ScopeDeletionRecordsOperatingSystem,
  now: () => number = Date.now,
): Promise<void> {
  if (!admitWrite(ownership)) return;
  const filePath = recordPath(dataRoot, storageIdentity);
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const record: ChatScopeDeletionRecord = {
    version: 1,
    scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
    storageIdentity,
    recordedAt: new Date(now()).toISOString(),
  };
  const temp = join(
    dirname(filePath),
    `.${basename(filePath)}.${randomUUID()}.tmp`,
  );
  try {
    const file = await open(temp, 'wx', 0o600);
    try {
      await file.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    await renameWithRetry(
      temp,
      filePath,
      os === 'win32' ? WINDOWS_RENAME_ATTEMPTS : 1,
    );
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  await syncFolder(dirname(filePath), os);
}

/** Removes the record of `storageIdentity`; a missing one is fine. */
export async function removeChatScopeDeletionRecord(
  dataRoot: string,
  ownership: readonly StorageOwnershipRow[],
  storageIdentity: string,
): Promise<void> {
  if (!admitWrite(ownership)) return;
  await rm(recordPath(dataRoot, storageIdentity), { force: true });
}

/**
 * CAN-9908 fix round 3b (sec m1): a record file read as one of three
 * things. A file gone meanwhile is `undefined` (settled). A file that is not
 * a record (damaged JSON, another shape, a name that does not match its
 * storage) is `undefined` too, left for an operator and never replayed.
 * Any other read failure throws, so a caller never takes an unreadable
 * record for a settled one.
 */
async function readRecordFile(
  path: string,
  name: string,
): Promise<ChatScopeDeletionRecord | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not a record: left for an operator, never replayed.
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const expected = basename(recordPath('', parsed.storageIdentity));
  return expected === name ? parsed : undefined;
}

/**
 * CAN-9908 fix round 3b (I1): the record of `storageIdentity` as it is now,
 * or `undefined` when there is none. A read failure throws.
 */
export async function readChatScopeDeletionRecord(
  dataRoot: string,
  storageIdentity: string,
): Promise<ChatScopeDeletionRecord | undefined> {
  const path = recordPath(dataRoot, storageIdentity);
  const record = await readRecordFile(path, basename(path));
  return record?.storageIdentity === storageIdentity ? record : undefined;
}

/**
 * Every readable record, oldest first. A file that is not a record (a
 * temporary sibling, damaged JSON) is skipped and left as it is; a folder or
 * record that cannot be read throws (CAN-9908 fix round 3b, sec m1), so the
 * caller keeps chat writes closed rather than miss a pending wipe.
 */
export async function readChatScopeDeletionRecords(
  dataRoot: string,
): Promise<ChatScopeDeletionRecord[]> {
  let names: string[];
  try {
    names = await readdir(recordsDirectory(dataRoot));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records: ChatScopeDeletionRecord[] = [];
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const record = await readRecordFile(
      join(recordsDirectory(dataRoot), name),
      name,
    );
    if (record) records.push(record);
  }
  return records.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
}

import { createHash, randomUUID } from 'node:crypto';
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
import { confinedFsAt, type ConfinedFs } from './confined-fs';

export type ScopeDeletionRecordsOperatingSystem = string | null;

export const CHAT_SCOPE_DELETION_RECORDS_NAMESPACE =
  'chat_scope_deletion_records';

const RECORDS_DIRECTORY = 'chat-scope-deletions';

export interface ChatScopeDeletionRecord {
  readonly version: 1;
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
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
  files: ConfinedFs,
  path: string,
  os: ScopeDeletionRecordsOperatingSystem,
): Promise<void> {
  if (os === 'win32') return;
  const folder = await files.open(path, 'r');
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}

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
  const files = confinedFsAt(dataRoot);
  await files.mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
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
    const file = await files.open(temp, 'wx', 0o600);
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
      files.rename,
    );
  } catch (error) {
    await files.rm(temp, { force: true });
    throw error;
  }
  await syncFolder(files, dirname(filePath), os);
}

export async function removeChatScopeDeletionRecord(
  dataRoot: string,
  ownership: readonly StorageOwnershipRow[],
  storageIdentity: string,
): Promise<void> {
  if (!admitWrite(ownership)) return;
  await confinedFsAt(dataRoot).rm(recordPath(dataRoot, storageIdentity), {
    force: true,
  });
}

async function readRecordFile(
  files: ConfinedFs,
  path: string,
  name: string,
): Promise<ChatScopeDeletionRecord | undefined> {
  let text: string;
  try {
    text = await files.readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const expected = basename(recordPath('', parsed.storageIdentity));
  return expected === name ? parsed : undefined;
}

export async function readChatScopeDeletionRecord(
  dataRoot: string,
  storageIdentity: string,
): Promise<ChatScopeDeletionRecord | undefined> {
  const path = recordPath(dataRoot, storageIdentity);
  const record = await readRecordFile(
    confinedFsAt(dataRoot),
    path,
    basename(path),
  );
  return record?.storageIdentity === storageIdentity ? record : undefined;
}

export async function readChatScopeDeletionRecords(
  dataRoot: string,
): Promise<ChatScopeDeletionRecord[]> {
  const files = confinedFsAt(dataRoot);
  let names: string[];
  try {
    names = await files.readdir(recordsDirectory(dataRoot));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records: ChatScopeDeletionRecord[] = [];
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const record = await readRecordFile(
      files,
      join(recordsDirectory(dataRoot), name),
      name,
    );
    if (record) records.push(record);
  }
  return records.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
}

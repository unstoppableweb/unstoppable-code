import { lstat, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ChatArchiveTarget } from './index';

export const CHAT_CLOSE_PENDING_REVOCATIONS_FILE = join(
  'chat-close',
  'pending-close-ids.json',
);

export const CHAT_CLOSE_LEGACY_REVOCATIONS_FILE = join(
  'chat-close',
  'pending-secret-revocations.json',
);

export interface PendingRevocation extends ChatArchiveTarget {
  readonly receipt?: {
    readonly commandId: string;
    readonly fingerprint: string;
  };
  readonly cutoffMs?: number;
  readonly committed?: boolean;
  readonly closeId?: string;
}

export class DamagedRevocationJournal extends Error {
  constructor() {
    super('Damaged chat close journal');
  }
}

export interface DamagedRevocation {
  readonly projectId: string;
  readonly worktreeId?: unknown;
  readonly chatId?: unknown;
  readonly closeId?: unknown;
}

function hasProject(value: unknown): value is DamagedRevocation {
  return (
    typeof value === 'object' &&
    value !== null &&
    'projectId' in value &&
    typeof value.projectId === 'string' &&
    value.projectId.length > 0
  );
}

function isTarget(record: DamagedRevocation): record is PendingRevocation {
  if (
    typeof record.worktreeId !== 'string' ||
    !record.worktreeId ||
    typeof record.chatId !== 'string' ||
    !record.chatId
  )
    return false;
  if (
    'closeId' in record &&
    (typeof record.closeId !== 'string' ||
      !record.closeId ||
      !('receipt' in record))
  )
    return false;
  if (
    'cutoffMs' in record &&
    (typeof record.cutoffMs !== 'number' ||
      !Number.isSafeInteger(record.cutoffMs) ||
      record.cutoffMs < 0)
  )
    return false;
  if (
    'committed' in record &&
    (record.committed !== true ||
      (!('cutoffMs' in record) && !('closeId' in record)))
  )
    return false;
  if ('receipt' in record) {
    const receipt = record.receipt;
    if (
      (!('cutoffMs' in record) && !('closeId' in record)) ||
      typeof receipt !== 'object' ||
      receipt === null ||
      !('commandId' in receipt && typeof receipt.commandId === 'string') ||
      !('fingerprint' in receipt && typeof receipt.fingerprint === 'string')
    )
      return false;
  }
  return true;
}

async function readRows(journalPath: string): Promise<unknown[] | undefined> {
  let text: string;
  try {
    text = await readFile(journalPath, 'utf8');
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DamagedRevocationJournal();
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('version' in parsed) ||
    parsed.version !== 1 ||
    !('pending' in parsed) ||
    !Array.isArray(parsed.pending)
  )
    throw new DamagedRevocationJournal();
  const rows: unknown[] = parsed.pending;
  return rows;
}

export interface PendingRevocationsJournal {
  readonly pending: PendingRevocation[];
  readonly damaged: DamagedRevocation[];
  readonly blocks: (target: ChatArchiveTarget) => boolean;
  readonly legacyPath?: string;
}

export async function readPendingRevocations(
  dataRoot: string,
  sync?: (directory: string) => Promise<unknown>,
): Promise<PendingRevocationsJournal> {
  const legacyPath = join(dataRoot, CHAT_CLOSE_LEGACY_REVOCATIONS_FILE);
  const legacy = await readRows(legacyPath);
  const current = await readRows(
    join(dataRoot, CHAT_CLOSE_PENDING_REVOCATIONS_FILE),
  );
  const pending: PendingRevocation[] = [];
  const damaged: DamagedRevocation[] = [];
  const copied = legacy && new Set(current?.map((row) => JSON.stringify(row)));
  for (const row of [
    ...(current ?? []),
    ...(legacy ?? []).filter((row) => !copied?.has(JSON.stringify(row))),
  ]) {
    if (!hasProject(row)) throw new DamagedRevocationJournal();
    if (isTarget(row)) pending.push(row);
    else damaged.push(row);
  }
  const blocks = (target: ChatArchiveTarget): boolean =>
    damaged.some(
      (row) =>
        row.projectId === target.projectId &&
        (typeof row.worktreeId !== 'string' ||
          !row.worktreeId ||
          (row.worktreeId === target.worktreeId &&
            (typeof row.chatId !== 'string' ||
              !row.chatId ||
              row.chatId === target.chatId))),
    );
  if (sync) {
    const folder = dirname(legacyPath);
    const exists = await lstat(folder).then(
      () => true,
      (error: unknown) => {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ENOENT'
        )
          return false;
        throw error;
      },
    );
    if (!exists) await mkdir(dataRoot, { recursive: true, mode: 0o700 });
    await sync(exists ? folder : dataRoot);
  }
  return { pending, damaged, blocks, ...(legacy && { legacyPath }) };
}

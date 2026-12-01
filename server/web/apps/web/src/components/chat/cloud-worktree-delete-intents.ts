/**
 * Repository worktree deletes still waiting on their archive (REG-3022 C7,
 * R82), kept in this tab's `sessionStorage`.
 *
 * Delete of a live worktree archives it first: the server deletes only an
 * archived one. The archive is a server job that can outlive the page's wait,
 * a reload or a choice made later, so the user's intent to delete is recorded
 * with the archive attempt it belongs to. Whoever sees that attempt archive
 * (the archive's own wait, a background read, a reload) finishes the delete
 * at the archived revision, or says it could not. A record goes once the
 * delete is done or cannot be, when the worktree is kept, or when another
 * attempt takes over.
 *
 * Account scoping: the storage key and every record carry the account key,
 * and a read keeps only records whose key agrees.
 *
 * Browser-safe. Storage can be missing or throw (privacy mode, quota): the
 * account's intents are then kept in this page's memory, which reads prefer
 * until a write reaches storage again. A reload then forgets them, and a
 * delete whose archive that page stops waiting for stays an archive.
 */

import { isUuid } from '@/lib/uuid';

/** Every key this module writes starts with it; nothing else does. */
const STORAGE_PREFIX = 'canopy:cloud-worktree-delete:v1:';
const ACCOUNT_KEY_MAX_LENGTH = 256;
/** A tab has no reason to hold more pending deletes than this. */
const MAX_INTENTS = 50;
/**
 * The intents storage would not take, by account key: this page's copy,
 * newer than anything storage holds for that account.
 */
const unsavedIntents = new Map<string, readonly CloudWorktreeDeleteIntent[]>();

export interface CloudWorktreeDeleteIntent {
  /** The `CloudWorktree` external id. */
  readonly worktreeId: string;
  /** The archive attempt the delete waits on. */
  readonly attempt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAccountKey(accountKey: string): boolean {
  return (
    accountKey.trim().length > 0 && accountKey.length <= ACCOUNT_KEY_MAX_LENGTH
  );
}

function storageKey(accountKey: string): string {
  return `${STORAGE_PREFIX}${accountKey}`;
}

function sessionStorageOrNull(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function readIntent(
  value: unknown,
  accountKey: string,
): CloudWorktreeDeleteIntent | null {
  if (!isRecord(value) || value.accountKey !== accountKey) return null;
  const { worktreeId, attempt } = value;
  return typeof worktreeId === 'string' &&
    isUuid(worktreeId) &&
    typeof attempt === 'number' &&
    Number.isSafeInteger(attempt) &&
    attempt >= 1
    ? { worktreeId, attempt }
    : null;
}

/** The account's pending deletes, oldest first. */
export function readWorktreeDeleteIntents(
  accountKey: string,
): readonly CloudWorktreeDeleteIntent[] {
  if (!isAccountKey(accountKey)) return [];
  const unsaved = unsavedIntents.get(accountKey);
  if (unsaved !== undefined) return unsaved;
  const storage = sessionStorageOrNull();
  if (storage === null) return [];
  try {
    const parsed: unknown = JSON.parse(
      storage.getItem(storageKey(accountKey)) ?? '[]',
    );
    if (!Array.isArray(parsed)) return [];
    const entries: readonly unknown[] = parsed;
    return entries.flatMap((entry) => {
      const intent = readIntent(entry, accountKey);
      return intent === null ? [] : [intent];
    });
  } catch {
    return [];
  }
}

function writeIntents(
  accountKey: string,
  intents: readonly CloudWorktreeDeleteIntent[],
): void {
  const kept = intents.slice(-MAX_INTENTS);
  const storage = sessionStorageOrNull();
  try {
    if (storage === null) throw new Error('Session storage is unavailable.');
    if (kept.length === 0) {
      storage.removeItem(storageKey(accountKey));
    } else {
      storage.setItem(
        storageKey(accountKey),
        JSON.stringify(
          kept.map((intent) => ({
            accountKey,
            worktreeId: intent.worktreeId,
            attempt: intent.attempt,
          })),
        ),
      );
    }
    unsavedIntents.delete(accountKey);
  } catch {
    // Unavailable storage keeps the intent in this page only.
    unsavedIntents.set(accountKey, kept);
  }
}

/** Records (or moves to a new attempt) the delete of one worktree. */
export function recordWorktreeDeleteIntent(
  accountKey: string,
  intent: CloudWorktreeDeleteIntent,
): void {
  if (!isAccountKey(accountKey) || !isUuid(intent.worktreeId)) return;
  writeIntents(accountKey, [
    ...readWorktreeDeleteIntents(accountKey).filter(
      (candidate) => candidate.worktreeId !== intent.worktreeId,
    ),
    intent,
  ]);
}

/** Forgets the delete of one worktree. */
export function releaseWorktreeDeleteIntent(
  accountKey: string,
  worktreeId: string,
): void {
  if (!isAccountKey(accountKey)) return;
  const intents = readWorktreeDeleteIntents(accountKey);
  const kept = intents.filter((intent) => intent.worktreeId !== worktreeId);
  if (kept.length !== intents.length) writeIntents(accountKey, kept);
}

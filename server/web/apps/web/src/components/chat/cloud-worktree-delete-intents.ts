import { isUuid } from '@/lib/uuid';

const STORAGE_PREFIX = 'canopy:cloud-worktree-delete:v1:';
const ACCOUNT_KEY_MAX_LENGTH = 256;
const MAX_INTENTS = 50;
const unsavedIntents = new Map<string, readonly CloudWorktreeDeleteIntent[]>();

export interface CloudWorktreeDeleteIntent {
  readonly worktreeId: string;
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
    unsavedIntents.set(accountKey, kept);
  }
}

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

export function releaseWorktreeDeleteIntent(
  accountKey: string,
  worktreeId: string,
): void {
  if (!isAccountKey(accountKey)) return;
  const intents = readWorktreeDeleteIntents(accountKey);
  const kept = intents.filter((intent) => intent.worktreeId !== worktreeId);
  if (kept.length !== intents.length) writeIntents(accountKey, kept);
}

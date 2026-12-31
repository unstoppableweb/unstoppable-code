import { isUuid } from '@/lib/uuid';

const STORAGE_PREFIX = 'canopy:cloud-worktree-create:v1:';
const ACCOUNT_KEY_MAX_LENGTH = 256;
const MAX_CLAIMS = 20;

export interface CloudWorktreeCreateClaim {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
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

function readClaim(
  value: unknown,
  accountKey: string,
): CloudWorktreeCreateClaim | null {
  if (!isRecord(value) || value.accountKey !== accountKey) return null;
  const { workspaceId, worktreeId, chatId } = value;
  if (
    typeof workspaceId !== 'string' ||
    typeof worktreeId !== 'string' ||
    typeof chatId !== 'string' ||
    !isUuid(workspaceId) ||
    !isUuid(worktreeId) ||
    !isUuid(chatId)
  ) {
    return null;
  }
  return { workspaceId, worktreeId, chatId };
}

export function readCloudWorktreeCreateClaims(
  accountKey: string,
): readonly CloudWorktreeCreateClaim[] {
  if (!isAccountKey(accountKey)) return [];
  const storage = sessionStorageOrNull();
  if (storage === null) return [];
  try {
    const parsed: unknown = JSON.parse(
      storage.getItem(storageKey(accountKey)) ?? '[]',
    );
    if (!Array.isArray(parsed)) return [];
    const entries: readonly unknown[] = parsed;
    return entries.flatMap((entry) => {
      const claim = readClaim(entry, accountKey);
      return claim === null ? [] : [claim];
    });
  } catch {
    return [];
  }
}

function writeClaims(
  accountKey: string,
  claims: readonly CloudWorktreeCreateClaim[],
): void {
  const storage = sessionStorageOrNull();
  if (storage === null) return;
  try {
    if (claims.length === 0) {
      storage.removeItem(storageKey(accountKey));
      return;
    }
    storage.setItem(
      storageKey(accountKey),
      JSON.stringify(
        claims.map((claim) => ({
          accountKey,
          workspaceId: claim.workspaceId,
          worktreeId: claim.worktreeId,
          chatId: claim.chatId,
        })),
      ),
    );
  } catch {}
}

export function recordCloudWorktreeCreateClaim(
  accountKey: string,
  claim: CloudWorktreeCreateClaim,
): void {
  if (
    !isAccountKey(accountKey) ||
    readClaim({ ...claim, accountKey }, accountKey) === null
  ) {
    return;
  }
  const others = readCloudWorktreeCreateClaims(accountKey).filter(
    (stored) => stored.worktreeId !== claim.worktreeId,
  );
  writeClaims(accountKey, [...others, claim].slice(-MAX_CLAIMS));
}

export function releaseCloudWorktreeCreateClaim(
  accountKey: string,
  worktreeId: string,
): void {
  if (!isAccountKey(accountKey)) return;
  const stored = readCloudWorktreeCreateClaims(accountKey);
  const kept = stored.filter((claim) => claim.worktreeId !== worktreeId);
  if (kept.length !== stored.length) writeClaims(accountKey, kept);
}

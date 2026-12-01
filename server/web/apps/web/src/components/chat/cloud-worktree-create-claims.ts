/**
 * Repository worktree creates still waiting for their first chat (REG-3022),
 * kept in this tab's `sessionStorage` so a reload can finish adopting what a
 * `202` left pending.
 *
 * A record holds identifiers only: the project, the worktree the create
 * claimed and the first chat it claimed. The server stores the first chat's
 * defaults with the worktree, so a reload never re-sends or re-derives them:
 * it reads the worktree, and after a bounded wait asks for an explicit retry,
 * which takes no body. A record is released once its chat is adopted or the
 * create settles without one.
 *
 * Account scoping: the storage key and every record carry the account key (the
 * Better Auth user id), and a read keeps only records whose key agrees, so one
 * account never resumes another's create.
 *
 * Browser-safe. Storage can be missing or throw (privacy mode, quota): reads
 * then see nothing and writes are dropped. A reload then falls back to the
 * worktrees the listing still shows as being created.
 */

import { isUuid } from '@/lib/uuid';

/** Every key this module writes starts with it; nothing else does. */
const STORAGE_PREFIX = 'canopy:cloud-worktree-create:v1:';
const ACCOUNT_KEY_MAX_LENGTH = 256;
/** A tab has no reason to hold more pending creates than this. */
const MAX_CLAIMS = 20;

export interface CloudWorktreeCreateClaim {
  /** The repository project's external id. */
  readonly workspaceId: string;
  /** The `CloudWorktree` external id the create claimed. */
  readonly worktreeId: string;
  /** The first chat's external id the create claimed. */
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

/** One stored record, rebuilt field by field, or `null` when unusable. */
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

/** The account's pending worktree creates, oldest first. */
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
  } catch {
    // Best effort: the listing's CREATING rows still resume after a reload.
  }
}

/** Remember a pending create, replacing an older record of the same worktree. */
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

/** Forget a pending create: its chat was adopted, or none will come. */
export function releaseCloudWorktreeCreateClaim(
  accountKey: string,
  worktreeId: string,
): void {
  if (!isAccountKey(accountKey)) return;
  const stored = readCloudWorktreeCreateClaims(accountKey);
  const kept = stored.filter((claim) => claim.worktreeId !== worktreeId);
  if (kept.length !== stored.length) writeClaims(accountKey, kept);
}

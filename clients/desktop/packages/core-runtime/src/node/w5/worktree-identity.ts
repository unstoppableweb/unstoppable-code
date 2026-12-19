import {
  isUniqueAnimalNameShape,
  pickUniqueAnimalName,
} from '@canopy/protocol/worktree-branch-names';
import { createHash, randomUUID } from 'node:crypto';

import { isWorktreeUuid } from '@canopy/protocol/uuid';

import { isValidId } from '../identifiers';

/**
 * Worktree identity fields on `worktrees.json` rows.
 *
 * A version 2 row is keyed by its `uuid`, shows its `displayName` and, when it
 * was created before UUID IDs, keeps its storage under `storageKey`. Every
 * reader normalizes a version 1 row, keyed by its name `id`, to the same
 * fields, deriving the same `uuid` for a row that has none, so no backfill
 * commit is needed. See docs/planning/2026-10-25-worktree-uuid-identity/design.md.
 */

/** Checked-in namespace for derived worktree UUIDs. Never change it. */
export const WORKTREE_UUID_NAMESPACE = 'e3edba7f-107e-4901-98a1-c96ee3f8eeb4';

/** RFC 4122 UUID v5 (SHA-1, name-based). */
export function uuidV5(name: string, namespace: string): string {
  const namespaceHex = namespace.replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(namespaceHex)) {
    throw new Error(`Invalid UUID namespace: ${namespace}`);
  }
  const bytes = createHash('sha1')
    .update(
      Buffer.concat([
        Buffer.from(namespaceHex, 'hex'),
        Buffer.from(name, 'utf8'),
      ]),
    )
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

/** The UUID every reader assigns to a row that has none. */
export function deriveWorktreeUuid(
  workspaceId: string,
  id: string,
  createdAt: string,
): string {
  return uuidV5(
    JSON.stringify([workspaceId, id, createdAt]),
    WORKTREE_UUID_NAMESPACE,
  );
}

/** A row's identity fields. */
export interface WorktreeRowIdentity {
  uuid: string;
  displayName: string;
  /** Where a worktree created before UUID IDs keeps its storage: its old name. */
  storageKey?: string;
}

/**
 * The identity of a persisted row of a list file of the given version, or
 * `null` when the row is unreadable.
 *
 * A version 1 row is keyed by its name `id`: it keeps a valid persisted `uuid`
 * or derives one from its workspace, name and creation time, its
 * `displayName` defaults to the name, and the name becomes its `storageKey`.
 * A malformed persisted `uuid` or `displayName` makes it unreadable, as since
 * phase 02. A version 2 row carries a UUID-shaped `uuid`, a `displayName` and
 * an optional `storageKey`. The display name and storage key are path
 * segments, so both must pass the ID charset.
 */
export function readWorktreeRowIdentity(
  workspaceId: string,
  version: 1 | 2,
  row: Record<string, unknown>,
): WorktreeRowIdentity | null {
  if (typeof row.createdAt !== 'string') return null;
  if (version === 2) {
    if (!isWorktreeUuid(row.uuid) || !isValidId(row.displayName)) return null;
    if (row.storageKey !== undefined && !isValidId(row.storageKey)) return null;
    return {
      uuid: row.uuid,
      displayName: row.displayName,
      ...(row.storageKey === undefined ? {} : { storageKey: row.storageKey }),
    };
  }
  if (!isValidId(row.id)) return null;
  if (row.uuid !== undefined && !isWorktreeUuid(row.uuid)) return null;
  if (row.displayName !== undefined && !isValidId(row.displayName)) return null;
  return {
    uuid: isWorktreeUuid(row.uuid)
      ? row.uuid
      : deriveWorktreeUuid(workspaceId, row.id, row.createdAt),
    displayName: isValidId(row.displayName) ? row.displayName : row.id,
    storageKey: row.id,
  };
}

/**
 * The UUID a raw row names even when it is otherwise unreadable: a valid
 * persisted `uuid`, else one derived from a version 1 row's `id` and
 * `createdAt`. Used to fence unreadable rows and to key revisions.
 */
export function worktreeRowUuid(
  workspaceId: string,
  row: Record<string, unknown>,
): string | undefined {
  if (isWorktreeUuid(row.uuid)) return row.uuid;
  return typeof row.id === 'string' && typeof row.createdAt === 'string'
    ? deriveWorktreeUuid(workspaceId, row.id, row.createdAt)
    : undefined;
}

/**
 * Normalizes the rows of a list file of the given version to version 2
 * rows. Unreadable rows map to `null` in place, and so do all rows that share
 * one UUID, since none of them can be addressed. No normalized row carries
 * `id`. A version 1 row's `branchGroupingParentWorktreeId`, which names
 * another row of the list by its old `id`, is mapped to that row's `uuid`
 * (never by display name); a parent the list does not hold once is kept.
 */
export function normalizeWorktreeRows(
  workspaceId: string,
  version: 1 | 2,
  rows: readonly unknown[],
): ((Record<string, unknown> & WorktreeRowIdentity) | null)[] {
  const normalized = rows.map((row) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row))
      return null;
    const record: Record<string, unknown> = { ...row };
    const identity = readWorktreeRowIdentity(workspaceId, version, record);
    if (identity === null) return null;
    delete record.id;
    const normalizedRow: Record<string, unknown> & WorktreeRowIdentity = {
      ...record,
      ...identity,
    };
    return normalizedRow;
  });
  const uuidCounts = new Map<string, number>();
  for (const row of normalized)
    if (row) uuidCounts.set(row.uuid, (uuidCounts.get(row.uuid) ?? 0) + 1);
  const unique = normalized.map((row) =>
    row && uuidCounts.get(row.uuid) === 1 ? row : null,
  );
  if (version === 2) return unique;
  const uuidByName = new Map<string, string | null>();
  rows.forEach((row, index) => {
    const identity = unique[index];
    if (
      identity &&
      typeof row === 'object' &&
      row !== null &&
      'id' in row &&
      typeof row.id === 'string'
    )
      uuidByName.set(row.id, uuidByName.has(row.id) ? null : identity.uuid);
  });
  // A parent no single row answers to stays as saved: grouping ignores an
  // absent parent either way, and the bytes are the user's.
  for (const row of unique) {
    if (!row || typeof row.branchGroupingParentWorktreeId !== 'string')
      continue;
    const parent = uuidByName.get(row.branchGroupingParentWorktreeId);
    if (typeof parent === 'string') row.branchGroupingParentWorktreeId = parent;
  }
  return unique;
}

/** Allocators never hand out a name a reader could take for a UUID. */
export function isAllowedWorktreeName(name: string): boolean {
  return !isWorktreeUuid(name);
}

/**
 * A new worktree's generated name (its checkout folder's), unique among
 * `existingNames`, with the host's `prefix` (`dev-` in dev runtime mode,
 * empty in production). Moved from desktop main (CAN-10304) so the daemon's
 * create names worktrees as the desktop does.
 */
export function generateUniqueWorktreeName(
  existingNames: Set<string>,
  prefix: string,
): string {
  const name = pickUniqueAnimalName(existingNames, { prefix });
  if (!isAllowedWorktreeName(name)) {
    throw new Error('Worktree name must not be a UUID.');
  }
  return name;
}

/**
 * Whether a client-claimed worktree name has the shape this host's generator
 * produces with `prefix`. A claim from another mode (a `dev-` claim against
 * production) or with any other shape is not claimable.
 */
export function isClaimableWorktreeName(id: string, prefix: string): boolean {
  return isUniqueAnimalNameShape(id, { prefix });
}

/** The ID a new worktree is created with: a fresh UUID. */
export function newWorktreeId(): string {
  return randomUUID();
}

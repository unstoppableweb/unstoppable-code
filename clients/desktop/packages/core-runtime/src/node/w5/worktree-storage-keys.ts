import { AsyncLocalStorage } from 'node:async_hooks';
import {
  readFileSync as readFileSyncFromDisk,
  statSync as statSyncFromDisk,
} from 'node:fs';

import {
  readWorktreeList,
  type WorkspaceWorktreeReadRowWithIdentity,
} from '../workspace/read-formats';
import { isW5CaptureWorkspaceId } from './commit-log/capture-contract';

/**
 * Storage and placement keys for a worktree: the path segment of its owned
 * storage (`worktree-data/<key>/`, chat storage, plans, attachments and the
 * other per-worktree files) and of its checkout (`worktrees/<name>/`).
 *
 * Every path builder resolves the worktree segment here, once, at the helper
 * that joins it into a path; helpers built on another helper inherit the
 * result. Each process installs one row source and caches each workspace's
 * parsed list. Each lookup stats the list; writes changing its inode, size,
 * mtime or ctime refresh the cache (atomic renames always do).
 *
 * For a row of the given workspace (design.md § Storage and placement keys):
 * the ID is `uuid`, the storage key is `storageKey ?? uuid`, the checkout name
 * is `displayName`, and `worktreeIdForStorageKey` maps a key found in an
 * owned-storage listing back to the row's ID. An ID or key that names no row,
 * including special scopes such as App Advisor, code review, plan-explore and
 * Cowork entries, home drafts and worker roots, resolves to itself.
 *
 * Cleanup can run after the row is gone, when a lookup would miss. It
 * therefore captures the keys from the row while the row exists, and runs
 * inside `runWithCapturedWorktreeKeys`, which the functions below consult
 * first.
 *
 * Saved references: a record written before phase 06 holds the worktree's ID
 * of that time, its name, which phase 06 keeps as the row's storage key. So a
 * saved owner ID names a worktree when it equals the worktree's ID or its
 * storage key, never its display name: a worktree created later under a freed
 * name has no storage key of that name. Stores compare and project saved IDs
 * through the functions below when they read them, and never rewrite them.
 */

/** A worktree's keys, taken from its row while the row existed. */
export interface CapturedWorktreeKeys {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly storageKey: string;
  readonly checkoutName: string;
}

const capturedScopes = new AsyncLocalStorage<readonly CapturedWorktreeKeys[]>();
type WorktreeRow = WorkspaceWorktreeReadRowWithIdentity;

/** Filesystem and path access for the per-process worktree row cache. */
export interface WorktreeRowSource {
  worktreeListPath(workspaceId: string): string | undefined;
  statSync?: (
    path: string,
    options: { throwIfNoEntry: false },
  ) => WorktreeRowStat | undefined;
  readFileSync?: (path: string, encoding: 'utf8') => string;
}

/** The stat fields that identify one version of a list file. */
interface WorktreeRowStat {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}
type StatFingerprint = WorktreeRowStat;

interface CachedWorktreeRows {
  readonly path: string;
  readonly fingerprint: StatFingerprint;
  readonly rows: readonly WorktreeRow[];
  readonly byId: ReadonlyMap<string, WorktreeRow>;
  readonly byStorageKey: ReadonlyMap<string, WorktreeRow>;
}

// Installed sources, newest last; the newest is current.
const installedRowSources: { readonly source: WorktreeRowSource }[] = [];
let currentRowSource: WorktreeRowSource | undefined;
const worktreeRowsByWorkspace = new Map<string, CachedWorktreeRows>();

function selectCurrentRowSource(): void {
  const next = installedRowSources[installedRowSources.length - 1]?.source;
  if (next === currentRowSource) return;
  currentRowSource = next;
  worktreeRowsByWorkspace.clear();
}

/**
 * Installs this process's row-list source. The newest installed source is
 * current; uninstalling removes only its own installation, so a failed or
 * older start leaves a newer or live one in place. A change of the current
 * source drops every cached workspace.
 */
export function installWorktreeRowSource(
  source: WorktreeRowSource,
): () => void {
  const installation = { source };
  installedRowSources.push(installation);
  selectCurrentRowSource();
  return () => {
    const index = installedRowSources.indexOf(installation);
    if (index < 0) return;
    installedRowSources.splice(index, 1);
    selectCurrentRowSource();
  };
}

export function capturedWorktreeKeysFor(
  workspaceId: string,
  worktreeId: string,
): CapturedWorktreeKeys | undefined {
  return capturedScopes
    .getStore()
    ?.find(
      (keys) =>
        keys.workspaceId === workspaceId && keys.worktreeId === worktreeId,
    );
}

function fingerprintOf(stat: WorktreeRowStat): StatFingerprint {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}

function sameFingerprint(
  left: StatFingerprint,
  right: StatFingerprint,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

function cachedWorktreeRowsFor(
  workspaceId: string,
): CachedWorktreeRows | undefined {
  const source = currentRowSource;
  // An ID that cannot name a W5 workspace directory never reaches the disk.
  if (!source || !isW5CaptureWorkspaceId(workspaceId)) return undefined;

  let path: string | undefined;
  try {
    path = source.worktreeListPath(workspaceId);
  } catch {
    worktreeRowsByWorkspace.delete(workspaceId);
    return undefined;
  }
  if (!path) {
    worktreeRowsByWorkspace.delete(workspaceId);
    return undefined;
  }

  let stat: WorktreeRowStat | undefined;
  try {
    stat = (source.statSync ?? statSyncFromDisk)(path, {
      throwIfNoEntry: false,
    });
  } catch {
    worktreeRowsByWorkspace.delete(workspaceId);
    return undefined;
  }
  if (!stat) {
    worktreeRowsByWorkspace.delete(workspaceId);
    return undefined;
  }

  const fingerprint = fingerprintOf(stat);
  const cached = worktreeRowsByWorkspace.get(workspaceId);
  if (
    cached?.path === path &&
    sameFingerprint(cached.fingerprint, fingerprint)
  ) {
    return cached;
  }

  let raw: string;
  try {
    raw = (source.readFileSync ?? readFileSyncFromDisk)(path, 'utf8');
  } catch {
    // Read errors can be transient (permissions or an atomic replacement in
    // progress), so never retain either the error or an older snapshot.
    worktreeRowsByWorkspace.delete(workspaceId);
    return undefined;
  }

  let rows: readonly WorktreeRow[] = [];
  try {
    const list = readWorktreeList({ state: 'present', raw }, workspaceId);
    if (list.authority === 'ok') rows = list.worktrees;
  } catch {
    // Stable parse/validation failures are cached against this fingerprint.
  }

  const byId = new Map<string, WorktreeRow>();
  const byStorageKey = new Map<string, WorktreeRow>();
  for (const row of rows) {
    byId.set(worktreeIdOfRow(row), row);
    byStorageKey.set(worktreeStorageKeyOfRow(row), row);
  }
  const result: CachedWorktreeRows = {
    path,
    fingerprint,
    rows,
    byId,
    byStorageKey,
  };
  worktreeRowsByWorkspace.set(workspaceId, result);
  return result;
}

/** The cached row for this workspace and worktree ID, if the list is readable. */
export function worktreeRowFor(
  workspaceId: string,
  worktreeId: string,
): WorktreeRow | undefined {
  try {
    return cachedWorktreeRowsFor(workspaceId)?.byId.get(worktreeId);
  } catch {
    return undefined;
  }
}

/** The readable rows from the current cached list, for adjacent resolvers. */
export function worktreeRowsForWorkspace(
  workspaceId: string,
): readonly WorktreeRow[] | undefined {
  try {
    return cachedWorktreeRowsFor(workspaceId)?.rows;
  } catch {
    return undefined;
  }
}

function readDecodedWorktreeRows(
  workspaceId: string,
  missingAsEmpty: boolean,
): readonly WorktreeRow[] | undefined {
  const source = currentRowSource;
  if (!source || !isW5CaptureWorkspaceId(workspaceId)) return undefined;
  try {
    const path = source.worktreeListPath(workspaceId);
    if (!path) return undefined;
    const stat = (source.statSync ?? statSyncFromDisk)(path, {
      throwIfNoEntry: false,
    });
    if (!stat) return missingAsEmpty ? [] : undefined;
    const list = readWorktreeList(
      {
        state: 'present',
        raw: (source.readFileSync ?? readFileSyncFromDisk)(path, 'utf8'),
      },
      workspaceId,
    );
    return list.authority === 'ok' && list.complete
      ? list.worktrees
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every row of the workspace's list, read now and past the cache, for a check
 * that must not miss one: none when no list file exists; undefined when there
 * is no list to consult, it can't be read, or a row of it doesn't decode.
 */
export function readEveryWorktreeRow(
  workspaceId: string,
): readonly WorktreeRow[] | undefined {
  return readDecodedWorktreeRows(workspaceId, true);
}

function isIdUnlistedInRows(
  rows: readonly WorktreeRow[] | undefined,
  worktreeId: string,
): boolean {
  return (
    rows !== undefined &&
    !worktreeId.includes('/') &&
    !rows.some(
      (row) =>
        worktreeIdOfRow(row) === worktreeId ||
        worktreeStorageKeyOfRow(row) === worktreeId,
    )
  );
}

/**
 * Subset of `worktreeIds` confirmed absent from a single fresh, fully decoded
 * read of the workspace's `worktrees.json`. Returns empty when the list is
 * missing, unreadable, corrupt, incomplete, or has no installed row source,
 * and excludes any ID containing `/`.
 */
export function unlistedWorktreeIds(
  workspaceId: string,
  worktreeIds: readonly string[],
): readonly string[] {
  if (worktreeIds.length === 0) return [];
  const rows = readDecodedWorktreeRows(workspaceId, false);
  if (rows === undefined) return [];
  return worktreeIds.filter((worktreeId) =>
    isIdUnlistedInRows(rows, worktreeId),
  );
}

/**
 * Whether the workspace's list exists, was read in full and no row has this
 * ID as its worktree ID or storage key. A missing, unreadable or corrupt list
 * answers false, so a caller keeps what may be a live entry.
 */
export function isUnlistedWorktreeId(
  workspaceId: string,
  worktreeId: string,
): boolean {
  return isIdUnlistedInRows(
    readDecodedWorktreeRows(workspaceId, false),
    worktreeId,
  );
}

/** Captured worktree ID for an owned-storage key, when cleanup is in scope. */
export function capturedWorktreeIdForStorageKey(
  workspaceId: string,
  storageKey: string,
): string | undefined {
  return capturedScopes
    .getStore()
    ?.find(
      (keys) =>
        keys.workspaceId === workspaceId && keys.storageKey === storageKey,
    )?.worktreeId;
}

/** Captured worktree ID for a checkout directory name, when it is in scope. */
export function capturedWorktreeIdForCheckoutName(
  workspaceId: string,
  checkoutName: string,
): string | undefined {
  return capturedScopes
    .getStore()
    ?.find(
      (keys) =>
        keys.workspaceId === workspaceId && keys.checkoutName === checkoutName,
    )?.worktreeId;
}

/** The owned-storage path segment for a worktree. */
export function worktreeStorageKey(
  workspaceId: string,
  worktreeId: string,
): string {
  const captured = capturedWorktreeKeysFor(workspaceId, worktreeId);
  if (captured) return captured.storageKey;
  const row = worktreeRowFor(workspaceId, worktreeId);
  return row ? worktreeStorageKeyOfRow(row) : worktreeId;
}

/** The checkout directory name for a worktree. */
export function worktreeCheckoutName(
  workspaceId: string,
  worktreeId: string,
): string {
  const captured = capturedWorktreeKeysFor(workspaceId, worktreeId);
  if (captured) return captured.checkoutName;
  const row = worktreeRowFor(workspaceId, worktreeId);
  return row ? worktreeCheckoutNameOfRow(row) : worktreeId;
}

/** The worktree ID whose owned storage is under `storageKey`. */
export function worktreeIdForStorageKey(
  workspaceId: string,
  storageKey: string,
): string {
  const capturedId = capturedWorktreeIdForStorageKey(workspaceId, storageKey);
  if (capturedId !== undefined) return capturedId;
  let row: WorktreeRow | undefined;
  try {
    row = cachedWorktreeRowsFor(workspaceId)?.byStorageKey.get(storageKey);
  } catch {
    return storageKey;
  }
  return row ? worktreeIdOfRow(row) : storageKey;
}

/** Every owner ID a saved record may hold for a worktree, its ID first. */
export function worktreeSavedReferences(
  workspaceId: string,
  worktreeId: string,
): readonly string[] {
  const storageKey = worktreeStorageKey(workspaceId, worktreeId);
  return storageKey === worktreeId ? [worktreeId] : [worktreeId, storageKey];
}

/** Whether `saved`, an owner ID a record stored, names this worktree. */
export function isSavedWorktreeReference(
  workspaceId: string,
  worktreeId: string,
  saved: string,
): boolean {
  return worktreeSavedReferences(workspaceId, worktreeId).includes(saved);
}

/**
 * The worktree ID a saved owner ID names. One that names no worktree
 * resolves to itself.
 */
export function worktreeIdForSavedReference(
  workspaceId: string,
  saved: string,
): string {
  return worktreeIdForStorageKey(workspaceId, saved);
}

/** The identity fields of a row the caller holds. */
export interface WorktreeKeyRow {
  readonly uuid: string;
  readonly displayName: string;
  readonly storageKey?: string;
}

/** The ID of a row the caller holds. */
export function worktreeIdOfRow(row: Pick<WorktreeKeyRow, 'uuid'>): string {
  return row.uuid;
}

/**
 * The storage key of a row the caller holds: its `storageKey` when it was
 * created before UUID IDs, otherwise its UUID.
 */
export function worktreeStorageKeyOfRow(
  row: Pick<WorktreeKeyRow, 'uuid' | 'storageKey'>,
): string {
  return row.storageKey ?? row.uuid;
}

/** The checkout name of a row the caller holds: its display name. */
export function worktreeCheckoutNameOfRow(
  row: Pick<WorktreeKeyRow, 'displayName'>,
): string {
  return row.displayName;
}

/** Every owner ID a saved record may hold for a row the caller holds. */
export function worktreeSavedReferencesOfRow(
  row: Pick<WorktreeKeyRow, 'uuid' | 'storageKey'>,
): readonly string[] {
  const storageKey = worktreeStorageKeyOfRow(row);
  return storageKey === row.uuid ? [row.uuid] : [row.uuid, storageKey];
}

/** Captures a row's keys, to use after the row may be gone. */
export function captureWorktreeKeys(
  workspaceId: string,
  row: WorktreeKeyRow,
): CapturedWorktreeKeys {
  return {
    workspaceId,
    worktreeId: worktreeIdOfRow(row),
    storageKey: worktreeStorageKeyOfRow(row),
    checkoutName: worktreeCheckoutNameOfRow(row),
  };
}

/**
 * The keys of a worktree being created, for the work that runs before its row
 * is listed, where a lookup would otherwise fall back to the ID. A new row has
 * no `storageKey`, so its storage key is its ID; its checkout is named by its
 * display name.
 */
export function captureNewWorktreeKeys(
  workspaceId: string,
  worktreeId: string,
  displayName: string,
): CapturedWorktreeKeys {
  return {
    workspaceId,
    worktreeId,
    storageKey: worktreeId,
    checkoutName: displayName,
  };
}

/**
 * Runs `run` with `captured` taking priority over any lookup for its
 * worktree, including in asynchronous work `run` starts. An inner capture
 * wins over an outer one for the same worktree. Without a capture it just
 * runs `run`.
 */
export function runWithCapturedWorktreeKeys<T>(
  captured: CapturedWorktreeKeys | undefined,
  run: () => T,
): T {
  if (!captured) return run();
  return capturedScopes.run(
    [captured, ...(capturedScopes.getStore() ?? [])],
    run,
  );
}

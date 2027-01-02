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

export interface CapturedWorktreeKeys {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly storageKey: string;
  readonly checkoutName: string;
}

const capturedScopes = new AsyncLocalStorage<readonly CapturedWorktreeKeys[]>();
type WorktreeRow = WorkspaceWorktreeReadRowWithIdentity;

export interface WorktreeRowSource {
  worktreeListPath(workspaceId: string): string | undefined;
  statSync?: (
    path: string,
    options: { throwIfNoEntry: false },
  ) => WorktreeRowStat | undefined;
  readFileSync?: (path: string, encoding: 'utf8') => string;
}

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

const installedRowSources: { readonly source: WorktreeRowSource }[] = [];
let currentRowSource: WorktreeRowSource | undefined;
const worktreeRowsByWorkspace = new Map<string, CachedWorktreeRows>();

function selectCurrentRowSource(): void {
  const next = installedRowSources[installedRowSources.length - 1]?.source;
  if (next === currentRowSource) return;
  currentRowSource = next;
  worktreeRowsByWorkspace.clear();
}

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
    worktreeRowsByWorkspace.delete(workspaceId);
    return undefined;
  }

  let rows: readonly WorktreeRow[] = [];
  try {
    const list = readWorktreeList({ state: 'present', raw }, workspaceId);
    if (list.authority === 'ok') rows = list.worktrees;
  } catch {}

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

export function isUnlistedWorktreeId(
  workspaceId: string,
  worktreeId: string,
): boolean {
  return isIdUnlistedInRows(
    readDecodedWorktreeRows(workspaceId, false),
    worktreeId,
  );
}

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

export function worktreeStorageKey(
  workspaceId: string,
  worktreeId: string,
): string {
  const captured = capturedWorktreeKeysFor(workspaceId, worktreeId);
  if (captured) return captured.storageKey;
  const row = worktreeRowFor(workspaceId, worktreeId);
  return row ? worktreeStorageKeyOfRow(row) : worktreeId;
}

export function worktreeCheckoutName(
  workspaceId: string,
  worktreeId: string,
): string {
  const captured = capturedWorktreeKeysFor(workspaceId, worktreeId);
  if (captured) return captured.checkoutName;
  const row = worktreeRowFor(workspaceId, worktreeId);
  return row ? worktreeCheckoutNameOfRow(row) : worktreeId;
}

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

export function isStorageKeyUnread(
  workspaceId: string,
  storageKey: string,
): boolean {
  const source = currentRowSource;
  if (!source || !isW5CaptureWorkspaceId(workspaceId)) return false;
  try {
    const path = source.worktreeListPath(workspaceId);
    if (!path) return false;
    const stat = (source.statSync ?? statSyncFromDisk)(path, {
      throwIfNoEntry: false,
    });
    if (!stat) return false;
    const list = readWorktreeList(
      {
        state: 'present',
        raw: (source.readFileSync ?? readFileSyncFromDisk)(path, 'utf8'),
      },
      workspaceId,
    );
    if (list.authority !== 'ok') return list.authority !== 'absent';
    return (
      !list.complete &&
      !list.worktrees.some((row) => worktreeStorageKeyOfRow(row) === storageKey)
    );
  } catch {
    return true;
  }
}

export function worktreeSavedReferences(
  workspaceId: string,
  worktreeId: string,
): readonly string[] {
  const storageKey = worktreeStorageKey(workspaceId, worktreeId);
  return storageKey === worktreeId ? [worktreeId] : [worktreeId, storageKey];
}

export function isSavedWorktreeReference(
  workspaceId: string,
  worktreeId: string,
  saved: string,
): boolean {
  return worktreeSavedReferences(workspaceId, worktreeId).includes(saved);
}

export function worktreeIdForSavedReference(
  workspaceId: string,
  saved: string,
): string {
  return worktreeIdForStorageKey(workspaceId, saved);
}

export interface WorktreeKeyRow {
  readonly uuid: string;
  readonly displayName: string;
  readonly storageKey?: string;
}

export function worktreeIdOfRow(row: Pick<WorktreeKeyRow, 'uuid'>): string {
  return row.uuid;
}

export function worktreeStorageKeyOfRow(
  row: Pick<WorktreeKeyRow, 'uuid' | 'storageKey'>,
): string {
  return row.storageKey ?? row.uuid;
}

export function worktreeCheckoutNameOfRow(
  row: Pick<WorktreeKeyRow, 'displayName'>,
): string {
  return row.displayName;
}

export function anotherWorktreeHasCheckout(
  rows: readonly WorktreeKeyRow[],
  worktreeId: string,
): boolean {
  const own =
    rows.find((row) => row.uuid === worktreeId) ??
    rows.find((row) => worktreeSavedReferencesOfRow(row).includes(worktreeId));
  const folder = own ? worktreeCheckoutNameOfRow(own) : worktreeId;
  return rows.some(
    (row) => row !== own && worktreeCheckoutNameOfRow(row) === folder,
  );
}

export function worktreeSavedReferencesOfRow(
  row: Pick<WorktreeKeyRow, 'uuid' | 'storageKey'>,
): readonly string[] {
  const storageKey = worktreeStorageKeyOfRow(row);
  return storageKey === row.uuid ? [row.uuid] : [row.uuid, storageKey];
}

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

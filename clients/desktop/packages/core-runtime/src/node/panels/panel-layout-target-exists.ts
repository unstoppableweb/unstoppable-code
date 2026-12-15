import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  ContainedPathRefusedError,
  resolveContainedRealPath,
  withContainedFile,
} from '../path-safety';
import {
  MAX_CACHED_WORK_ENTRIES_ENTRY_BYTES,
  MAX_CACHED_WORK_ENTRIES_TOTAL_BYTES,
  WORK_ENTRIES_STREAM_CHUNK_BYTES,
  WorkEntriesRegistryScanner,
  readWorktreeList,
} from '../workspace/read-formats';

/**
 * Upper bound for confined registry reads (`worktrees.json`,
 * `work-entries.json`, `workspaces/index.json`) during panel-layout lookup and
 * admission. Files larger than this limit are treated as uncertain/incomplete
 * rather than buffered into daemon memory.
 */
export const MAX_PANEL_LAYOUT_REGISTRY_FILE_BYTES = 16 * 1024 * 1024;

export type BoundedContainedReadResult =
  | { readonly status: 'ok'; readonly content: string }
  | { readonly status: 'absent' }
  | { readonly status: 'unreadable' };

export async function readBoundedContainedUtf8(
  dataRoot: string,
  filePath: string,
  maxBytes: number = MAX_PANEL_LAYOUT_REGISTRY_FILE_BYTES,
): Promise<BoundedContainedReadResult> {
  try {
    return await withContainedFile(dataRoot, filePath, async (fh) => {
      const stats = await fh.stat();
      if (stats.size > maxBytes) {
        return { status: 'unreadable' as const };
      }
      // Read incrementally up to `maxBytes + 1` bytes so a file growing after
      // `stat()` can never buffer more than `maxBytes` into daemon memory.
      const chunks: Buffer[] = [];
      let total = 0;
      const buf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
      for (;;) {
        const remaining = maxBytes + 1 - total;
        const toRead = Math.min(buf.length, remaining);
        const { bytesRead } = await fh.read(buf, 0, toRead, null);
        if (bytesRead === 0) {
          break;
        }
        total += bytesRead;
        if (total > maxBytes) {
          return { status: 'unreadable' as const };
        }
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      return {
        status: 'ok' as const,
        content: Buffer.concat(chunks, total).toString('utf8'),
      };
    });
  } catch (error) {
    return isErrorWithCode(error, 'ENOENT')
      ? { status: 'absent' }
      : { status: 'unreadable' };
  }
}

/**
 * Result of checking whether a worktree or Work Entry target still exists
 * before writing `panel-layout-mode.json`, together with its canonical
 * storage key when resolved from `worktrees.json`.
 *
 * - `'present'`: confirmed present in its canonical registry (or app-managed).
 *   When resolved from `worktrees.json`, `storageKey` carries the row's
 *   canonical owned-storage segment (`row.storageKey ?? row.uuid`) from the
 *   same snapshot so writes never diverge onto a fallback directory.
 * - `'absent'`: confirmed absent (missing registry or complete registry without target).
 * - `'uncertain'`: registry could not be read, was partial/corrupt without a
 *   readable positive match, or matched only an unreadable row whose canonical
 *   `storageKey` cannot be established; callers must fail retryably
 *   (`unavailable`) instead of writing to a fallback path or dropping pending
 *   initialization seeds as permanently absent.
 */
export type PanelLayoutModeTargetResolution =
  | {
      readonly state: 'present';
      readonly canonicalId?: string;
      readonly storageKey?: string;
    }
  | { readonly state: 'absent' }
  | { readonly state: 'uncertain' };

function isErrorWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

async function botWorkspaceDirState(
  dataRoot: string,
  botDir: string,
): Promise<PanelLayoutModeTargetResolution> {
  try {
    await resolveContainedRealPath(dataRoot, botDir);
    const stats = await lstat(botDir);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      return { state: 'absent' };
    }
    return { state: 'present' };
  } catch (error) {
    if (
      error instanceof ContainedPathRefusedError ||
      isErrorWithCode(error, 'ENOENT') ||
      isErrorWithCode(error, 'ENOTDIR')
    ) {
      return { state: 'absent' };
    }
    return { state: 'uncertain' };
  }
}

function rawWorktreeRowIdentifiers(row: unknown): readonly string[] {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) {
    return [];
  }
  const ids: string[] = [];
  for (const field of ['uuid', 'id', 'storageKey'] as const) {
    const value: unknown = Object.getOwnPropertyDescriptor(row, field)?.value;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        ids.push(trimmed);
      }
    }
  }
  return ids;
}

async function worktreesRegistryState(
  dataRoot: string,
  workspaceId: string,
  worktreeId: string,
): Promise<PanelLayoutModeTargetResolution> {
  const read = await readBoundedContainedUtf8(
    dataRoot,
    join(dataRoot, 'workspaces', workspaceId, 'worktrees.json'),
  );
  if (read.status === 'absent') {
    return { state: 'absent' };
  }
  if (read.status === 'unreadable') {
    return { state: 'uncertain' };
  }
  const list = readWorktreeList(
    { state: 'present', raw: read.content },
    workspaceId,
  );
  if (list.authority !== 'ok') {
    return { state: 'uncertain' };
  }
  // An unreadable row for the requested ID (even alongside a readable duplicate
  // with the same UUID) leaves the canonical storageKey disputed; fail
  // retryably rather than picking one of two conflicting locations.
  if (list.unreadableRowIds.includes(worktreeId)) {
    return { state: 'uncertain' };
  }
  const directMatches = list.worktrees.filter(
    (row) => row.uuid === worktreeId || row.storageKey === worktreeId,
  );
  if (directMatches.length > 0) {
    const first = directMatches[0];
    const canonicalId = first.uuid;
    const storageKey = first.storageKey ?? first.uuid;
    const claimedIds = new Set<string>([worktreeId, canonicalId, storageKey]);
    // Check EVERY readable row in the snapshot for any shared UUID or storage
    // key claimant (e.g., two different UUIDs claiming the same legacy
    // storageKey, whether queried by either UUID or by the alias).
    const allClaimants = list.worktrees.filter(
      (row) =>
        claimedIds.has(row.uuid) ||
        claimedIds.has(row.storageKey ?? row.uuid) ||
        (row.storageKey !== undefined && claimedIds.has(row.storageKey)),
    );
    const hasConflictingReadable = allClaimants.some(
      (row) =>
        row.uuid !== canonicalId || (row.storageKey ?? row.uuid) !== storageKey,
    );
    const hasConflictingUnreadableId = Array.from(claimedIds).some((id) =>
      list.unreadableRowIds.includes(id),
    );
    // Also check raw rows (including unreadable ones whose UUID differs from
    // canonicalId) for any alias/UUID overlap on the resolved storageKey.
    const rawRows: unknown[] = Array.isArray(list.document.worktrees)
      ? list.document.worktrees
      : [];
    let touchingRawRows = 0;
    for (const rawRow of rawRows) {
      if (rawWorktreeRowIdentifiers(rawRow).some((id) => claimedIds.has(id))) {
        touchingRawRows += 1;
      }
    }
    if (
      hasConflictingReadable ||
      hasConflictingUnreadableId ||
      touchingRawRows !== allClaimants.length
    ) {
      return { state: 'uncertain' };
    }
    return {
      state: 'present',
      canonicalId,
      storageKey,
    };
  }
  // An incomplete list cannot prove absence (e.g., an unreadable row could
  // match by legacy storageKey or without a parseable UUID).
  if (!list.complete) {
    return { state: 'uncertain' };
  }
  return { state: 'absent' };
}

const DEFAULT_WORK_ENTRIES_SCAN_DEADLINE_MS = 10_000;
const WORK_ENTRIES_YIELD_INTERVAL_CHUNKS = 16;
const MAX_CACHED_WORK_ENTRIES_REGISTRIES = 32;

interface CachedWorkEntriesIdentitySet {
  readonly statKey: string;
  readonly validIds: ReadonlySet<string>;
  readonly approxBytes: number;
}

// Bounded stat-identity projection cache for validated Cowork registries so
// repeated mode reads/writes on large unchanged registries resolve in O(1)
// after confinement verification without rescanning embedded chat summaries.
const workEntriesIdentityCache = new Map<
  string,
  CachedWorkEntriesIdentitySet
>();
let workEntriesIdentityCacheBytes = 0;

function deleteCachedWorkEntriesIds(filePath: string): void {
  const existing = workEntriesIdentityCache.get(filePath);
  if (existing !== undefined) {
    workEntriesIdentityCache.delete(filePath);
    workEntriesIdentityCacheBytes = Math.max(
      0,
      workEntriesIdentityCacheBytes - existing.approxBytes,
    );
  }
}

function readCachedWorkEntriesIds(
  filePath: string,
  statKey: string,
): ReadonlySet<string> | null {
  const cached = workEntriesIdentityCache.get(filePath);
  if (!cached || cached.statKey !== statKey) {
    return null;
  }
  // Refresh LRU order.
  workEntriesIdentityCache.delete(filePath);
  workEntriesIdentityCache.set(filePath, cached);
  return cached.validIds;
}

function cacheWorkEntriesIds(
  filePath: string,
  statKey: string,
  validIds: ReadonlySet<string>,
  idsBytes: number,
): void {
  deleteCachedWorkEntriesIds(filePath);
  const approxBytes = idsBytes + (filePath.length + statKey.length) * 2 + 128;
  if (
    approxBytes > MAX_CACHED_WORK_ENTRIES_ENTRY_BYTES ||
    approxBytes > MAX_CACHED_WORK_ENTRIES_TOTAL_BYTES
  ) {
    return;
  }
  while (
    workEntriesIdentityCache.size >= MAX_CACHED_WORK_ENTRIES_REGISTRIES ||
    workEntriesIdentityCacheBytes + approxBytes >
      MAX_CACHED_WORK_ENTRIES_TOTAL_BYTES
  ) {
    const oldestKey = workEntriesIdentityCache.keys().next().value;
    if (oldestKey === undefined) break;
    deleteCachedWorkEntriesIds(oldestKey);
  }
  workEntriesIdentityCache.set(filePath, { statKey, validIds, approxBytes });
  workEntriesIdentityCacheBytes += approxBytes;
}

async function workEntriesRegistryState(
  dataRoot: string,
  filePath: string,
  targetId: string,
  isCancelled?: () => boolean,
): Promise<PanelLayoutModeTargetResolution> {
  try {
    return await withContainedFile(dataRoot, filePath, async (fh) => {
      const stats = await fh.stat({ bigint: true });
      const statKey = `${String(stats.dev)}:${String(stats.ino)}:${String(stats.size)}:${String(stats.mtimeNs)}:${String(stats.ctimeNs)}`;
      const cachedIds = readCachedWorkEntriesIds(filePath, statKey);
      if (cachedIds !== null) {
        return cachedIds.has(targetId)
          ? { state: 'present' as const }
          : { state: 'absent' as const };
      }
      const scanner = new WorkEntriesRegistryScanner(targetId);
      const decoder = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      });
      const buf = Buffer.allocUnsafe(WORK_ENTRIES_STREAM_CHUNK_BYTES);
      const scanDeadlineAtMs =
        Date.now() + DEFAULT_WORK_ENTRIES_SCAN_DEADLINE_MS;
      let chunksRead = 0;
      for (;;) {
        if (isCancelled?.() || Date.now() >= scanDeadlineAtMs) {
          return { state: 'uncertain' as const };
        }
        const { bytesRead } = await fh.read(buf, 0, buf.length, null);
        if (bytesRead === 0) {
          break;
        }
        const text = decoder.decode(buf.subarray(0, bytesRead), {
          stream: true,
        });
        if (!scanner.feed(text)) {
          return { state: 'uncertain' as const };
        }
        chunksRead += 1;
        if (chunksRead % WORK_ENTRIES_YIELD_INTERVAL_CHUNKS === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      if (isCancelled?.() || Date.now() >= scanDeadlineAtMs) {
        return { state: 'uncertain' as const };
      }
      const tail = decoder.decode();
      if (tail.length > 0 && !scanner.feed(tail)) {
        return { state: 'uncertain' as const };
      }
      const resolution = scanner.finish();
      if (resolution.state !== 'uncertain') {
        const cacheable = scanner.cacheableValidIds();
        if (cacheable !== null) {
          // Only cache when the open handle's identity stayed unchanged across
          // the entire streaming read.
          const after = await fh.stat({ bigint: true }).catch(() => null);
          if (
            after !== null &&
            `${String(after.dev)}:${String(after.ino)}:${String(after.size)}:${String(after.mtimeNs)}:${String(after.ctimeNs)}` ===
              statKey
          ) {
            cacheWorkEntriesIds(
              filePath,
              statKey,
              cacheable.validIds,
              cacheable.approxBytes,
            );
          }
        }
      } else {
        deleteCachedWorkEntriesIds(filePath);
      }
      return resolution;
    });
  } catch (error) {
    deleteCachedWorkEntriesIds(filePath);
    return isErrorWithCode(error, 'ENOENT')
      ? { state: 'absent' }
      : { state: 'uncertain' };
  }
}

/**
 * Pure read-only check verifying that a worktree or Work Entry still exists
 * and resolving its canonical storage key from the same registry snapshot
 * before `core.panelLayout.mode.initialize` or `core.panelLayout.mode.save`
 * writes `panel-layout-mode.json` under its `worktree-data` tree.
 */
export async function panelLayoutModeTargetExists(options: {
  readonly dataRoot: string;
  readonly container: 'app-workspaces' | 'workspaces';
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly listRecordedWorktrees?: (
    workspaceId: string,
  ) => Promise<readonly string[] | null>;
  readonly isCancelled?: () => boolean;
}): Promise<PanelLayoutModeTargetResolution> {
  const {
    dataRoot,
    container,
    workspaceId,
    worktreeId,
    listRecordedWorktrees,
    isCancelled,
  } = options;
  if (container === 'app-workspaces') {
    if (!isBotProjectId(workspaceId)) {
      // Synthetic app-managed workspaces (shared-container-viewer, unindexed
      // plan-explore-chat / code-review-chat / pipeline-editor) have no
      // worktree or Work Entry registry.
      return { state: 'present' };
    }
    if (
      worktreeId === BOT_PRIMARY_SCOPE_ID ||
      worktreeId === 'global' ||
      worktreeId === 'default'
    ) {
      return botWorkspaceDirState(
        dataRoot,
        join(dataRoot, 'app-workspaces', workspaceId),
      );
    }
    return workEntriesRegistryState(
      dataRoot,
      join(dataRoot, 'app-workspaces', workspaceId, 'work-entries.json'),
      worktreeId,
      isCancelled,
    );
  }
  // Check worktrees.json first so a readable row supplies its canonical
  // storageKey from the same snapshot and an uncertain/unreadable worktrees
  // registry fails retryably rather than letting work-entries.json override it
  // with the raw UUID directory.
  const worktreesState = await worktreesRegistryState(
    dataRoot,
    workspaceId,
    worktreeId,
  );
  if (
    worktreesState.state === 'present' ||
    worktreesState.state === 'uncertain'
  ) {
    return worktreesState;
  }
  const entriesState = await workEntriesRegistryState(
    dataRoot,
    join(dataRoot, 'workspaces', workspaceId, 'work-entries.json'),
    worktreeId,
    isCancelled,
  );
  if (entriesState.state === 'present' || entriesState.state === 'uncertain') {
    return entriesState;
  }
  if (listRecordedWorktrees) {
    const recorded = await listRecordedWorktrees(workspaceId).catch(() => null);
    if (recorded !== null && recorded.includes(worktreeId)) {
      // A newly visible row must still be resolved through worktrees.json so
      // canonical UUID (fence agreement) and storageKey come from the same
      // verified snapshot. If worktrees.json still cannot supply the row, fail
      // retryably instead of writing to a fallback raw UUID directory.
      const refreshed = await worktreesRegistryState(
        dataRoot,
        workspaceId,
        worktreeId,
      );
      return refreshed.state === 'present' ? refreshed : { state: 'uncertain' };
    }
  }
  return { state: 'absent' };
}

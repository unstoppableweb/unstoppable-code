import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  botIdForProjectId,
  isBotProjectId,
  isCustomBotProject,
} from '@canopy/protocol/chat-targets';
import { parseRegistryFile as parseBotRegistryFile } from '../bots/registry-store';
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
  allowUncreated = false,
): Promise<PanelLayoutModeTargetResolution> {
  try {
    await resolveContainedRealPath(dataRoot, botDir);
    const stats = await lstat(botDir);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      return { state: 'absent' };
    }
    return { state: 'present' };
  } catch (error) {
    if (allowUncreated && isErrorWithCode(error, 'ENOENT')) {
      return { state: 'present' };
    }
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
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCodeReviewTargetEntry(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    (value.incarnation === undefined ||
      (typeof value.incarnation === 'string' &&
        value.incarnation.length > 0)) &&
    (value.state === undefined ||
      value.state === 'active' ||
      value.state === 'retiring') &&
    (value.detached === undefined || value.detached === true)
  );
}

function isPlanExploreTargetEntry(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string'
  );
}

async function codeReviewRegistryTargetState(
  dataRoot: string,
  scopeKey: string,
): Promise<PanelLayoutModeTargetResolution> {
  const read = await readBoundedContainedUtf8(
    dataRoot,
    join(
      dataRoot,
      'app-workspaces',
      CODE_REVIEW_CHAT_PROJECT_ID,
      'chats',
      'registry.json',
    ),
  );
  if (read.status === 'absent') {
    return { state: 'absent' };
  }
  if (read.status === 'unreadable') {
    return { state: 'uncertain' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.content);
  } catch {
    return { state: 'uncertain' };
  }
  if (
    !isPlainRecord(parsed) ||
    parsed.version !== 1 ||
    !isPlainRecord(parsed.targets) ||
    !Object.values(parsed.targets).every(isCodeReviewTargetEntry)
  ) {
    return { state: 'uncertain' };
  }
  if (!Object.prototype.hasOwnProperty.call(parsed.targets, scopeKey)) {
    return { state: 'absent' };
  }
  const entry = parsed.targets[scopeKey];
  if (
    isPlainRecord(entry) &&
    (entry.state === 'retiring' || entry.detached === true)
  ) {
    return { state: 'absent' };
  }
  return { state: 'present' };
}

async function planExploreRegistryTargetState(
  dataRoot: string,
  planId: string,
): Promise<PanelLayoutModeTargetResolution> {
  const read = await readBoundedContainedUtf8(
    dataRoot,
    join(dataRoot, 'plan-explore-chats', 'registry.json'),
  );
  if (read.status === 'absent') {
    return { state: 'absent' };
  }
  if (read.status === 'unreadable') {
    return { state: 'uncertain' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.content);
  } catch {
    return { state: 'uncertain' };
  }
  if (
    !isPlainRecord(parsed) ||
    parsed.version !== 1 ||
    !isPlainRecord(parsed.targets) ||
    !Object.values(parsed.targets).every(isPlanExploreTargetEntry)
  ) {
    return { state: 'uncertain' };
  }
  return Object.prototype.hasOwnProperty.call(parsed.targets, planId)
    ? { state: 'present' }
    : { state: 'absent' };
}

async function customBotRegistryState(
  dataRoot: string,
  workspaceId: string,
): Promise<'active' | 'absent' | 'uncertain' | 'registry-absent'> {
  const botId = botIdForProjectId(workspaceId);
  if (botId === null) {
    return 'absent';
  }
  const read = await readBoundedContainedUtf8(
    dataRoot,
    join(dataRoot, 'bots.json'),
  );
  if (read.status === 'absent') {
    return 'registry-absent';
  }
  if (read.status === 'unreadable') {
    return 'uncertain';
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(read.content);
  } catch {
    return 'uncertain';
  }
  const parsed = parseBotRegistryFile(decoded);
  if (parsed.kind !== 'valid') {
    return 'uncertain';
  }
  const record = parsed.records.find((candidate) => candidate.botId === botId);
  if (record === undefined || record.deletedAt !== null) {
    return 'absent';
  }
  return 'active';
}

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
    if (workspaceId === CODE_REVIEW_CHAT_PROJECT_ID) {
      return codeReviewRegistryTargetState(dataRoot, worktreeId);
    }
    if (workspaceId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
      return planExploreRegistryTargetState(dataRoot, worktreeId);
    }
    if (workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID) {
      // Viewer containers keep no per-target registry: their layouts and
      // modes stay writable, and teardown fences them with the dataCleanup
      // hold before the daemon removes them (CAN-9905).
      return { state: 'present' };
    }
    if (!isBotProjectId(workspaceId)) {
      // Synthetic app-managed workspaces without a per-target registry
      // (standalone-chat / pipeline-editor) remain writable.
      return { state: 'present' };
    }
    if (isCustomBotProject(workspaceId)) {
      const botState = await customBotRegistryState(dataRoot, workspaceId);
      if (botState === 'absent') {
        return { state: 'absent' };
      }
      if (botState === 'uncertain') {
        return { state: 'uncertain' };
      }
    }
    if (
      worktreeId === BOT_PRIMARY_SCOPE_ID ||
      worktreeId === 'global' ||
      worktreeId === 'default'
    ) {
      return botWorkspaceDirState(
        dataRoot,
        join(dataRoot, 'app-workspaces', workspaceId),
        workspaceId === APP_ADVISOR_PROJECT_ID,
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

export type PanelLayoutCleanupStorageKeyCheck = 'ok' | 'conflict' | 'uncertain';

/**
 * Verifies that a captured `storageKey` passed to daemon worktree-data cleanup
 * does not belong to another listed worktree (and agrees with the target's row
 * if still listed). Fails closed (`'uncertain'`) when a registry is unreadable
 * or incomplete, or `'conflict'` when another worktree claims `storageKey`.
 */
export async function verifyPanelLayoutCleanupStorageKey(options: {
  readonly dataRoot: string;
  readonly container: 'app-workspaces' | 'workspaces';
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly storageKey: string;
}): Promise<PanelLayoutCleanupStorageKeyCheck> {
  const { dataRoot, container, workspaceId, worktreeId, storageKey } = options;
  if (container === 'app-workspaces') {
    return storageKey === worktreeId ? 'ok' : 'conflict';
  }
  const worktreesRead = await readBoundedContainedUtf8(
    dataRoot,
    join(dataRoot, 'workspaces', workspaceId, 'worktrees.json'),
  );
  if (worktreesRead.status === 'unreadable') {
    return 'uncertain';
  }
  if (worktreesRead.status === 'ok') {
    const list = readWorktreeList(
      { state: 'present', raw: worktreesRead.content },
      workspaceId,
    );
    if (list.authority !== 'ok' || !list.complete) {
      return 'uncertain';
    }
    if (
      list.unreadableRowIds.includes(worktreeId) ||
      list.unreadableRowIds.includes(storageKey)
    ) {
      return 'uncertain';
    }
    let readableTouches = 0;
    for (const row of list.worktrees) {
      const rowKey = row.storageKey ?? row.uuid;
      // Require the canonical UUID hold whenever the row still exists so a
      // legacy storageKey alias cannot authorize an unlink without fencing the
      // canonical writer (CAN-9905).
      const isTarget = row.uuid === worktreeId;
      const claimsStorageKey =
        rowKey === storageKey ||
        row.uuid === storageKey ||
        row.storageKey === worktreeId;
      if (isTarget || claimsStorageKey) {
        readableTouches += 1;
      }
      if (isTarget) {
        if (rowKey !== storageKey) {
          return 'conflict';
        }
        continue;
      }
      if (claimsStorageKey) {
        return 'conflict';
      }
    }
    const rawRows: unknown[] = Array.isArray(list.document.worktrees)
      ? list.document.worktrees
      : [];
    let rawTouches = 0;
    for (const rawRow of rawRows) {
      const ids = rawWorktreeRowIdentifiers(rawRow);
      if (ids.includes(worktreeId) || ids.includes(storageKey)) {
        rawTouches += 1;
      }
    }
    if (rawTouches !== readableTouches) {
      return 'uncertain';
    }
  }
  const workEntriesPath = join(
    dataRoot,
    'workspaces',
    workspaceId,
    'work-entries.json',
  );
  const workEntriesState = await workEntriesRegistryState(
    dataRoot,
    workEntriesPath,
    storageKey,
  );
  if (workEntriesState.state === 'uncertain') {
    return 'uncertain';
  }
  if (workEntriesState.state === 'present' && storageKey !== worktreeId) {
    return 'conflict';
  }
  if (worktreesRead.status === 'ok' || storageKey === worktreeId) {
    return 'ok';
  }
  // Cowork workspaces always key Work Entries by `entry.id`; refuse a
  // mismatched storage key when work-entries.json is present.
  try {
    await resolveContainedRealPath(dataRoot, workEntriesPath);
    await lstat(workEntriesPath);
    return 'conflict';
  } catch (error) {
    if (isErrorWithCode(error, 'ENOENT')) {
      return 'ok';
    }
    return 'uncertain';
  }
}

import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  buildAgentAuditTranscriptStorageKey,
  projectAuditTranscript,
} from '@canopy/core-runtime/node/audit-transcript';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import { trackedPlansFileUnder } from '@canopy/core-runtime/node/plans/tracked-plans-path';
import {
  worktreeIdForSavedReference,
  worktreeSavedReferences,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { WorkEntriesRegistryScanner } from '@canopy/core-runtime/node/workspace/read-formats';
import {
  buildAuditDayWindow,
  compareEntries,
  getRetentionCutoffTime,
  isAuditFileInsideWindow,
  normalizeAuditEntry,
  safeJsonParse,
} from '@canopy/core-runtime/observability';
import {
  type TelemetryWorkspaceType,
  type TelemetryWorktreeStatus,
} from '@canopy/protocol';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { AgentAuditEntry } from '@canopy/protocol/observability';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import {
  filterBotTranscriptLines,
  isWorkflowAuditTranscriptLike,
  type StoredTrackedPlan,
} from './helpers';

const WIN32_RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WIN32_RENAME_DELAYS_MS = [10, 25, 50, 100, 200] as const;

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

/** These say what is at a path, not that it could not be read just now. */
const PATH_SHAPE_CODES = new Set([
  'ENOENT',
  'ENOTDIR',
  'ELOOP',
  'ENAMETOOLONG',
]);

/** Whether the system failed to read something that may well be there. */
export function isReadFailure(error: unknown): boolean {
  const code = errorCode(error);
  // `ERR_...` codes are Node's own refusals of an argument.
  return (
    code !== undefined &&
    /^E[A-Z0-9]+$/.test(code) &&
    !PATH_SHAPE_CODES.has(code)
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Verify that `targetPath` lies strictly inside `dataRoot` and that NO
 * existing path component between `dataRoot` and `targetPath` is a symlink.
 * When `allowMissingLeaf` is true, missing trailing directory components are
 * allowed (e.g., before `mkdir`), while every existing ancestor must be a real
 * non-symlink directory.
 */
export async function assertConfinedNoSymlinkPath(
  dataRoot: string,
  targetPath: string,
  options: { readonly allowMissing?: boolean } = {},
): Promise<string> {
  const canonicalRoot = await realpath(dataRoot);
  const resolvedRoot = resolve(dataRoot);
  let rel = relative(resolvedRoot, resolve(targetPath));
  if (rel.startsWith('..') || isAbsolute(rel)) {
    rel = relative(canonicalRoot, resolve(targetPath));
  }
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path escapes data root: ${targetPath}`);
  }
  const segments = rel.split(sep).filter((segment) => segment.length > 0);
  let cursor = canonicalRoot;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (!segment || segment === '.' || segment === '..') {
      throw new Error(`Invalid path segment under data root: ${targetPath}`);
    }
    cursor = join(cursor, segment);
    const isLeaf = i === segments.length - 1;
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) {
        throw new Error(`Refusing symlink under data root: ${cursor}`);
      }
      if (!isLeaf && !info.isDirectory()) {
        throw new Error(`Refusing non-directory ancestor: ${cursor}`);
      }
    } catch (error) {
      if (errorCode(error) === 'ENOENT' && options.allowMissing) {
        continue;
      }
      throw error;
    }
  }
  return cursor;
}

/**
 * Open a regular file strictly confined under `dataRoot` without following
 * symlinks on any ancestor or the leaf (`O_NOFOLLOW` where supported).
 * Caller is responsible for closing the returned handle.
 */
export async function openConfinedRegularFile(
  dataRoot: string,
  filePath: string,
  maxBytes: number,
  options: { readonly rejectHardLinks?: boolean } = {},
): Promise<{
  readonly handle: FileHandle;
  readonly size: number;
  readonly mode: number;
}> {
  const canonicalRoot = await realpath(dataRoot);
  const confinedPath = await assertConfinedNoSymlinkPath(dataRoot, filePath);
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const nonBlock = fsConstants.O_NONBLOCK ?? 0;
  const handle = await open(
    confinedPath,
    fsConstants.O_RDONLY | noFollow | nonBlock,
  );
  try {
    // Re-verify parent containment after open so an ancestor swap immediately
    // around open() fails closed before any read or fchmod.
    const parentReal = await realpath(dirname(confinedPath));
    const parentRel = relative(canonicalRoot, parentReal);
    if (parentRel.startsWith('..') || isAbsolute(parentRel)) {
      throw new Error(`Parent escaped data root after open: ${confinedPath}`);
    }
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`Refusing non-regular file: ${confinedPath}`);
    }
    if (options.rejectHardLinks === true && info.nlink > 1) {
      throw new Error(`Refusing hard-linked file: ${confinedPath}`);
    }
    if (info.size > maxBytes) {
      throw new Error(
        `Refusing oversized file (${info.size} bytes): ${confinedPath}`,
      );
    }
    return { handle, size: info.size, mode: info.mode };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export async function readConfinedFileUtf8(
  dataRoot: string,
  filePath: string,
  maxBytes: number,
): Promise<string> {
  const { handle } = await openConfinedRegularFile(
    dataRoot,
    filePath,
    maxBytes,
  );
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(
        chunkBuf,
        0,
        chunkBuf.length,
        null,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(
          `File exceeded ${maxBytes} bytes during read: ${filePath}`,
        );
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Atomic file write via same-directory temp file + rename, confined to
 * `dataRoot` (when provided) with no symlink ancestors, and with Windows
 * transient lock retries (`EPERM` / `EBUSY` / `EACCES`). With `durable`, the
 * temp file is flushed before the rename and the directory after it, so the
 * replacement survives a power loss once this resolves.
 */
export async function atomicWriteFile(
  filePath: string,
  content: string,
  options: {
    readonly mode?: number;
    readonly dataRoot?: string;
    readonly durable?: boolean;
  } = {},
): Promise<void> {
  let targetPath = filePath;
  if (options.dataRoot !== undefined) {
    const dir = await assertConfinedNoSymlinkPath(
      options.dataRoot,
      dirname(filePath),
      { allowMissing: true },
    );
    await mkdir(dir, { recursive: true });
    targetPath = await assertConfinedNoSymlinkPath(options.dataRoot, filePath, {
      allowMissing: true,
    });
  } else {
    await mkdir(dirname(filePath), { recursive: true });
  }
  const dir = dirname(targetPath);
  const tempPath = join(
    dir,
    `.telemetry-sync-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.tmp`,
  );
  let renamed = false;
  try {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const handle = await open(
      tempPath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        noFollow,
      options.mode ?? 0o600,
    );
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new Error(`Refusing non-regular temp file: ${tempPath}`);
      }
      await handle.writeFile(content, { encoding: 'utf8' });
      if (options.durable === true) await handle.sync();
    } finally {
      await handle.close().catch(() => undefined);
    }
    if (options.dataRoot !== undefined) {
      await assertConfinedNoSymlinkPath(options.dataRoot, targetPath, {
        allowMissing: true,
      });
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tempPath, targetPath);
        renamed = true;
        break;
      } catch (error) {
        const code = errorCode(error);
        const delay = WIN32_RENAME_DELAYS_MS[attempt];
        if (
          code !== undefined &&
          WIN32_RENAME_RETRY_CODES.has(code) &&
          delay !== undefined
        ) {
          await sleep(delay);
          continue;
        }
        throw error;
      }
    }
  } finally {
    if (!renamed) {
      await unlink(tempPath).catch(() => undefined);
    }
  }
  if (options.durable === true) await flushDirectory(dir);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeId(value: string): boolean {
  try {
    validateId(value, 'id');
    return true;
  } catch {
    return false;
  }
}

function isTelemetryWorkspaceType(
  value: unknown,
): value is TelemetryWorkspaceType {
  return (
    value === 'single-repo' || value === 'multi-repo' || value === 'cowork'
  );
}

function isTelemetryWorktreeStatus(
  value: unknown,
): value is TelemetryWorktreeStatus {
  return value === 'active' || value === 'done';
}

const MAX_JSON_FILE_BYTES = 4 * 1024 * 1024;
const MAX_WORK_ENTRIES_STREAM_BYTES = 128 * 1024 * 1024;
const WORK_ENTRIES_STREAM_CHUNK_BYTES = 64 * 1024;
const MAX_PLANS_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TRANSCRIPT_FILE_BYTES = 8 * 1024 * 1024 + 64 * 1024;
const MAX_SHARE_RUN_ENTRIES = 2_000;
const MAX_AUDIT_DAY_FILE_BYTES = 32 * 1024 * 1024;
const MAX_AUDIT_SCAN_TOTAL_BYTES = 128 * 1024 * 1024;
const DEFAULT_AUDIT_RETENTION_DAYS = 7;
const MIN_AUDIT_RETENTION_DAYS = 1;
const MAX_AUDIT_RETENTION_DAYS = 90;

async function readJsonFile(
  dataRoot: string,
  filePath: string,
  maxBytes = MAX_JSON_FILE_BYTES,
): Promise<unknown> {
  const raw = await readConfinedFileUtf8(dataRoot, filePath, maxBytes);
  return JSON.parse(raw);
}

export interface WorkspaceIndexSummary {
  readonly id: string;
  readonly name: string;
  readonly type: TelemetryWorkspaceType;
}

export interface WorkspaceOwnerBinding {
  readonly organizationId: string;
  readonly projectId: string;
}

export interface WorkspaceConfigDetails {
  readonly authority: 'ok' | 'missing' | 'unreadable';
  readonly owner?: WorkspaceOwnerBinding;
  readonly ownerMalformed: boolean;
  readonly privateMemory: boolean;
  readonly memoryMalformed: boolean;
  readonly type?: TelemetryWorkspaceType;
}

export interface WorktreeSummaryRow {
  readonly uuid: string;
  readonly branchName?: string;
  readonly status?: TelemetryWorktreeStatus;
  readonly createdAt?: string;
}

export interface WorkEntrySummaryRow {
  readonly id: string;
  readonly title?: string;
  readonly status?: TelemetryWorktreeStatus;
  readonly createdAt?: string;
}

export type WorkOwnerOrganization =
  | { readonly kind: 'organization'; readonly organizationId: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown' };

export type LocalMemoryPolicyResult =
  | { readonly kind: 'unscoped' }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'scoped'; readonly privateMemory: boolean };

export interface SpaceNotificationScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

async function findWorkspaceDir(
  dataRoot: string,
  projectId: string,
  onReadFailure?: () => void,
): Promise<string | null> {
  if (!isSafeId(projectId)) return null;
  for (const container of ['workspaces', 'app-workspaces'] as const) {
    const candidate = join(dataRoot, container, projectId);
    try {
      const confined = await assertConfinedNoSymlinkPath(dataRoot, candidate);
      const info = await lstat(confined);
      if (!info.isSymbolicLink() && info.isDirectory()) return confined;
    } catch (error) {
      if (isReadFailure(error)) onReadFailure?.();
      // Try next container.
    }
  }
  return null;
}

export async function readWorkspaceIndexEntryFromDataRoot(
  dataRoot: string,
  projectId: string,
): Promise<WorkspaceIndexSummary | null> {
  if (!isSafeId(projectId)) return null;
  for (const relPath of [
    join('workspaces', 'index.json'),
    'sidebar-items.json',
  ]) {
    try {
      const parsed = await readJsonFile(dataRoot, join(dataRoot, relPath));
      const rows = Array.isArray(parsed)
        ? parsed
        : isPlainRecord(parsed) && Array.isArray(parsed['workspaces'])
          ? parsed['workspaces']
          : isPlainRecord(parsed) && Array.isArray(parsed['items'])
            ? parsed['items']
            : [];
      for (const row of rows) {
        if (!isPlainRecord(row) || row['id'] !== projectId) continue;
        const name = row['name'];
        const type = row['type'];
        if (typeof name === 'string' && isTelemetryWorkspaceType(type)) {
          return { id: projectId, name, type };
        }
      }
    } catch {
      // Missing or unreadable index file; try fallback.
    }
  }
  // Fallback to workspace.json directly when the workspace directory exists.
  const dir = await findWorkspaceDir(dataRoot, projectId);
  if (!dir) return null;
  try {
    const parsed = await readJsonFile(dataRoot, join(dir, 'workspace.json'));
    if (!isPlainRecord(parsed)) return null;
    const name = parsed['name'];
    const type = parsed['type'];
    if (typeof name === 'string' && isTelemetryWorkspaceType(type)) {
      return { id: projectId, name, type };
    }
  } catch {
    // Unreadable manifest.
  }
  return null;
}

/** `onReadFailure` is told of a system error the answer does not show. */
export async function readWorkspaceConfigDetailedFromDataRoot(
  dataRoot: string,
  projectId: string,
  onReadFailure?: () => void,
): Promise<WorkspaceConfigDetails> {
  if (!isSafeId(projectId)) {
    return {
      authority: 'missing',
      ownerMalformed: false,
      privateMemory: false,
      memoryMalformed: false,
    };
  }
  const dir = await findWorkspaceDir(dataRoot, projectId, onReadFailure);
  if (!dir) {
    return {
      authority: 'missing',
      ownerMalformed: false,
      privateMemory: false,
      memoryMalformed: false,
    };
  }
  try {
    const parsed = await readJsonFile(dataRoot, join(dir, 'workspace.json'));
    if (
      !isPlainRecord(parsed) ||
      parsed['version'] !== 1 ||
      // No writer saves an id: the folder names the workspace. One that is
      // there and names another is a misplaced manifest.
      (parsed['id'] !== undefined && parsed['id'] !== projectId) ||
      !isTelemetryWorkspaceType(parsed['type'])
    ) {
      return {
        authority: 'unreadable',
        ownerMalformed: true,
        privateMemory: false,
        memoryMalformed: true,
      };
    }
    const ownerClassification = classifyPersistedWorkspaceOwner(
      parsed['owner'],
    );
    const ownerMalformed = ownerClassification.kind === 'malformed';
    const owner: WorkspaceOwnerBinding | undefined =
      ownerClassification.kind === 'organization'
        ? {
            organizationId: ownerClassification.owner.organizationId,
            projectId: ownerClassification.owner.projectId,
          }
        : undefined;
    const rawPrivateMemory = parsed['privateMemory'];
    const managedBy = parsed['privateMemoryManagedBy'];
    // The desktop reader's rule (workspace-config-normalizer.ts).
    const memoryMalformed =
      (rawPrivateMemory !== undefined &&
        typeof rawPrivateMemory !== 'boolean') ||
      (managedBy !== undefined && managedBy !== 'organization') ||
      (managedBy === 'organization' && typeof rawPrivateMemory !== 'boolean');
    return {
      authority: 'ok',
      ...(owner ? { owner } : {}),
      ownerMalformed,
      privateMemory: rawPrivateMemory === true,
      memoryMalformed,
      type: parsed['type'],
    };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return {
        authority: 'missing',
        ownerMalformed: false,
        privateMemory: false,
        memoryMalformed: false,
      };
    }
    if (isReadFailure(error)) onReadFailure?.();
    return {
      authority: 'unreadable',
      ownerMalformed: true,
      privateMemory: false,
      memoryMalformed: true,
    };
  }
}

export async function readWorkspaceWorktreesFromDataRoot(
  dataRoot: string,
  projectId: string,
): Promise<WorktreeSummaryRow[]> {
  const dir = await findWorkspaceDir(dataRoot, projectId);
  if (!dir) return [];
  try {
    const parsed = await readJsonFile(dataRoot, join(dir, 'worktrees.json'));
    const rawRows = Array.isArray(parsed)
      ? parsed
      : isPlainRecord(parsed) && Array.isArray(parsed['worktrees'])
        ? parsed['worktrees']
        : [];
    const rows: WorktreeSummaryRow[] = [];
    for (const row of rawRows) {
      if (!isPlainRecord(row)) continue;
      const uuid =
        typeof row['uuid'] === 'string'
          ? row['uuid']
          : typeof row['id'] === 'string'
            ? row['id']
            : null;
      if (!uuid) continue;
      rows.push({
        uuid,
        ...(typeof row['branchName'] === 'string'
          ? { branchName: row['branchName'] }
          : {}),
        ...(isTelemetryWorktreeStatus(row['status'])
          ? { status: row['status'] }
          : {}),
        ...(typeof row['createdAt'] === 'string'
          ? { createdAt: row['createdAt'] }
          : {}),
      });
    }
    return rows;
  } catch {
    return [];
  }
}

async function scanWorkEntriesRegistryFile(
  dataRoot: string,
  filePath: string,
  targetId: string,
): Promise<{
  readonly state: 'present' | 'absent' | 'uncertain';
  readonly entries?: WorkEntrySummaryRow[];
}> {
  let handle: FileHandle;
  let size: number;
  try {
    const opened = await openConfinedRegularFile(
      dataRoot,
      filePath,
      MAX_WORK_ENTRIES_STREAM_BYTES,
    );
    handle = opened.handle;
    size = opened.size;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return { state: 'absent', entries: [] };
    }
    return { state: 'uncertain' };
  }
  try {
    if (size <= MAX_JSON_FILE_BYTES) {
      const chunks: Buffer[] = [];
      let total = 0;
      const chunkBuf = Buffer.allocUnsafe(WORK_ENTRIES_STREAM_CHUNK_BYTES);
      for (;;) {
        const { bytesRead } = await handle.read(
          chunkBuf,
          0,
          chunkBuf.length,
          null,
        );
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > MAX_JSON_FILE_BYTES) {
          // Grew past small-file threshold while reading; treat as uncertain
          // rather than dropping queued work.
          return { state: 'uncertain' };
        }
        chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      }
      const parsed: unknown = JSON.parse(
        Buffer.concat(chunks, total).toString('utf8'),
      );
      const rawRows =
        isPlainRecord(parsed) && Array.isArray(parsed['entries'])
          ? parsed['entries']
          : Array.isArray(parsed)
            ? parsed
            : null;
      if (rawRows === null) {
        return { state: 'uncertain' };
      }
      const rows: WorkEntrySummaryRow[] = [];
      let matched = false;
      for (const row of rawRows) {
        if (!isPlainRecord(row) || typeof row['id'] !== 'string') continue;
        if (targetId.length > 0 && row['id'] === targetId) {
          matched = true;
        }
        rows.push({
          id: row['id'],
          ...(typeof row['title'] === 'string' ? { title: row['title'] } : {}),
          ...(isTelemetryWorktreeStatus(row['status'])
            ? { status: row['status'] }
            : {}),
          ...(typeof row['createdAt'] === 'string'
            ? { createdAt: row['createdAt'] }
            : {}),
        });
      }
      return {
        state:
          targetId.length === 0 ? 'present' : matched ? 'present' : 'absent',
        entries: rows,
      };
    }

    // Large Cowork `work-entries.json` (> 4 MiB, e.g. embedded chat summaries):
    // scan in bounded 64 KiB chunks with the canonical streaming scanner so
    // valid multi-megabyte registries never look empty or deleted.
    const collectEntries = targetId.length === 0;
    const scanner = new WorkEntriesRegistryScanner(targetId, {
      collectEntries,
      captureCreatedAt: collectEntries,
    });
    const decoder = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    });
    const chunkBuf = Buffer.allocUnsafe(WORK_ENTRIES_STREAM_CHUNK_BYTES);
    let total = 0;
    let chunksRead = 0;
    for (;;) {
      const { bytesRead } = await handle.read(
        chunkBuf,
        0,
        chunkBuf.length,
        null,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_WORK_ENTRIES_STREAM_BYTES) {
        return { state: 'uncertain' };
      }
      const text = decoder.decode(chunkBuf.subarray(0, bytesRead), {
        stream: true,
      });
      if (!scanner.feed(text)) {
        return { state: 'uncertain' };
      }
      chunksRead += 1;
      if (chunksRead % 8 === 0) {
        await new Promise<void>((resolveTick) => setImmediate(resolveTick));
      }
    }
    const tail = decoder.decode();
    if (tail.length > 0 && !scanner.feed(tail)) {
      return { state: 'uncertain' };
    }
    if (collectEntries) {
      const projection = scanner.finishIdentities();
      if (!projection) {
        return { state: 'uncertain' };
      }
      return {
        state: 'present',
        entries: projection.entries.map((entry) => ({
          id: entry.id,
          ...(entry.createdAt.length > 0 ? { createdAt: entry.createdAt } : {}),
        })),
      };
    }
    return scanner.finish();
  } catch {
    return { state: 'uncertain' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readWorkEntriesFromDataRoot(
  dataRoot: string,
  projectId: string,
): Promise<WorkEntrySummaryRow[]> {
  const dir = await findWorkspaceDir(dataRoot, projectId);
  if (!dir) return [];
  const scanned = await scanWorkEntriesRegistryFile(
    dataRoot,
    join(dir, 'work-entries.json'),
    '',
  );
  return scanned.entries ?? [];
}

export type PersonalOrgLinkResolution = 'linked' | 'unlinked' | 'unknown';

export type PersonalOrgLinkResolver = (
  projectId: string,
  organizationId: string,
  onReadFailure?: () => void,
) => Promise<PersonalOrgLinkResolution>;

async function readAuxRegistryTarget(
  dataRoot: string,
  relFiles: readonly string[],
  worktreeId: string,
  options: { readonly rejectDetachedOrRetiring?: boolean } = {},
): Promise<{ readonly projectId: string; readonly worktreeId: string } | null> {
  for (const relFile of relFiles) {
    let parsed: unknown;
    try {
      parsed = await readJsonFile(dataRoot, join(dataRoot, relFile));
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        // Canonical path absent; try next candidate path.
        continue;
      }
      // Unreadable/corrupt/symlinked canonical registry must fail closed
      // instead of falling through to a stale alternate copy.
      return null;
    }
    if (!isPlainRecord(parsed) || parsed['version'] !== 1) return null;
    const targets = parsed['targets'];
    if (!isPlainRecord(targets)) return null;
    const entry = targets[worktreeId];
    if (!isPlainRecord(entry)) return null;
    if (
      options.rejectDetachedOrRetiring &&
      (entry['detached'] === true || entry['state'] === 'retiring')
    ) {
      return null;
    }
    const projectId = entry['projectId'];
    const targetWorktreeId = entry['worktreeId'];
    if (
      typeof projectId === 'string' &&
      projectId.length > 0 &&
      typeof targetWorktreeId === 'string' &&
      targetWorktreeId.length > 0
    ) {
      return { projectId, worktreeId: targetWorktreeId };
    }
    return null;
  }
  return null;
}

async function readCoworkMigrationWorkspaceId(
  dataRoot: string,
  legacyWorktreeId: string,
): Promise<
  | { readonly kind: 'mapped'; readonly workspaceId: string }
  | { readonly kind: 'unmapped' }
  | { readonly kind: 'unavailable' }
> {
  try {
    // Canonical filename written by main/lib/paths.ts:getCoworkMigrationMapFilePath().
    const parsed = await readJsonFile(
      dataRoot,
      join(dataRoot, 'cowork-migration.json'),
    );
    if (!isPlainRecord(parsed) || parsed['version'] !== 1) {
      return { kind: 'unavailable' };
    }
    const idMap = parsed['idMap'];
    if (!isPlainRecord(idMap)) {
      return { kind: 'unavailable' };
    }
    if (!Object.prototype.hasOwnProperty.call(idMap, legacyWorktreeId)) {
      return { kind: 'unmapped' };
    }
    const mapped = idMap[legacyWorktreeId];
    if (typeof mapped === 'string' && mapped.length > 0) {
      return { kind: 'mapped', workspaceId: mapped };
    }
    return { kind: 'unavailable' };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return { kind: 'unmapped' };
    }
    return { kind: 'unavailable' };
  }
}

async function resolveRealTarget(
  dataRoot: string,
  target: { readonly projectId: string; readonly worktreeId: string },
): Promise<{ readonly projectId: string; readonly worktreeId: string } | null> {
  if (target.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
    return readAuxRegistryTarget(
      dataRoot,
      [join('plan-explore-chats', 'registry.json')],
      target.worktreeId,
    );
  }
  if (target.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    return readAuxRegistryTarget(
      dataRoot,
      [
        join(
          'app-workspaces',
          CODE_REVIEW_CHAT_PROJECT_ID,
          'chats',
          'registry.json',
        ),
        join(
          'workspaces',
          CODE_REVIEW_CHAT_PROJECT_ID,
          'chats',
          'registry.json',
        ),
      ],
      target.worktreeId,
      { rejectDetachedOrRetiring: true },
    );
  }
  if (target.projectId === STANDALONE_CHAT_PROJECT_ID) {
    if (!target.worktreeId) return null;
    const migration = await readCoworkMigrationWorkspaceId(
      dataRoot,
      target.worktreeId,
    );
    if (migration.kind === 'unavailable') return null;
    return {
      projectId:
        migration.kind === 'mapped' ? migration.workspaceId : target.worktreeId,
      worktreeId: COWORK_HOME_WORKTREE_ID,
    };
  }
  return target;
}

export async function resolveSpaceNotificationScopeFromDataRoot(
  dataRoot: string,
  target: { readonly projectId: string; readonly worktreeId: string },
): Promise<SpaceNotificationScope | null> {
  if (target.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
    const resolved = await readAuxRegistryTarget(
      dataRoot,
      [join('plan-explore-chats', 'registry.json')],
      target.worktreeId,
    );
    if (
      !resolved ||
      resolved.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
      resolved.projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
      resolved.projectId === STANDALONE_CHAT_PROJECT_ID
    ) {
      return null;
    }
    return resolved;
  }
  if (target.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    const resolved = await readAuxRegistryTarget(
      dataRoot,
      [
        join(
          'app-workspaces',
          CODE_REVIEW_CHAT_PROJECT_ID,
          'chats',
          'registry.json',
        ),
        join(
          'workspaces',
          CODE_REVIEW_CHAT_PROJECT_ID,
          'chats',
          'registry.json',
        ),
      ],
      target.worktreeId,
      { rejectDetachedOrRetiring: true },
    );
    if (
      !resolved ||
      resolved.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
      resolved.projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
      resolved.projectId === STANDALONE_CHAT_PROJECT_ID
    ) {
      return null;
    }
    return resolved;
  }
  if (
    isBotProjectId(target.projectId) ||
    target.projectId === PIPELINE_EDITOR_PROJECT_ID
  ) {
    return null;
  }
  return target;
}

export type ResolvedWorkspaceOwnerBinding =
  | { readonly kind: 'personal' }
  | { readonly kind: 'organization'; readonly binding: WorkspaceOwnerBinding }
  | { readonly kind: 'unknown' };

/**
 * Resolve the canonical workspace owner binding (`personal`, `organization`
 * with `{ organizationId, projectId }`, or fail-closed `unknown`) for a work
 * target under `dataRoot`. Resolves `plan-explore-chat`, `code-review-chat`,
 * and `standalone-chat` targets to their real underlying workspace before
 * checking ownership so org-owned auxiliary/migrated chats never downgrade to
 * `personal` or lose `sourceOrganizationId`/`sourceProjectId` provenance.
 */
export async function resolveWorkspaceOwnerBindingFromDataRoot(
  dataRoot: string,
  target: { readonly projectId: string; readonly worktreeId: string },
): Promise<ResolvedWorkspaceOwnerBinding> {
  try {
    if (isBotProjectId(target.projectId)) return { kind: 'personal' };
    if (target.projectId === PIPELINE_EDITOR_PROJECT_ID) {
      return { kind: 'personal' };
    }
    const resolvedTarget = await resolveRealTarget(dataRoot, target);
    if (!resolvedTarget) return { kind: 'unknown' };
    if (isBotProjectId(resolvedTarget.projectId)) return { kind: 'personal' };
    if (resolvedTarget.projectId === PIPELINE_EDITOR_PROJECT_ID) {
      return { kind: 'personal' };
    }
    if (
      resolvedTarget.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
      resolvedTarget.projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
      resolvedTarget.projectId === STANDALONE_CHAT_PROJECT_ID
    ) {
      return { kind: 'unknown' };
    }
    const detail = await readWorkspaceConfigDetailedFromDataRoot(
      dataRoot,
      resolvedTarget.projectId,
    );
    if (detail.authority !== 'ok' || detail.ownerMalformed) {
      return { kind: 'unknown' };
    }
    return detail.owner
      ? { kind: 'organization', binding: detail.owner }
      : { kind: 'personal' };
  } catch {
    return { kind: 'unknown' };
  }
}

/**
 * Resolve the governing organization for a work target under `dataRoot`.
 * Follows `main/lib/work-owner.ts` invariants: Bots and pipeline-editor
 * sentinels have no owner (`none`), org-owned workspaces return
 * `{ kind: 'organization', organizationId }`, positive Personal workspaces
 * (`authority === 'ok'` with no owner) return `none`, and missing, unreadable,
 * or malformed configs fail closed (`unknown`).
 */
export async function resolveWorkOwnerOrganizationFromDataRoot(
  dataRoot: string,
  target: { readonly projectId: string; readonly worktreeId: string },
): Promise<WorkOwnerOrganization> {
  const resolved = await resolveWorkspaceOwnerBindingFromDataRoot(
    dataRoot,
    target,
  );
  if (resolved.kind === 'organization') {
    return {
      kind: 'organization',
      organizationId: resolved.binding.organizationId,
    };
  }
  return resolved.kind === 'personal' ? { kind: 'none' } : { kind: 'unknown' };
}

/**
 * Resolve governing organization for Share Run (`ingestSessionForShare`),
 * matching `main/lib/work-owner.ts`:
 * - Org-owned workspaces always use their saved owner.
 * - Personal Cowork and multi-repo workspaces NEVER consult
 *   `selectedOrganizationId`.
 * - Personal `single-repo` workspaces consult `selectedOrganizationId` only
 *   when `resolvePersonalOrgLink` confirms the workspace is linked to that org;
 *   if link resolution is unavailable or unknown, fail closed (`unknown`).
 * - `onReadFailure` is told when a system error kept the manifest or link from being
 *   read, which the answer (`unknown`) does not show.
 */
export async function resolveShareRunWorkOwnerFromDataRoot(
  dataRoot: string,
  target: { readonly projectId: string; readonly worktreeId: string },
  options: {
    /** Only a Personal single repository depends on the selection. */
    readonly onSelectionUsed?: () => void;
    readonly selectedOrganizationId?: string | null;
    readonly resolvePersonalOrgLink?: PersonalOrgLinkResolver;
    readonly onReadFailure?: () => void;
  } = {},
): Promise<WorkOwnerOrganization> {
  try {
    if (isBotProjectId(target.projectId)) return { kind: 'none' };
    if (target.projectId === PIPELINE_EDITOR_PROJECT_ID) {
      return { kind: 'none' };
    }
    const resolvedTarget = await resolveRealTarget(dataRoot, target);
    if (!resolvedTarget) return { kind: 'unknown' };
    if (isBotProjectId(resolvedTarget.projectId)) return { kind: 'none' };
    if (resolvedTarget.projectId === PIPELINE_EDITOR_PROJECT_ID) {
      return { kind: 'none' };
    }
    if (
      resolvedTarget.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
      resolvedTarget.projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
      resolvedTarget.projectId === STANDALONE_CHAT_PROJECT_ID
    ) {
      return { kind: 'unknown' };
    }
    const detail = await readWorkspaceConfigDetailedFromDataRoot(
      dataRoot,
      resolvedTarget.projectId,
      options.onReadFailure,
    );
    if (detail.authority !== 'ok' || detail.ownerMalformed) {
      return { kind: 'unknown' };
    }
    if (detail.owner) {
      return {
        kind: 'organization',
        organizationId: detail.owner.organizationId,
      };
    }
    if (detail.type === 'cowork' || detail.type !== 'single-repo') {
      return { kind: 'none' };
    }
    options.onSelectionUsed?.();
    const selectedOrg = options.selectedOrganizationId ?? null;
    if (!selectedOrg) {
      return { kind: 'none' };
    }
    if (!options.resolvePersonalOrgLink) {
      return { kind: 'unknown' };
    }
    const link = await options.resolvePersonalOrgLink(
      resolvedTarget.projectId,
      selectedOrg,
      options.onReadFailure,
    );
    if (link === 'linked') {
      return { kind: 'organization', organizationId: selectedOrg };
    }
    if (link === 'unlinked') {
      return { kind: 'none' };
    }
    return { kind: 'unknown' };
  } catch (error) {
    if (isReadFailure(error)) options.onReadFailure?.();
    return { kind: 'unknown' };
  }
}

async function readWorkspaceWorktreesPresence(
  dataRoot: string,
  projectId: string,
  worktreeIds: readonly string[],
): Promise<'exists' | 'missing' | 'unknown'> {
  const dir = await findWorkspaceDir(dataRoot, projectId);
  if (!dir) return 'missing';
  try {
    const parsed = await readJsonFile(dataRoot, join(dir, 'worktrees.json'));
    const rawRows = Array.isArray(parsed)
      ? parsed
      : isPlainRecord(parsed) && Array.isArray(parsed['worktrees'])
        ? parsed['worktrees']
        : null;
    if (rawRows === null) return 'unknown';
    for (const row of rawRows) {
      if (!isPlainRecord(row)) continue;
      const uuid =
        typeof row['uuid'] === 'string'
          ? row['uuid']
          : typeof row['id'] === 'string'
            ? row['id']
            : null;
      if (uuid !== null && worktreeIds.includes(uuid)) {
        return 'exists';
      }
    }
    return 'missing';
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? 'missing' : 'unknown';
  }
}

async function checkWorkEntryPresenceInDataRoot(
  dataRoot: string,
  projectId: string,
  worktreeIds: readonly string[],
): Promise<'exists' | 'missing' | 'unknown'> {
  const dir = await findWorkspaceDir(dataRoot, projectId);
  if (!dir) return 'missing';
  const filePath = join(dir, 'work-entries.json');
  let sawUncertain = false;
  for (const candidateId of new Set(worktreeIds)) {
    const scanned = await scanWorkEntriesRegistryFile(
      dataRoot,
      filePath,
      candidateId,
    );
    if (scanned.state === 'present') return 'exists';
    if (scanned.state === 'uncertain') sawUncertain = true;
  }
  return sawUncertain ? 'unknown' : 'missing';
}

async function checkBotWorktreePresenceInDataRoot(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): Promise<'exists' | 'missing' | 'unknown'> {
  const dir = await findWorkspaceDir(dataRoot, projectId);
  if (!dir) return 'missing';
  if (
    worktreeId === COWORK_HOME_WORKTREE_ID ||
    (projectId === APP_ADVISOR_PROJECT_ID &&
      worktreeId === APP_ADVISOR_WORKTREE_ID)
  ) {
    return 'exists';
  }
  return checkWorkEntryPresenceInDataRoot(dataRoot, projectId, [worktreeId]);
}

export type WorktreePresence = 'exists' | 'missing' | 'unknown';

/**
 * Distinguishes a confirmed missing worktree/work-entry (`'missing'`) from a
 * live one (`'exists'`) and an unreadable or oversized registry (`'unknown'`),
 * so flushing never deletes queued telemetry when a registry cannot be read.
 */
export async function checkWorktreePresenceInDataRoot(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): Promise<WorktreePresence> {
  if (!isSafeId(projectId) || !isSafeId(worktreeId)) return 'missing';
  if (isBotProjectId(projectId)) {
    return checkBotWorktreePresenceInDataRoot(dataRoot, projectId, worktreeId);
  }
  if (projectId === PIPELINE_EDITOR_PROJECT_ID) {
    return worktreeId === PIPELINE_EDITOR_WORKTREE_ID ? 'exists' : 'missing';
  }
  const resolved = await resolveRealTarget(dataRoot, {
    projectId,
    worktreeId,
  });
  if (!resolved) return 'missing';
  if (isBotProjectId(resolved.projectId)) {
    return checkBotWorktreePresenceInDataRoot(
      dataRoot,
      resolved.projectId,
      resolved.worktreeId,
    );
  }
  if (resolved.projectId === PIPELINE_EDITOR_PROJECT_ID) {
    return resolved.worktreeId === PIPELINE_EDITOR_WORKTREE_ID
      ? 'exists'
      : 'missing';
  }
  if (
    resolved.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    resolved.projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
    resolved.projectId === STANDALONE_CHAT_PROJECT_ID
  ) {
    return 'missing';
  }
  const detail = await readWorkspaceConfigDetailedFromDataRoot(
    dataRoot,
    resolved.projectId,
  );
  if (detail.authority === 'unreadable') return 'unknown';
  if (detail.authority !== 'ok') return 'missing';
  const normalizedWorktreeId = worktreeIdForSavedReference(
    resolved.projectId,
    resolved.worktreeId,
  );
  if (detail.type === 'cowork') {
    if (normalizedWorktreeId === COWORK_HOME_WORKTREE_ID) return 'exists';
    return checkWorkEntryPresenceInDataRoot(dataRoot, resolved.projectId, [
      normalizedWorktreeId,
    ]);
  }
  if (normalizedWorktreeId === 'main') return 'exists';
  const candidateIds = [normalizedWorktreeId, resolved.worktreeId];
  const worktreePresence = await readWorkspaceWorktreesPresence(
    dataRoot,
    resolved.projectId,
    candidateIds,
  );
  if (worktreePresence === 'exists') return 'exists';
  const entryPresence = await checkWorkEntryPresenceInDataRoot(
    dataRoot,
    resolved.projectId,
    candidateIds,
  );
  if (entryPresence === 'exists') return 'exists';
  if (worktreePresence === 'unknown' || entryPresence === 'unknown') {
    return 'unknown';
  }
  return 'missing';
}

export async function worktreeExistsInDataRoot(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): Promise<boolean> {
  return (
    (await checkWorktreePresenceInDataRoot(dataRoot, projectId, worktreeId)) ===
    'exists'
  );
}

export async function resolveLocalMemoryPolicyFromDataRoot(
  dataRoot: string,
  target: { readonly projectId: string; readonly worktreeId: string },
): Promise<LocalMemoryPolicyResult> {
  if (
    isBotProjectId(target.projectId) ||
    target.projectId === PIPELINE_EDITOR_PROJECT_ID
  ) {
    return { kind: 'unscoped' };
  }
  const resolved = await resolveRealTarget(dataRoot, target);
  if (!resolved) {
    return { kind: 'blocked' };
  }
  if (
    isBotProjectId(resolved.projectId) ||
    resolved.projectId === PIPELINE_EDITOR_PROJECT_ID
  ) {
    return { kind: 'unscoped' };
  }
  if (
    resolved.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    resolved.projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
    resolved.projectId === STANDALONE_CHAT_PROJECT_ID
  ) {
    return { kind: 'blocked' };
  }
  const detail = await readWorkspaceConfigDetailedFromDataRoot(
    dataRoot,
    resolved.projectId,
  );
  if (
    detail.authority !== 'ok' ||
    detail.ownerMalformed ||
    detail.memoryMalformed
  ) {
    return { kind: 'blocked' };
  }
  return {
    kind: 'scoped',
    privateMemory: detail.privateMemory,
  };
}

function clampShareReason(reason: string): string {
  const normalized = reason.replace(/\s+/g, ' ').trim();
  return normalized.length <= 200
    ? normalized
    : `${normalized.slice(0, 197)}...`;
}

export interface TrackedPlansReadResult {
  readonly plans: StoredTrackedPlan[];
  readonly truncated: boolean;
  readonly reason?: string;
}

export async function listTrackedPlansDetailedFromDataRoot(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): Promise<TrackedPlansReadResult> {
  if (
    !isSafeId(projectId) ||
    !isSafeId(worktreeId) ||
    isBotProjectId(projectId) ||
    projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
    projectId === STANDALONE_CHAT_PROJECT_ID ||
    projectId === PIPELINE_EDITOR_PROJECT_ID
  ) {
    return { plans: [], truncated: false };
  }
  const statePath = trackedPlansFileUnder(dataRoot, projectId, worktreeId);
  let parsed: unknown;
  try {
    parsed = await readJsonFile(dataRoot, statePath, MAX_PLANS_FILE_BYTES);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return { plans: [], truncated: false };
    }
    const msg = error instanceof Error ? error.message : String(error);
    return {
      plans: [],
      truncated: true,
      reason: clampShareReason(
        msg.includes('Refusing oversized file')
          ? 'Tracked plans file exceeded the safe read bound.'
          : 'Tracked plans file could not be read safely.',
      ),
    };
  }
  if (
    !isPlainRecord(parsed) ||
    parsed['version'] !== 1 ||
    !Array.isArray(parsed['plans'])
  ) {
    return {
      plans: [],
      truncated: true,
      reason: 'Tracked plans file had an unexpected schema.',
    };
  }
  const indexedPlans: Array<{
    readonly plan: StoredTrackedPlan;
    readonly sortKey: string;
  }> = [];
  for (const row of parsed['plans']) {
    if (!isPlainRecord(row)) {
      return {
        plans: [],
        truncated: true,
        reason: 'Tracked plans file contained a malformed plan record.',
      };
    }
    const id = row['id'];
    const title = row['title'];
    const reviewStatus = row['reviewStatus'];
    if (
      typeof id !== 'string' ||
      typeof title !== 'string' ||
      typeof reviewStatus !== 'string'
    ) {
      return {
        plans: [],
        truncated: true,
        reason: 'Tracked plans file contained an invalid plan record.',
      };
    }
    const content = row['content'];
    if (
      content !== undefined &&
      content !== null &&
      typeof content !== 'string'
    ) {
      // A present but unreadable body would otherwise be shared without it.
      return {
        plans: [],
        truncated: true,
        reason: 'Tracked plans file contained a plan with an unreadable body.',
      };
    }
    const linked = Array.isArray(row['linkedExecutionIds'])
      ? row['linkedExecutionIds'].filter(
          (item): item is string => typeof item === 'string',
        )
      : undefined;
    const version =
      typeof row['currentRevision'] === 'number'
        ? row['currentRevision']
        : typeof row['version'] === 'number'
          ? row['version']
          : undefined;
    const createdAt =
      typeof row['createdAt'] === 'string' ? row['createdAt'] : undefined;
    const updatedAt =
      typeof row['updatedAt'] === 'string' ? row['updatedAt'] : undefined;
    indexedPlans.push({
      sortKey: updatedAt ?? createdAt ?? '',
      plan: {
        id,
        title,
        reviewStatus,
        ...(version !== undefined ? { version } : {}),
        ...(typeof row['content'] === 'string'
          ? { content: row['content'] }
          : {}),
        ...(typeof row['chatId'] === 'string' ? { chatId: row['chatId'] } : {}),
        ...(typeof row['summary'] === 'string'
          ? { summary: row['summary'] }
          : {}),
        ...(typeof row['implementationStartedAt'] === 'string'
          ? { implementationStartedAt: row['implementationStartedAt'] }
          : {}),
        ...(linked ? { linkedExecutionIds: linked } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
      },
    });
  }
  // Match canonical PlanEngine.list(): newest first before upload capping.
  indexedPlans.sort((a, b) => b.sortKey.localeCompare(a.sortKey));
  return {
    plans: indexedPlans.map((item) => item.plan),
    truncated: false,
  };
}

export async function listTrackedPlansFromDataRoot(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): Promise<StoredTrackedPlan[]> {
  const result = await listTrackedPlansDetailedFromDataRoot(
    dataRoot,
    projectId,
    worktreeId,
  );
  return result.plans;
}

export interface ShareAuditScanResult {
  readonly entries: AgentAuditEntry[];
  readonly truncated: boolean;
  readonly reason?: string;
}

/**
 * The saved audit-retention window in days, as main's observability service
 * applies it (`normalizeRuntimeLimits`: rounded, clamped to 1..90, else the
 * 7-day default). `preferences.json` is the `{ version, preferences }`
 * envelope the preferences document writes, so the value is read from its
 * `preferences` section.
 */
export async function readAuditRetentionDaysFromDataRoot(
  dataRoot: string,
): Promise<number> {
  try {
    const parsed = await readJsonFile(
      dataRoot,
      join(dataRoot, 'preferences.json'),
      MAX_JSON_FILE_BYTES,
    );
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed['preferences'])) {
      return DEFAULT_AUDIT_RETENTION_DAYS;
    }
    const raw = parsed['preferences']['auditRetentionDays'];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      return DEFAULT_AUDIT_RETENTION_DAYS;
    }
    const rounded = Math.round(raw);
    if (rounded < MIN_AUDIT_RETENTION_DAYS) return MIN_AUDIT_RETENTION_DAYS;
    if (rounded > MAX_AUDIT_RETENTION_DAYS) return MAX_AUDIT_RETENTION_DAYS;
    return rounded;
  } catch {
    return DEFAULT_AUDIT_RETENTION_DAYS;
  }
}

function auditRecordStringField(
  value: unknown,
  field: 'projectId' | 'chatId',
): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const raw: unknown = Reflect.get(value, field);
  return typeof raw === 'string' ? raw : undefined;
}

/**
 * Confined, bounded, cancellable streaming audit scan for Share Run.
 * Reads `<dataRoot>/agent-observability/audit/<YYYY-MM-DD>.jsonl` in 64 KiB
 * chunks via `openConfinedRegularFile` (`O_NOFOLLOW | O_NONBLOCK`), filtering
 * by `(projectId, worktreeSavedReferences, chatId)` while streaming so
 * unrelated sessions are never retained in memory.
 */
export async function loadFinishedChatEntriesFromDataRoot(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
  chatId: string,
  options: {
    readonly signal?: AbortSignal;
    readonly maxEntries?: number;
    readonly maxFileBytes?: number;
    readonly maxTotalScanBytes?: number;
    /**
     * Stop after the first day file (newest first) that leaves a finished
     * entry: enough for the eligibility probe, which only asks whether any
     * exists. A whole day file is still read, so a later line for the same
     * entry still wins.
     */
    readonly stopAtFirstFinished?: boolean;
  } = {},
): Promise<ShareAuditScanResult> {
  if (!isSafeId(projectId) || !isSafeId(worktreeId) || chatId.length === 0) {
    return { entries: [], truncated: false };
  }
  const maxEntries = options.maxEntries ?? MAX_SHARE_RUN_ENTRIES;
  const maxFileBytes = options.maxFileBytes ?? MAX_AUDIT_DAY_FILE_BYTES;
  const maxTotalScanBytes =
    options.maxTotalScanBytes ?? MAX_AUDIT_SCAN_TOTAL_BYTES;
  const auditDir = join(dataRoot, 'agent-observability', 'audit');
  let confinedAuditDir: string;
  try {
    confinedAuditDir = await assertConfinedNoSymlinkPath(dataRoot, auditDir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return { entries: [], truncated: false };
    }
    return {
      entries: [],
      truncated: true,
      reason: 'Audit directory could not be read safely.',
    };
  }
  let filenames: string[];
  try {
    filenames = await readdir(confinedAuditDir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return { entries: [], truncated: false };
    }
    return {
      entries: [],
      truncated: true,
      reason: 'Audit directory listing failed.',
    };
  }
  const retentionDays = await readAuditRetentionDaysFromDataRoot(dataRoot);
  const cutoffMs = getRetentionCutoffTime(retentionDays);
  const dayWindow = buildAuditDayWindow(undefined, undefined);
  // Scan newest day files first so newer updates to an entry win without
  // holding unrelated rows across days.
  const sortedFiles = filenames
    .filter((name) => isAuditFileInsideWindow(name, dayWindow))
    .sort((left, right) => right.localeCompare(left));

  const savedRefs = new Set(worktreeSavedReferences(projectId, worktreeId));
  // Preserve latest entry per ID across days; within one day file, later lines
  // overwrite earlier lines for the same ID.
  const latestById = new Map<string, AgentAuditEntry>();
  let totalScannedBytes = 0;

  for (const filename of sortedFiles) {
    options.signal?.throwIfAborted();
    const filePath = join(confinedAuditDir, filename);
    let handle: FileHandle;
    let fileSize: number;
    try {
      const opened = await openConfinedRegularFile(
        dataRoot,
        filePath,
        maxFileBytes,
      );
      handle = opened.handle;
      fileSize = opened.size;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        // Day file rotated/deleted concurrently during scan.
        continue;
      }
      const msg = error instanceof Error ? error.message : String(error);
      return {
        entries: [],
        truncated: true,
        reason: clampShareReason(
          msg.includes('Refusing oversized file')
            ? `Audit day file ${filename} exceeded the safe read bound.`
            : `Audit day file ${filename} could not be read safely.`,
        ),
      };
    }

    if (totalScannedBytes + fileSize > maxTotalScanBytes) {
      await handle.close().catch(() => undefined);
      return {
        entries: [],
        truncated: true,
        reason: 'Audit history exceeded the safe scan byte limit.',
      };
    }

    const dayEntriesById = new Map<string, AgentAuditEntry>();
    let remainder = '';
    let readBytes = 0;
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    const decoder = new StringDecoder('utf8');
    let malformedLineReason: string | null = null;

    const processLine = (rawLine: string, unterminated = false): boolean => {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) return true;
      const parsed = safeJsonParse(trimmed);
      const entry = parsed ? normalizeAuditEntry(parsed) : null;
      if (!entry) {
        // A final line without its newline is an append still in progress
        // by the audit writer, not a lost record.
        if (unterminated) return true;
        // A record that parses but does not normalize (for example a
        // provider or event type this build does not map) only blocks the
        // share when it names the shared chat, or when it cannot be
        // attributed at all.
        const rawProjectId = auditRecordStringField(parsed, 'projectId');
        const rawChatId = auditRecordStringField(parsed, 'chatId');
        if (
          rawProjectId !== undefined &&
          rawChatId !== undefined &&
          (rawProjectId !== projectId || rawChatId !== chatId)
        ) {
          return true;
        }
        malformedLineReason = clampShareReason(
          `Audit day file ${filename} contained an unreadable record.`,
        );
        return false;
      }
      if (
        entry.projectId !== projectId ||
        entry.chatId !== chatId ||
        entry.worktreeId === undefined ||
        !savedRefs.has(entry.worktreeId)
      ) {
        return true;
      }
      if (new Date(entry.startedAt).getTime() < cutoffMs) {
        return true;
      }
      dayEntriesById.set(entry.id, entry);
      return true;
    };

    try {
      for (;;) {
        options.signal?.throwIfAborted();
        const { bytesRead } = await handle.read(
          chunkBuf,
          0,
          chunkBuf.length,
          null,
        );
        if (bytesRead === 0) break;
        readBytes += bytesRead;
        totalScannedBytes += bytesRead;
        if (readBytes > maxFileBytes || totalScannedBytes > maxTotalScanBytes) {
          return {
            entries: [],
            truncated: true,
            reason: 'Audit history exceeded the safe scan byte limit.',
          };
        }
        const chunkText =
          remainder + decoder.write(chunkBuf.subarray(0, bytesRead));
        const lines = chunkText.split('\n');
        remainder = lines.pop() ?? '';
        for (const line of lines) {
          if (!processLine(line)) {
            return {
              entries: [],
              truncated: true,
              reason:
                malformedLineReason ??
                'Audit history contained an unreadable record.',
            };
          }
        }
      }
      remainder += decoder.end();
      if (remainder.length > 0 && !processLine(remainder, true)) {
        return {
          entries: [],
          truncated: true,
          reason:
            malformedLineReason ??
            'Audit history contained an unreadable record.',
        };
      }
    } finally {
      await handle.close().catch(() => undefined);
    }

    for (const [id, entry] of Array.from(dayEntriesById.entries())) {
      if (!latestById.has(id)) {
        latestById.set(id, entry);
      }
    }
    let finishedCount = 0;
    for (const entry of Array.from(latestById.values())) {
      if (entry.status !== 'running') finishedCount += 1;
    }
    if (options.stopAtFirstFinished === true && finishedCount > 0) break;
    if (finishedCount > maxEntries) {
      return {
        entries: [],
        truncated: true,
        reason: `Session exceeded the ${maxEntries}-turn share limit.`,
      };
    }
  }

  const finished = Array.from(latestById.values())
    .filter((entry) => entry.status !== 'running')
    .sort(compareEntries)
    .reverse();

  return { entries: finished, truncated: false };
}

export type TranscriptBodyLoadResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'ok'; readonly body: string }
  | { readonly kind: 'incomplete'; readonly reason: string };

export async function loadTranscriptBodyDetailedFromDataRoot(
  dataRoot: string,
  entry: AgentAuditEntry,
): Promise<TranscriptBodyLoadResult> {
  if (!entry.hasTranscript || isWorkflowAuditTranscriptLike(entry)) {
    return { kind: 'none' };
  }
  const day = entry.startedAt.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    return {
      kind: 'incomplete',
      reason: clampShareReason(
        `Turn ${entry.id} has an invalid audit timestamp for transcript lookup.`,
      ),
    };
  }
  const key = buildAgentAuditTranscriptStorageKey({
    id: entry.id,
    eventType: entry.eventType,
    startedAt: entry.startedAt,
  });
  const filePath = join(
    dataRoot,
    'agent-observability',
    'transcripts',
    day,
    `${key}.jsonl`,
  );
  let raw: string;
  try {
    raw = await readConfinedFileUtf8(
      dataRoot,
      filePath,
      MAX_TRANSCRIPT_FILE_BYTES,
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      kind: 'incomplete',
      reason: clampShareReason(
        msg.includes('Refusing oversized file')
          ? `Transcript for turn ${entry.id} exceeded the safe read bound.`
          : `Transcript for turn ${entry.id} could not be read.`,
      ),
    };
  }
  const projected = projectAuditTranscript(
    raw,
    8 * 1024 * 1024,
    entry.provider,
  );
  if (projected.type !== 'success') {
    return {
      kind: 'incomplete',
      reason: clampShareReason(
        `Transcript for turn ${entry.id} could not be projected (${projected.type}).`,
      ),
    };
  }
  if (projected.truncation.truncated) {
    return {
      kind: 'incomplete',
      reason: clampShareReason(
        `Transcript for turn ${entry.id} was truncated and cannot be shared whole.`,
      ),
    };
  }
  if (projected.lines.length === 0) {
    return {
      kind: 'incomplete',
      reason: clampShareReason(
        `Transcript for turn ${entry.id} contained no readable lines.`,
      ),
    };
  }
  // Resolve auxiliary/migrated sentinel project IDs to their real target so
  // Bot targets are always scrubbed and unresolved sentinels fail closed.
  let effectiveProjectId = entry.projectId;
  if (
    effectiveProjectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    effectiveProjectId === CODE_REVIEW_CHAT_PROJECT_ID ||
    effectiveProjectId === STANDALONE_CHAT_PROJECT_ID
  ) {
    const resolved =
      entry.worktreeId !== undefined
        ? await resolveRealTarget(dataRoot, {
            projectId: effectiveProjectId,
            worktreeId: entry.worktreeId,
          }).catch(() => null)
        : null;
    // An unresolved sentinel keeps its sentinel id, which classifies as
    // `unknown` and therefore stays on the fail-closed Bot memory scrub.
    effectiveProjectId = resolved?.projectId ?? effectiveProjectId;
  }
  return {
    kind: 'ok',
    body: filterBotTranscriptLines(
      { eventType: entry.eventType, projectId: effectiveProjectId },
      projected.lines,
      projected.injectedPrompts,
    ),
  };
}

export async function loadTranscriptBodyFromDataRoot(
  dataRoot: string,
  entry: AgentAuditEntry,
): Promise<string | undefined> {
  const result = await loadTranscriptBodyDetailedFromDataRoot(dataRoot, entry);
  return result.kind === 'ok' ? result.body : undefined;
}

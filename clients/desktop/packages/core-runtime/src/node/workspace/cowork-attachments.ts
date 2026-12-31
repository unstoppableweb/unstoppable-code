import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, type BigIntStats } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
  win32,
} from 'node:path';
import {
  type CoreWorkspaceAttachmentReceipt,
  type CoreWorkspaceItemRollbackPromotedResult,
} from '@canopy/protocol/canopy-core';
import { CoreWorkspaceRecordsWorkspaceIdSchema } from '@canopy/protocol/canopy-core/core';
import { normalizeCloudAttachmentFilenameStem } from '@canopy/protocol/cloud-attachments';
import {
  isBotProjectId,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  canopyCancelledError,
  CanopyOperationError,
} from '../../runtime/errors';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { IdentifierValidationError, validateId } from '../identifiers';
import type { W5FileRead } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import {
  assertExternalCoworkRoot,
  CoworkFolderMissingError,
  filesystemErrorCode,
} from './cowork-folder';
import { readCoworkMigrationWorkspaceId } from './cowork-migration-lookup';
import {
  workspaceItemRefMatches,
  type CoreWorkspaceItemRef,
} from './workspace-item-ids';
import {
  workspaceItemRevisionConflict,
  type CoreWorkspaceAttachmentEntry,
} from './workspace-items';

/*
 * CAN-4735 / CAN-9912 (Cowork S1): Core-daemon's Cowork attachment store
 * foundation and promoted-attachment rollback handler
 * (`<coworkRoot>/.{brand}/attachments/`).
 *
 * Resolves each workspace strictly through the read-only migration lookup,
 * confined W5 `workspaces/index.json` (`authority === 'ok'`, globally unique
 * IDs), and confined W5 `workspaces/<workspaceId>/workspace.json` (explicit
 * `type === 'cowork'`, qualified absolute root paths), re-verifies that W5
 * binding inside the acquired cross-process store lock, enforces canonical
 * realpath containment and link-free directory traversal, serializes store
 * mutations across both Electron main and core-daemon via a shared
 * cross-process canonical store lock with AbortSignal cancellation support,
 * moves matched files into private same-filesystem staging via handle-relative
 * no-follow `folderEntryCommit('rename')` and verifies the captured entry
 * before unlinking (restoring mismatches without overwriting replacements),
 * verifies external-root filesystem identity (`dev:ino`) across operations,
 * and propagates `CoworkFolderMissingError` over the daemon wire.
 */

export const COWORK_MANAGED_DIR_NAME_PATTERN = /^\.[a-z0-9][a-z0-9-]*$/;
export const COWORK_DRAFT_ATTACHMENT_SCOPE_PREFIX = 'draft-';
export const COWORK_ATTACHMENT_EXTENSION_TOO_LONG_MESSAGE =
  'Attachment extension is too long';
const PORTABLE_FILENAME_MAX_BYTES = 255;
const COWORK_DRAFT_SCOPE_MAX_LENGTH = 255;
const WINDOWS_DRAFT_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const MAX_RECEIPT_TIMESTAMP_LENGTH = 64;
const MAX_W5_METADATA_BYTES = 16 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const SHARED_CONTAINER_VIEWER_PROJECT_ID = 'shared-container-viewer';
const APP_MANAGED_SENTINELS = new Set([
  STANDALONE_CHAT_PROJECT_ID,
  'plan-explore-chat',
  'code-review-chat',
  'pipeline-editor',
]);
const NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;
const NONBLOCK_FLAG = fsConstants.O_NONBLOCK ?? 0;
const EXCLUSIVE_CREATE_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  NOFOLLOW_FLAG;
const WINDOWS_QUALIFIED_ROOT_PATTERN =
  /^(?:[A-Za-z]:[\\/]|[\\/]{2}(?![?.][\\/])[^\\/]+[\\/]+[^\\/])/;

const CROSS_PROCESS_LOCK_DIR = '.cowork-attachment-locks';
const CROSS_PROCESS_LOCK_TIMEOUT_MS = 30_000;
const CROSS_PROCESS_LOCK_RETRY_MS = 15;
const TRANSIENT_LOCK_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const NO_LINK_ERRORS = new Set(['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV']);

/** Per-store in-process async mutex queue keyed by canonical store path. */
const coworkStoreWriteLocks = new Map<string, Promise<void>>();
/** Locks of this process whose release failed transiently and can be reclaimed. */
const unreleasedStoreLocks = new Map<string, string>();

export class UnsafeCoworkAttachmentDirectoryError extends Error {
  public constructor(message = 'Unsafe attachment directory') {
    super(message);
    this.name = 'UnsafeCoworkAttachmentDirectoryError';
  }
}

export class InvalidCoworkAttachmentFilenameError extends Error {
  public constructor(message = COWORK_ATTACHMENT_EXTENSION_TOO_LONG_MESSAGE) {
    super(message);
    this.name = 'InvalidCoworkAttachmentFilenameError';
  }
}

export function isCoworkDraftScopePrefix(
  worktreeId: string | null | undefined,
): boolean {
  return (
    typeof worktreeId === 'string' &&
    worktreeId.startsWith(COWORK_DRAFT_ATTACHMENT_SCOPE_PREFIX)
  );
}

export function isValidCoworkDraftSegment(segment: unknown): segment is string {
  return (
    typeof segment === 'string' &&
    /^[a-z0-9]/.test(segment) &&
    !/[^a-z0-9-]/.test(segment) &&
    !WINDOWS_DRAFT_DEVICE_NAME.test(segment) &&
    segment.length + COWORK_DRAFT_ATTACHMENT_SCOPE_PREFIX.length <=
      COWORK_DRAFT_SCOPE_MAX_LENGTH
  );
}

export function parseCoworkDraftAttachmentScope(
  worktreeId: unknown,
): string | null {
  if (
    typeof worktreeId !== 'string' ||
    !worktreeId.startsWith(COWORK_DRAFT_ATTACHMENT_SCOPE_PREFIX)
  ) {
    return null;
  }
  const chatId = worktreeId.slice(COWORK_DRAFT_ATTACHMENT_SCOPE_PREFIX.length);
  return isValidCoworkDraftSegment(chatId) ? chatId : null;
}

export interface CheckedCoworkAttachmentDirectory {
  readonly anchor: string;
  readonly path: string;
  readonly components: readonly string[];
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface CoworkAttachmentCommitEntry {
  readonly components: readonly string[];
  readonly folder: string;
  readonly entry: string;
}

/**
 * The daemon's handle-relative commit helper (`loadFolderEntryCommit`):
 * `rename` (never replacing an `absent` target) and `unlink` of a checked
 * entry, plus `mkdir` (entry `absent`, private to the current user) and
 * `rmdir` (entry the empty directory's identity) relative to a checked
 * parent folder.
 */
export type CoworkAttachmentCommit = (
  operation: 'rename' | 'unlink' | 'mkdir' | 'rmdir',
  anchor: string,
  from: CoworkAttachmentCommitEntry,
  to?: CoworkAttachmentCommitEntry,
) => Promise<void>;

/**
 * Pure lexical containment check: returns true only when `child` resolves
 * strictly inside `parent` without prefix tricks (`/dir` vs `/dir-evil`) or
 * `..` traversal, while preserving valid filenames starting with `..` such as
 * `..notes.txt`.
 */
export function isLexicalPathInside(parent: string, child: string): boolean {
  if (parent.includes('\0') || child.includes('\0')) return false;
  const rel = relative(resolve(parent), resolve(child));
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

/**
 * Canonical (`realpath`) containment check: rejects raw `..` segments before
 * normalization (so `symlink/../outside` cannot be collapsed away before link
 * inspection), then resolves `parent` and `child` (or the nearest existing
 * ancestor of `child` when `child` does not exist yet) through `realpath`,
 * rejecting symlinks that escape `parent`, dangling symlinks, prefix tricks,
 * equal paths, and NUL bytes, while permitting valid leaf names such as
 * `..notes.txt`.
 */
export async function isPathInside(
  parent: string,
  child: string,
): Promise<boolean> {
  if (parent.includes('\0') || child.includes('\0')) return false;
  if (child.split(/[\\/]+/).includes('..')) return false;
  let canonicalParent: string;
  try {
    canonicalParent = await realpath(resolve(parent));
  } catch {
    return false;
  }

  let probe = resolve(child);
  const trailingSegments: string[] = [];
  for (;;) {
    let info: BigIntStats | null;
    try {
      info = await lstat(probe, { bigint: true });
    } catch (error) {
      if (filesystemErrorCode(error) !== 'ENOENT') return false;
      info = null;
    }
    if (info !== null) {
      let canonicalProbe: string;
      try {
        canonicalProbe = await realpath(probe);
      } catch {
        // Dangling symlink or unreadable target: never treated as inside.
        return false;
      }
      const reconstructed =
        trailingSegments.length === 0
          ? canonicalProbe
          : join(canonicalProbe, ...trailingSegments.reverse());
      return isLexicalPathInside(canonicalParent, reconstructed);
    }
    const nextParent = dirname(probe);
    if (nextParent === probe) return false;
    trailingSegments.push(basename(probe));
    probe = nextParent;
  }
}

export function isSafeAttachmentLeaf(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    Buffer.byteLength(name, 'utf8') <= PORTABLE_FILENAME_MAX_BYTES &&
    Buffer.from(name).toString('utf8') === name &&
    !/[<>:"/\\|?*]/.test(name) &&
    !Array.from(name).some((character) => character.charCodeAt(0) < 32) &&
    !/[. ]$/.test(name) &&
    !/^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(
      name,
    )
  );
}

export function coworkSettingsUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "This project's settings couldn't be read. Reload the project and try again.",
    retry: { kind: 'same_request' },
  });
}

export function coworkFolderMissingError(
  error: CoworkFolderMissingError,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.workspace.item.coworkFolderMissing',
      message: error.message,
      details: {
        code: error.code,
        workspaceId: error.workspaceId,
        folderName: error.folderName,
        message: error.message,
      },
      retry: { kind: 'never' },
    },
    error,
  );
}

function unsupportedCoworkScope(
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.workspace.item.unsupportedScope',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

function invalidArgument(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

function chatProjectNotFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: 'Chat project not found',
    retry: { kind: 'never' },
  });
}

export function validateRollbackReceipts(
  receipts: readonly CoreWorkspaceAttachmentReceipt[],
): void {
  const seen = new Set<string>();
  for (const receipt of receipts) {
    if (
      !isSafeAttachmentLeaf(receipt.filename) ||
      !Number.isSafeInteger(receipt.sizeBytes) ||
      receipt.sizeBytes < 0 ||
      typeof receipt.createdAt !== 'string' ||
      receipt.createdAt.length > MAX_RECEIPT_TIMESTAMP_LENGTH
    ) {
      throw invalidArgument('Invalid attachment receipt');
    }
    const filenameKey = receipt.filename.normalize('NFD').toLowerCase();
    if (seen.has(filenameKey)) {
      throw invalidArgument('Duplicate attachment receipt');
    }
    const time = Date.parse(receipt.createdAt);
    if (
      !Number.isFinite(time) ||
      new Date(time).toISOString() !== receipt.createdAt
    ) {
      throw invalidArgument('Invalid attachment receipt timestamp');
    }
    seen.add(filenameKey);
  }
}

export type CoworkWorkspaceRootResolution =
  | {
      readonly kind: 'cowork';
      readonly workspaceId: string;
      readonly externalRoot: string | null;
    }
  | {
      readonly kind: 'not_cowork';
      readonly workspaceId: string;
    };

/**
 * Validates and normalizes a persisted manifest root path (`externalPath` or
 * legacy `folderPath`). On Windows, rejects drive-relative rooted paths such
 * as `\team\work` or `/team/work` so resolution never depends on the daemon's
 * current working drive; requires a fully qualified drive or UNC share path.
 */
export function parseValidatedManifestRootPath(
  value: unknown,
  platform: PlatformOperatingSystem,
): string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw coworkSettingsUnavailable();
  }
  const qualified =
    platform === 'win32'
      ? WINDOWS_QUALIFIED_ROOT_PATTERN.test(value)
      : posix.isAbsolute(value);
  if (!qualified) {
    throw coworkSettingsUnavailable();
  }
  return platform === 'win32' ? win32.resolve(value) : posix.resolve(value);
}

async function readBoundedHandleUtf8(
  handle: FileHandle,
  maxBytes: number,
): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) return null;
    chunks.push(chunk.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Confined, link-free, non-blocking, byte-capped reader for W5 metadata JSON
 * files under `workspacesRoot`. Refuses symlinks, non-regular files, and files
 * exceeding `MAX_W5_METADATA_BYTES` as `{ state: 'unreadable' }`.
 */
function createConfinedW5MetadataReader(
  workspacesRoot: string,
): (filePath: string) => Promise<W5FileRead> {
  return async (filePath: string): Promise<W5FileRead> => {
    const resolvedRoot = resolve(workspacesRoot);
    const resolvedTarget = resolve(filePath);
    const suffix = relative(resolvedRoot, resolvedTarget);
    if (
      suffix === '' ||
      suffix === '..' ||
      suffix.startsWith(`..${sep}`) ||
      isAbsolute(suffix)
    ) {
      return { state: 'unreadable' };
    }
    let rootReal: string;
    try {
      const rootInfo = await lstat(resolvedRoot, { bigint: true });
      if (!rootInfo.isDirectory()) return { state: 'unreadable' };
      rootReal = await realpath(resolvedRoot);
    } catch (error) {
      return filesystemErrorCode(error) === 'ENOENT'
        ? { state: 'absent' }
        : { state: 'unreadable' };
    }
    const parts = suffix.split(sep).filter(Boolean);
    let current = rootReal;
    for (let index = 0; index < parts.length - 1; index += 1) {
      current = join(current, parts[index]);
      try {
        const dirInfo = await lstat(current, { bigint: true });
        if (!dirInfo.isDirectory()) return { state: 'unreadable' };
        if (relative(current, await realpath(current)) !== '') {
          return { state: 'unreadable' };
        }
      } catch (error) {
        return filesystemErrorCode(error) === 'ENOENT'
          ? { state: 'absent' }
          : { state: 'unreadable' };
      }
    }
    const targetPath = join(current, parts[parts.length - 1]);
    let seen: BigIntStats;
    try {
      seen = await lstat(targetPath, { bigint: true });
    } catch (error) {
      return filesystemErrorCode(error) === 'ENOENT'
        ? { state: 'absent' }
        : { state: 'unreadable' };
    }
    if (!seen.isFile() || seen.size > BigInt(MAX_W5_METADATA_BYTES)) {
      return { state: 'unreadable' };
    }
    let handle: FileHandle;
    try {
      handle = await open(
        targetPath,
        fsConstants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG,
      );
    } catch (error) {
      return filesystemErrorCode(error) === 'ENOENT'
        ? { state: 'absent' }
        : { state: 'unreadable' };
    }
    try {
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isFile() ||
        opened.dev !== seen.dev ||
        opened.ino !== seen.ino ||
        opened.size > BigInt(MAX_W5_METADATA_BYTES)
      ) {
        return { state: 'unreadable' };
      }
      const raw = await readBoundedHandleUtf8(handle, MAX_W5_METADATA_BYTES);
      if (raw === null) return { state: 'unreadable' };
      return { state: 'present', raw };
    } catch {
      return { state: 'unreadable' };
    } finally {
      await handle.close();
    }
  };
}

/**
 * Resolves a project ID through the read-only migration lookup, confined W5
 * `workspaces/index.json`, and confined W5 `workspaces/<id>/workspace.json` to
 * establish whether it is a Cowork workspace and its authoritative root
 * decision (`externalPath` or managed `null`).
 *
 * Fails closed as `unavailable` when the workspace index is absent, partial,
 * unreadable, or has any duplicate workspace ID; when an indexed Cowork
 * workspace's manifest is absent or unreadable; when manifest `type` is not
 * explicitly `'cowork'` or identity disagrees; or when `externalPath` /
 * `folderPath` is present but malformed, unqualified, or conflicting — never
 * silently falling back to managed `home/`.
 */
export async function resolveCoworkWorkspaceRoot(
  dataRoot: string,
  projectId: string,
  platform: PlatformOperatingSystem,
): Promise<CoworkWorkspaceRootResolution> {
  const workspaceId = await readCoworkMigrationWorkspaceId(dataRoot, projectId);
  if (
    workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID ||
    isBotProjectId(workspaceId) ||
    APP_MANAGED_SENTINELS.has(workspaceId)
  ) {
    return { kind: 'not_cowork', workspaceId };
  }
  const workspacesRoot = join(dataRoot, 'workspaces');
  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: createConfinedW5MetadataReader(workspacesRoot) },
  });
  const index = await readers.index(() => undefined).readStored();
  if (index.authority !== 'ok') throw coworkSettingsUnavailable();
  const seenIds = new Set<string>();
  for (const row of index.entries) {
    if (seenIds.has(row.id)) {
      throw coworkSettingsUnavailable();
    }
    seenIds.add(row.id);
  }
  const entry = index.entries.find(({ id }) => id === workspaceId);
  if (!entry) {
    return { kind: 'not_cowork', workspaceId };
  }
  if (entry.type !== 'cowork') {
    return { kind: 'not_cowork', workspaceId };
  }
  if (!CoreWorkspaceRecordsWorkspaceIdSchema.safeParse(workspaceId).success) {
    throw coworkSettingsUnavailable();
  }
  const manifest = await readers.manifest().read(workspaceId);
  if (manifest.authority !== 'ok') throw coworkSettingsUnavailable();
  const doc = manifest.document;
  if (doc.type !== 'cowork') {
    throw coworkSettingsUnavailable();
  }
  if (doc.id !== undefined && doc.id !== workspaceId) {
    throw coworkSettingsUnavailable();
  }
  if (doc.workspaceId !== undefined && doc.workspaceId !== workspaceId) {
    throw coworkSettingsUnavailable();
  }
  const hasExternalPath =
    Object.prototype.hasOwnProperty.call(doc, 'externalPath') &&
    doc.externalPath !== undefined;
  const hasFolderPath =
    Object.prototype.hasOwnProperty.call(doc, 'folderPath') &&
    doc.folderPath !== undefined;
  const validatedExternal = hasExternalPath
    ? parseValidatedManifestRootPath(doc.externalPath, platform)
    : undefined;
  const validatedFolder = hasFolderPath
    ? parseValidatedManifestRootPath(doc.folderPath, platform)
    : undefined;
  if (
    validatedExternal !== undefined &&
    validatedFolder !== undefined &&
    validatedExternal !== validatedFolder
  ) {
    throw coworkSettingsUnavailable();
  }
  const externalRoot = validatedExternal ?? validatedFolder ?? null;
  return { kind: 'cowork', workspaceId, externalRoot };
}

export async function statAttachmentPath(
  path: string,
): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (filesystemErrorCode(error) !== 'ENOENT') throw error;
    return null;
  }
}

export async function checkedAttachmentDirectory(
  base: string,
  directory: string,
  create = false,
): Promise<CheckedCoworkAttachmentDirectory | null> {
  const suffix = relative(resolve(base), resolve(directory));
  if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${sep}`)) {
    throw new UnsafeCoworkAttachmentDirectoryError(
      'Invalid attachment directory',
    );
  }
  const baseInfo = await statAttachmentPath(base);
  if (!baseInfo) return null;
  if (!baseInfo.isDirectory()) {
    throw new UnsafeCoworkAttachmentDirectoryError();
  }
  const anchor = await realpath(base);
  let current = anchor;
  let currentStat = await lstat(anchor, { bigint: true });
  if (!currentStat.isDirectory()) {
    throw new UnsafeCoworkAttachmentDirectoryError();
  }
  const components = suffix.split(sep).filter(Boolean);
  for (const part of components) {
    current = join(current, part);
    let info = await statAttachmentPath(current);
    if (!info && create) {
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (error) {
        if (filesystemErrorCode(error) !== 'EEXIST') throw error;
      }
      info = await statAttachmentPath(current);
    }
    if (!info) return null;
    if (
      !info.isDirectory() ||
      relative(current, await realpath(current)) !== ''
    ) {
      throw new UnsafeCoworkAttachmentDirectoryError();
    }
    currentStat = info;
  }
  return {
    anchor,
    path: current,
    components,
    dev: currentStat.dev,
    ino: currentStat.ino,
  };
}

export interface DaemonCoworkStoreTarget {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly externalRoot: string | null;
  readonly base: string;
  readonly directory: string;
}

export function coworkAttachmentsDirectoryPaths(
  dataRoot: string,
  coworkManagedDirName: string,
  workspaceId: string,
  externalRoot: string | null,
): DaemonCoworkStoreTarget {
  if (!COWORK_MANAGED_DIR_NAME_PATTERN.test(coworkManagedDirName)) {
    throw coworkSettingsUnavailable();
  }
  const home =
    externalRoot ?? join(dataRoot, 'workspaces', workspaceId, 'home');
  const directory = join(home, coworkManagedDirName, 'attachments');
  const base = externalRoot === null ? dataRoot : home;
  return { dataRoot, workspaceId, externalRoot, base, directory };
}

async function resolveCoworkStoreLockKey(
  target: Pick<DaemonCoworkStoreTarget, 'base' | 'directory'> & {
    readonly platform: PlatformOperatingSystem | null;
  },
): Promise<string> {
  const resolvedBase = resolve(target.base);
  const resolvedDir = resolve(target.directory);
  const canonicalBase = await realpath(resolvedBase).catch(() => resolvedBase);
  const suffix = relative(resolvedBase, resolvedDir);
  const key =
    suffix === '' ||
    suffix === '..' ||
    suffix.startsWith(`..${sep}`) ||
    isAbsolute(suffix)
      ? resolvedDir
      : resolve(canonicalBase, suffix);
  return target.platform === 'win32' ? key.toLowerCase() : key;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw canopyCancelledError();
  }
}

async function waitForPromiseOrAbort(
  promise: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  if (!signal) {
    await promise;
    return;
  }
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        onAbort = (): void => {
          reject(canopyCancelledError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

async function withInProcessCoworkStoreLock<Result>(
  lockKey: string,
  task: () => Promise<Result>,
  signal?: AbortSignal,
): Promise<Result> {
  throwIfAborted(signal);
  const previous = coworkStoreWriteLocks.get(lockKey) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });
  const tail = previous.then(
    () => current,
    () => current,
  );
  coworkStoreWriteLocks.set(lockKey, tail);
  const cleanupSlot = (): void => {
    release();
    if (coworkStoreWriteLocks.get(lockKey) === tail) {
      coworkStoreWriteLocks.delete(lockKey);
    }
  };
  try {
    await waitForPromiseOrAbort(
      previous.catch(() => undefined),
      signal,
    );
  } catch (error) {
    cleanupSlot();
    throw error;
  }
  if (signal?.aborted) {
    cleanupSlot();
    throw canopyCancelledError();
  }
  try {
    return await task();
  } finally {
    cleanupSlot();
  }
}

interface LockOwner {
  readonly pid: number;
  readonly createdAt: number;
}

function parseLockOwner(raw: string): LockOwner | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const pid: unknown = Reflect.get(value, 'pid');
    const createdAt: unknown = Reflect.get(value, 'createdAt');
    return typeof pid === 'number' &&
      Number.isInteger(pid) &&
      pid > 0 &&
      pid <= 0x7fff_ffff &&
      typeof createdAt === 'number'
      ? { pid, createdAt }
      : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return filesystemErrorCode(error) !== 'ESRCH';
  }
}

function stringErrorCode(error: unknown): string | undefined {
  const code = filesystemErrorCode(error);
  return typeof code === 'string' ? code : undefined;
}

async function readLockOrNull(
  lockPath: string,
): Promise<string | null | undefined> {
  try {
    return await readFile(lockPath, 'utf8');
  } catch (error) {
    const code = stringErrorCode(error);
    if (code === 'ENOENT') return null;
    if (code && TRANSIENT_LOCK_ERRORS.has(code)) return undefined;
    throw error;
  }
}

function sleepLock(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(canopyCancelledError());
  return new Promise((resolveSleep, rejectSleep) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectSleep(canopyCancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

type CrossProcessRelease = () => Promise<void>;

function createCrossProcessReleaser(
  lockPath: string,
  payload: string,
): CrossProcessRelease {
  return async () => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const observed = await readLockOrNull(lockPath);
        if (observed !== undefined) {
          if (observed === payload) await unlink(lockPath);
          return;
        }
      } catch (error) {
        const code = stringErrorCode(error);
        if (code === 'ENOENT') return;
        if (!code || !TRANSIENT_LOCK_ERRORS.has(code)) throw error;
      }
      if (attempt >= 10) {
        unreleasedStoreLocks.set(lockPath, payload);
        return;
      }
      await sleepLock(CROSS_PROCESS_LOCK_RETRY_MS * (attempt + 1));
    }
  };
}

async function acquireCrossProcessLockFile(
  lockPath: string,
  deadline: number,
  depth = 0,
  signal?: AbortSignal,
): Promise<CrossProcessRelease> {
  throwIfAborted(signal);
  const token = randomUUID();
  const temp = `${lockPath}-${token}.tmp`;
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    createdAt: Date.now(),
  });
  await writeFile(temp, payload, { flag: 'wx', mode: 0o600 });
  try {
    for (;;) {
      throwIfAborted(signal);
      try {
        await link(temp, lockPath);
        return createCrossProcessReleaser(lockPath, payload);
      } catch (error) {
        const code = stringErrorCode(error) ?? '';
        if (NO_LINK_ERRORS.has(code)) {
          try {
            await writeFile(lockPath, payload, { flag: 'wx', mode: 0o600 });
            return createCrossProcessReleaser(lockPath, payload);
          } catch (created) {
            const again = stringErrorCode(created) ?? '';
            if (again !== 'EEXIST' && !TRANSIENT_LOCK_ERRORS.has(again)) {
              throw created;
            }
          }
        } else if (code !== 'EEXIST' && !TRANSIENT_LOCK_ERRORS.has(code)) {
          throw error;
        }
      }
      if (performance.now() >= deadline) {
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'Timed out waiting for the Cowork attachment store lock.',
          retry: { kind: 'same_request' },
        });
      }
      const observed = await readLockOrNull(lockPath);
      if (observed === null) continue;
      if (
        observed !== undefined &&
        unreleasedStoreLocks.get(lockPath) === observed
      ) {
        unreleasedStoreLocks.delete(lockPath);
        await unlink(lockPath).catch(() =>
          unreleasedStoreLocks.set(lockPath, observed),
        );
        await sleepLock(CROSS_PROCESS_LOCK_RETRY_MS, signal);
        continue;
      }
      const owner = observed === undefined ? null : parseLockOwner(observed);
      if (depth < 2 && owner && !isProcessAlive(owner.pid)) {
        const releaseReclaim = await acquireCrossProcessLockFile(
          `${lockPath}.reclaim`,
          deadline,
          depth + 1,
          signal,
        );
        try {
          if ((await readLockOrNull(lockPath)) === observed) {
            await unlink(lockPath).catch(() => undefined);
          }
        } finally {
          await releaseReclaim();
        }
        continue;
      }
      await sleepLock(
        CROSS_PROCESS_LOCK_RETRY_MS +
          Math.floor(Math.random() * CROSS_PROCESS_LOCK_RETRY_MS),
        signal,
      );
    }
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

/**
 * Shared cross-process Cowork attachment store lock keyed by canonical store
 * path. Lockfiles live strictly under `<dataRoot>/.cowork-attachment-locks/`
 * so user external folders are never modified, while Electron main's retained
 * S1 attachment writers and core-daemon's rollback handler serialize against
 * the exact same lockfile.
 */
export async function withCoworkAttachmentStoreLock<Result>(
  options: {
    readonly dataRoot: string;
    readonly base: string;
    readonly directory: string;
    readonly platform: PlatformOperatingSystem | null;
    readonly signal?: AbortSignal;
  },
  task: () => Promise<Result>,
): Promise<Result> {
  const lockKey = await resolveCoworkStoreLockKey(options);
  return withInProcessCoworkStoreLock(
    lockKey,
    async () => {
      throwIfAborted(options.signal);
      const resolvedDataRoot = resolve(options.dataRoot);
      const canonicalDataRoot = await realpath(resolvedDataRoot).catch(
        () => resolvedDataRoot,
      );
      const lockDir = join(canonicalDataRoot, CROSS_PROCESS_LOCK_DIR);
      await mkdir(lockDir, { recursive: true, mode: 0o700 });
      const lockHash = createHash('sha256').update(lockKey).digest('hex');
      const lockPath = join(lockDir, `${lockHash}.lock`);
      const release = await acquireCrossProcessLockFile(
        lockPath,
        performance.now() + CROSS_PROCESS_LOCK_TIMEOUT_MS,
        0,
        options.signal,
      );
      try {
        throwIfAborted(options.signal);
        return await task();
      } finally {
        await release();
      }
    },
    options.signal,
  );
}

interface ExternalRootIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly canonicalPath: string;
}

async function observeExternalRootIdentity(
  workspaceId: string,
  externalRoot: string,
): Promise<ExternalRootIdentity> {
  try {
    await assertExternalCoworkRoot(workspaceId, externalRoot);
  } catch (error) {
    if (error instanceof CoworkFolderMissingError) {
      throw coworkFolderMissingError(error);
    }
    throw error;
  }
  let info: BigIntStats;
  let canonicalPath: string;
  try {
    info = await lstat(externalRoot, { bigint: true });
    if (!info.isDirectory()) {
      throw coworkFolderMissingError(
        new CoworkFolderMissingError(workspaceId, externalRoot),
      );
    }
    canonicalPath = await realpath(externalRoot);
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    const code = filesystemErrorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw coworkFolderMissingError(
        new CoworkFolderMissingError(workspaceId, externalRoot),
      );
    }
    throw error;
  }
  return { dev: info.dev, ino: info.ino, canonicalPath };
}

/**
 * Serializes every Cowork attachment store mutation across processes through a
 * per-store lock keyed by canonical store path, while asserting external-root
 * presence and filesystem identity (`dev:ino`) before and after
 * `ENOENT`/`ENOTDIR` failures inside the lock so concurrent mutations (import,
 * delete, promote, rollback, reconcile) never interleave.
 */
export async function withDaemonCoworkWrite<Result>(
  target: DaemonCoworkStoreTarget & {
    readonly platform: PlatformOperatingSystem;
  },
  write: (assertRootIdentity: () => Promise<void>) => Promise<Result>,
  signal?: AbortSignal,
): Promise<Result> {
  return withCoworkAttachmentStoreLock({ ...target, signal }, async () => {
    throwIfAborted(signal);
    const initialRootIdentity =
      target.externalRoot === null
        ? null
        : await observeExternalRootIdentity(
            target.workspaceId,
            target.externalRoot,
          );
    const assertRootIdentity = async (): Promise<void> => {
      if (target.externalRoot === null || initialRootIdentity === null) return;
      const current = await observeExternalRootIdentity(
        target.workspaceId,
        target.externalRoot,
      );
      if (
        current.dev !== initialRootIdentity.dev ||
        current.ino !== initialRootIdentity.ino ||
        current.canonicalPath !== initialRootIdentity.canonicalPath
      ) {
        throw coworkFolderMissingError(
          new CoworkFolderMissingError(target.workspaceId, target.externalRoot),
        );
      }
    };
    try {
      return await write(assertRootIdentity);
    } catch (error) {
      if (
        target.externalRoot !== null &&
        ['ENOENT', 'ENOTDIR'].includes(String(filesystemErrorCode(error)))
      ) {
        await assertRootIdentity();
      }
      throw error;
    }
  });
}

async function assertAdmittedDirectoryUnchanged(
  dir: CheckedCoworkAttachmentDirectory,
): Promise<void> {
  let info: BigIntStats;
  try {
    info = await lstat(dir.path, { bigint: true });
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') {
      throw new UnsafeCoworkAttachmentDirectoryError(
        'Attachment directory changed during rollback',
      );
    }
    throw error;
  }
  if (
    !info.isDirectory() ||
    info.dev !== dir.dev ||
    info.ino !== dir.ino ||
    relative(dir.path, await realpath(dir.path)) !== ''
  ) {
    throw new UnsafeCoworkAttachmentDirectoryError(
      'Attachment directory changed during rollback',
    );
  }
}

/**
 * Converts `BigIntStats.birthtimeNs` to the exact ISO string produced by
 * Node's non-bigint `Stats.birthtime`: floating-point `sec * 1000 + nsec / 1e6`
 * rounded via `Math.round`. This matches Electron's `stat()` receipt producer
 * even at IEEE-754 half-millisecond boundaries (for example `499,999 ns`).
 */
export function receiptBirthtimeIsoFromNs(birthtimeNs: bigint): string {
  const sec = Number(birthtimeNs / 1_000_000_000n);
  const nsec = Number(birthtimeNs % 1_000_000_000n);
  return new Date(Math.round(sec * 1000 + nsec / 1e6)).toISOString();
}

async function verifyReadableRegularReceipt(
  dir: CheckedCoworkAttachmentDirectory,
  target: string,
  expected: BigIntStats,
  sizeBytes: number,
  createdAt: string,
): Promise<boolean> {
  await assertAdmittedDirectoryUnchanged(dir);
  let handle: FileHandle;
  try {
    handle = await open(
      target,
      fsConstants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG,
    );
  } catch {
    await assertAdmittedDirectoryUnchanged(dir);
    return false;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    await assertAdmittedDirectoryUnchanged(dir);
    const currentEntry = await statAttachmentPath(target);
    if (
      currentEntry === null ||
      !currentEntry.isFile() ||
      currentEntry.dev !== opened.dev ||
      currentEntry.ino !== opened.ino
    ) {
      return false;
    }
    return Boolean(
      opened.isFile() &&
      opened.dev === expected.dev &&
      opened.ino === expected.ino &&
      opened.size === BigInt(sizeBytes) &&
      opened.birthtimeMs > 0n &&
      receiptBirthtimeIsoFromNs(opened.birthtimeNs) === createdAt,
    );
  } finally {
    await handle.close();
  }
}

export async function rollbackPromotedCoworkAttachmentsInDaemon(options: {
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
  readonly coworkManagedDirName: string;
  readonly workspaceId: string;
  readonly receipts: readonly CoreWorkspaceAttachmentReceipt[];
  readonly reconcileOnly?: true;
  readonly commitVerified?: CoworkAttachmentCommit;
  readonly signal?: AbortSignal;
}): Promise<CoreWorkspaceItemRollbackPromotedResult> {
  const {
    dataRoot,
    platform,
    coworkManagedDirName,
    receipts,
    reconcileOnly,
    commitVerified,
    signal,
  } = options;
  throwIfAborted(signal);
  try {
    validateId(options.workspaceId, 'projectId');
  } catch (error) {
    if (error instanceof IdentifierValidationError) {
      throw new CanopyOperationError(
        {
          kind: 'invalid_argument',
          code: 'core.workspace.item.invalidScope',
          message: error.message,
          retry: { kind: 'never' },
        },
        error,
      );
    }
    throw error;
  }
  if (options.workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID) {
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.workspace.item.readOnlyScope',
      message: 'This workspace is read-only.',
      retry: { kind: 'never' },
    });
  }
  if (
    options.workspaceId === STANDALONE_CHAT_PROJECT_ID ||
    isBotProjectId(options.workspaceId) ||
    APP_MANAGED_SENTINELS.has(options.workspaceId)
  ) {
    throw invalidArgument('Project does not support draft attachments');
  }
  validateRollbackReceipts(receipts);

  const resolved = await resolveCoworkWorkspaceRoot(
    dataRoot,
    options.workspaceId,
    platform,
  );
  if (resolved.kind !== 'cowork') {
    throw chatProjectNotFound();
  }
  const { workspaceId, externalRoot } = resolved;
  const storeTarget = coworkAttachmentsDirectoryPaths(
    dataRoot,
    coworkManagedDirName,
    workspaceId,
    externalRoot,
  );

  return withDaemonCoworkWrite(
    { ...storeTarget, platform },
    async (assertRootIdentity) => {
      throwIfAborted(signal);
      // Re-resolve the authoritative W5 workspace binding inside the lock so a
      // queued rollback never deletes attachments from a detached or rebound
      // external Cowork project.
      const currentBinding = await resolveCoworkWorkspaceRoot(
        dataRoot,
        options.workspaceId,
        platform,
      );
      if (currentBinding.kind !== 'cowork') {
        throw chatProjectNotFound();
      }
      if (
        currentBinding.workspaceId !== workspaceId ||
        currentBinding.externalRoot !== externalRoot
      ) {
        throw coworkSettingsUnavailable();
      }
      await assertRootIdentity();

      let dir: CheckedCoworkAttachmentDirectory | null;
      try {
        dir = await checkedAttachmentDirectory(
          storeTarget.base,
          storeTarget.directory,
          false,
        );
      } catch (error) {
        if (error instanceof UnsafeCoworkAttachmentDirectoryError) {
          await assertRootIdentity();
          throw unsupportedCoworkScope(error.message, error);
        }
        throw error;
      }

      const removed: string[] = [];
      const kept: string[] = [];
      const verified: string[] = [];

      const stageState: {
        dir: CheckedCoworkAttachmentDirectory | null;
        parentIdentity: string | null;
        keep: boolean;
      } = { dir: null, parentIdentity: null, keep: false };

      // The private staging directory is created and removed only through
      // the commit helper, relative to the checked brand directory handle
      // (no absolute-path mkdir/rmdir), private to the current user (0700, or
      // a protected owner-only DACL on Windows).
      const ensurePrivateStageDir = async (
        admittedDir: CheckedCoworkAttachmentDirectory,
        commit: CoworkAttachmentCommit,
      ): Promise<CheckedCoworkAttachmentDirectory> => {
        if (stageState.dir !== null) {
          await assertAdmittedDirectoryUnchanged(stageState.dir);
          return stageState.dir;
        }
        const unsafeStage = (): UnsafeCoworkAttachmentDirectoryError =>
          new UnsafeCoworkAttachmentDirectoryError(
            'Unable to establish private rollback staging directory',
          );
        const parent = await checkedAttachmentDirectory(
          storeTarget.base,
          dirname(storeTarget.directory),
          false,
        );
        if (parent === null || parent.anchor !== admittedDir.anchor) {
          throw unsafeStage();
        }
        const stageName = `.rollback-${randomUUID()}`;
        const parentIdentity = `${parent.dev}:${parent.ino}`;
        try {
          await commit('mkdir', admittedDir.anchor, {
            components: [...parent.components, stageName],
            folder: parentIdentity,
            entry: 'absent',
          });
        } catch {
          throw unsafeStage();
        }
        const checked = await checkedAttachmentDirectory(
          storeTarget.base,
          join(dirname(storeTarget.directory), stageName),
          false,
        );
        if (checked === null || checked.anchor !== admittedDir.anchor) {
          throw unsafeStage();
        }
        stageState.dir = checked;
        stageState.parentIdentity = parentIdentity;
        return checked;
      };

      try {
        for (const { filename, sizeBytes, createdAt } of receipts) {
          try {
            throwIfAborted(signal);
            await assertRootIdentity();
            if (dir !== null) {
              await assertAdmittedDirectoryUnchanged(dir);
            }
            const target = dir === null ? null : join(dir.path, filename);
            if (
              target !== null &&
              dir !== null &&
              !isLexicalPathInside(dir.path, target)
            ) {
              kept.push(filename);
              continue;
            }
            const info =
              target === null ? null : await statAttachmentPath(target);
            if (info === null) {
              await assertRootIdentity();
              if (dir !== null) {
                await assertAdmittedDirectoryUnchanged(dir);
              }
            }
            if (
              info !== null &&
              target !== null &&
              dir !== null &&
              !(await isPathInside(dir.path, target))
            ) {
              await assertRootIdentity();
              await assertAdmittedDirectoryUnchanged(dir);
              kept.push(filename);
              continue;
            }
            const matches = Boolean(
              info?.isFile() &&
              info.size === BigInt(sizeBytes) &&
              info.birthtimeMs > 0n &&
              receiptBirthtimeIsoFromNs(info.birthtimeNs) === createdAt,
            );
            if (reconcileOnly) {
              if (matches && info !== null && target !== null && dir !== null) {
                const readable = await verifyReadableRegularReceipt(
                  dir,
                  target,
                  info,
                  sizeBytes,
                  createdAt,
                );
                if (readable) {
                  verified.push(filename);
                } else {
                  await assertRootIdentity();
                }
              }
              kept.push(filename);
              continue;
            }
            if (info && !matches) {
              kept.push(filename);
              continue;
            }
            if (info && target !== null && dir !== null) {
              if (!commitVerified) {
                throw unsupportedCoworkScope(
                  'Attachment rollback cannot remove files safely without the native commit helper.',
                );
              }
              throwIfAborted(signal);
              await assertRootIdentity();
              await assertAdmittedDirectoryUnchanged(dir);
              const privateStage = await ensurePrivateStageDir(
                dir,
                commitVerified,
              );
              const stagedName = `${randomUUID()}.staged`;
              const stagedComponents = [...privateStage.components, stagedName];
              const stagedPath = join(privateStage.path, stagedName);
              const dirIdentity = `${dir.dev}:${dir.ino}`;
              const stageIdentity = `${privateStage.dev}:${privateStage.ino}`;
              const entryIdentity = `${info.dev}:${info.ino}`;

              throwIfAborted(signal);
              // Stage 1: Confined same-filesystem rename into private staging.
              // If an independent writer raced fstatat->renameat and replaced
              // `filename`, Stage 2 detects the mismatch before any unlink.
              let moved = false;
              try {
                await commitVerified(
                  'rename',
                  dir.anchor,
                  {
                    components: [...dir.components, filename],
                    folder: dirIdentity,
                    entry: entryIdentity,
                  },
                  {
                    components: stagedComponents,
                    folder: stageIdentity,
                    entry: 'absent',
                  },
                );
                moved = true;
              } catch (error) {
                const code = filesystemErrorCode(error);
                if (code === 'ENOENT') {
                  // ENOENT also answers a missing staging folder, so the
                  // receipt counts as removed only while its source name is
                  // verifiably absent and the staging folder is unchanged.
                  await assertRootIdentity();
                  await assertAdmittedDirectoryUnchanged(dir);
                  await assertAdmittedDirectoryUnchanged(privateStage);
                  if ((await statAttachmentPath(target)) !== null) {
                    kept.push(filename);
                    continue;
                  }
                } else if (code === 'ERR_MEMORY_FOLDER_CHANGED') {
                  await assertRootIdentity();
                  await assertAdmittedDirectoryUnchanged(dir);
                  kept.push(filename);
                  continue;
                } else {
                  throw error;
                }
              }

              if (moved) {
                // Stage 2: Verify the captured entry in private staging before
                // unlinking; preserve any mismatch (or aborted entry) without
                // overwriting a newer replacement at `filename`. The restore
                // is a no-replace rename, so a name created at `filename`
                // after the check is never overwritten.
                const restoreCaptured = async (
                  capturedIdentity: string,
                ): Promise<boolean> => {
                  try {
                    await commitVerified(
                      'rename',
                      dir.anchor,
                      {
                        components: stagedComponents,
                        folder: stageIdentity,
                        entry: capturedIdentity,
                      },
                      {
                        components: [...dir.components, filename],
                        folder: dirIdentity,
                        entry: 'absent',
                      },
                    );
                    return true;
                  } catch {
                    // A newer replacement already occupies `filename` or the
                    // directory changed: keep the staging directory intact so
                    // neither file is lost or overwritten.
                    stageState.keep = true;
                    return false;
                  }
                };
                // After a failed staged check or unlink the original name is
                // already gone: restore it, or fail with the staged copy
                // preserved. Never report `kept` for a file that is hidden in
                // staging.
                const restoreOrFail = async (
                  capturedIdentity: string,
                  cause?: unknown,
                ): Promise<void> => {
                  if (await restoreCaptured(capturedIdentity)) return;
                  throw unsupportedCoworkScope(
                    'Attachment rollback could not finish; the staged copy is preserved in the private .rollback-* folder.',
                    cause,
                  );
                };
                let stagedInfo: BigIntStats | null;
                try {
                  stagedInfo = await statAttachmentPath(stagedPath);
                } catch (error) {
                  // The rename verified the source entry, so the staged name
                  // holds the captured entry.
                  await restoreOrFail(entryIdentity, error);
                  kept.push(filename);
                  continue;
                }
                if (stagedInfo === null) {
                  await assertRootIdentity();
                  await assertAdmittedDirectoryUnchanged(privateStage);
                } else if (signal?.aborted) {
                  await restoreCaptured(`${stagedInfo.dev}:${stagedInfo.ino}`);
                  throw canopyCancelledError();
                } else {
                  const stagedEntry = `${stagedInfo.dev}:${stagedInfo.ino}`;
                  const stagedMatches = Boolean(
                    stagedInfo.isFile() &&
                    stagedInfo.dev === info.dev &&
                    stagedInfo.ino === info.ino &&
                    stagedInfo.size === BigInt(sizeBytes) &&
                    stagedInfo.birthtimeMs > 0n &&
                    receiptBirthtimeIsoFromNs(stagedInfo.birthtimeNs) ===
                      createdAt,
                  );
                  if (!stagedMatches) {
                    await restoreOrFail(stagedEntry);
                    kept.push(filename);
                    continue;
                  }
                  try {
                    await commitVerified('unlink', dir.anchor, {
                      components: stagedComponents,
                      folder: stageIdentity,
                      entry: stagedEntry,
                    });
                  } catch (error) {
                    await restoreOrFail(stagedEntry, error);
                    kept.push(filename);
                    continue;
                  }
                }
              }
            }
            removed.push(filename);
          } catch (error) {
            if (error instanceof UnsafeCoworkAttachmentDirectoryError) {
              await assertRootIdentity();
              throw unsupportedCoworkScope(error.message, error);
            }
            if (
              error instanceof CanopyOperationError &&
              (error.payload.kind === 'cancelled' ||
                error.payload.kind === 'deadline_exceeded' ||
                error.payload.code ===
                  'core.workspace.item.coworkFolderMissing' ||
                error.payload.code === 'core.workspace.item.unsupportedScope')
            ) {
              throw error;
            }
            if (
              externalRoot !== null &&
              ['ENOENT', 'ENOTDIR'].includes(String(filesystemErrorCode(error)))
            ) {
              await assertRootIdentity();
            }
            kept.push(filename);
          }
        }

        await assertRootIdentity();
        return reconcileOnly ? { removed, kept, verified } : { removed, kept };
      } finally {
        const stage = stageState.dir;
        if (
          stage !== null &&
          stageState.parentIdentity !== null &&
          commitVerified &&
          !stageState.keep
        ) {
          // Handle-relative and identity-checked: only the empty staging
          // directory this call created is removed. The native helper may
          // throw synchronously; a cleanup refusal never replaces the
          // rollback's own result or error.
          try {
            await commitVerified('rmdir', stage.anchor, {
              components: stage.components,
              folder: stageState.parentIdentity,
              entry: `${stage.dev}:${stage.ino}`,
            });
          } catch {
            // The empty staging directory stays; nothing is lost.
          }
        }
      }
    },
    signal,
  );
}

function truncateUtf8ForCowork(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let end = value.length;
  while (end > 0) {
    const candidate = value.slice(0, end);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      return /[\uD800-\uDBFF]$/.test(candidate)
        ? candidate.slice(0, -1)
        : candidate;
    }
    end -= 1;
  }
  return '';
}

function uniqueCoworkAttachmentCandidate(
  dirPath: string,
  normalizedBase: string,
  counter: number,
  extension: string,
): { readonly absolutePath: string; readonly filename: string } {
  const suffix = counter === 1 ? '' : `-${counter}`;
  const reservedBytes =
    Buffer.byteLength(suffix, 'utf8') + Buffer.byteLength(extension, 'utf8');
  const maxBaseBytes = PORTABLE_FILENAME_MAX_BYTES - reservedBytes;
  if (maxBaseBytes < 1) throw new InvalidCoworkAttachmentFilenameError();
  const base = truncateUtf8ForCowork(normalizedBase, maxBaseBytes) || 'item';
  const filename = `${base}${suffix}${extension}`;
  if (!isSafeAttachmentLeaf(filename)) {
    throw new InvalidCoworkAttachmentFilenameError(
      'Invalid attachment filename',
    );
  }
  const absolutePath = join(dirPath, filename);
  if (!isLexicalPathInside(dirPath, absolutePath)) {
    throw new InvalidCoworkAttachmentFilenameError(
      'Invalid attachment filename',
    );
  }
  return { absolutePath, filename };
}

async function assertReadRootIdentityMatches(
  workspaceId: string,
  externalRoot: string | null,
  initial: ExternalRootIdentity | null,
): Promise<void> {
  if (externalRoot === null || initial === null) return;
  const current = await observeExternalRootIdentity(workspaceId, externalRoot);
  if (
    current.dev !== initial.dev ||
    current.ino !== initial.ino ||
    current.canonicalPath !== initial.canonicalPath
  ) {
    throw coworkFolderMissingError(
      new CoworkFolderMissingError(workspaceId, externalRoot),
    );
  }
}

export async function listDraftAttachmentsInDaemon(
  dataRoot: string,
  workspaceId: string,
  chatId: string,
): Promise<readonly CoreWorkspaceAttachmentEntry[]> {
  if (
    !isValidCoworkDraftSegment(workspaceId) ||
    !isValidCoworkDraftSegment(chatId)
  ) {
    return [];
  }
  const draftDir = join(
    dataRoot,
    'chat-draft-attachments',
    workspaceId,
    chatId,
  );
  let dir: CheckedCoworkAttachmentDirectory | null;
  try {
    dir = await checkedAttachmentDirectory(dataRoot, draftDir, false);
  } catch (error) {
    if (error instanceof UnsafeCoworkAttachmentDirectoryError) return [];
    throw error;
  }
  if (dir === null) return [];
  let names: string[];
  try {
    names = await readdir(dir.path);
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') return [];
    throw error;
  }
  const entries: CoreWorkspaceAttachmentEntry[] = [];
  for (const name of names) {
    if (!isSafeAttachmentLeaf(name)) continue;
    const target = join(dir.path, name);
    if (!isLexicalPathInside(dir.path, target)) continue;
    const info = await statAttachmentPath(target);
    if (
      info === null ||
      !info.isFile() ||
      !(await isPathInside(dir.path, target))
    ) {
      continue;
    }
    entries.push({
      name,
      sizeBytes: Number(info.size),
      createdAt: receiptBirthtimeIsoFromNs(info.birthtimeNs),
    });
  }
  return entries.sort(
    (left, right) =>
      right.createdAt.localeCompare(left.createdAt) ||
      left.name.localeCompare(right.name),
  );
}

export async function openCheckedDraftAttachmentInDaemon(
  dataRoot: string,
  workspaceId: string,
  chatId: string,
  name: string,
): Promise<{ readonly handle: FileHandle; readonly sizeBytes: number } | null> {
  if (
    !isValidCoworkDraftSegment(workspaceId) ||
    !isValidCoworkDraftSegment(chatId) ||
    !isSafeAttachmentLeaf(name)
  ) {
    return null;
  }
  const draftDir = join(
    dataRoot,
    'chat-draft-attachments',
    workspaceId,
    chatId,
  );
  let dir: CheckedCoworkAttachmentDirectory | null;
  try {
    dir = await checkedAttachmentDirectory(dataRoot, draftDir, false);
  } catch (error) {
    if (error instanceof UnsafeCoworkAttachmentDirectoryError) return null;
    throw error;
  }
  if (dir === null) return null;
  const target = join(dir.path, name);
  if (
    !isLexicalPathInside(dir.path, target) ||
    !(await isPathInside(dir.path, target))
  ) {
    return null;
  }
  let handle: FileHandle;
  try {
    handle = await open(
      target,
      fsConstants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG,
    );
  } catch (error) {
    const code = filesystemErrorCode(error);
    if (code === 'ENOENT' || code === 'ELOOP') return null;
    throw error;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    await assertAdmittedDirectoryUnchanged(dir);
    const current = await statAttachmentPath(target);
    if (
      !opened.isFile() ||
      current === null ||
      !current.isFile() ||
      current.dev !== opened.dev ||
      current.ino !== opened.ino
    ) {
      await handle.close();
      return null;
    }
    return { handle, sizeBytes: Number(opened.size) };
  } catch (error) {
    await handle.close().catch(() => undefined);
    if (error instanceof UnsafeCoworkAttachmentDirectoryError) return null;
    throw error;
  }
}

export type CoworkAttachmentListResult =
  | { readonly kind: 'not_cowork' }
  | {
      readonly kind: 'cowork';
      readonly workspaceId: string;
      readonly entries: readonly CoreWorkspaceAttachmentEntry[];
    };

/**
 * Lists top-level regular files in a Cowork workspace's attachments store
 * (`<coworkRoot>/.{brand}/attachments/`). Validates the external root (never
 * masking a missing or swapped folder as `[]`), enforces link-free directory
 * traversal, and lists dotfiles and existing native POSIX filenames (such as
 * `report: Q1.pdf` or `..notes.txt`) newest first.
 */
export async function listCoworkAttachmentsInDaemon(options: {
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
  readonly coworkManagedDirName: string;
  readonly workspaceId: string;
}): Promise<CoworkAttachmentListResult> {
  const { dataRoot, platform, coworkManagedDirName } = options;
  const resolved = await resolveCoworkWorkspaceRoot(
    dataRoot,
    options.workspaceId,
    platform,
  );
  if (resolved.kind !== 'cowork') {
    return { kind: 'not_cowork' };
  }
  const { workspaceId, externalRoot } = resolved;
  const storeTarget = coworkAttachmentsDirectoryPaths(
    dataRoot,
    coworkManagedDirName,
    workspaceId,
    externalRoot,
  );
  const initialIdentity =
    externalRoot === null
      ? null
      : await observeExternalRootIdentity(workspaceId, externalRoot);

  let dir: CheckedCoworkAttachmentDirectory | null;
  try {
    dir = await checkedAttachmentDirectory(
      storeTarget.base,
      storeTarget.directory,
      false,
    );
  } catch (error) {
    await assertReadRootIdentityMatches(
      workspaceId,
      externalRoot,
      initialIdentity,
    );
    if (error instanceof UnsafeCoworkAttachmentDirectoryError) {
      throw unsupportedCoworkScope(error.message, error);
    }
    throw error;
  }
  if (dir === null) {
    await assertReadRootIdentityMatches(
      workspaceId,
      externalRoot,
      initialIdentity,
    );
    return { kind: 'cowork', workspaceId, entries: [] };
  }

  let dirEntries;
  try {
    dirEntries = await readdir(dir.path, { withFileTypes: true });
  } catch (error) {
    await assertReadRootIdentityMatches(
      workspaceId,
      externalRoot,
      initialIdentity,
    );
    if (filesystemErrorCode(error) === 'ENOENT') {
      return { kind: 'cowork', workspaceId, entries: [] };
    }
    throw error;
  }

  const entries: CoreWorkspaceAttachmentEntry[] = [];
  for (const entry of dirEntries) {
    if (!entry.isFile()) continue;
    const filePath = join(dir.path, entry.name);
    if (!isLexicalPathInside(dir.path, filePath)) continue;
    let info: BigIntStats | null;
    try {
      info = await statAttachmentPath(filePath);
    } catch {
      continue;
    }
    if (
      info === null ||
      !info.isFile() ||
      !(await isPathInside(dir.path, filePath))
    ) {
      continue;
    }
    entries.push({
      name: entry.name,
      sizeBytes: Number(info.size),
      createdAt: receiptBirthtimeIsoFromNs(info.birthtimeNs),
    });
  }

  await assertReadRootIdentityMatches(
    workspaceId,
    externalRoot,
    initialIdentity,
  );
  try {
    await assertAdmittedDirectoryUnchanged(dir);
  } catch (error) {
    await assertReadRootIdentityMatches(
      workspaceId,
      externalRoot,
      initialIdentity,
    );
    if (error instanceof UnsafeCoworkAttachmentDirectoryError) {
      throw unsupportedCoworkScope(error.message, error);
    }
    throw error;
  }

  entries.sort(
    (left, right) =>
      right.createdAt.localeCompare(left.createdAt) ||
      left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }),
  );
  return { kind: 'cowork', workspaceId, entries };
}

export type CoworkAttachmentImportInput =
  | {
      readonly kind: 'inline';
      readonly filename: string;
      readonly bytes: Uint8Array;
    }
  | {
      readonly kind: 'stream';
      readonly filename: string;
      readonly openSource: () => Promise<{
        readonly handle: FileHandle;
        readonly sizeBytes: number;
      }>;
    };

export type CoworkAttachmentImportResult =
  | { readonly kind: 'not_cowork' }
  | {
      readonly kind: 'cowork';
      readonly workspaceId: string;
      readonly entry: CoreWorkspaceAttachmentEntry;
    };

/**
 * Imports one attachment into a Cowork workspace's attachments store under the
 * shared cross-process canonical store lock (`withDaemonCoworkWrite`),
 * creating a fresh exclusive `0o600` regular file with portable filename
 * normalization and collision suffixing (`-2`, `-3`, ...).
 */
export async function importCoworkAttachmentInDaemon(options: {
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
  readonly coworkManagedDirName: string;
  readonly workspaceId: string;
  readonly source: CoworkAttachmentImportInput;
  readonly commitVerified?: CoworkAttachmentCommit;
  readonly signal?: AbortSignal;
}): Promise<CoworkAttachmentImportResult> {
  const {
    dataRoot,
    platform,
    coworkManagedDirName,
    source,
    commitVerified,
    signal,
  } = options;
  throwIfAborted(signal);
  const resolved = await resolveCoworkWorkspaceRoot(
    dataRoot,
    options.workspaceId,
    platform,
  );
  if (resolved.kind !== 'cowork') {
    return { kind: 'not_cowork' };
  }
  const { workspaceId, externalRoot } = resolved;
  const storeTarget = coworkAttachmentsDirectoryPaths(
    dataRoot,
    coworkManagedDirName,
    workspaceId,
    externalRoot,
  );

  const entry = await withDaemonCoworkWrite(
    { ...storeTarget, platform },
    async (assertRootIdentity) => {
      throwIfAborted(signal);
      const currentBinding = await resolveCoworkWorkspaceRoot(
        dataRoot,
        options.workspaceId,
        platform,
      );
      if (currentBinding.kind !== 'cowork') {
        throw unsupportedCoworkScope('This scope does not hold attachments.');
      }
      if (
        currentBinding.workspaceId !== workspaceId ||
        currentBinding.externalRoot !== externalRoot
      ) {
        throw coworkSettingsUnavailable();
      }
      await assertRootIdentity();

      let dir: CheckedCoworkAttachmentDirectory | null;
      try {
        dir = await checkedAttachmentDirectory(
          storeTarget.base,
          storeTarget.directory,
          true,
        );
      } catch (error) {
        await assertRootIdentity();
        if (error instanceof UnsafeCoworkAttachmentDirectoryError) {
          throw unsupportedCoworkScope(error.message, error);
        }
        throw error;
      }
      if (dir === null) {
        await assertRootIdentity();
        throw unsupportedCoworkScope(
          'Project attachment directory is unavailable',
        );
      }

      if (!commitVerified) {
        throw unsupportedCoworkScope(
          'Attachment import cannot publish files safely without the native commit helper.',
        );
      }

      const rawName = source.filename.replace(/^.*[/\\]/, '');
      const extension = extname(rawName);
      const stem =
        rawName.slice(0, rawName.length - extension.length) || 'attachment';
      const normalizedBase =
        normalizeCloudAttachmentFilenameStem(stem) || 'item';
      // Validate filename syntax/length before opening the source or creating
      // a private staging folder.
      uniqueCoworkAttachmentCandidate(dir.path, normalizedBase, 1, extension);

      const openedSource =
        source.kind === 'stream' ? await source.openSource() : null;
      let stageDir: CheckedCoworkAttachmentDirectory | null = null;
      let stageParentIdentity: string | null = null;
      let tmpName: string | null = null;
      let owned: BigIntStats | null = null;
      let published = false;
      try {
        throwIfAborted(signal);
        await assertRootIdentity();
        await assertAdmittedDirectoryUnchanged(dir);

        // Stage into a private sibling directory under the brand folder
        // (`.import-<uuid>`, created and removed only via `commitVerified`),
        // then publish into `attachments/` with a no-replace rename so
        // concurrent readers or a mid-copy failure/crash never observe a
        // partial file under its final name.
        const parent = await checkedAttachmentDirectory(
          storeTarget.base,
          dirname(storeTarget.directory),
          false,
        );
        if (parent === null || parent.anchor !== dir.anchor) {
          throw new UnsafeCoworkAttachmentDirectoryError(
            'Unable to establish private import staging directory',
          );
        }
        const stageName = `.import-${randomUUID()}`;
        const parentIdentity = `${parent.dev}:${parent.ino}`;
        try {
          await commitVerified('mkdir', dir.anchor, {
            components: [...parent.components, stageName],
            folder: parentIdentity,
            entry: 'absent',
          });
        } catch {
          throw new UnsafeCoworkAttachmentDirectoryError(
            'Unable to establish private import staging directory',
          );
        }
        const checkedStage = await checkedAttachmentDirectory(
          storeTarget.base,
          join(dirname(storeTarget.directory), stageName),
          false,
        );
        if (checkedStage === null || checkedStage.anchor !== dir.anchor) {
          throw new UnsafeCoworkAttachmentDirectoryError(
            'Unable to establish private import staging directory',
          );
        }
        stageDir = checkedStage;
        stageParentIdentity = parentIdentity;
        const stageIdentity = `${stageDir.dev}:${stageDir.ino}`;

        tmpName = `${randomUUID()}.tmp`;
        const tmpPath = join(stageDir.path, tmpName);
        let destHandle: FileHandle;
        try {
          destHandle = await open(tmpPath, EXCLUSIVE_CREATE_FLAGS, 0o600);
        } catch (error) {
          if (filesystemErrorCode(error) === 'ELOOP') {
            throw new InvalidCoworkAttachmentFilenameError(
              'Attachment path must not traverse a symbolic link',
            );
          }
          throw error;
        }
        let finalStat: BigIntStats;
        try {
          owned = await destHandle.stat({ bigint: true });
          if (source.kind === 'inline') {
            await destHandle.writeFile(source.bytes);
          } else if (openedSource !== null) {
            const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
            let position = 0;
            for (;;) {
              throwIfAborted(signal);
              const { bytesRead } = await openedSource.handle.read(
                chunk,
                0,
                chunk.length,
                position,
              );
              if (bytesRead === 0) break;
              let written = 0;
              while (written < bytesRead) {
                const result = await destHandle.write(
                  chunk,
                  written,
                  bytesRead - written,
                  position + written,
                );
                written += result.bytesWritten;
              }
              position += bytesRead;
            }
          }
          finalStat = await destHandle.stat({ bigint: true });
          if (!finalStat.isFile()) {
            throw new Error('Attachment is not a regular file');
          }
        } finally {
          await destHandle.close();
        }

        const dirIdentity = `${dir.dev}:${dir.ino}`;
        const tmpIdentity = `${finalStat.dev}:${finalStat.ino}`;
        for (let counter = 1; ; counter += 1) {
          throwIfAborted(signal);
          await assertRootIdentity();
          await assertAdmittedDirectoryUnchanged(dir);
          await assertAdmittedDirectoryUnchanged(stageDir);
          const candidate = uniqueCoworkAttachmentCandidate(
            dir.path,
            normalizedBase,
            counter,
            extension,
          );
          if ((await statAttachmentPath(candidate.absolutePath)) !== null) {
            continue;
          }
          try {
            await commitVerified(
              'rename',
              dir.anchor,
              {
                components: [...stageDir.components, tmpName],
                folder: stageIdentity,
                entry: tmpIdentity,
              },
              {
                components: [...dir.components, candidate.filename],
                folder: dirIdentity,
                entry: 'absent',
              },
            );
            published = true;
          } catch (error) {
            const code = filesystemErrorCode(error);
            if (code === 'EEXIST') continue;
            if (code === 'ERR_MEMORY_FOLDER_CHANGED') {
              await assertRootIdentity();
              throw unsupportedCoworkScope(
                'Attachment directory changed during import',
                error,
              );
            }
            throw error;
          }
          await assertRootIdentity();
          return {
            name: candidate.filename,
            sizeBytes:
              Number(finalStat.size) ||
              (source.kind === 'inline'
                ? source.bytes.byteLength
                : (openedSource?.sizeBytes ?? 0)),
            createdAt: receiptBirthtimeIsoFromNs(finalStat.birthtimeNs),
          };
        }
      } catch (error) {
        if (error instanceof UnsafeCoworkAttachmentDirectoryError) {
          await assertRootIdentity();
          throw unsupportedCoworkScope(error.message, error);
        }
        throw error;
      } finally {
        await openedSource?.handle.close().catch(() => undefined);
        if (stageDir !== null) {
          const stageIdentity = `${stageDir.dev}:${stageDir.ino}`;
          if (!published && owned !== null && tmpName !== null) {
            try {
              await commitVerified('unlink', stageDir.anchor, {
                components: [...stageDir.components, tmpName],
                folder: stageIdentity,
                entry: `${owned.dev}:${owned.ino}`,
              });
            } catch {
              // Best-effort cleanup of the unpublished temp file.
            }
          }
          if (stageParentIdentity !== null) {
            try {
              await commitVerified('rmdir', stageDir.anchor, {
                components: stageDir.components,
                folder: stageParentIdentity,
                entry: stageIdentity,
              });
            } catch {
              // Best-effort cleanup of the empty private staging folder.
            }
          }
        }
      }
    },
    signal,
  );
  return { kind: 'cowork', workspaceId, entry };
}

export type CoworkAttachmentDeleteResult =
  | { readonly kind: 'not_cowork' }
  | { readonly kind: 'cowork'; readonly deleted: boolean };

/**
 * Deletes one attachment from a Cowork workspace's attachments store
 * atomically inside `withDaemonCoworkWrite` (covering W5 binding re-check,
 * external-root verification, exact-name lookup including existing native
 * POSIX filenames, `expectedRevision === 0` check, and handle-relative
 * no-follow `commitVerified('unlink')`).
 */
export async function deleteCoworkAttachmentInDaemon(options: {
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
  readonly coworkManagedDirName: string;
  readonly workspaceId: string;
  readonly ref: CoreWorkspaceItemRef;
  readonly expectedRevision: number;
  readonly commitVerified?: CoworkAttachmentCommit;
  readonly signal?: AbortSignal;
}): Promise<CoworkAttachmentDeleteResult> {
  const {
    dataRoot,
    platform,
    coworkManagedDirName,
    ref,
    expectedRevision,
    commitVerified,
    signal,
  } = options;
  throwIfAborted(signal);
  const resolved = await resolveCoworkWorkspaceRoot(
    dataRoot,
    options.workspaceId,
    platform,
  );
  if (resolved.kind !== 'cowork') {
    return { kind: 'not_cowork' };
  }
  const { workspaceId, externalRoot } = resolved;
  // A canonical exact-workspace ID never follows a migration alias.
  if (ref.exactWorkspace && workspaceId !== options.workspaceId) {
    return { kind: 'cowork', deleted: false };
  }
  const storeTarget = coworkAttachmentsDirectoryPaths(
    dataRoot,
    coworkManagedDirName,
    workspaceId,
    externalRoot,
  );

  const deleted = await withDaemonCoworkWrite(
    { ...storeTarget, platform },
    async (assertRootIdentity) => {
      throwIfAborted(signal);
      const currentBinding = await resolveCoworkWorkspaceRoot(
        dataRoot,
        options.workspaceId,
        platform,
      );
      if (currentBinding.kind !== 'cowork') {
        return false;
      }
      if (
        currentBinding.workspaceId !== workspaceId ||
        currentBinding.externalRoot !== externalRoot
      ) {
        throw coworkSettingsUnavailable();
      }
      // An exact ID names one workspace instance (FU-L6-S21A-5): a stale
      // generation, checked under the store lock, names no item.
      if (ref.exactWorkspace) {
        const exact = await resolveCoworkWorkspaceForRead(
          dataRoot,
          options.workspaceId,
          platform,
          true,
        );
        if (exact.kind !== 'cowork' || exact.generation !== ref.generation)
          return false;
      }
      await assertRootIdentity();

      let dir: CheckedCoworkAttachmentDirectory | null;
      try {
        dir = await checkedAttachmentDirectory(
          storeTarget.base,
          storeTarget.directory,
          false,
        );
      } catch (error) {
        await assertRootIdentity();
        if (error instanceof UnsafeCoworkAttachmentDirectoryError) {
          throw unsupportedCoworkScope(error.message, error);
        }
        throw error;
      }
      if (dir === null) {
        await assertRootIdentity();
        return false;
      }

      let dirEntries;
      try {
        dirEntries = await readdir(dir.path, { withFileTypes: true });
      } catch (error) {
        await assertRootIdentity();
        if (filesystemErrorCode(error) === 'ENOENT') return false;
        throw error;
      }
      const matched = dirEntries.find(
        (entry) => entry.isFile() && workspaceItemRefMatches(ref, entry.name),
      );
      if (!matched) {
        await assertRootIdentity();
        try {
          await assertAdmittedDirectoryUnchanged(dir);
        } catch (error) {
          await assertRootIdentity();
          if (error instanceof UnsafeCoworkAttachmentDirectoryError) {
            throw unsupportedCoworkScope(error.message, error);
          }
          throw error;
        }
        return false;
      }

      if (expectedRevision !== 0) {
        throw workspaceItemRevisionConflict(0);
      }

      const target = join(dir.path, matched.name);
      if (
        !isLexicalPathInside(dir.path, target) ||
        !(await isPathInside(dir.path, target))
      ) {
        throw new InvalidCoworkAttachmentFilenameError(
          'Invalid attachment filename',
        );
      }
      const info = await statAttachmentPath(target);
      if (info === null) {
        await assertRootIdentity();
        return false;
      }
      if (!info.isFile()) {
        throw new InvalidCoworkAttachmentFilenameError(
          'Invalid attachment filename',
        );
      }
      if (!commitVerified) {
        throw unsupportedCoworkScope(
          'Attachment delete cannot remove files safely without the native commit helper.',
        );
      }
      throwIfAborted(signal);
      await assertRootIdentity();
      try {
        await assertAdmittedDirectoryUnchanged(dir);
      } catch (error) {
        await assertRootIdentity();
        if (error instanceof UnsafeCoworkAttachmentDirectoryError) {
          throw unsupportedCoworkScope(error.message, error);
        }
        throw error;
      }
      try {
        await commitVerified('unlink', dir.anchor, {
          components: [...dir.components, matched.name],
          folder: `${dir.dev}:${dir.ino}`,
          entry: `${info.dev}:${info.ino}`,
        });
      } catch (error) {
        const code = filesystemErrorCode(error);
        if (code === 'ENOENT') {
          await assertRootIdentity();
          try {
            await assertAdmittedDirectoryUnchanged(dir);
          } catch (dirError) {
            await assertRootIdentity();
            if (dirError instanceof UnsafeCoworkAttachmentDirectoryError) {
              throw unsupportedCoworkScope(dirError.message, dirError);
            }
            throw dirError;
          }
          if ((await statAttachmentPath(target)) === null) return false;
        }
        if (code === 'ERR_MEMORY_FOLDER_CHANGED') {
          await assertRootIdentity();
          throw unsupportedCoworkScope(
            'Attachment directory or entry changed during delete',
            error,
          );
        }
        throw error;
      }
      await assertRootIdentity();
      return true;
    },
    signal,
  );
  return { kind: 'cowork', deleted };
}

const isSentinelId = (id: string): boolean =>
  id === SHARED_CONTAINER_VIEWER_PROJECT_ID ||
  isBotProjectId(id) ||
  APP_MANAGED_SENTINELS.has(id);

/**
 * A read resolution; a Cowork one carries the `generation` of the workspace
 * instance, which exact item IDs and list cursors bind to.
 */
export type CoworkWorkspaceReadResolution =
  | (Extract<CoworkWorkspaceRootResolution, { kind: 'cowork' }> & {
      readonly generation: string;
    })
  | Extract<CoworkWorkspaceRootResolution, { kind: 'not_cowork' }>;

/**
 * The generation of a Cowork workspace instance (FU-L6-S21A-5): 16 hex
 * characters over its attach-time `cowork.createdAt` and the identity
 * (`dev`, `ino`, birth time) of its metadata folder. Detach removes both and
 * a later attach creates new ones, so a reattach that reuses the workspace
 * ID gets a new generation; settings updates rewrite the manifest inside the
 * folder and keep it.
 */
async function coworkWorkspaceGeneration(
  wsRoot: string,
  id: string,
  doc: Record<string, unknown>,
): Promise<string> {
  const cowork = doc.cowork;
  const createdAt =
    typeof cowork === 'object' &&
    cowork !== null &&
    'createdAt' in cowork &&
    typeof cowork.createdAt === 'string'
      ? cowork.createdAt
      : null;
  const st = await lstat(join(wsRoot, id), { bigint: true }).catch(
    (): null => null,
  );
  if (!st?.isDirectory()) throw coworkSettingsUnavailable();
  return createHash('sha256')
    .update(
      JSON.stringify([
        createdAt,
        String(st.dev),
        String(st.ino),
        String(st.birthtimeNs),
      ]),
    )
    .digest('hex')
    .slice(0, 16);
}

/** Read-only Cowork scope resolver for `core.workspace.item.{get,list}`. */
export async function resolveCoworkWorkspaceForRead(
  dataRoot: string,
  projectId: string,
  platform: PlatformOperatingSystem,
  exactOnly = false,
): Promise<CoworkWorkspaceReadResolution> {
  const notCowork = { kind: 'not_cowork' as const, workspaceId: projectId };
  if (isSentinelId(projectId)) return notCowork;
  const wsRoot = join(dataRoot, 'workspaces');
  const readers = createW5RecordImageReaders({
    root: () => wsRoot,
    store: { read: createConfinedW5MetadataReader(wsRoot) },
  });
  const idx = await readers.index(() => undefined).readStored();
  if (
    idx.authority !== 'ok' ||
    new Set(idx.entries.map((r) => r.id)).size !== idx.entries.length
  )
    throw coworkSettingsUnavailable();
  const readDoc = async (
    id: string,
  ): Promise<Record<string, unknown> | null> => {
    if (!CoreWorkspaceRecordsWorkspaceIdSchema.safeParse(id).success)
      return null;
    const m = await readers.manifest().read(id);
    if (m.authority === 'unreadable') throw coworkSettingsUnavailable();
    return m.authority === 'ok' ? m.document : null;
  };
  const readCowork = async (
    id: string,
  ): Promise<CoworkWorkspaceReadResolution> => {
    const d = await readDoc(id);
    if (
      d?.type !== 'cowork' ||
      (d.id !== undefined && d.id !== id) ||
      (d.workspaceId !== undefined && d.workspaceId !== id)
    )
      throw coworkSettingsUnavailable();
    const r = (k: 'externalPath' | 'folderPath'): string | undefined =>
      Object.prototype.hasOwnProperty.call(d, k) && d[k] !== undefined
        ? parseValidatedManifestRootPath(d[k], platform)
        : undefined;
    const [ext, fld] = [r('externalPath'), r('folderPath')];
    if (ext && fld && ext !== fld) throw coworkSettingsUnavailable();
    return {
      kind: 'cowork',
      workspaceId: id,
      externalRoot: ext ?? fld ?? null,
      generation: await coworkWorkspaceGeneration(wsRoot, id, d),
    };
  };
  const exact = idx.entries.find(({ id }) => id === projectId);
  if (exact) {
    if (exact.type === 'cowork') return readCowork(projectId);
    if ((await readDoc(projectId))?.type === 'cowork')
      throw coworkSettingsUnavailable();
    if (
      !exactOnly &&
      (await readCoworkMigrationWorkspaceId(dataRoot, projectId)) !== projectId
    )
      throw unsupportedCoworkScope(
        'Workspace ID collides with a migrated Cowork alias; use the canonical workspace ID.',
      );
    return notCowork;
  }
  const [doc, alias] = [
    await readDoc(projectId),
    exactOnly
      ? projectId
      : await readCoworkMigrationWorkspaceId(dataRoot, projectId),
  ];
  if (doc?.type === 'cowork' || (doc && alias !== projectId))
    throw coworkSettingsUnavailable();
  if (doc || alias === projectId) return notCowork;
  const row = isSentinelId(alias)
    ? undefined
    : idx.entries.find(({ id }) => id === alias);
  if (row?.type !== 'cowork') throw coworkSettingsUnavailable();
  return readCowork(alias);
}

export async function prepareCoworkAttachmentsRead(opts: {
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
  readonly coworkManagedDirName: string;
  readonly workspaceId: string;
  readonly worktreeId?: string | null;
  readonly exactOnly?: boolean;
}): Promise<
  | { readonly kind: 'not_cowork' }
  | {
      readonly kind: 'cowork';
      readonly workspaceId: string;
      /** The workspace instance; the read fails if it changes. */
      readonly generation: string;
      readonly read: () => Promise<readonly CoreWorkspaceAttachmentEntry[]>;
    }
> {
  const { dataRoot, platform, coworkManagedDirName: dirName } = opts;
  const resolveRead = (): Promise<CoworkWorkspaceReadResolution> => {
    const { workspaceId: w, exactOnly: ex } = opts;
    return resolveCoworkWorkspaceForRead(dataRoot, w, platform, ex);
  };
  const res = await resolveRead();
  if (res.kind !== 'cowork') return { kind: 'not_cowork' };
  if (opts.worktreeId)
    throw unsupportedCoworkScope(
      'Cowork attachments are scoped to the workspace; omit worktreeId.',
    );
  const { workspaceId: ws, externalRoot: ext, generation } = res;
  const read = async (): Promise<readonly CoreWorkspaceAttachmentEntry[]> => {
    const target = coworkAttachmentsDirectoryPaths(dataRoot, dirName, ws, ext);
    const unavail = (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'The Cowork attachment store could not be read.',
        retry: { kind: 'same_request' },
      });
    const probe = async (): Promise<ExternalRootIdentity | null> => {
      if (!ext) return null;
      try {
        return await observeExternalRootIdentity(ws, ext);
      } catch (e) {
        if (e instanceof CanopyOperationError) throw e;
        throw unavail();
      }
    };
    const init = await probe();
    const verify = async (): Promise<void> => {
      const cur = await resolveRead();
      if (
        cur.kind !== 'cowork' ||
        cur.workspaceId !== ws ||
        cur.generation !== generation ||
        cur.externalRoot !== ext
      )
        throw coworkSettingsUnavailable();
      if (!ext || !init) return;
      const id = await probe();
      if (
        !id ||
        id.dev !== init.dev ||
        id.ino !== init.ino ||
        id.canonicalPath !== init.canonicalPath
      )
        throw coworkFolderMissingError(new CoworkFolderMissingError(ws, ext));
    };
    const drop = (e: unknown, loop = false): null => {
      const c = filesystemErrorCode(e);
      if (c === 'ENOENT' || c === 'ENOTDIR' || (loop && c === 'ELOOP'))
        return null;
      throw e;
    };
    try {
      const dir = await checkedAttachmentDirectory(
        target.base,
        target.directory,
      );
      const raw = dir
        ? await readdir(dir.path, { withFileTypes: true }).catch(
            (e: unknown): null => {
              if (filesystemErrorCode(e) === 'ENOENT') return null;
              throw e;
            },
          )
        : null;
      if (!dir || !raw) {
        await verify();
        return [];
      }
      const entries: CoreWorkspaceAttachmentEntry[] = [];
      for (const ent of raw) {
        if (!ent.isFile()) continue;
        const p = join(dir.path, ent.name);
        if (!isLexicalPathInside(dir.path, p)) continue;
        const st = await lstat(p, { bigint: true }).catch(drop);
        if (!st?.isFile()) continue;
        const canon = await realpath(p).catch((e: unknown) => drop(e, true));
        if (!canon || !isLexicalPathInside(dir.path, canon)) continue;
        entries.push({
          name: ent.name,
          sizeBytes: Number(st.size),
          createdAt: receiptBirthtimeIsoFromNs(st.birthtimeNs),
        });
      }
      await verify();
      await assertAdmittedDirectoryUnchanged(dir);
      entries.sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) ||
          a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
      );
      return entries;
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      await verify();
      if (error instanceof UnsafeCoworkAttachmentDirectoryError)
        throw unsupportedCoworkScope(error.message, error);
      throw unavail();
    }
  };
  return { kind: 'cowork', workspaceId: ws, generation, read };
}

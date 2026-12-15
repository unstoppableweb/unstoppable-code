import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  open,
  readlink,
  realpath,
  type FileHandle,
} from 'node:fs/promises';
import { extname, isAbsolute, join, sep } from 'node:path';
import {
  CORE_WORKTREE_ACTIVITY_FILE_DIFF_IMAGE_URL_MAX_CHARS,
  type CoreWorktreeActivityFileDiffImagePreview,
  type CoreWorktreeActivityFileDiffResult,
  type CoreWorktreeActivityFileDiffSource,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  readBoundedWindow,
  type ConfinedWindowReader,
} from '../bounded-file-reader';
import { parseRemoteDefaultBranch } from './ref-name';
import { parseGitNumstatZ, type GitChangeSetRange } from './change-set';
import {
  GIT_CONVENTIONAL_DEFAULT_BRANCHES,
  GitRepositoryReadError,
  isSafeGitBlobPath,
  isWorkerGitFactRef,
  type GitRepositoryReader,
  type GitRepositoryReadInvocation,
} from './repository-reads';

const MAX_FILE_CONTENT_CHARS = 500_000;
const MAX_FILE_CONTENT_PREFIX_BYTES = (MAX_FILE_CONTENT_CHARS + 1) * 4;
const MAX_IMAGE_DIFF_PREVIEW_BYTES = 5 * 1024 * 1024;
/**
 * Combined UTF-8 wire budget for `imagePreview.oldDataUrl` + `newDataUrl`,
 * matching `MAX_DIFF_WIRE_BYTES` in `daemon-worktree-activity.ts` so valid
 * image comparisons never exceed the daemon's 6 MiB fail-closed reply cap.
 */
const MAX_IMAGE_DIFF_PREVIEW_WIRE_BYTES =
  CORE_WORKTREE_ACTIVITY_FILE_DIFF_IMAGE_URL_MAX_CHARS;
const BINARY_SNIFF_BYTES = 8_000;
const O_NOFOLLOW_ANY_DARWIN = 0x20000000;

const SAFE_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const IMAGE_DIFF_MIME_MAP: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

export interface WorkerActivityFileDiffHostContext {
  readonly git: Pick<GitRepositoryReader, 'read' | 'readBlob'>;
  readonly invocation: GitRepositoryReadInvocation;
  readonly os: string;
  readonly windowsFs?: () => ConfinedWindowReader;
}

/**
 * Worker-side host port exposed by `createRecordedWorkerGitHosts` for
 * `core.worktree.activityFileDiff.get` and
 * `core.worktree.activityTurnFileDiff.get` (CAN-9912).
 */
export interface RecordedActivityFileDiffHost {
  getFileDiff(
    this: void,
    params: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly repoId?: string;
      readonly filePath: string;
      readonly source: CoreWorktreeActivityFileDiffSource;
      readonly baseBranch?: string;
    },
    context: CanopyHandlerContext,
  ): Promise<CoreWorktreeActivityFileDiffResult>;
  getTurnFileDiff(
    this: void,
    params: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly repoId?: string;
      readonly filePath: string;
      readonly startTree: string;
      readonly endTree: string;
    },
    context: CanopyHandlerContext,
  ): Promise<CoreWorktreeActivityFileDiffResult>;
}

export function isSafeActivityRelativePath(filePath: string): boolean {
  if (
    !filePath ||
    filePath.includes('\0') ||
    isAbsolute(filePath) ||
    !isSafeGitBlobPath(filePath)
  ) {
    return false;
  }
  return true;
}

/**
 * The path Git and the confined reader use. Only Windows treats `\\` as a
 * separator; on POSIX it is a filename character, so the daemon reads the
 * file Electron's `secretSafeView` checks under the same spelling (CAN-9912).
 */
function gitRelativePath(filePath: string, os: string): string {
  return os === 'win32' ? filePath.replace(/\\/g, '/') : filePath;
}

function isPreviewableImagePath(filePath: string): boolean {
  return extname(filePath).toLowerCase() in IMAGE_DIFF_MIME_MAP;
}

function imageDataUrlPrefix(filePath: string): string {
  const extension = extname(filePath).toLowerCase();
  const mime = IMAGE_DIFF_MIME_MAP[extension] ?? 'application/octet-stream';
  return `data:${mime};base64,`;
}

function encodedImageDataUrlBytes(prefixBytes: number, data: Buffer): number {
  return prefixBytes + Math.ceil(data.byteLength / 3) * 4;
}

/** Git's binary test: a NUL byte in the first 8,000 raw bytes. */
function looksBinary(data: Uint8Array): boolean {
  return data.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

function decodeUtf8(data: Uint8Array, truncated: boolean): string {
  return new TextDecoder('utf-8').decode(data, { stream: truncated });
}

function truncateContent(
  value: string,
  alreadyTruncated = false,
): { readonly value: string; readonly truncated: boolean } {
  if (value.length > MAX_FILE_CONTENT_CHARS) {
    return {
      value: value.slice(0, MAX_FILE_CONTENT_CHARS),
      truncated: true,
    };
  }
  return { value, truncated: alreadyTruncated };
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function isGitFatalError(error: unknown): boolean {
  if (!(error instanceof GitRepositoryReadError)) return false;
  return (
    error.code === 'timeout' ||
    error.code === 'deadline_exceeded' ||
    error.code === 'stopped' ||
    error.code === 'git_unavailable' ||
    error.code === 'selection_rejected' ||
    error.code === 'cleanup_unconfirmed' ||
    error.code === 'unsupported_command'
  );
}

function mapGitFailure(error: unknown, signal: AbortSignal): never {
  signal.throwIfAborted();
  if (error instanceof CanopyOperationError) throw error;
  if (error instanceof GitRepositoryReadError) {
    if (error.lazyFetchBlocked) {
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          // The activity queries declare CoreWorktreeReadErrorSchema.
          code: 'core.worktree.invalidState',
          message: 'A read needs an object this repository does not have.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (error.code === 'timeout' || error.code === 'deadline_exceeded') {
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Git read timed out while loading file diff.',
          retry: { kind: 'same_request' },
        },
        error,
      );
    }
    if (error.code === 'unsupported_command') {
      // Windows refused to run the read outside its Job Object (CAN-9912).
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Git could not start under the daemon process controls.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    // Never capability_unavailable: desktop answers that kind from Electron
    // main's legacy reader, which runs Git outside the Windows Job Object.
    if (
      error.code === 'git_unavailable' ||
      error.code === 'selection_rejected' ||
      error.code === 'stopped'
    ) {
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Git read host is unavailable for daemon diff read.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
  }
  throw error;
}

/**
 * Reads fixed-length bytes from an already-opened handle.
 * - With `exactMaxBytes`: reads up to `exactMaxBytes + 1` bytes and returns
 *   `null` if the file grew past `exactMaxBytes` while reading.
 * - With `prefixBytes`: reads up to `prefixBytes + 1` bytes and marks
 *   `truncated: true` if more than `prefixBytes` exist.
 */
async function readHandleBounded(
  handle: FileHandle,
  sizeHint: number,
  options: { readonly exactMaxBytes?: number; readonly prefixBytes?: number },
  signal: AbortSignal,
): Promise<{ readonly data: Buffer; readonly truncated: boolean } | null> {
  const { exactMaxBytes, prefixBytes } = options;
  const limit =
    exactMaxBytes !== undefined
      ? exactMaxBytes
      : (prefixBytes ?? MAX_FILE_CONTENT_PREFIX_BYTES);
  const probeLimit = limit + 1;
  const allocSize = Math.min(
    probeLimit,
    Math.max(0, Number.isFinite(sizeHint) ? sizeHint + 1 : probeLimit),
  );
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < probeLimit) {
    signal.throwIfAborted();
    const remaining = probeLimit - total;
    const chunkSize = Math.min(
      remaining,
      Math.max(64 * 1024, allocSize - total),
    );
    const chunk = Buffer.allocUnsafe(chunkSize);
    const { bytesRead } = await handle.read(chunk, 0, chunkSize, total);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
  }
  const combined = Buffer.concat(chunks, total);
  if (exactMaxBytes !== undefined) {
    if (combined.byteLength > exactMaxBytes) return null;
    return { data: combined, truncated: false };
  }
  if (combined.byteLength > limit) {
    return { data: combined.subarray(0, limit), truncated: true };
  }
  return { data: combined, truncated: false };
}

/**
 * A confined reader that cannot run: refused, never answered by Electron
 * main's unbounded in-process reader.
 */
function confinedReaderUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The confined working-tree reader is unavailable.',
    retry: { kind: 'never' },
  });
}

/**
 * A working-tree name the confined reader will not read: a file with another
 * hard link (which may live outside the checkout) or, on Windows, a reparse
 * point. Refused, never shown as a deleted file.
 */
function unconfinedEntryRefusal(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      'This file is a link or has another name outside the checkout, so its diff is not shown.',
    retry: { kind: 'never' },
  });
}

type WorkingTreeEntry =
  | { readonly link: string }
  | { readonly data: Buffer; readonly truncated: boolean }
  | null;

/**
 * A Windows leaf symlink's target text, when every parent below the checkout
 * root is a real directory (no reparse point) and the leaf is still the same
 * link after `readlink`. The target is never opened.
 */
async function readWindowsLeafLink(
  repoPath: string,
  segments: readonly string[],
): Promise<string | null> {
  try {
    const rootReal = await realpath(repoPath);
    let current = rootReal;
    for (const segment of segments.slice(0, -1)) {
      current = join(current, segment);
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) return null;
    }
    if ((await realpath(current)) !== current) return null;
    const leafPath = join(current, segments[segments.length - 1] ?? '');
    const before = await lstat(leafPath, { bigint: true });
    if (!before.isSymbolicLink()) return null;
    const link = await readlink(leafPath);
    const after = await lstat(leafPath, { bigint: true });
    return after.isSymbolicLink() &&
      after.dev === before.dev &&
      after.ino === before.ino
      ? link
      : null;
  } catch {
    return null;
  }
}

/**
 * Confined working-tree file reader:
 * - On Windows: uses the owned-child handle-anchored `ConfinedWindowReader`
 *   only; never falls back to unanchored `fs.open`.
 * - On Linux: walks each parent segment through `/proc/self/fd/<dirfd>` with
 *   `O_DIRECTORY | O_NOFOLLOW` from the canonical repo root, reads symlink
 *   targets as `{ link }` (matching Git), and reads regular files with a
 *   fixed-length bounded read on the opened descriptor.
 * - On macOS: opens beneath the canonical repo root with `O_NOFOLLOW_ANY`
 *   after verifying non-symlink parent chain, reads leaf symlinks as `{ link }`,
 *   and reads regular files with a fixed-length bounded read.
 */
async function readWorkingTreeEntry(
  repoPath: string,
  filePath: string,
  options: {
    readonly exactMaxBytes?: number;
    readonly prefixBytes?: number;
  },
  host: WorkerActivityFileDiffHostContext,
): Promise<WorkingTreeEntry> {
  const { signal } = host.invocation;
  signal.throwIfAborted();
  if (!isSafeActivityRelativePath(filePath)) return null;
  const posixPath = gitRelativePath(filePath, host.os);
  const segments = posixPath.split('/');

  if (host.os === 'win32') {
    if (!host.windowsFs) throw confinedReaderUnavailable();
    const mode = options.exactMaxBytes !== undefined ? 'full' : 'head';
    const limit =
      options.exactMaxBytes ??
      options.prefixBytes ??
      MAX_FILE_CONTENT_PREFIX_BYTES;
    try {
      const result = await readBoundedWindow(
        repoPath,
        posixPath,
        limit,
        mode,
        signal,
        { windowsFs: host.windowsFs },
      );
      return { data: result.bytes, truncated: result.truncated };
    } catch (error) {
      signal.throwIfAborted();
      if (errorCode(error) === 'ENOENT') return null;
      const message = error instanceof Error ? error.message : '';
      if (message === 'reader-unavailable') throw confinedReaderUnavailable();
      if (message === 'unsafe-path') {
        // A leaf symlink reads as its target text, as Git stores it and as
        // Electron shows it; any other reparse point or a hard-linked file
        // is refused.
        const link = await readWindowsLeafLink(repoPath, segments);
        if (link !== null) return { link };
        throw unconfinedEntryRefusal();
      }
      return null;
    }
  }

  let rootReal: string;
  try {
    rootReal = await realpath(repoPath);
  } catch {
    return null;
  }

  const baseFlags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

  if (host.os === 'linux') {
    const dirFlags = baseFlags | fsConstants.O_DIRECTORY | noFollow;
    let dirHandle: FileHandle;
    try {
      dirHandle = await open(rootReal, dirFlags);
    } catch {
      return null;
    }
    try {
      for (const segment of segments.slice(0, -1)) {
        signal.throwIfAborted();
        const next = await open(
          `/proc/self/fd/${dirHandle.fd}/${segment}`,
          dirFlags,
        );
        await dirHandle.close();
        dirHandle = next;
      }
      const leaf = segments[segments.length - 1] ?? '';
      const leafFdPath = `/proc/self/fd/${dirHandle.fd}/${leaf}`;
      const leafStat = await lstat(leafFdPath);
      if (leafStat.isSymbolicLink()) {
        const link = await readlink(leafFdPath);
        const leafStatAfter = await lstat(leafFdPath);
        if (
          leafStatAfter.dev !== leafStat.dev ||
          leafStatAfter.ino !== leafStat.ino
        ) {
          return null;
        }
        return { link };
      }
      if (!leafStat.isFile()) return null;
      if (
        options.exactMaxBytes !== undefined &&
        leafStat.size > options.exactMaxBytes
      ) {
        return null;
      }
      const fileHandle = await open(leafFdPath, baseFlags | noFollow);
      try {
        const opened = await fileHandle.stat();
        if (
          !opened.isFile() ||
          opened.dev !== leafStat.dev ||
          opened.ino !== leafStat.ino
        ) {
          return null;
        }
        if (opened.nlink > 1) throw unconfinedEntryRefusal();
        if (
          options.exactMaxBytes !== undefined &&
          opened.size > options.exactMaxBytes
        ) {
          return null;
        }
        return await readHandleBounded(
          fileHandle,
          opened.size,
          options,
          signal,
        );
      } finally {
        await fileHandle.close();
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CanopyOperationError) throw error;
      return null;
    } finally {
      await dirHandle.close().catch(() => undefined);
    }
  }

  // macOS (and other POSIX): verify parent chain has no symlinks and open with
  // O_NOFOLLOW_ANY on macOS so no ancestor swap can redirect outside rootReal.
  try {
    let current = rootReal;
    for (const segment of segments.slice(0, -1)) {
      signal.throwIfAborted();
      current = join(current, segment);
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) return null;
    }
    const parentReal = await realpath(current);
    if (parentReal !== rootReal && !parentReal.startsWith(rootReal + sep)) {
      return null;
    }
    const targetPath = join(parentReal, segments[segments.length - 1] ?? '');
    const leafStat = await lstat(targetPath);
    if (leafStat.isSymbolicLink()) {
      const link = await readlink(targetPath);
      const leafStatAfter = await lstat(targetPath);
      if (
        leafStatAfter.dev !== leafStat.dev ||
        leafStatAfter.ino !== leafStat.ino ||
        (await realpath(current)) !== parentReal
      ) {
        return null;
      }
      return { link };
    }
    if (!leafStat.isFile()) return null;
    if (
      options.exactMaxBytes !== undefined &&
      leafStat.size > options.exactMaxBytes
    ) {
      return null;
    }
    const openFlags =
      host.os === 'darwin'
        ? baseFlags | O_NOFOLLOW_ANY_DARWIN
        : baseFlags | noFollow;
    const fileHandle = await open(targetPath, openFlags);
    try {
      const opened = await fileHandle.stat();
      if (
        !opened.isFile() ||
        opened.dev !== leafStat.dev ||
        opened.ino !== leafStat.ino ||
        (await realpath(current)) !== parentReal
      ) {
        return null;
      }
      if (opened.nlink > 1) throw unconfinedEntryRefusal();
      if (
        options.exactMaxBytes !== undefined &&
        opened.size > options.exactMaxBytes
      ) {
        return null;
      }
      return await readHandleBounded(fileHandle, opened.size, options, signal);
    } finally {
      await fileHandle.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof CanopyOperationError) throw error;
    return null;
  }
}

async function isPreviewableWorkingTreeImage(
  repoPath: string,
  filePath: string,
  host: WorkerActivityFileDiffHostContext,
): Promise<boolean> {
  if (!isPreviewableImagePath(filePath)) return false;
  const entry = await readWorkingTreeEntry(
    repoPath,
    filePath,
    { prefixBytes: 1 },
    host,
  );
  return entry === null || !('link' in entry);
}

async function getWorkingTreeImageBuffer(
  repoPath: string,
  filePath: string,
  host: WorkerActivityFileDiffHostContext,
): Promise<Buffer | undefined> {
  const entry = await readWorkingTreeEntry(
    repoPath,
    filePath,
    { exactMaxBytes: MAX_IMAGE_DIFF_PREVIEW_BYTES },
    host,
  );
  return entry && 'data' in entry ? entry.data : undefined;
}

async function getBlobAtRef(
  repoPath: string,
  revision: string,
  filePath: string,
  maxBytes: number,
  truncateAtMaxBytes: boolean,
  host: WorkerActivityFileDiffHostContext,
): Promise<{ readonly data: Buffer; readonly truncated: boolean } | null> {
  const { git, invocation } = host;
  invocation.signal.throwIfAborted();
  if (!git.readBlob) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Git blob reads are unavailable on this daemon composition.',
      retry: { kind: 'never' },
    });
  }
  const posixPath = gitRelativePath(filePath, host.os);
  try {
    return await git.readBlob(
      {
        kind: 'blob-content',
        revision,
        filePath: posixPath,
        maxBytes,
        truncateAtMaxBytes,
      },
      repoPath,
      invocation,
    );
  } catch (error) {
    invocation.signal.throwIfAborted();
    if (error instanceof GitRepositoryReadError) {
      if (error.lazyFetchBlocked || isGitFatalError(error)) {
        mapGitFailure(error, invocation.signal);
      }
      // `exit_status` (absent blob at ref) or `output_limit` (image > 5 MiB)
      return null;
    }
    throw error;
  }
}

async function getBlobAtRefImageBuffer(
  repoPath: string,
  revision: string,
  filePath: string,
  host: WorkerActivityFileDiffHostContext,
): Promise<Buffer | undefined> {
  const { git, invocation } = host;
  invocation.signal.throwIfAborted();
  const posixPath = gitRelativePath(filePath, host.os);
  try {
    const sizeRaw = await git.read(
      { kind: 'blob-size', revision, filePath: posixPath },
      repoPath,
      invocation,
    );
    const size = Number.parseInt(sizeRaw.trim(), 10);
    if (!Number.isFinite(size) || size > MAX_IMAGE_DIFF_PREVIEW_BYTES) {
      return undefined;
    }
  } catch (error) {
    invocation.signal.throwIfAborted();
    if (error instanceof GitRepositoryReadError) {
      if (error.lazyFetchBlocked || isGitFatalError(error)) {
        mapGitFailure(error, invocation.signal);
      }
      return undefined;
    }
    throw error;
  }
  const blob = await getBlobAtRef(
    repoPath,
    revision,
    posixPath,
    MAX_IMAGE_DIFF_PREVIEW_BYTES,
    false,
    host,
  );
  return blob?.data;
}

async function buildImageDiffContent(
  filePath: string,
  oldData: Promise<Buffer | undefined>,
  newData: Promise<Buffer | undefined>,
  signal: AbortSignal,
): Promise<CoreWorktreeActivityFileDiffResult> {
  const [oldBuffer, newBuffer] = await Promise.all([oldData, newData]);
  signal.throwIfAborted();
  const prefix = imageDataUrlPrefix(filePath);
  const prefixBytes = Buffer.byteLength(prefix, 'utf8');
  let remainingWireBytes = MAX_IMAGE_DIFF_PREVIEW_WIRE_BYTES;
  let newDataUrl: string | undefined;
  let oldDataUrl: string | undefined;

  if (newBuffer) {
    const bytes = encodedImageDataUrlBytes(prefixBytes, newBuffer);
    if (bytes <= remainingWireBytes) {
      newDataUrl = `${prefix}${newBuffer.toString('base64')}`;
      remainingWireBytes -= bytes;
    }
  }
  if (oldBuffer) {
    const bytes = encodedImageDataUrlBytes(prefixBytes, oldBuffer);
    if (bytes <= remainingWireBytes) {
      oldDataUrl = `${prefix}${oldBuffer.toString('base64')}`;
    }
  }

  const imagePreview: CoreWorktreeActivityFileDiffImagePreview = {
    ...(oldDataUrl !== undefined ? { oldDataUrl } : {}),
    ...(newDataUrl !== undefined ? { newDataUrl } : {}),
  };
  const hasPreview =
    imagePreview.oldDataUrl !== undefined ||
    imagePreview.newDataUrl !== undefined;
  return {
    oldValue: '',
    newValue: '',
    truncated: false,
    binary: true,
    ...(hasPreview ? { imagePreview } : {}),
  };
}

/**
 * Whether Git's own diff classifies `filePath` as binary over `range`
 * (`-\t-\t` in `--numstat`), so `.gitattributes` (`binary`, `-diff`) decides
 * as Electron's `isFileBinary` does: scoped to the one literal path, so a
 * rename never pairs it with another name, and on Windows run only inside
 * the Job Object. A Git exit failure leaves the NUL sniff to decide, as
 * Electron's does; a custody, host or missing-object failure is surfaced.
 */
async function gitMarksBinary(
  repoPath: string,
  range: GitChangeSetRange,
  filePath: string,
  host: WorkerActivityFileDiffHostContext,
): Promise<boolean> {
  try {
    const stdout = await host.git.read(
      {
        kind: 'path-numstat',
        range,
        filePath: gitRelativePath(filePath, host.os),
      },
      repoPath,
      host.invocation,
    );
    return parseGitNumstatZ(stdout).some(
      (record) => record.added === '-' && record.deleted === '-',
    );
  } catch (error) {
    host.invocation.signal.throwIfAborted();
    if (
      error instanceof GitRepositoryReadError &&
      (error.lazyFetchBlocked || isGitFatalError(error))
    ) {
      mapGitFailure(error, host.invocation.signal);
    }
    return false;
  }
}

const BINARY_DIFF: CoreWorktreeActivityFileDiffResult = Object.freeze({
  oldValue: '',
  newValue: '',
  truncated: false,
  binary: true,
});

async function finalizeTextOrBinaryDiff(
  oldEntry: WorkingTreeEntry,
  newEntry: WorkingTreeEntry,
  signal: AbortSignal,
  gitBinary: () => Promise<boolean>,
): Promise<CoreWorktreeActivityFileDiffResult> {
  signal.throwIfAborted();
  const oldIsBinary =
    oldEntry !== null && 'data' in oldEntry && looksBinary(oldEntry.data);
  const newIsBinary =
    newEntry !== null && 'data' in newEntry && looksBinary(newEntry.data);
  if (oldIsBinary || newIsBinary) return { ...BINARY_DIFF };
  if (await gitBinary()) return { ...BINARY_DIFF };
  signal.throwIfAborted();
  const oldText =
    oldEntry === null
      ? { text: '', truncated: false }
      : 'link' in oldEntry
        ? { text: oldEntry.link, truncated: false }
        : {
            text: decodeUtf8(oldEntry.data, oldEntry.truncated),
            truncated: oldEntry.truncated,
          };
  const newText =
    newEntry === null
      ? { text: '', truncated: false }
      : 'link' in newEntry
        ? { text: newEntry.link, truncated: false }
        : {
            text: decodeUtf8(newEntry.data, newEntry.truncated),
            truncated: newEntry.truncated,
          };
  const oldContent = truncateContent(oldText.text, oldText.truncated);
  const newContent = truncateContent(newText.text, newText.truncated);
  return {
    oldValue: oldContent.value,
    newValue: newContent.value,
    truncated: oldContent.truncated || newContent.truncated,
    binary: false,
  };
}

async function readGitRefQuietly(
  repoPath: string,
  ref: string,
  host: WorkerActivityFileDiffHostContext,
): Promise<boolean> {
  if (!isWorkerGitFactRef(ref)) return false;
  try {
    await host.git.read(
      { kind: 'ref-object', ref, isolated: true },
      repoPath,
      host.invocation,
    );
    return true;
  } catch (error) {
    host.invocation.signal.throwIfAborted();
    if (error instanceof GitRepositoryReadError && isGitFatalError(error)) {
      mapGitFailure(error, host.invocation.signal);
    }
    return false;
  }
}

async function resolveExistingBranchRef(
  repoPath: string,
  branchName: string,
  host: WorkerActivityFileDiffHostContext,
): Promise<string | null> {
  const remoteRef = `refs/remotes/origin/${branchName}`;
  if (await readGitRefQuietly(repoPath, remoteRef, host)) {
    return remoteRef;
  }
  const localRef = `refs/heads/${branchName}`;
  if (await readGitRefQuietly(repoPath, localRef, host)) {
    return localRef;
  }
  return null;
}

/**
 * Matches Electron main's `getRemoteDefaultBranch` order:
 * 1. `symbolic-ref refs/remotes/origin/HEAD`
 * 2. `ls-remote --symref origin HEAD` (non-interactive, force-killed)
 * 3. `rev-parse --verify refs/remotes/origin/{main,master,develop}`
 */
async function resolveRemoteDefaultBranchName(
  repoPath: string,
  host: WorkerActivityFileDiffHostContext,
): Promise<string | null> {
  const quietly = async (
    read:
      | { readonly kind: 'origin-head' }
      | { readonly kind: 'remote-head' }
      | {
          readonly kind: 'origin-branch';
          readonly branch: (typeof GIT_CONVENTIONAL_DEFAULT_BRANCHES)[number];
        },
  ): Promise<string | null> => {
    try {
      return await host.git.read(
        { ...read, isolated: true },
        repoPath,
        host.invocation,
      );
    } catch (error) {
      host.invocation.signal.throwIfAborted();
      // `ls-remote` running out of time falls back to the conventional
      // branches, as Electron's does: its own 30 s cap (`timeout`) or the
      // host's earlier request deadline (`deadline_exceeded`). A Job Object
      // refusal or host failure surfaces.
      if (
        error instanceof GitRepositoryReadError &&
        isGitFatalError(error) &&
        !(
          read.kind === 'remote-head' &&
          (error.code === 'timeout' || error.code === 'deadline_exceeded')
        )
      ) {
        mapGitFailure(error, host.invocation.signal);
      }
      return null;
    }
  };

  const originHead = await quietly({ kind: 'origin-head' });
  const local = originHead
    ?.replace(/\r?\n$/, '')
    .replace('refs/remotes/origin/', '');
  const localBranch = local
    ? parseRemoteDefaultBranch(local, 'origin-head')
    : null;
  if (localBranch) return localBranch;

  const remoteHead = (await quietly({ kind: 'remote-head' }))?.match(
    /^ref: refs\/heads\/([^\t\r\n]+)\tHEAD\r?$/m,
  )?.[1];
  const remoteBranch = remoteHead
    ? parseRemoteDefaultBranch(remoteHead, 'remote-head')
    : null;
  if (remoteBranch) return remoteBranch;

  for (const branch of GIT_CONVENTIONAL_DEFAULT_BRANCHES) {
    if ((await quietly({ kind: 'origin-branch', branch })) !== null) {
      return branch;
    }
  }
  return null;
}

async function resolveMergeBaseForBranch(
  repoPath: string,
  baseBranch: string | undefined,
  host: WorkerActivityFileDiffHostContext,
): Promise<string | null> {
  let comparisonRef: string | null = null;
  if (baseBranch) {
    comparisonRef = await resolveExistingBranchRef(repoPath, baseBranch, host);
  }
  if (!comparisonRef) {
    const defaultBranch = await resolveRemoteDefaultBranchName(repoPath, host);
    if (defaultBranch) {
      comparisonRef = await resolveExistingBranchRef(
        repoPath,
        defaultBranch,
        host,
      );
    }
  }
  if (!comparisonRef || !isWorkerGitFactRef(comparisonRef)) {
    return null;
  }
  try {
    const raw = await host.git.read(
      { kind: 'merge-base', ref: comparisonRef, isolated: true },
      repoPath,
      host.invocation,
    );
    const sha = raw.trim();
    return SAFE_SHA_RE.test(sha) ? sha : null;
  } catch (error) {
    host.invocation.signal.throwIfAborted();
    if (error instanceof GitRepositoryReadError && isGitFatalError(error)) {
      mapGitFailure(error, host.invocation.signal);
    }
    return null;
  }
}

export async function readWorkerActivityFileDiff(params: {
  readonly repoPath: string;
  readonly filePath: string;
  readonly source: CoreWorktreeActivityFileDiffSource;
  readonly baseBranch?: string;
  readonly host: WorkerActivityFileDiffHostContext;
}): Promise<CoreWorktreeActivityFileDiffResult> {
  const { repoPath, filePath, source, baseBranch, host } = params;
  const { signal } = host.invocation;
  signal.throwIfAborted();

  if (source === 'uncommitted') {
    if (await isPreviewableWorkingTreeImage(repoPath, filePath, host)) {
      return buildImageDiffContent(
        filePath,
        getBlobAtRefImageBuffer(repoPath, 'HEAD', filePath, host),
        getWorkingTreeImageBuffer(repoPath, filePath, host),
        signal,
      );
    }
    const [oldEntry, newEntry] = await Promise.all([
      getBlobAtRef(
        repoPath,
        'HEAD',
        filePath,
        MAX_FILE_CONTENT_PREFIX_BYTES,
        true,
        host,
      ),
      readWorkingTreeEntry(
        repoPath,
        filePath,
        { prefixBytes: MAX_FILE_CONTENT_PREFIX_BYTES },
        host,
      ),
    ]);
    return finalizeTextOrBinaryDiff(oldEntry, newEntry, signal, () =>
      gitMarksBinary(
        repoPath,
        { kind: 'worktree', base: 'HEAD' },
        filePath,
        host,
      ),
    );
  }

  const mergeBase = await resolveMergeBaseForBranch(repoPath, baseBranch, host);

  if (source === 'committed') {
    if (!mergeBase) {
      signal.throwIfAborted();
      return { oldValue: '', newValue: '', truncated: false, binary: false };
    }
    if (isPreviewableImagePath(filePath)) {
      return buildImageDiffContent(
        filePath,
        getBlobAtRefImageBuffer(repoPath, mergeBase, filePath, host),
        getBlobAtRefImageBuffer(repoPath, 'HEAD', filePath, host),
        signal,
      );
    }
    const [oldEntry, newEntry] = await Promise.all([
      getBlobAtRef(
        repoPath,
        mergeBase,
        filePath,
        MAX_FILE_CONTENT_PREFIX_BYTES,
        true,
        host,
      ),
      getBlobAtRef(
        repoPath,
        'HEAD',
        filePath,
        MAX_FILE_CONTENT_PREFIX_BYTES,
        true,
        host,
      ),
    ]);
    return finalizeTextOrBinaryDiff(oldEntry, newEntry, signal, () =>
      gitMarksBinary(
        repoPath,
        { kind: 'objects', base: mergeBase, head: 'HEAD' },
        filePath,
        host,
      ),
    );
  }

  // source === 'combined'
  const ref = mergeBase ?? 'HEAD';
  if (await isPreviewableWorkingTreeImage(repoPath, filePath, host)) {
    return buildImageDiffContent(
      filePath,
      getBlobAtRefImageBuffer(repoPath, ref, filePath, host),
      getWorkingTreeImageBuffer(repoPath, filePath, host),
      signal,
    );
  }
  const [oldEntry, newEntry] = await Promise.all([
    getBlobAtRef(
      repoPath,
      ref,
      filePath,
      MAX_FILE_CONTENT_PREFIX_BYTES,
      true,
      host,
    ),
    readWorkingTreeEntry(
      repoPath,
      filePath,
      { prefixBytes: MAX_FILE_CONTENT_PREFIX_BYTES },
      host,
    ),
  ]);
  return finalizeTextOrBinaryDiff(oldEntry, newEntry, signal, () =>
    gitMarksBinary(repoPath, { kind: 'worktree', base: ref }, filePath, host),
  );
}

export async function readWorkerActivityTurnFileDiff(params: {
  readonly repoPath: string;
  readonly filePath: string;
  readonly startTree: string;
  readonly endTree: string;
  readonly host: WorkerActivityFileDiffHostContext;
}): Promise<CoreWorktreeActivityFileDiffResult> {
  const { repoPath, filePath, startTree, endTree, host } = params;
  const { signal } = host.invocation;
  signal.throwIfAborted();
  if (!SAFE_SHA_RE.test(startTree) || !SAFE_SHA_RE.test(endTree)) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'Invalid tree SHA',
      retry: { kind: 'never' },
    });
  }
  if (isPreviewableImagePath(filePath)) {
    return buildImageDiffContent(
      filePath,
      getBlobAtRefImageBuffer(repoPath, startTree, filePath, host),
      getBlobAtRefImageBuffer(repoPath, endTree, filePath, host),
      signal,
    );
  }
  const [oldEntry, newEntry] = await Promise.all([
    getBlobAtRef(
      repoPath,
      startTree,
      filePath,
      MAX_FILE_CONTENT_PREFIX_BYTES,
      true,
      host,
    ),
    getBlobAtRef(
      repoPath,
      endTree,
      filePath,
      MAX_FILE_CONTENT_PREFIX_BYTES,
      true,
      host,
    ),
  ]);
  return finalizeTextOrBinaryDiff(oldEntry, newEntry, signal, () =>
    gitMarksBinary(
      repoPath,
      { kind: 'objects', base: startTree, head: endTree },
      filePath,
      host,
    ),
  );
}

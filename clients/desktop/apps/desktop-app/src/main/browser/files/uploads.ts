import { createHash } from 'node:crypto';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import { open, rm, type FileHandle } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep, win32 } from 'node:path';
import type { BrowserTransferErrorCode } from '@canopy/execution-engine/types/browser';

interface FileIdentity {
  dev: number;
  ino: number;
}

export interface UploadSource {
  kind: 'workspace' | 'download' | 'attachment';
  name: string;
  displayPath: string;
  fullName?: string;
  requestedPath?: string;
  path: string;
  identity: FileIdentity;
  sizeBytes: number;
}

export type UploadSourceResult =
  | { ok: true; source: UploadSource }
  | { ok: false; error: { code: 'file_not_eligible'; message: string } };

export class UploadError extends Error {
  constructor(
    readonly code: BrowserTransferErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'UploadError';
  }
}

const OUTSIDE = 'Upload a file inside the workspace, by its workspace path.';
const NOT_A_FILE = "That isn't a file in the workspace.";
const GIT = "Files in a .git folder can't be uploaded.";
export const SOURCE_CHANGED = 'The file changed. Try the upload again.';
const WINDOWS = "Uploading workspace files isn't available on Windows yet.";

const O_NOFOLLOW_ANY = 0x20000000;
const READ_FLAGS =
  constants.O_RDONLY |
  constants.O_NONBLOCK |
  (hostOperatingSystem() === 'darwin' ? O_NOFOLLOW_ANY : constants.O_NOFOLLOW);
const STAGED_READ_FLAGS =
  constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

function openedAt(fd: number, path: string): boolean {
  return (
    hostOperatingSystem() !== 'linux' ||
    readlinkSync(`/proc/self/fd/${fd}`) === path
  );
}

function refused(message: string): UploadSourceResult {
  return { ok: false, error: { code: 'file_not_eligible', message } };
}
function inside(root: string, path: string): boolean {
  const child = relative(root, path);
  return (
    child !== '' &&
    child !== '..' &&
    !child.startsWith(`..${sep}`) &&
    !isAbsolute(child)
  );
}
function underGit(root: string, path: string): boolean {
  return relative(root, path)
    .split(sep)
    .some((segment) => segment.toLowerCase() === '.git');
}

export function workspaceUploadSource(
  root: string,
  relativePath: string,
): UploadSourceResult {
  if (hostOperatingSystem() === 'win32') return refused(WINDOWS);
  if (
    typeof relativePath !== 'string' ||
    relativePath.trim() === '' ||
    relativePath.includes('\0') ||
    isAbsolute(relativePath) ||
    win32.isAbsolute(relativePath)
  )
    return refused(OUTSIDE);
  try {
    const rootReal = realpathSync(root);
    const requested = resolve(rootReal, relativePath);
    if (!inside(rootReal, requested)) return refused(OUTSIDE);
    if (underGit(rootReal, requested)) return refused(GIT);
    const path = realpathSync(requested);
    if (!inside(rootReal, path)) return refused(OUTSIDE);
    if (underGit(rootReal, path)) return refused(GIT);
    const fd = openSync(path, READ_FLAGS);
    let opened: Stats;
    let at: boolean;
    try {
      opened = fstatSync(fd);
      at = openedAt(fd, path);
    } finally {
      closeSync(fd);
    }
    const now = lstatSync(path);
    if (
      !opened.isFile() ||
      !at ||
      realpathSync(path) !== path ||
      !now.isFile() ||
      now.dev !== opened.dev ||
      now.ino !== opened.ino
    )
      return refused(NOT_A_FILE);
    const displayPath = relative(rootReal, path).split(sep).join('/');
    const requestedPath = relative(rootReal, requested).split(sep).join('/');
    return {
      ok: true,
      source: {
        kind: 'workspace',
        name: basename(requested),
        displayPath,
        ...(requestedPath !== displayPath ? { requestedPath } : {}),
        path,
        identity: { dev: opened.dev, ino: opened.ino },
        sizeBytes: opened.size,
      },
    };
  } catch {
    return refused(NOT_A_FILE);
  }
}

const NOT_ATTACHED = "That isn't a file the user attached to this chat.";

export function attachmentUploadSource(
  folder: string,
  attachmentId: string,
  referenced: readonly string[],
): UploadSourceResult {
  if (
    typeof attachmentId !== 'string' ||
    attachmentId.trim() === '' ||
    attachmentId.includes('\0') ||
    attachmentId === '.' ||
    attachmentId === '..' ||
    basename(attachmentId) !== attachmentId ||
    win32.basename(attachmentId) !== attachmentId
  )
    return refused(NOT_ATTACHED);
  const requested = resolve(folder, attachmentId);
  if (!referenced.some((path) => resolve(path) === requested))
    return refused(NOT_ATTACHED);
  try {
    const path = resolve(realpathSync(folder), attachmentId);
    const fd = openSync(path, READ_FLAGS);
    let opened: Stats;
    let at: boolean;
    try {
      opened = fstatSync(fd);
      at = openedAt(fd, path);
    } finally {
      closeSync(fd);
    }
    const now = lstatSync(path);
    if (
      !opened.isFile() ||
      !at ||
      realpathSync(path) !== path ||
      !now.isFile() ||
      now.dev !== opened.dev ||
      now.ino !== opened.ino
    )
      return refused(NOT_ATTACHED);
    return {
      ok: true,
      source: {
        kind: 'attachment',
        name: attachmentId,
        displayPath: `${attachmentId} (attached to this chat)`,
        path,
        identity: { dev: opened.dev, ino: opened.ino },
        sizeBytes: opened.size,
      },
    };
  } catch {
    return refused(NOT_ATTACHED);
  }
}

async function writeAll(
  target: FileHandle,
  buffer: Buffer,
  length: number,
): Promise<void> {
  for (let written = 0; written < length;) {
    const { bytesWritten } = await target.write(
      buffer,
      written,
      length - written,
    );
    if (bytesWritten <= 0) throw new Error('Staging stopped');
    written += bytesWritten;
  }
}

async function hashOpenFile(file: FileHandle): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  for (;;) {
    const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) return hash.digest('hex');
    hash.update(buffer.subarray(0, bytesRead));
  }
}

export async function stageUploadFile(input: {
  source: UploadSource;
  destination: string;
  signal: AbortSignal;
  onProgress?: (bytes: number) => void;
}): Promise<{ sha256: string; sizeBytes: number }> {
  input.signal.throwIfAborted();
  const source = await open(input.source.path, READ_FLAGS).catch((): never => {
    throw new UploadError('file_not_eligible', SOURCE_CHANGED);
  });
  let created = false;
  try {
    const opened = await source.stat();
    if (
      !opened.isFile() ||
      !openedAt(source.fd, input.source.path) ||
      opened.dev !== input.source.identity.dev ||
      opened.ino !== input.source.identity.ino
    )
      throw new UploadError('file_not_eligible', SOURCE_CHANGED);
    const target = await open(
      input.destination,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    );
    created = true;
    const hash = createHash('sha256');
    let bytes = 0;
    try {
      const buffer = Buffer.alloc(1024 * 1024);
      for (;;) {
        input.signal.throwIfAborted();
        const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        hash.update(buffer.subarray(0, bytesRead));
        await writeAll(target, buffer, bytesRead);
        bytes += bytesRead;
        input.onProgress?.(bytes);
      }
      input.signal.throwIfAborted();
      await target.sync();
      await target.chmod(0o400);
    } finally {
      await target.close();
    }
    return { sha256: hash.digest('hex'), sizeBytes: bytes };
  } catch (error) {
    if (created) await rm(input.destination, { force: true });
    throw error;
  } finally {
    await source.close();
  }
}

export async function stagedFileMatches(
  path: string,
  expected: { sha256: string; sizeBytes: number },
): Promise<boolean> {
  let file: FileHandle;
  try {
    file = await open(path, STAGED_READ_FLAGS);
  } catch {
    return false;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== expected.sizeBytes) return false;
    return (await hashOpenFile(file)) === expected.sha256;
  } catch {
    return false;
  } finally {
    await file.close();
  }
}

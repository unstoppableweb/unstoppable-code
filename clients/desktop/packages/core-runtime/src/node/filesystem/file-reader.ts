import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import {
  classifyFileContentKind,
  fileImageMediaType,
  type WorkerFilesystemFileContentKind,
  type WorkerFilesystemFileReadResult,
} from '@canopy/protocol/canopy-core';
import { isSafeFilesystemRelativePath } from './relative-path';
import { CanopyOperationError } from '../../runtime/errors';
import type { FilesystemRoot } from './root-catalog';

export { classifyFileContentKind };

export type FilesystemFileReadFailure =
  | 'notFound'
  | 'outsideRoots'
  | 'notRegularFile'
  | 'invalidState'
  | 'tooLarge';

const FAILURES: Readonly<
  Record<
    FilesystemFileReadFailure,
    { kind: CanopyOperationError['payload']['kind']; message: string }
  >
> = {
  notFound: { kind: 'not_found', message: 'The file does not exist.' },
  outsideRoots: {
    kind: 'not_found',
    message: 'Cannot read file outside the target project roots',
  },
  notRegularFile: {
    kind: 'failed_precondition',
    message: 'Cannot read a path that is not a regular file',
  },
  invalidState: {
    kind: 'failed_precondition',
    message: 'Cannot read a file that changed while being validated',
  },
  tooLarge: {
    kind: 'resource_exhausted',
    message: 'The file preview is too large to return over this connection.',
  },
};

export function filesystemFileReadError(
  reason: FilesystemFileReadFailure,
  runtimeCause?: unknown,
): CanopyOperationError {
  const failure = FAILURES[reason];
  return new CanopyOperationError(
    {
      kind: failure.kind,
      code: `worker.filesystem.file.${reason}`,
      message: failure.message,
      retry: { kind: 'never' },
    },
    runtimeCause ?? new Error(failure.message),
  );
}

export interface FilesystemFileReadIo {
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<Stats>;
  open(path: string, flags: number): Promise<FileHandle>;
}

const NODE_IO: FilesystemFileReadIo = {
  realpath: (path) => realpath(path),
  lstat: (path) => lstat(path),
  open: (path, flags) => open(path, flags),
};

export interface FilesystemFileReadInput {
  readonly roots: readonly Pick<FilesystemRoot, 'id' | 'absolutePath'>[];
  readonly fileRootId: string;
  readonly relativePath: string;
  readonly maxBytes: number;
  readonly io?: FilesystemFileReadIo;
}

export interface FilesystemFileRead {
  readonly result: WorkerFilesystemFileReadResult;
  readonly modifiedAtMs: number;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function inside(path: string, root: string): boolean {
  return (
    path === root ||
    path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
  );
}

function readFailure(error: unknown): unknown {
  if (error instanceof CanopyOperationError) return error;
  return isMissing(error) ? filesystemFileReadError('notFound', error) : error;
}

async function resolveRoots(
  roots: FilesystemFileReadInput['roots'],
  io: FilesystemFileReadIo,
): Promise<string[]> {
  const resolved: string[] = [];
  for (const root of roots) {
    try {
      resolved.push(await io.realpath(root.absolutePath));
    } catch {}
  }
  return resolved;
}

export async function openContainedRegularFile(
  joinedPath: string,
  roots: FilesystemFileReadInput['roots'],
  io: FilesystemFileReadIo,
): Promise<{ canonical: string; handle: FileHandle; stats: Stats }> {
  const canonical = await io.realpath(joinedPath);
  const resolvedRoots = await resolveRoots(roots, io);
  const containing = resolvedRoots.find((root) => inside(canonical, root));
  if (containing === undefined) throw filesystemFileReadError('outsideRoots');
  const pathStats = await io.lstat(canonical);
  if (!pathStats.isFile()) throw filesystemFileReadError('notRegularFile');
  const handle = await io.open(
    canonical,
    constants.O_RDONLY | constants.O_NONBLOCK,
  );
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw filesystemFileReadError('notRegularFile');
    if (stats.dev !== pathStats.dev || stats.ino !== pathStats.ino)
      throw filesystemFileReadError('invalidState');
    const resolvedAgain = await io.realpath(canonical);
    if (resolvedAgain !== canonical || !inside(resolvedAgain, containing))
      throw filesystemFileReadError('invalidState');
    const currentStats = await io.lstat(resolvedAgain);
    if (
      !currentStats.isFile() ||
      currentStats.dev !== stats.dev ||
      currentStats.ino !== stats.ino
    )
      throw filesystemFileReadError('invalidState');
    return { canonical, handle, stats };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readFromStart(
  handle: FileHandle,
  limit: number,
  sizeHint: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < limit) {
    const chunk = Buffer.allocUnsafe(
      Math.min(limit - total, Math.max(64 * 1024, sizeHint + 1 - total)),
    );
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
  }
  return Buffer.concat(chunks, total);
}

type FileContentPart =
  | {
      contentKind: 'image';
      encoding: 'base64';
      content: string;
      mediaType: string;
      returnedBytes: number;
      truncated: false;
    }
  | {
      contentKind: Exclude<WorkerFilesystemFileContentKind, 'image'>;
      encoding: 'utf8';
      content: string;
      returnedBytes: number;
      truncated: boolean;
    };

const UNSUPPORTED_CONTENT: FileContentPart = {
  contentKind: 'unsupported',
  encoding: 'utf8',
  content: '',
  returnedBytes: 0,
  truncated: false,
};

async function readContentPart(
  handle: FileHandle,
  name: string,
  size: number,
  maxBytes: number,
): Promise<FileContentPart> {
  const contentKind = classifyFileContentKind(name);
  if (contentKind === 'unsupported') return UNSUPPORTED_CONTENT;
  const mediaType = fileImageMediaType(name);
  if (mediaType !== undefined) {
    if (size > maxBytes) return UNSUPPORTED_CONTENT;
    const bytes = await readFromStart(handle, maxBytes + 1, size);
    if (bytes.length > maxBytes) return UNSUPPORTED_CONTENT;
    return {
      contentKind: 'image',
      encoding: 'base64',
      content: bytes.toString('base64'),
      mediaType,
      returnedBytes: bytes.length,
      truncated: false,
    };
  }
  const textKind = contentKind === 'image' ? 'text' : contentKind;
  const read = await readFromStart(handle, maxBytes + 1, size);
  const bytes = read.subarray(0, maxBytes);
  const truncated = read.length > maxBytes || size > bytes.length;
  const binary = bytes.includes(0);
  const content = binary ? '' : bytes.toString('utf8');
  if (content === '' && size > 0) return UNSUPPORTED_CONTENT;
  return {
    contentKind: textKind,
    encoding: 'utf8',
    content,
    returnedBytes: binary ? 0 : bytes.length,
    truncated,
  };
}

export function resolveFilesystemRootRelativePath(
  roots: readonly Pick<FilesystemRoot, 'id' | 'absolutePath'>[],
  fileRootId: string,
  relativePath: string,
): string {
  if (
    !isSafeFilesystemRelativePath(relativePath) ||
    relativePath.includes('\0')
  )
    throw filesystemFileReadError('outsideRoots');
  const root = roots.find((entry) => entry.id === fileRootId);
  if (!root) throw filesystemFileReadError('notFound');
  return join(root.absolutePath, ...relativePath.split('/'));
}

export async function readFilesystemFile(
  input: FilesystemFileReadInput,
): Promise<FilesystemFileRead> {
  const io = input.io ?? NODE_IO;
  const { relativePath, maxBytes } = input;
  const candidate = resolveFilesystemRootRelativePath(
    input.roots,
    input.fileRootId,
    relativePath,
  );
  let opened: Awaited<ReturnType<typeof openContainedRegularFile>>;
  try {
    opened = await openContainedRegularFile(candidate, input.roots, io);
  } catch (error) {
    throw readFailure(error);
  }
  const { canonical, handle, stats } = opened;
  try {
    const name = basename(canonical);
    const part = await readContentPart(handle, name, stats.size, maxBytes);
    return {
      result: {
        fileRootId: input.fileRootId,
        relativePath,
        name,
        sizeBytes: stats.size,
        modifiedAt: new Date(stats.mtimeMs).toISOString(),
        version: `${stats.size}:${Math.round(stats.mtimeMs)}`,
        ...part,
      },
      modifiedAtMs: stats.mtimeMs,
    };
  } catch (error) {
    throw readFailure(error);
  } finally {
    await handle.close();
  }
}

export interface FilesystemFileIdentity {
  readonly canonical: string;
  readonly dev: number;
  readonly ino: number;
}

export async function resolveFilesystemFileIdentity(
  input: Omit<FilesystemFileReadInput, 'maxBytes'>,
): Promise<FilesystemFileIdentity> {
  const candidate = resolveFilesystemRootRelativePath(
    input.roots,
    input.fileRootId,
    input.relativePath,
  );
  let opened: Awaited<ReturnType<typeof openContainedRegularFile>>;
  try {
    opened = await openContainedRegularFile(
      candidate,
      input.roots,
      input.io ?? NODE_IO,
    );
  } catch (error) {
    throw readFailure(error);
  }
  await opened.handle.close();
  return {
    canonical: opened.canonical,
    dev: opened.stats.dev,
    ino: opened.stats.ino,
  };
}

export interface FilesystemFileRangeReadInput {
  readonly roots: readonly Pick<FilesystemRoot, 'id' | 'absolutePath'>[];
  readonly fileRootId: string;
  readonly relativePath: string;
  readonly offset: number;
  readonly length: number;
  readonly io?: FilesystemFileReadIo;
}

export interface FilesystemFileRangeRead {
  readonly name: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly bytes: Buffer;
}

export async function readFilesystemFileRange(
  input: FilesystemFileRangeReadInput,
): Promise<FilesystemFileRangeRead> {
  const io = input.io ?? NODE_IO;
  const candidate = resolveFilesystemRootRelativePath(
    input.roots,
    input.fileRootId,
    input.relativePath,
  );
  let opened: Awaited<ReturnType<typeof openContainedRegularFile>>;
  try {
    opened = await openContainedRegularFile(candidate, input.roots, io);
  } catch (error) {
    throw readFailure(error);
  }
  const { canonical, handle, stats } = opened;
  try {
    const length = Math.max(
      0,
      Math.min(input.length, stats.size - input.offset),
    );
    const bytes = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const { bytesRead } = await handle.read(
        bytes,
        total,
        length - total,
        input.offset + total,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return {
      name: basename(canonical),
      sizeBytes: stats.size,
      mtimeMs: stats.mtimeMs,
      bytes: bytes.subarray(0, total),
    };
  } catch (error) {
    throw readFailure(error);
  } finally {
    await handle.close();
  }
}

export function encodedFileReadResultBytes(
  result: WorkerFilesystemFileReadResult,
): number {
  return Buffer.byteLength(JSON.stringify(result), 'utf8');
}

import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import {
  classifyFileContentKind,
  fileImageMediaType,
  WORKER_FILESYSTEM_PATH_PREVIEW_MAX_IMAGE_BYTES,
  WORKER_FILESYSTEM_PATH_PREVIEW_MAX_MESSAGE_LENGTH,
  WORKER_FILESYSTEM_PATH_PREVIEW_MAX_TEXT_BYTES,
  WORKER_FILESYSTEM_PATH_PREVIEW_READ_ERROR_CODES,
  type WorkerFilesystemPathPreview,
  type WorkerFilesystemPathPreviewReadParams,
  type WorkerFilesystemPathPreviewReadResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';

const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  '.mp4',
  '.m4v',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
]);

function isVideoPath(path: string): boolean {
  return VIDEO_EXTENSIONS.has(extname(path).toLowerCase());
}

const MAX_ATTEMPTS = 3;

export const FILESYSTEM_PATH_PREVIEW_MAX_UNSETTLED_READS = 3;

export interface FilesystemPathPreviewIo {
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<BigIntStats>;
  lstat(path: string): Promise<BigIntStats>;
  open(path: string, flags: number): Promise<FileHandle>;
}

const NODE_IO: FilesystemPathPreviewIo = {
  realpath: (path) => realpath(path),
  stat: (path) => stat(path, { bigint: true }),
  lstat: (path) => lstat(path, { bigint: true }),
  open: (path, flags) => open(path, flags),
};

type Facts = Pick<BigIntStats, 'dev' | 'ino' | 'size' | 'mtimeNs'>;

const NS_PER_SECOND = 1_000_000_000n;

function facts({ size, mtimeNs }: Facts): {
  sizeBytes: number;
  modifiedAtMs: number;
} {
  return {
    sizeBytes: Number(size),
    modifiedAtMs:
      Number(mtimeNs / NS_PER_SECOND) * 1_000 +
      Number(mtimeNs % NS_PER_SECOND) / 1_000_000,
  };
}

function isSameFile(left: Facts, right: Facts): boolean {
  if (left.dev !== right.dev || left.ino !== right.ino) return false;
  return (
    (left.dev !== 0n && left.ino !== 0n) ||
    (left.size === right.size && left.mtimeNs === right.mtimeNs)
  );
}

function failedPreview(error: unknown): WorkerFilesystemPathPreview {
  if (typeof error === 'object' && error !== null) {
    const code: unknown = Reflect.get(error, 'code');
    const message: unknown = Reflect.get(error, 'message');
    if (typeof code === 'string' && code !== '')
      return {
        kind: 'failed',
        errorCode: code.slice(0, 64),
        message: (typeof message === 'string' ? message : code).slice(
          0,
          WORKER_FILESYSTEM_PATH_PREVIEW_MAX_MESSAGE_LENGTH,
        ),
      };
  }
  throw error;
}

async function readStart(handle: FileHandle, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  while (size < limit) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit - size));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, size);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    size += bytesRead;
  }
  return Buffer.concat(chunks, size);
}

async function readImage(
  handle: FileHandle,
  path: string,
  stats: BigIntStats,
): Promise<WorkerFilesystemPathPreview> {
  const limit = WORKER_FILESYSTEM_PATH_PREVIEW_MAX_IMAGE_BYTES;
  if (stats.size > limit) return { kind: 'unsupported', ...facts(stats) };
  const data = await readStart(handle, limit + 1);
  if (data.length > limit) return { kind: 'unsupported', ...facts(stats) };
  return {
    kind: 'image',
    mediaType: fileImageMediaType(path) ?? 'application/octet-stream',
    data: data.toString('base64'),
    ...facts(stats),
  };
}

async function readText(
  handle: FileHandle,
  kind: 'text' | 'markdown' | 'html',
  stats: BigIntStats,
): Promise<WorkerFilesystemPathPreview> {
  const limit = WORKER_FILESYSTEM_PATH_PREVIEW_MAX_TEXT_BYTES;
  const read = await readStart(handle, limit + 1);
  const start = read.subarray(0, limit);
  const text = start.includes(0) ? '' : start.toString('utf8');
  if (text === '' && stats.size > 0n)
    return { kind: 'unsupported', ...facts(stats) };
  return { kind, text, truncated: read.length > limit, ...facts(stats) };
}

export async function readFilesystemPathPreview(
  { path, videoFrame }: WorkerFilesystemPathPreviewReadParams,
  io: FilesystemPathPreviewIo = NODE_IO,
): Promise<WorkerFilesystemPathPreviewReadResult> {
  if (!isAbsolute(path))
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      code: WORKER_FILESYSTEM_PATH_PREVIEW_READ_ERROR_CODES.notAbsolute,
      message: 'Invalid absolutePath: must be an absolute path',
      retry: { kind: 'never' },
    });
  const resolve = (): Promise<string | null> =>
    io.realpath(path).catch(() => null);
  const kind = classifyFileContentKind(path);
  const asksForFrame = videoFrame === true && isVideoPath(path);

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const canonical = await resolve();
    const resolvedPath = canonical ?? path;
    const isVideo = asksForFrame && isVideoPath(resolvedPath);
    const isStillThere = async (described: Facts): Promise<boolean> => {
      if ((await resolve()) !== canonical) return false;
      try {
        const current =
          canonical === null
            ? await io.stat(resolvedPath)
            : await io.lstat(resolvedPath);
        if (!isSameFile(current, described)) return false;
      } catch {
        return false;
      }
      return (await resolve()) === canonical;
    };

    let handle: FileHandle | undefined;
    try {
      let preview: WorkerFilesystemPathPreview;
      const stats = await io.stat(path);
      let described: Facts = stats;
      if (isVideo) preview = { kind: 'video', ...facts(stats) };
      else if (
        kind === 'unsupported' ||
        !(stats.isFile() || stats.isDirectory()) ||
        (kind === 'image' &&
          stats.size > WORKER_FILESYSTEM_PATH_PREVIEW_MAX_IMAGE_BYTES)
      )
        preview = { kind: 'unsupported', ...facts(stats) };
      else {
        handle = await io.open(
          path,
          constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
        );
        const opened = await handle.stat({ bigint: true });
        described = opened;
        preview =
          kind === 'image'
            ? await readImage(handle, path, opened)
            : await readText(handle, kind, opened);
      }
      if (await isStillThere(described)) return { resolvedPath, preview };
    } catch (error) {
      return { resolvedPath, preview: failedPreview(error) };
    } finally {
      await handle?.close();
    }
  }
  throw new CanopyOperationError({
    kind: 'conflict',
    code: WORKER_FILESYSTEM_PATH_PREVIEW_READ_ERROR_CODES.changed,
    message: 'The file changed while it was being read.',
    retry: { kind: 'never' },
  });
}

export function createFilesystemPathPreviewReader(
  read: (
    params: WorkerFilesystemPathPreviewReadParams,
  ) => Promise<WorkerFilesystemPathPreviewReadResult> = (params) =>
    readFilesystemPathPreview(params),
  limit: number = FILESYSTEM_PATH_PREVIEW_MAX_UNSETTLED_READS,
): (
  params: WorkerFilesystemPathPreviewReadParams,
) => Promise<WorkerFilesystemPathPreviewReadResult> {
  const unsettled = new Map<
    string,
    Promise<WorkerFilesystemPathPreviewReadResult>
  >();
  return async (params) => {
    const key = JSON.stringify([params.path, params.videoFrame === true]);
    const running = unsettled.get(key);
    if (running !== undefined) return running;
    if (unsettled.size >= limit)
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        message: 'Too many file previews are still being read.',
        retry: { kind: 'same_request' },
      });
    const reading = read(params).finally(() => unsettled.delete(key));
    unsettled.set(key, reading);
    return reading;
  };
}

import { constants } from 'node:fs';
import { lstat, open, rm, type FileHandle } from 'node:fs/promises';
import { basename } from 'node:path';

export const REGULAR_FILE_MAX_BYTES = 8 * 1024 * 1024;

const READ_CHUNK_BYTES = 64 * 1024;

export class RepairFileRefusedError extends Error {
  public constructor(path: string, reason: 'not-regular' | 'too-large') {
    super(
      reason === 'not-regular'
        ? `${basename(path)} isn't a regular file.`
        : `${basename(path)} is too large to repair.`,
    );
    this.name = 'RepairFileRefusedError';
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function linkRefused(path: string): Error {
  return Object.assign(
    new Error(`ELOOP: too many symbolic links encountered, open '${path}'`),
    { code: 'ELOOP' },
  );
}

async function entryOf(
  path: string,
): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

async function openRegular(path: string, flags: number): Promise<FileHandle> {
  let handle: FileHandle;
  try {
    handle = await open(path, flags | constants.O_NONBLOCK);
  } catch (error) {
    if (errorCode(error) === 'ENXIO')
      throw new RepairFileRefusedError(path, 'not-regular');
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile())
      throw new RepairFileRefusedError(path, 'not-regular');
  } catch (error) {
    await handle.close();
    throw error;
  }
  return handle;
}

export interface ReadRegularFileOptions {
  readonly noFollow?: boolean;
}

async function readRegularContent(
  path: string,
  options: ReadRegularFileOptions = {},
): Promise<{ readonly bytes: Buffer; readonly mode: number }> {
  const checkLink =
    options.noFollow === true && constants.O_NOFOLLOW === undefined;
  if (checkLink && (await entryOf(path))?.isSymbolicLink() === true)
    throw linkRefused(path);
  const handle = await openRegular(
    path,
    constants.O_RDONLY |
      (options.noFollow === true ? (constants.O_NOFOLLOW ?? 0) : 0),
  );
  try {
    if (checkLink) {
      const opened = await handle.stat({ bigint: true });
      const entry = await entryOf(path);
      if (
        entry === null ||
        entry.isSymbolicLink() ||
        entry.dev !== opened.dev ||
        entry.ino !== opened.ino
      )
        throw linkRefused(path);
    }
    const mode = (await handle.stat()).mode & 0o7777;
    const chunks: Buffer[] = [];
    let length = 0;
    for (;;) {
      const chunk = Buffer.alloc(READ_CHUNK_BYTES);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > REGULAR_FILE_MAX_BYTES)
        throw new RepairFileRefusedError(path, 'too-large');
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return { bytes: Buffer.concat(chunks, length), mode };
  } finally {
    await handle.close();
  }
}

export async function readRegularFile(
  path: string,
  options?: ReadRegularFileOptions,
): Promise<string> {
  return (await readRegularContent(path, options)).bytes.toString('utf8');
}

export async function readRegularFileIfPresent(
  path: string,
  options?: ReadRegularFileOptions,
): Promise<string | null> {
  try {
    return await readRegularFile(path, options);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

export async function writeRegularFile(
  path: string,
  content: string | Uint8Array,
  options: {
    readonly exclusive?: boolean;
    readonly noFollow?: boolean;
    readonly mode?: number;
    readonly removeOnFailure?: boolean;
  } = {},
): Promise<void> {
  const size =
    typeof content === 'string'
      ? Buffer.byteLength(content, 'utf8')
      : content.byteLength;
  if (size > REGULAR_FILE_MAX_BYTES)
    throw new RepairFileRefusedError(path, 'too-large');
  const checkLink =
    options.noFollow === true && constants.O_NOFOLLOW === undefined;
  if (checkLink && (await entryOf(path))?.isSymbolicLink() === true)
    throw linkRefused(path);
  const handle = await openRegular(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      (options.exclusive === true ? constants.O_EXCL : 0) |
      (options.noFollow === true ? (constants.O_NOFOLLOW ?? 0) : 0),
  );
  try {
    if (checkLink) {
      const opened = await handle.stat({ bigint: true });
      const entry = await entryOf(path);
      if (
        entry === null ||
        entry.isSymbolicLink() ||
        entry.dev !== opened.dev ||
        entry.ino !== opened.ino
      )
        throw linkRefused(path);
    }
    await handle.truncate(0);
    await handle.writeFile(content);
    if (options.mode !== undefined) await handle.chmod(options.mode);
  } catch (error) {
    if (options.removeOnFailure === true)
      await rm(path, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    await handle.close();
  }
}

export async function copyRegularFile(
  source: string,
  destination: string,
  options: { readonly exclusive?: boolean } = {},
): Promise<void> {
  const { bytes, mode } = await readRegularContent(source);
  await writeRegularFile(destination, bytes, {
    ...options,
    mode,
    removeOnFailure: true,
  });
}

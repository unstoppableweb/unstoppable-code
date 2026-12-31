import { constants } from 'node:fs';
import { lstat, open, rm, type FileHandle } from 'node:fs/promises';
import { basename } from 'node:path';

/*
 * Every file the daemon's worktree repair opens in a worktree root or a
 * reference repository (CAN-10303): `.gitignore`, the project config, and
 * the instruction files repair restores or aliases. Each open is
 * non-blocking and accepts only a regular file (a link to one is followed,
 * as the desktop follows it, except where the writer refuses links), and
 * each read is bounded. Each file is checked and read or written through one
 * descriptor, so a path swapped after the check never reaches a blocking open. A FIFO, socket or device planted there fails the repair at
 * once instead of holding it, and the mutation fence it holds, open.
 *
 * The repair path's opens, audited as a set:
 * - `.gitignore` read and write (root-files-node);
 * - instruction files: read, write, exclusive copy from the reference
 *   repository, and alias copy (root-files-node's ports);
 * - the project config, read in the root and the reference repository and
 *   written in the root without following a link, by core-daemon's own
 *   binding (`daemonRepairProjectConfig`) over these helpers.
 * Not files it opens: existence checks (`stat`, `access`, `readdir` of a
 * directory), `mkdir`, links (`lstat`, `readlink`, `symlink`, `link`, `rm`),
 * Git (worker processes), and the W5 rows (the W5 record port, under the
 * daemon's own data root).
 */

/** The most of one file the daemon's repair reads. */
export const REGULAR_FILE_MAX_BYTES = 8 * 1024 * 1024;

const READ_CHUNK_BYTES = 64 * 1024;

/** A repair file that is not a regular file, or is too large to read. */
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

/** A link refused as `O_NOFOLLOW` refuses one, so callers map it alike. */
function linkRefused(path: string): Error {
  return Object.assign(
    new Error(`ELOOP: too many symbolic links encountered, open '${path}'`),
    { code: 'ELOOP' },
  );
}

/** `path`'s own entry with exact identity, or `null` when absent. */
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

/** `path` opened without blocking, or refused unless it is a regular file. */
async function openRegular(path: string, flags: number): Promise<FileHandle> {
  let handle: FileHandle;
  try {
    handle = await open(path, flags | constants.O_NONBLOCK);
  } catch (error) {
    // A FIFO with no reader, opened to write.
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

/** Options for reading a regular file through {@link readRegularFile}. */
export interface ReadRegularFileOptions {
  /** Refuse symbolic links (`ELOOP`), matching `writeRegularFile`'s `noFollow`. */
  readonly noFollow?: boolean;
}

/**
 * A regular file's bytes and permission bits; rejects as `readFile` does
 * when it is absent. At most {@link REGULAR_FILE_MAX_BYTES} are read from the
 * open descriptor, so a file that grows after it is opened is refused, never
 * read past the cap.
 */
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

/** A regular file's UTF-8 text, read as {@link readRegularContent} reads it. */
export async function readRegularFile(
  path: string,
  options?: ReadRegularFileOptions,
): Promise<string> {
  return (await readRegularContent(path, options)).bytes.toString('utf8');
}

/** A regular file's text, or `null` when it is absent. */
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

/**
 * Writes `content` (text as UTF-8, bytes as they are) to a regular file,
 * creating it when absent. `exclusive` refuses an existing file (`EEXIST`),
 * as `COPYFILE_EXCL` does; `noFollow` refuses a link (`ELOOP`); `mode` sets
 * the file's permission bits. `removeOnFailure` removes a file this call
 * opened when the write fails, so no empty or partial file stays behind.
 * Content larger than {@link REGULAR_FILE_MAX_BYTES} is refused before the
 * file is opened, so repair never writes what its own reads would refuse.
 */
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
  // Where Node has no O_NOFOLLOW (Windows), a link is refused before the
  // open, as the desktop's config writer refuses one; and, stricter than the
  // desktop, the opened file is checked to be the one at `path` before
  // anything is truncated, so a link swapped in around the open is refused.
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

/**
 * Copies a regular file to `destination` as `fs.copyFile` does: its bytes
 * unchanged and its permission bits, written as `writeRegularFile` writes; a
 * copy that fails after opening `destination` removes it, as libuv's copy
 * does, so a later repair restores it instead of keeping a partial file.
 */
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

import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { isArchiveRelativePath } from '@canopy/protocol/canopy-core';

export const MAX_FILE_BYTES = 64 * 1024;
function sameFileIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}
/**
 * A POSIX path relative to a root, the rule the archive wire uses too: no
 * leading `/`, no drive, no `\`, no `:`, no empty, `.` or `..` part, no
 * control character, at most 2,048 characters.
 */
export function validRelativePath(value: string): boolean {
  return isArchiveRelativePath(value);
}
export function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}
/** Reject links at every component, including in-root aliases, to avoid cycles. */
export async function safePath(root: string, path: string): Promise<string> {
  if (!validRelativePath(path)) throw new Error('unsafe-path');
  const canonical = await realpath(root);
  let current = canonical;
  for (const part of path.split('/')) {
    current = join(current, part);
    const stat = await lstat(current);
    if (stat.isSymbolicLink()) throw new Error('unsafe-path');
    if (!contained(canonical, await realpath(current)))
      throw new Error('unsafe-path');
  }
  return current;
}
export type ConfinedWindow = 'full' | 'head' | 'tail';
/** Local to the read. Two windows may be combined only for the same revision. */
export interface BoundedWindow {
  readonly bytes: Buffer;
  readonly truncated: boolean;
  readonly revision: string;
  readonly fileSize: number;
}
export type ConfinedWindowResult =
  | {
      readonly state: 'present';
      readonly revision: string;
      readonly fileSize: number;
      readonly bytes: Uint8Array;
      readonly truncated: boolean;
    }
  | {
      readonly state:
        | 'absent'
        | 'root-changed'
        | 'root-unavailable'
        | 'too-large'
        | 'unavailable';
    }
  | {
      readonly state: 'unreadable';
      readonly reason: 'unsafe-path' | 'not-file' | 'io';
    };

/** The Windows host's native, root-handle-relative reader. */
export interface ConfinedWindowReader {
  readWindow(
    root: string,
    components: readonly string[],
    maxBytes: number,
    mode: ConfinedWindow,
  ): Promise<ConfinedWindowResult>;
}

export interface BoundedReadOptions {
  /** When supplied, use only native handles, even if the addon is unavailable. */
  readonly windowsFs?: () => ConfinedWindowReader;
  /**
   * Refuse a file with more than one hard link as an unsafe path: another
   * name for it may live outside the root, which no path check can see.
   */
  readonly singleLink?: boolean;
  /** Shared by sequential reads. Charge even a read whose final identity check fails. */
  readonly budget?: { remaining: number };
}
export async function readBounded(
  root: string,
  path: string,
  limit = MAX_FILE_BYTES,
): Promise<string> {
  return (await readBoundedBytes(root, path, limit)).toString('utf8');
}

/** Reads a whole file or a bounded preview, sharing a byte budget across calls. */
export async function readBoundedWindow(
  root: string,
  path: string,
  limit: number,
  mode: ConfinedWindow,
  signal?: AbortSignal,
  options?: BoundedReadOptions,
): Promise<BoundedWindow> {
  signal?.throwIfAborted();
  const budget = options?.budget;
  if (options?.windowsFs) {
    if (!validRelativePath(path)) throw new Error('unsafe-path');
    const bound = Math.min(limit, budget?.remaining ?? limit);
    const result = await options
      .windowsFs()
      .readWindow(root, path.split('/'), bound, mode);
    signal?.throwIfAborted();
    switch (result.state) {
      case 'present':
        if (budget) budget.remaining -= result.bytes.byteLength;
        return {
          bytes: Buffer.from(
            result.bytes.buffer,
            result.bytes.byteOffset,
            result.bytes.byteLength,
          ),
          truncated: result.truncated,
          revision: result.revision,
          fileSize: result.fileSize,
        };
      case 'absent':
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      case 'too-large':
        throw new Error('too-large');
      case 'unreadable':
        // A failed post-read check may have consumed the entire window.
        if (budget) budget.remaining -= bound;
        throw new Error(result.reason === 'io' ? 'unreadable' : 'unsafe-path');
      case 'root-changed':
        throw new Error('unsafe-path');
      default:
        throw new Error('reader-unavailable');
    }
  }
  const file = await safePath(root, path);
  const expected = await lstat(file, { bigint: true });
  if (expected.isSymbolicLink()) throw new Error('unsafe-path');
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const nonBlock = constants.O_NONBLOCK ?? 0;
  const handle = await open(file, constants.O_RDONLY | noFollow | nonBlock);
  let result: BoundedWindow;
  try {
    const before = await handle.stat({ bigint: true });
    if (!sameFileIdentity(before, expected)) throw new Error('changed');
    if (!before.isFile()) throw new Error('unsafe-path');
    if (options?.singleLink === true && before.nlink > 1n)
      throw new Error('unsafe-path');
    if (noFollow === 0) {
      const current = await lstat(file, { bigint: true });
      if (
        current.isSymbolicLink() ||
        !current.isFile() ||
        !sameFileIdentity(before, current)
      )
        throw new Error('changed');
    }
    const fileSize = Number(before.size);
    if (before.size < 0n || !Number.isSafeInteger(fileSize))
      throw new Error('too-large');
    if (mode === 'full' && fileSize > limit) throw new Error('too-large');
    const span = {
      start: mode === 'tail' ? Math.max(0, fileSize - limit) : 0,
      length: Math.min(fileSize, limit),
    };
    if (budget && span.length > budget.remaining) throw new Error('too-large');
    // Never probe past a prefix or the budget. The final stat still checks for growth.
    const probe =
      span.start + span.length === fileSize &&
      (!budget || span.length < budget.remaining);
    const data = Buffer.alloc(span.length + (probe ? 1 : 0));
    let length = 0;
    while (length < data.length) {
      signal?.throwIfAborted();
      const read = await handle.read(
        data,
        length,
        data.length - length,
        span.start + length,
      );
      if (read.bytesRead === 0) break;
      length += read.bytesRead;
      if (budget) budget.remaining -= read.bytesRead;
    }
    if (mode === 'full' && length > limit) throw new Error('too-large');
    const after = await handle.stat({ bigint: true });
    const reopened = await safePath(root, path)
      .then((resolved) => lstat(resolved, { bigint: true }))
      .catch(() => {
        throw new Error('changed');
      });
    if (
      reopened.isSymbolicLink() ||
      !sameFileIdentity(before, reopened) ||
      after.size !== reopened.size ||
      after.mtimeNs !== reopened.mtimeNs ||
      after.ctimeNs !== reopened.ctimeNs ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      length !== span.length
    )
      throw new Error('changed');
    result = {
      bytes: data.subarray(0, length),
      truncated: fileSize > length,
      revision: [
        before.dev,
        before.ino,
        before.size,
        before.mtimeNs,
        before.ctimeNs,
      ].join(':'),
      fileSize,
    };
  } finally {
    await handle.close();
  }
  signal?.throwIfAborted();
  return result;
}

export async function readBoundedBytes(
  root: string,
  path: string,
  limit = MAX_FILE_BYTES,
  signal?: AbortSignal,
  options?: BoundedReadOptions,
): Promise<Buffer> {
  const { bytes } = await readBoundedWindow(
    root,
    path,
    limit,
    'full',
    signal,
    options,
  );
  return bytes;
}

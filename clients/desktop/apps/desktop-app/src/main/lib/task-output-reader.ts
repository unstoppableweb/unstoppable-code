import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  open,
  readlink,
  realpath,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';

const TAIL_BYTES = 256 * 1024;
const TAIL_LINES = 2000;
const DELTA_BYTES = 64 * 1024;
const DELTA_LINES = 500;

export interface TaskOutputSlice {
  lines: string[];
  nextOffset: number;
  reset: boolean;
  truncated: boolean;
  /** `nextOffset` reaches the end of the file. */
  atEnd: boolean;
}

/**
 * The temp folders, resolved, and each extra root that is this user's own
 * folder rather than a link, kept as named below its resolved parent. That
 * parent is this user's or the system's, and only they can rename entries
 * in it (not writable by others, or sticky), so the root stays in place.
 */
async function tempRoots(extra: readonly string[]): Promise<string[]> {
  const uid = process.getuid?.();
  const own = async (root: string): Promise<string | null> => {
    const [entry, above] = await Promise.all([
      lstat(root),
      lstat(dirname(root)),
    ]);
    return entry.isDirectory() &&
      entry.uid === uid &&
      (entry.mode & 0o022) === 0 &&
      (above.uid === uid || above.uid === 0) &&
      ((above.mode & 0o022) === 0 || (above.mode & 0o1000) !== 0)
      ? join(await realpath(dirname(root)), basename(root))
      : null;
  };
  const roots = await Promise.all(
    [
      ...[tmpdir(), '/tmp', '/private/tmp'].map((root) => realpath(root)),
      ...extra.map(own),
    ].map((root) => root.catch(() => null)),
  );
  return roots.filter((root): root is string => root !== null);
}

/**
 * From the root down to `parent`, every folder is this user's and not
 * writable by its group or others, until one only this user can enter (the
 * root itself, as `claude-<uid>`, or a folder below it). So none can be
 * swapped between the check and the open. Without owners, as on Windows,
 * nothing is read (CAN-9163).
 */
async function foldersHeld(root: string, parent: string): Promise<boolean> {
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  const top = await lstat(root);
  if (top.uid === uid && (top.mode & 0o077) === 0) return true;
  const chain: string[] = [];
  for (let at = parent; at.length > root.length; at = dirname(at))
    chain.unshift(at);
  for (const at of chain) {
    const folder = await lstat(at);
    if (folder.uid !== uid || (folder.mode & 0o022) !== 0) return false;
    if ((folder.mode & 0o077) === 0) return true;
  }
  return true;
}

async function readAt(
  file: FileHandle,
  position: number,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.alloc(Math.max(0, length));
  const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
  return buffer.subarray(0, bytesRead);
}

/** Up to `maxLines` complete lines, and a last partial one when `final`. */
function takeLines(
  data: Buffer,
  maxLines: number,
  final: boolean,
): { lines: string[]; consumed: number } {
  const lines: string[] = [];
  let consumed = 0;
  while (lines.length < maxLines) {
    const end = data.indexOf(0x0a, consumed);
    if (end < 0) break;
    lines.push(data.toString('utf8', consumed, end).replace(/\r$/, ''));
    consumed = end + 1;
  }
  if (final && lines.length < maxLines && consumed < data.length) {
    lines.push(data.toString('utf8', consumed).replace(/\r$/, ''));
    consumed = data.length;
  }
  return { lines, consumed };
}

/**
 * A task's recorded output file (CAN-8752): its folder must resolve inside a
 * root, and the file opens `O_NOFOLLOW | O_NONBLOCK` and is read only as the
 * regular file checked (device and inode). Anything else reads as `null`,
 * and a file or folder that's gone or a link (ENOENT, ENOTDIR, ELOOP)
 * rejects, which the by-id handler answers as `not_found` too. `final` (the
 * task ended) also returns a last unfinished line.
 */
export async function readTaskOutputFile(
  outputFile: string,
  fromOffset: number | undefined,
  final: boolean,
  /** Folders this computer itself names as output roots (CAN-9017). */
  extraRoots: readonly string[] = [],
): Promise<TaskOutputSlice | null> {
  if (!isAbsolute(outputFile)) return null;
  const folder = dirname(outputFile);
  const [parent, roots] = await Promise.all([
    realpath(folder),
    tempRoots(extraRoots),
  ]);
  const root = roots.find(
    (candidate) => parent === candidate || parent.startsWith(candidate + sep),
  );
  if (root === undefined || !(await foldersHeld(root, parent))) return null;
  const resolved = join(parent, basename(outputFile));
  const entry = await lstat(resolved);
  if (!entry.isFile() || entry.uid !== process.getuid?.()) return null;
  const file = await open(
    resolved,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    const opened = await file.stat();
    if (
      !opened.isFile() ||
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino ||
      (await realpath(folder)) !== parent ||
      // Where the open file really is, even through a swap and back.
      (hostOperatingSystem() === 'linux' &&
        (await readlink(`/proc/self/fd/${file.fd}`)) !== resolved)
    )
      return null;
    const { size } = opened;
    const reset = fromOffset !== undefined && fromOffset > size;
    if (fromOffset === undefined || reset) {
      const start = Math.max(0, size - TAIL_BYTES);
      const data = await readAt(file, start, size - start);
      // A tail starting mid-line starts at its first whole line, if one follows.
      const [before] = start > 0 ? await readAt(file, start - 1, 1) : [0x0a];
      const first = data.indexOf(0x0a) + 1;
      const skip =
        before !== 0x0a && first > 0 && data.indexOf(0x0a, first) >= 0
          ? first
          : 0;
      const tail = takeLines(data.subarray(skip), Infinity, final);
      const nextOffset = start + skip + tail.consumed;
      return {
        lines: tail.lines.slice(-TAIL_LINES),
        nextOffset,
        reset,
        truncated: start + skip > 0 || tail.lines.length > TAIL_LINES,
        atEnd: nextOffset >= size,
      };
    }
    const data = await readAt(file, fromOffset, DELTA_BYTES);
    const end = fromOffset + data.length;
    let { lines, consumed } = takeLines(
      data,
      DELTA_LINES,
      final && end >= size,
    );
    // A line longer than a reply still moves on, short of a split character.
    if (consumed === 0 && data.length === DELTA_BYTES) {
      let lead = data.length - 1;
      while (lead > data.length - 4 && ((data[lead] ?? 0) & 0xc0) === 0x80)
        lead--;
      const first = data[lead] ?? 0;
      const width =
        first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
      consumed = lead + width > data.length ? lead : data.length;
      lines = [data.toString('utf8', 0, consumed)];
    }
    const nextOffset = fromOffset + consumed;
    return {
      lines,
      nextOffset,
      reset,
      truncated:
        nextOffset < size && (lines.length >= DELTA_LINES || end < size),
      atEnd: nextOffset >= size,
    };
  } finally {
    await file.close();
  }
}

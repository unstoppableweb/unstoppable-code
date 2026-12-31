import { createHash } from 'node:crypto';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { FileHandle } from 'node:fs/promises';
import { openConfinedOutputFile } from '@canopy/core-runtime/node/worktree/activity-full-output';

const TAIL_BYTES = 256 * 1024;
const TAIL_LINES = 2000;
const DELTA_BYTES = 64 * 1024;
const DELTA_LINES = 500;

export interface TaskOutputSlice {
  lines: string[];
  nextOffset: number;
  reset: boolean;
  truncated: boolean;
  /**
   * `nextOffset` reaches the end of the file as it stands at the read, or
   * only a last line kept back follows (CAN-8752).
   */
  atEnd: boolean;
  /**
   * The page starts at a line's start and ends at a line's end or the file's
   * end, so no value in it is cut at either edge (CAN-8752).
   */
  wholeLines: boolean;
  /**
   * The file this read came from: its path, device and inode, opaque. A
   * replaced file has another; one deleted and recreated on a reused inode
   * keeps it (CAN-9783).
   */
  generation: string;
}

/** Sixteen hex digits naming an output file as it was opened (CAN-9783). */
export const TASK_OUTPUT_GENERATION = /^[0-9a-f]{16}$/;

function generationOf(path: string, dev: number, ino: number): string {
  return createHash('sha256')
    .update(`${path}\0${dev}\0${ino}`)
    .digest('hex')
    .slice(0, 16);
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
 * Whether a page's last line stops where the file still goes on, so it may
 * be cut: a byte past the page, from the same read, follows (CAN-8752).
 */
function cutAtEnd(data: Buffer, consumed: number, more: boolean): boolean {
  return more && consumed === data.length && data[data.length - 1] !== 0x0a;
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
  /**
   * Keep a finished task's unterminated last line back, as for a paired
   * window: finishing doesn't seal the file, so that line may be cut
   * (CAN-8752).
   */
  holdLastLine = false,
  /**
   * The file `fromOffset` was read from. Another file under the same task
   * reads from its start, as a reset (CAN-9783).
   */
  fromGeneration?: string,
): Promise<TaskOutputSlice | null> {
  const lastLine = final && !holdLastLine;
  // Nothing follows the page in the same read but, once the task ended, a
  // last line kept back: the end as the file stands now, not at open.
  const settled = (rest: Buffer, more: boolean): boolean =>
    !more &&
    (rest.length === 0 || (final && holdLastLine && !rest.includes(0x0a)));
  // The confined open is shared with the full-output read and the poller
  // (CAN-10386).
  const opened = await openConfinedOutputFile(outputFile, {
    os: hostOperatingSystem(),
    extraRoots,
  });
  if (opened === null) return null;
  const { file, resolved, size } = opened;
  try {
    const generation = generationOf(resolved, opened.dev, opened.ino);
    const reset =
      fromOffset !== undefined &&
      (fromOffset > size ||
        (fromGeneration !== undefined && fromGeneration !== generation));
    if (fromOffset === undefined || reset) {
      const start = Math.max(0, size - TAIL_BYTES);
      // The byte before the tail comes in the same read as the tail, so both
      // describe the same contents (CAN-8752).
      const lead = start > 0 ? 1 : 0;
      const length = size - start;
      const read = await readAt(file, start - lead, lead + length + 1);
      const data = read.subarray(lead, lead + length);
      const more = read.length > lead + length;
      // A tail starting mid-line starts at its first whole line, if one follows.
      const before = lead === 0 ? 0x0a : read[0];
      const first = data.indexOf(0x0a) + 1;
      const skip =
        before !== 0x0a && first > 0 && data.indexOf(0x0a, first) >= 0
          ? first
          : 0;
      const tail = takeLines(data.subarray(skip), Infinity, lastLine && !more);
      const nextOffset = start + skip + tail.consumed;
      return {
        lines: tail.lines.slice(-TAIL_LINES),
        nextOffset,
        reset,
        truncated: start + skip > 0 || tail.lines.length > TAIL_LINES,
        atEnd: settled(data.subarray(skip + tail.consumed), more),
        wholeLines:
          (before === 0x0a || skip > 0) &&
          !cutAtEnd(data, skip + tail.consumed, more),
        generation,
      };
    }
    // The byte before the page comes in the same read as the page (CAN-8752).
    const lead = fromOffset > 0 ? 1 : 0;
    const read = await readAt(file, fromOffset - lead, lead + DELTA_BYTES + 1);
    const data = read.subarray(lead, lead + DELTA_BYTES);
    const more = read.length > lead + DELTA_BYTES;
    let wholeLines = lead === 0 || read[0] === 0x0a;
    let { lines, consumed } = takeLines(data, DELTA_LINES, lastLine && !more);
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
      wholeLines = false;
    }
    const nextOffset = fromOffset + consumed;
    if (cutAtEnd(data, consumed, more)) wholeLines = false;
    const atEnd = settled(data.subarray(consumed), more);
    return {
      lines,
      nextOffset,
      reset,
      truncated: !atEnd && (lines.length >= DELTA_LINES || more),
      atEnd,
      wholeLines,
      generation,
    };
  } finally {
    await file.close();
  }
}

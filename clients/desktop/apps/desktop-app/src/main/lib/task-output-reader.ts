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
  atEnd: boolean;
  wholeLines: boolean;
  generation: string;
}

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

function cutAtEnd(data: Buffer, consumed: number, more: boolean): boolean {
  return more && consumed === data.length && data[data.length - 1] !== 0x0a;
}

export async function readTaskOutputFile(
  outputFile: string,
  fromOffset: number | undefined,
  final: boolean,
  extraRoots: readonly string[] = [],
  holdLastLine = false,
  fromGeneration?: string,
): Promise<TaskOutputSlice | null> {
  const lastLine = final && !holdLastLine;
  const settled = (rest: Buffer, more: boolean): boolean =>
    !more &&
    (rest.length === 0 || (final && holdLastLine && !rest.includes(0x0a)));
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
      const lead = start > 0 ? 1 : 0;
      const length = size - start;
      const read = await readAt(file, start - lead, lead + length + 1);
      const data = read.subarray(lead, lead + length);
      const more = read.length > lead + length;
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
    const lead = fromOffset > 0 ? 1 : 0;
    const read = await readAt(file, fromOffset - lead, lead + DELTA_BYTES + 1);
    const data = read.subarray(lead, lead + DELTA_BYTES);
    const more = read.length > lead + DELTA_BYTES;
    let wholeLines = lead === 0 || read[0] === 0x0a;
    let { lines, consumed } = takeLines(data, DELTA_LINES, lastLine && !more);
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

import { open, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import {
  STEP_LOG_OMITTED_LINE,
  STEP_LOG_READ_MAX_BYTES,
} from '../../../pipelines/step-log-tail';
import type {
  StepLogReadOptions,
  StepLogReadResult,
  StepOutputLogPosition,
} from '../../../types/pipeline';

const MAX_TRACKED_LOG_FILES = 4096;

const committedGenerations = new Map<string, number>();
let lastGeneration = 0;

function registryKey(logFile: string): string {
  return path.resolve(logFile);
}

export function invalidateStepLogGeneration(logFile: string): void {
  committedGenerations.delete(registryKey(logFile));
}

function commitStepLogGeneration(logFile: string): number {
  lastGeneration += 1;
  const key = registryKey(logFile);
  committedGenerations.delete(key);
  committedGenerations.set(key, lastGeneration);
  while (committedGenerations.size > MAX_TRACKED_LOG_FILES) {
    const oldest = committedGenerations.keys().next();
    if (oldest.done) break;
    committedGenerations.delete(oldest.value);
  }
  return lastGeneration;
}

export function getStepLogGeneration(logFile: string): number | undefined {
  return committedGenerations.get(registryKey(logFile));
}

export class StepLogPositionCursor {
  private nextOffset: number;

  constructor(
    readonly generation: number,
    baseOffset: number,
  ) {
    this.nextOffset = baseOffset;
  }

  claim(data: string): StepOutputLogPosition {
    const byteLength = Buffer.byteLength(data, 'utf8');
    const position: StepOutputLogPosition = {
      generation: this.generation,
      offset: this.nextOffset,
      byteLength,
    };
    this.nextOffset += byteLength;
    return position;
  }
}

export async function openAppendingStepLogCursor(
  logFile: string,
): Promise<StepLogPositionCursor | undefined> {
  try {
    const { size } = await stat(logFile);
    return new StepLogPositionCursor(commitStepLogGeneration(logFile), size);
  } catch {
    return undefined;
  }
}

export async function resetStepLogForPositionedWriter(
  logFile: string,
): Promise<StepLogPositionCursor> {
  invalidateStepLogGeneration(logFile);
  await writeFile(logFile, '', 'utf8');
  return new StepLogPositionCursor(commitStepLogGeneration(logFile), 0);
}

export function commitWholeStepLog(
  logFile: string,
  content: string,
): StepOutputLogPosition {
  return new StepLogPositionCursor(commitStepLogGeneration(logFile), 0).claim(
    content,
  );
}

export function completeUtf8PrefixLength(bytes: Uint8Array): number {
  const end = bytes.length;
  let index = end - 1;
  let continuationBytes = 0;
  while (
    index >= 0 &&
    continuationBytes < 3 &&
    (bytes[index] & 0xc0) === 0x80
  ) {
    index -= 1;
    continuationBytes += 1;
  }
  if (index < 0) return end;
  const lead = bytes[index];
  const expected =
    (lead & 0xe0) === 0xc0
      ? 2
      : (lead & 0xf0) === 0xe0
        ? 3
        : (lead & 0xf8) === 0xf0
          ? 4
          : 1;
  return end - index < expected ? index : end;
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === 'ENOENT'
  );
}

function toLines(content: string): string[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function wholeLineStart(tail: Uint8Array): number {
  const next = tail.indexOf(0x0a) + 1;
  if (next > 0 && next < tail.length) return next;
  let index = 0;
  while (index < 3 && (tail[index] & 0xc0) === 0x80) index += 1;
  return index;
}

async function readLogEnd(
  logFile: string,
  maxBytes: number,
): Promise<{ bytes: Buffer; start: number }> {
  const file = await open(logFile, 'r');
  try {
    const { size } = await file.stat();
    if (size <= maxBytes) return { bytes: await file.readFile(), start: 0 };
    const tailStart = size - maxBytes;
    const buffer = Buffer.allocUnsafe(maxBytes);
    let length = 0;
    while (length < maxBytes) {
      const { bytesRead } = await file.read(
        buffer,
        length,
        maxBytes - length,
        tailStart + length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const tail = buffer.subarray(0, length);
    const lineStart = wholeLineStart(tail);
    return { bytes: tail.subarray(lineStart), start: tailStart + lineStart };
  } finally {
    await file.close();
  }
}

export async function readStepLogFile(
  logFile: string,
  options: StepLogReadOptions = {},
  maxBytes = STEP_LOG_READ_MAX_BYTES,
): Promise<StepLogReadResult> {
  const generationBefore = getStepLogGeneration(logFile);
  let bytes: Buffer;
  let start: number;
  try {
    ({ bytes, start } = await readLogEnd(logFile, maxBytes));
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
    return options.format === 'text'
      ? { lines: [], text: '', byteLength: 0 }
      : { lines: [], byteLength: 0 };
  }
  const generationAfter = getStepLogGeneration(logFile);
  const generation =
    generationBefore !== undefined && generationBefore === generationAfter
      ? { generation: generationBefore }
      : {};

  if (options.format === 'text') {
    const end = completeUtf8PrefixLength(bytes);
    const text = bytes.toString('utf8', 0, end);
    return {
      lines: [],
      text: start > 0 ? `${STEP_LOG_OMITTED_LINE}\n${text}` : text,
      byteLength: start + end,
      ...generation,
    };
  }
  const lines = toLines(bytes.toString('utf8'));
  return {
    lines: start > 0 ? [STEP_LOG_OMITTED_LINE, ...lines] : lines,
    byteLength: start + bytes.length,
    ...generation,
  };
}

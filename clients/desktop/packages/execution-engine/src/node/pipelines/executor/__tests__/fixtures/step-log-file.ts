import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  StepLogReadResult,
  StepOutputLogPosition,
} from '../../../../../types/pipeline';
import {
  openAppendingStepLogCursor,
  readStepLogFile,
} from '../../step-log-positions';

/** A step log on disk with a live writer, for tests outside Node code. */
export interface StepLogFile {
  /** Places `text` after everything claimed before, as its writer does. */
  claim: (text: string) => StepOutputLogPosition;
  /** Writes all of `text`, or its first `byteLength` bytes. */
  append: (text: string, byteLength?: number) => Promise<void>;
  read: (maxBytes: number) => Promise<StepLogReadResult>;
  remove: () => Promise<void>;
}

export async function createStepLogFile(content: string): Promise<StepLogFile> {
  const directory = await mkdtemp(join(tmpdir(), 'step-log-file-'));
  const file = join(directory, 'build--compile.log');
  await writeFile(file, content);
  const cursor = await openAppendingStepLogCursor(file);
  if (!cursor) throw new Error('The log was not measured');
  return {
    claim: (text) => cursor.claim(text),
    append: (text, byteLength) =>
      appendFile(file, Buffer.from(text).subarray(0, byteLength)),
    read: (maxBytes) => readStepLogFile(file, { format: 'text' }, maxBytes),
    remove: () => rm(directory, { recursive: true, force: true }),
  };
}

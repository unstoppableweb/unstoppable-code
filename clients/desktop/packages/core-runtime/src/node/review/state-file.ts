import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  assertAdmittedWriter,
  STORAGE_OWNERSHIP,
  type StorageWriterPrincipal,
} from '../../storage';
export { readReviewStateText } from './state-text-read';

function assertStateWriter(writer: StorageWriterPrincipal): void {
  assertAdmittedWriter(
    'code_review_state',
    writer,
    'packages/core-runtime/src/node/review/state-file.ts',
    STORAGE_OWNERSHIP,
  );
}

const writeLocks = new Map<string, Promise<void>>();

export async function withReviewStateLock<T>(
  statePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = writeLocks.get(statePath) ?? Promise.resolve();
  let release = (): void => undefined;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  writeLocks.set(statePath, next);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (writeLocks.get(statePath) === next) {
      writeLocks.delete(statePath);
    }
  }
}

export async function writeReviewStateText(
  statePath: string,
  content: string,
  writer: StorageWriterPrincipal = 'electron_main',
): Promise<void> {
  assertStateWriter(writer);
  const directory = dirname(statePath);
  await mkdir(directory, { recursive: true });
  const tempPath = join(
    directory,
    `.${basename(statePath)}.${randomUUID()}.tmp`,
  );
  try {
    await writeFile(tempPath, content, 'utf8');
    await rename(tempPath, statePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export async function removeReviewState(
  statePath: string,
  writer: StorageWriterPrincipal = 'electron_main',
): Promise<void> {
  assertStateWriter(writer);
  await rm(statePath, { force: true });
}

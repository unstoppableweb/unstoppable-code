import { lstat, open, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';

import { isRecord } from '../w5/commit-log/is-record';
import { newestDamagedCopy } from '../damaged-copies';
import { PREFERENCES_FLIP_ENVELOPE_VERSION } from './document';
import {
  documentGeneration,
  type PreferencesGenerationRead,
} from './generation';

export { PREFERENCES_FLIP_ENVELOPE_VERSION };

export const FLIP_BACKUP_READ_LIMIT_BYTES = 4 * 1024 * 1024;

export interface FlipBackupRestore {
  readonly text: string;
  readonly primaryText: string;
  readonly backupPath: string;
  readonly generation: number;
}

export interface FlipBackupRestoreInput {
  readonly directory: string;
  readonly backupPrefix: string;
  readonly primaryText: string;
  readonly readGeneration: () => Promise<PreferencesGenerationRead>;
  readonly served?: FlipBackupRestore;
}

function parse(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function findFlipBackupRestore(
  input: FlipBackupRestoreInput,
): Promise<FlipBackupRestore | null> {
  if (parse(input.primaryText)?.version !== 1) return null;
  const backupPath = await newestDamagedCopy({
    directory: input.directory,
    prefix: input.backupPrefix,
    suffix: '.json',
    uniqueTail: true,
  });
  if (backupPath === undefined) return null;
  if (
    input.served?.backupPath === backupPath &&
    input.served.primaryText === input.primaryText
  )
    return input.served;
  const text = await readContainedBackup(input.directory, backupPath);
  const backup = text === null ? null : parse(text);
  if (
    backup?.version !== PREFERENCES_FLIP_ENVELOPE_VERSION ||
    !isRecord(backup.preferences) ||
    !isVersionResetMark(backup.__error)
  )
    return null;
  const generation = documentGeneration(backup);
  if (generation === null) return null;
  const recorded = await input.readGeneration();
  if (recorded.status !== 'ok' || generation !== recorded.generation)
    return null;
  return {
    text: JSON.stringify(
      {
        version: PREFERENCES_FLIP_ENVELOPE_VERSION,
        generation,
        preferences: backup.preferences,
      },
      null,
      2,
    ),
    primaryText: input.primaryText,
    backupPath,
    generation,
  };
}

function isVersionResetMark(mark: unknown): boolean {
  return (
    isRecord(mark) &&
    mark.reason === 'version' &&
    mark.actualVersion === PREFERENCES_FLIP_ENVELOPE_VERSION
  );
}

async function readContainedBackup(
  directory: string,
  path: string,
): Promise<string | null> {
  try {
    const entry = await lstat(path, { bigint: true });
    if (!entry.isFile() || entry.size > FLIP_BACKUP_READ_LIMIT_BYTES)
      return null;
    const [root, real] = await Promise.all([
      realpath(directory),
      realpath(path),
    ]);
    if (dirname(real) !== root) return null;
    const handle = await open(path, 'r');
    try {
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isFile() ||
        opened.dev !== entry.dev ||
        opened.ino !== entry.ino ||
        opened.size > FLIP_BACKUP_READ_LIMIT_BYTES
      )
        return null;
      const size = Number(opened.size);
      const buffer = Buffer.alloc(size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(
          buffer,
          length,
          buffer.length - length,
          length,
        );
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      return length > size ? null : buffer.toString('utf8', 0, length);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

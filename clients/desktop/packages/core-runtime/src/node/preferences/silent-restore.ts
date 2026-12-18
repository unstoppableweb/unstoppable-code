import { lstat, open, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';

import { isRecord } from '../w5/commit-log/is-record';
import { newestDamagedCopy } from '../damaged-copies';
import { PREFERENCES_FLIP_ENVELOPE_VERSION } from './document';
import {
  documentGeneration,
  type PreferencesGenerationRead,
} from './generation';

/*
 * The silent restore after a downgrade reset (CAN-8052, CAN-5722 slice R,
 * r4 section 5.2). Only a flip build writes envelope version 2, and only a
 * build from v1.16.1 or older resets a version 2 file: it backs up the
 * parsed envelope as a `preferences.backup-*` copy, writes version 1
 * defaults and never touches the generation record. A later save by a build
 * that does bump the record leaves that copy behind it. The rule needs no
 * owner record, and the daemon document applies it on every primary read, so
 * it also catches a reset made while the daemon runs.
 */

export { PREFERENCES_FLIP_ENVELOPE_VERSION };

/**
 * The largest backup the restore reads. The primary has no read bound of its
 * own; a real family is tens of kilobytes.
 */
export const FLIP_BACKUP_READ_LIMIT_BYTES = 4 * 1024 * 1024;

export interface FlipBackupRestore {
  /** The primary text to serve: the backup's preferences as a version 2 envelope. */
  readonly text: string;
  /** The version 1 primary, as stored, this restore replaces. */
  readonly primaryText: string;
  readonly backupPath: string;
  readonly generation: number;
}

export interface FlipBackupRestoreInput {
  /** The folder holding the primary and its backups. */
  readonly directory: string;
  readonly backupPrefix: string;
  /** The primary as stored. */
  readonly primaryText: string;
  readonly readGeneration: () => Promise<PreferencesGenerationRead>;
  /**
   * The restore this reader served last. It stands while the primary and the
   * newest backup are unchanged: a save of the restored preferences raises
   * the generation record before it replaces the primary, and a read between
   * the two must not serve the reset.
   */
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

/**
 * The restore to serve instead of a version 1 primary: when the newest
 * backup is a regular file directly in the data folder, no larger than the
 * read limit, carrying the mark an older build's version reset of a version 2
 * file leaves, and a version 2 envelope whose generation equals the
 * generation record's. An absent or unreadable record serves nothing.
 * Otherwise null, and the version 1 data stays.
 */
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
  // Backups are written once under unique names, so the path names the bytes.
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

/** The mark an older build leaves on its backup of a version 2 file it reset. */
function isVersionResetMark(mark: unknown): boolean {
  return (
    isRecord(mark) &&
    mark.reason === 'version' &&
    mark.actualVersion === PREFERENCES_FLIP_ENVELOPE_VERSION
  );
}

/**
 * The backup's text when it is a regular file, not a link, directly in
 * `directory` once both are resolved, and no larger than the read limit,
 * read through one handle checked to be that same file. Otherwise null.
 */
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
    // path.dirname splits on both separators on Windows.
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
      // One byte past the stated size, so a file grown since reads as cut.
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

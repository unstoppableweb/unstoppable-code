import { randomBytes } from 'node:crypto';
import { lstat, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join, posix } from 'node:path';

import type { StorageOwnershipRow } from '../../storage/writer-authority';
import { whenMissing } from '../file-set-backup';
import { isRecord } from '../w5/commit-log/is-record';
import { isMissingDocumentError } from './document';
import { PREFERENCES_BACKUPS_FOLDER, PREFERENCES_FAMILY_FILES } from './family';
import { backupPreferences } from './preferences-backup';
import { PREFERENCES_FLIP_ENVELOPE_VERSION } from './silent-restore';

/*
 * The copy of the preferences family taken before a build first saves it at
 * envelope version 2 while Electron main still writes it (CAN-8422). One
 * copy, under its own name in the backups folder, never replaced and never
 * deleted by this release: the rotating `preferences.backup-*` prune and the
 * owner flip's `discardUncitedCopies` match neither its folder nor its name.
 * Its record is not persisted; `namespace-backup.json` is the owner flip's.
 */

/** `pre-format-v2-<stamp>-<random>`, directly under the backups folder. */
export const PRE_FORMAT_V2_COPY = /^pre-format-v2-\d{8}T\d{9}Z-[0-9a-f]{8}$/;

/**
 * The same copy while it is taken. It gets its final name only once it is
 * verified, so a copy cut short by a crash is never taken for a finished one.
 */
const PRE_FORMAT_V2_STAGING_PREFIX = 'pre-format-v2-staging-';
const PRE_FORMAT_V2_STAGING =
  /^pre-format-v2-staging-\d{8}T\d{9}Z-[0-9a-f]{8}$/;
/** A staging folder a crash left, or the restore-test scratch beside it. */
const PRE_FORMAT_V2_LEFTOVER =
  /^pre-format-v2-staging-\d{8}T\d{9}Z-[0-9a-f]{8}(\.restore-test-[0-9a-f-]{36})?$/;

/** Trusted host proof for this copy: only its own names under the data root. */
export function isPreFormatV2CopyPath(dataRootRelativePath: string): boolean {
  const name = posix.basename(dataRootRelativePath);
  return (
    posix.dirname(dataRootRelativePath) === PREFERENCES_BACKUPS_FOLDER &&
    (PRE_FORMAT_V2_COPY.test(name) || PRE_FORMAT_V2_STAGING.test(name))
  );
}

export interface PreFormatV2BackupOptions {
  readonly dataRoot: string;
  /** The host's folder flush; any answer but `flushed` fails the copy. */
  readonly syncDirectory: (path: string) => Promise<'flushed' | 'unsupported'>;
  /** Host fact: a file flush needs a handle opened for writing (Windows). */
  readonly flushRequiresWriteHandle: boolean;
  /** Trusted host proof that a path is outside every checkout. */
  readonly isOutsideCheckouts: (dataRootRelativePath: string) => boolean;
  /** Trusted composition only; defaults to the compiled ownership rows. */
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly clock?: () => number;
}

export type PreFormatV2BackupOutcome =
  /** An earlier save already took the copy. */
  | { readonly kind: 'kept'; readonly backupPath: string }
  /** The primary is already version 2, or nothing is stored to convert. */
  | { readonly kind: 'not-needed'; readonly reason: 'version-2' | 'fresh' }
  | { readonly kind: 'taken'; readonly backupPath: string }
  | { readonly kind: 'failed'; readonly error: unknown };

function backupsFolder(dataRoot: string): string {
  return join(dataRoot, ...PREFERENCES_BACKUPS_FOLDER.split(posix.sep));
}

async function backupNames(dataRoot: string): Promise<string[]> {
  try {
    return await readdir(backupsFolder(dataRoot));
  } catch (error) {
    if (isMissingDocumentError(error)) return [];
    throw error;
  }
}

/** Clears what a copy cut short left, then finds the finished copy, if any. */
async function existingCopy(dataRoot: string): Promise<string | undefined> {
  const names = await backupNames(dataRoot);
  for (const leftover of names)
    if (PRE_FORMAT_V2_LEFTOVER.test(leftover))
      // eslint-disable-next-line admitted-writers/no-unadmitted-write -- removes only a pre-format-v2-staging-* folder under backups/preferences that a crash left, never a row file; remove when preferences-backup.ts takes copies under a staging name itself.
      await rm(join(backupsFolder(dataRoot), leftover), {
        recursive: true,
        force: true,
      });
  const name = names
    .filter((entry) => PRE_FORMAT_V2_COPY.test(entry))
    .sort()[0];
  return name === undefined
    ? undefined
    : `${PREFERENCES_BACKUPS_FOLDER}/${name}`;
}

async function storedPrimaryIsVersion2(dataRoot: string): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(join(dataRoot, 'preferences.json'), 'utf8');
  } catch (error) {
    if (isMissingDocumentError(error)) return false;
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return (
      isRecord(parsed) && parsed.version === PREFERENCES_FLIP_ENVELOPE_VERSION
    );
  } catch {
    return false;
  }
}

async function hasFamilyFile(dataRoot: string): Promise<boolean> {
  for (const name of PREFERENCES_FAMILY_FILES)
    if (
      (await lstat(join(dataRoot, name)).catch(whenMissing(undefined))) !==
      undefined
    )
      return true;
  return false;
}

/**
 * Takes the pre-format-v2 copy unless one exists, the stored primary is
 * already version 2, or no family file is stored. Call it with the family's
 * writer stopped, inside a save before the generation record moves. Never
 * throws: a failure is returned, and the caller's save goes on.
 */
export async function backUpBeforeFormatV2(
  options: PreFormatV2BackupOptions,
): Promise<PreFormatV2BackupOutcome> {
  const { dataRoot } = options;
  const clock = options.clock ?? Date.now;
  try {
    const kept = await existingCopy(dataRoot);
    if (kept !== undefined) return { kind: 'kept', backupPath: kept };
    if (await storedPrimaryIsVersion2(dataRoot))
      return { kind: 'not-needed', reason: 'version-2' };
    if (!(await hasFamilyFile(dataRoot)))
      return { kind: 'not-needed', reason: 'fresh' };
    const stamp = new Date(clock()).toISOString().replace(/[-:.]/g, '');
    const id = `${stamp}-${randomBytes(4).toString('hex')}`;
    const record = await backupPreferences({
      dataRoot,
      name: `${PRE_FORMAT_V2_STAGING_PREFIX}${id}`,
      isOutsideCheckouts: options.isOutsideCheckouts,
      syncDirectory: options.syncDirectory,
      flushRequiresWriteHandle: options.flushRequiresWriteHandle,
      quiesce: (operation) => operation(),
      ...(options.ownership && { ownership: options.ownership }),
      clock,
    });
    const backupPath = `${PREFERENCES_BACKUPS_FOLDER}/pre-format-v2-${id}`;
    // eslint-disable-next-line admitted-writers/no-unadmitted-write -- renames this call's own verified copy under backups/preferences to its final name, never a row file; remove when preferences-backup.ts takes copies under a staging name itself.
    await rename(
      join(dataRoot, ...record.backupPath.split(posix.sep)),
      join(dataRoot, ...backupPath.split(posix.sep)),
    );
    if ((await options.syncDirectory(backupsFolder(dataRoot))) !== 'flushed')
      throw new Error('The backups folder was not flushed after the rename.');
    return { kind: 'taken', backupPath };
  } catch (error) {
    return { kind: 'failed', error };
  }
}

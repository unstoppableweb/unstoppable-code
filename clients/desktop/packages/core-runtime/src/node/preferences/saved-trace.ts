import type { Dirent } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  backupRecordReference,
  namespaceBackupRecordPath,
  ownerFlipRecordPath,
} from '../../storage/owner-records';
import { fileSetDigest, whenMissing } from '../file-set-backup';
import { isRecord } from '../w5/commit-log/is-record';
import {
  PREFERENCES_BACKUPS_FOLDER,
  PREFERENCES_NAMESPACE_ID,
  PREFERENCES_OWNER_RECORDS_FOLDER,
} from './family';

const PREFERENCES_FILE =
  /^(?:(?:client-)?preferences\.|preference-outbox\.json(?:\.damaged-.+)?$)/;

const UNFINISHED_RECORD =
  /^(?:owner-flip|namespace-backup)\.json\.[0-9a-f-]{36}\.tmp$/;

const DIGEST_OF_NO_PREFERENCES = fileSetDigest({
  kind: 'directory',
  directories: [],
  files: [],
});

const entriesIn = (folder: string): Promise<Dirent[]> =>
  readdir(folder, { withFileTypes: true }).catch(whenMissing<Dirent[]>([]));

async function hasSavedCopy(dataRoot: string): Promise<boolean> {
  const backups = join(dataRoot, PREFERENCES_BACKUPS_FOLDER);
  for (const copy of await entriesIn(backups))
    if (
      !copy.isDirectory() ||
      (await entriesIn(join(backups, copy.name))).length > 0
    )
      return true;
  return false;
}

function recordsNoPreferences(path: string, record: unknown): boolean {
  if (!isRecord(record)) return false;
  switch (path) {
    case namespaceBackupRecordPath(PREFERENCES_NAMESPACE_ID):
      return (
        isRecord(record.verifiedBy) &&
        record.verifiedBy.digest === DIGEST_OF_NO_PREFERENCES
      );
    case ownerFlipRecordPath(PREFERENCES_NAMESPACE_ID):
      return (
        record.toOwner === 'daemon' &&
        record.backupRecord ===
          backupRecordReference(
            PREFERENCES_NAMESPACE_ID,
            DIGEST_OF_NO_PREFERENCES,
          )
      );
    default:
      return false;
  }
}

async function hasOwnerOfSavedPreferences(dataRoot: string): Promise<boolean> {
  for (const { name } of await entriesIn(
    join(dataRoot, PREFERENCES_OWNER_RECORDS_FOLDER),
  )) {
    if (UNFINISHED_RECORD.test(name)) continue;
    const path = `${PREFERENCES_OWNER_RECORDS_FOLDER}/${name}`;
    const record: unknown = JSON.parse(
      await readFile(join(dataRoot, path), 'utf8'),
    );
    if (!recordsNoPreferences(path, record)) return true;
  }
  return false;
}

export async function mayHaveSavedPreferences(
  dataRoot: string,
): Promise<boolean> {
  try {
    return (
      (await readdir(dataRoot)).some((name) => PREFERENCES_FILE.test(name)) ||
      (await hasSavedCopy(dataRoot)) ||
      (await hasOwnerOfSavedPreferences(dataRoot))
    );
  } catch {
    return true;
  }
}

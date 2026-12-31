import { storageRecordsFolder } from '../../storage/owner-records';

export const PREFERENCES_NAMESPACE_ID = 'preferences';

export const PREFERENCES_FAMILY_FILES = [
  'preferences.json.usage-data-denied.json',
  'preferences.generation.json',
  'preferences.last-good.json',
  'preferences.json',
] as const;

export const PREFERENCES_BACKUPS_FOLDER = 'backups/preferences';

export const PREFERENCES_OWNER_RECORDS_FOLDER = storageRecordsFolder(
  PREFERENCES_NAMESPACE_ID,
);

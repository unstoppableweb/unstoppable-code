import { isRecord } from '../w5/commit-log/is-record';

export const PREFERENCES_FLIP_ENVELOPE_VERSION = 2;

export type PreferencesDocumentSlot = 'primary' | 'lastGood' | 'generation';

export interface PreferencesDocument {
  readonly key: string;
  readText(slot: PreferencesDocumentSlot): Promise<string>;
  readStoredText?(slot: PreferencesDocumentSlot): Promise<string>;
  exists(slot: 'primary' | 'lastGood'): Promise<boolean>;
  install(slot: PreferencesDocumentSlot, content: string): Promise<void>;
  ensureFolder(): Promise<void>;
  slotPath(slot: PreferencesDocumentSlot): string;
  backupLocation(stamp: string): string;
  installBackup(location: string, content: string): Promise<void>;
  pruneBackups(): Promise<void>;
}

export interface PreferencesLog {
  error(message: string, error: unknown): void;
  warn?(message: string, details: unknown): void;
}

export function logPreferencesWarning(
  log: PreferencesLog,
  message: string,
  details: unknown,
): void {
  if (log.warn) log.warn(message, details);
  else log.error(message, details);
}

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function getErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) {
    return undefined;
  }
  const code = error.code;
  return typeof code === 'string' ? code : undefined;
}

export function isMissingDocumentError(error: unknown): boolean {
  return (
    getErrorCode(error) === 'ENOENT' || getErrorMessage(error) === 'ENOENT'
  );
}

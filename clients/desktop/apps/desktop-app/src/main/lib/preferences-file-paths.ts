import { dirname, join } from 'node:path';

export function createPreferencesBackupPath(
  filePath: string,
  timestamp: string,
): string {
  const safeTimestamp = timestamp.replace(/[:.]/g, '-');
  return join(dirname(filePath), `preferences.backup-${safeTimestamp}.json`);
}

export function createPreferencesLastGoodPath(filePath: string): string {
  return join(dirname(filePath), 'preferences.last-good.json');
}

export function createPreferencesGenerationPath(filePath: string): string {
  return join(dirname(filePath), 'preferences.generation.json');
}

export function createUsageDataDenialsPath(filePath: string): string {
  return `${filePath}.usage-data-denied.json`;
}

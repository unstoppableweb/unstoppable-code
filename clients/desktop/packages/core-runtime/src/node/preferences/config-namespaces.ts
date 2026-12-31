import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/protocol/archive-retention';
import {
  ConfigAppAdvisorValueSchema,
  type ConfigAppAdvisorValue,
} from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { isRecord } from '../w5/commit-log/is-record';

export {
  configInvalidArgumentError,
  configNamespaceDocument,
  configNotServedError,
  configUnavailableStateError,
  isConfigReadOnlyPreferenceNamespace,
  isConfigWritableNamespace,
  projectConfigGitNamespace,
  projectConfigPreferenceNamespace,
  projectReadOnlyPreferenceNamespace,
  readConfigNamespaceDocument,
  type ConfigPreferenceNamespace,
  type ConfigReadOnlyPreferenceNamespace,
  type CoreConfigNamespaceReadHost,
} from './domain-preferences';

/** Reads App Advisor workspace retention settings from `<dataRoot>/app-workspaces/app-advisor/settings.json`. */
export async function readAppAdvisorConfigValue(
  dataRoot: string,
): Promise<ConfigAppAdvisorValue> {
  const filePath = join(
    dataRoot,
    'app-workspaces',
    APP_ADVISOR_PROJECT_ID,
    'settings.json',
  );
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return { archiveRetentionDays: null, autoArchiveDays: null };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { archiveRetentionDays: null, autoArchiveDays: null };
    }
    throw error;
  }
  if (!isRecord(parsed) || parsed.version !== 1) {
    return { archiveRetentionDays: null, autoArchiveDays: null };
  }
  const archiveRetentionDays =
    typeof parsed.archiveRetentionDays === 'number' &&
    Number.isInteger(parsed.archiveRetentionDays) &&
    parsed.archiveRetentionDays >= 0 &&
    parsed.archiveRetentionDays <= MAX_ARCHIVE_RETENTION_DAYS
      ? parsed.archiveRetentionDays
      : null;
  const autoArchiveDays =
    typeof parsed.autoArchiveDays === 'number' &&
    Number.isInteger(parsed.autoArchiveDays) &&
    parsed.autoArchiveDays >= 1 &&
    parsed.autoArchiveDays <= MAX_ARCHIVE_RETENTION_DAYS
      ? parsed.autoArchiveDays
      : null;
  return ConfigAppAdvisorValueSchema.parse({
    archiveRetentionDays,
    autoArchiveDays,
  });
}

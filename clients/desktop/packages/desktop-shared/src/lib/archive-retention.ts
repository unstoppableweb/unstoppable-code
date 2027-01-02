import type { WorkspaceType } from '../types';

import {
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  MAX_ARCHIVE_RETENTION_DAYS,
  normalizeArchiveRetentionDays,
} from '@canopy/protocol/archive-retention';
export { DEFAULT_ARCHIVE_RETENTION_DAYS, MAX_ARCHIVE_RETENTION_DAYS };
export const DEFAULT_AUTO_ARCHIVE_DAYS = 7;

export type ArchiveRetentionSurface = WorkspaceType | 'app-advisor';

export function appAdvisorPurgeRetentionDays(
  persistedValue: number | null | undefined,
): number | null {
  return typeof persistedValue === 'number' && persistedValue > 0
    ? persistedValue
    : null;
}

export {
  isArchivedContainerExpired,
  type ArchiveRetentionExpiryInput,
} from '@canopy/protocol/archive-retention';

export function resolveArchiveRetentionDays(
  _surface: ArchiveRetentionSurface,
  persistedValue: number | null | undefined,
): number {
  return normalizeArchiveRetentionDays(persistedValue);
}

export function resolveAutoArchiveDays(
  _surface: ArchiveRetentionSurface,
  _archiveRetentionDays: number | null | undefined,
  autoArchiveDays: number | null | undefined,
): number | null {
  return Number.isInteger(autoArchiveDays) &&
    Number(autoArchiveDays) >= 1 &&
    Number(autoArchiveDays) <= MAX_ARCHIVE_RETENTION_DAYS
    ? Number(autoArchiveDays)
    : null;
}

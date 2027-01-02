import {
  DEFAULT_AUTO_ARCHIVE_DAYS,
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  MAX_ARCHIVE_RETENTION_DAYS,
  resolveArchiveRetentionDays,
  type ArchiveRetentionSurface,
} from '@canopy/desktop-shared/lib/archive-retention';

export {
  DEFAULT_AUTO_ARCHIVE_DAYS,
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  MAX_ARCHIVE_RETENTION_DAYS,
  resolveArchiveRetentionDays,
  type ArchiveRetentionSurface,
};

export interface ArchiveRetentionDraft {
  days: number;
}

export function toArchiveRetentionDraft(
  surface: ArchiveRetentionSurface,
  persistedValue: number | null | undefined,
): ArchiveRetentionDraft {
  return { days: resolveArchiveRetentionDays(surface, persistedValue) };
}

export function getDraftArchiveRetentionDays(
  draft: ArchiveRetentionDraft,
): number {
  return draft.days;
}

export function toPersistedArchiveRetentionDays(
  _surface: ArchiveRetentionSurface,
  draft: ArchiveRetentionDraft,
): number {
  return draft.days;
}

export function isArchiveRetentionDraftDirty(
  surface: ArchiveRetentionSurface,
  persistedValue: number | null | undefined,
  draft: ArchiveRetentionDraft,
): boolean {
  return (
    getDraftArchiveRetentionDays(draft) !==
    resolveArchiveRetentionDays(surface, persistedValue)
  );
}

export function shouldPersistArchiveRetention(
  surface: ArchiveRetentionSurface,
  persistedValue: number | null | undefined,
  draft: ArchiveRetentionDraft,
): boolean {
  if (isArchiveRetentionDraftDirty(surface, persistedValue, draft)) {
    return true;
  }
  return (
    (surface === 'cowork' || surface === 'app-advisor') &&
    (persistedValue === null ||
      persistedValue === undefined ||
      persistedValue === 0)
  );
}

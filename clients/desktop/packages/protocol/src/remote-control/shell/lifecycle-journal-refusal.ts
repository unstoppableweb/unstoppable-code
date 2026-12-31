export const REMOTE_CONTROL_CAPABILITY_LIFECYCLE_JOURNAL_QUARANTINE =
  'lifecycle_journal_quarantine' as const;

export const LIFECYCLE_JOURNAL_UNREADABLE_REFUSAL =
  "A destructive operation record can't be read, so its owner can't be determined. Deleting and archiving stay paused for every project until it's moved to quarantine.";
export const LIFECYCLE_JOURNAL_DIRECTORY_UNREADABLE_REFUSAL =
  "The destructive operation records can't be listed. Deleting and archiving stay paused for every project until the folder can be read.";

export function lifecycleJournalRefusalKind(
  error: unknown,
): 'unreadable-entry' | 'directory-unreadable' | null {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  if (message.includes(LIFECYCLE_JOURNAL_UNREADABLE_REFUSAL))
    return 'unreadable-entry';
  if (message.includes(LIFECYCLE_JOURNAL_DIRECTORY_UNREADABLE_REFUSAL))
    return 'directory-unreadable';
  return null;
}

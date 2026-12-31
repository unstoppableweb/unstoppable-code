/** One file chip a turn summary actually displays. */
export interface TurnFilesHeadingEntry {
  /** Omitted for saved (legacy and newly written) files. */
  readonly change?: 'updated';
}

export interface TurnFilesHeadingOptions {
  /** The files sit beside a turn diff: "1 other file updated". */
  readonly other?: boolean;
}

/**
 * Heading for the file chips a turn summary shows, shared by every host and
 * chat look. Count only displayed entries, after deduplication, existence
 * checks, failure filtering and diff suppression. Returns undefined when
 * nothing is displayed.
 */
export function formatTurnFilesHeading(
  entries: readonly TurnFilesHeadingEntry[],
  options: TurnFilesHeadingOptions = {},
): string | undefined {
  const total = entries.length;
  if (total === 0) return undefined;
  const files = `${total} ${options.other ? 'other ' : ''}${total === 1 ? 'file' : 'files'}`;
  const updated = entries.filter((entry) => entry.change === 'updated').length;
  if (updated === 0) return files;
  return updated === total
    ? `${files} updated`
    : `${files}, ${updated} updated`;
}

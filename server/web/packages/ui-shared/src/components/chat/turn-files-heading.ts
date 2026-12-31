export interface TurnFilesHeadingEntry {
  readonly change?: 'updated';
}

export interface TurnFilesHeadingOptions {
  readonly other?: boolean;
}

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

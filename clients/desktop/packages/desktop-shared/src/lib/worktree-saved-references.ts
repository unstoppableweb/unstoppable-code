export function savedReferencesOfWorktreeRow(row: {
  readonly uuid: string;
  readonly storageKey?: string;
}): readonly string[] {
  return row.storageKey === undefined || row.storageKey === row.uuid
    ? [row.uuid]
    : [row.uuid, row.storageKey];
}

export function isSavedReferenceOfWorktreeRow(
  row: { readonly uuid: string; readonly storageKey?: string },
  saved: string,
): boolean {
  return saved === row.uuid || saved === row.storageKey;
}

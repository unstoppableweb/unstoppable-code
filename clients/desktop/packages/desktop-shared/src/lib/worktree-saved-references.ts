/**
 * Browser-safe saved references for a worktree row: every owner ID a record
 * saved earlier may hold for it, its ID first.
 *
 * The Node seam (`@canopy/core-runtime/node/w5/worktree-storage-keys`) is not
 * available in the renderer. From phase 06 of
 * docs/planning/2026-10-25-worktree-uuid-identity/, a row created before the
 * switch carries its old ID as `storageKey`, and a record saved before then
 * names the worktree by it. Until then no row has a `storageKey`, so this
 * returns the row's ID alone. A saved ID never names a worktree by its
 * display name.
 */
export function savedReferencesOfWorktreeRow(row: {
  readonly uuid: string;
  readonly storageKey?: string;
}): readonly string[] {
  return row.storageKey === undefined || row.storageKey === row.uuid
    ? [row.uuid]
    : [row.uuid, row.storageKey];
}

/** Whether `saved`, an owner ID a record stored, names this row. */
export function isSavedReferenceOfWorktreeRow(
  row: { readonly uuid: string; readonly storageKey?: string },
  saved: string,
): boolean {
  return saved === row.uuid || saved === row.storageKey;
}

export function hasMultipleWorkspaces(entries: readonly unknown[]): boolean {
  return entries.length > 1;
}

import { dirname, toNamespacedPath } from 'node:path';

export function createdFolderAsRequested(
  requested: string,
  created: string | undefined,
): string | undefined {
  if (created === undefined) return undefined;
  const target = toNamespacedPath(created);
  for (let folder = requested; ; folder = dirname(folder)) {
    if (toNamespacedPath(folder) === target) return folder;
    if (dirname(folder) === folder) return created;
  }
}

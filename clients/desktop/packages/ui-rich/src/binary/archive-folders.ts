import type { ArchiveEntrySummary } from './binary-preview-protocol';

export type ArchiveFolderRow =
  | {
      readonly kind: 'folder';
      readonly name: string;
      readonly modified: string | null;
    }
  | {
      readonly kind: 'file';
      readonly name: string;
      readonly index: number;
      readonly size: number | null;
      readonly modified: string | null;
      readonly link: string | null;
    };

export function archiveSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '' && segment !== '.');
}

const collator = new Intl.Collator('en-US', { numeric: true });
const byName = (a: ArchiveFolderRow, b: ArchiveFolderRow): number =>
  collator.compare(a.name, b.name);

export function archiveFolderRows(
  entries: readonly ArchiveEntrySummary[],
  folder: readonly string[],
): ArchiveFolderRow[] {
  const folders = new Map<string, ArchiveFolderRow>();
  const files: ArchiveFolderRow[] = [];
  entries.forEach((entry, index) => {
    const segments = archiveSegments(entry.path);
    if (segments.length <= folder.length) return;
    if (!folder.every((name, depth) => segments[depth] === name)) return;
    const name = segments[folder.length];
    const direct = segments.length === folder.length + 1;
    if (!direct || entry.directory) {
      const known = folders.get(name);
      folders.set(name, {
        kind: 'folder',
        name,
        modified:
          direct && entry.directory
            ? entry.modified
            : known === undefined
              ? null
              : known.modified,
      });
      return;
    }
    files.push({
      kind: 'file',
      name,
      index,
      size: entry.size,
      modified: entry.modified,
      link: entry.link,
    });
  });
  return [...[...folders.values()].sort(byName), ...files.sort(byName)];
}

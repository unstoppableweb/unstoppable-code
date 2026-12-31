import type {
  FileIndexEntry,
  FileTreeRoot,
} from '@canopy/desktop-shared/types';
import {
  isCoworkWorkspaceFileRoot,
  partitionFileRoots,
  type FileRootGroups,
} from '@canopy/ui-shared/lib/file-root-groups';
import {
  isFileIndexStale,
  isFileTreeCacheStale,
  type CachedDirectoryEntry,
  type CachedIndexEntry,
  type CachedRootsEntry,
  type FileTreeLoadError,
} from '@/stores/fileListStore';

export function getRepoTreePath(root: Pick<FileTreeRoot, 'repoId'>): string {
  return `repo:${root.repoId}`;
}

export const APP_MANAGED_ROOTS_TREE_PATH = 'group:app-managed';

export const APP_MANAGED_ROOTS_NODE_ID = 'group-app-managed';

export function partitionFileTreeRoots(
  roots: readonly FileTreeRoot[],
): FileRootGroups<FileTreeRoot> {
  return partitionFileRoots(roots, (root) => ({
    id: root.repoId,
    kind: root.rootKind,
  }));
}

export function isCoworkWorkspaceFileTreeRoot(
  root: Pick<FileTreeRoot, 'repoId' | 'rootKind'>,
): boolean {
  return isCoworkWorkspaceFileRoot({ id: root.repoId, kind: root.rootKind });
}

export function isVisibleExpandedTreePath(
  treePath: string,
  expandedPaths: ReadonlySet<string>,
  groupedRootTreePaths: ReadonlySet<string> = new Set(),
): boolean {
  const separatorIndex = treePath.indexOf('/');
  const rootTreePath =
    separatorIndex === -1 ? treePath : treePath.slice(0, separatorIndex);
  if (!rootTreePath.startsWith('repo:') || !expandedPaths.has(rootTreePath)) {
    return false;
  }
  if (
    groupedRootTreePaths.has(rootTreePath) &&
    !expandedPaths.has(APP_MANAGED_ROOTS_TREE_PATH)
  ) {
    return false;
  }
  if (separatorIndex === -1) return true;
  const repoId = rootTreePath.slice('repo:'.length);
  const segments = treePath.slice(separatorIndex + 1).split('/');
  return segments.every((_segment, index) =>
    expandedPaths.has(
      getDirectoryTreePath(repoId, segments.slice(0, index + 1).join('/')),
    ),
  );
}

export function getDirectoryTreePath(
  repoId: string,
  relativePath: string,
): string {
  if (relativePath.length === 0) {
    return getRepoTreePath({ repoId });
  }
  return `repo:${repoId}/${relativePath}`;
}

export function shouldFetchFilesTreeRoots(
  projectId: string | null,
  worktreeId: string | null,
  entry: CachedRootsEntry | undefined,
  isLoading: boolean,
  error: string | undefined,
): boolean {
  return (
    projectId !== null &&
    worktreeId !== null &&
    !isLoading &&
    error === undefined &&
    isFileTreeCacheStale(entry)
  );
}

export function shouldFetchFilesTreeDirectory(
  projectId: string | null,
  worktreeId: string | null,
  entry: CachedDirectoryEntry | undefined,
  isLoading: boolean,
  error: FileTreeLoadError | undefined,
): boolean {
  if (projectId === null || worktreeId === null) return false;
  if (isLoading || error !== undefined) return false;
  return isFileTreeCacheStale(entry);
}

export function shouldFetchFilesTreeIndex(
  projectId: string | null,
  worktreeId: string | null,
  entry: CachedIndexEntry | undefined,
  isLoading: boolean,
  error: string | undefined,
): boolean {
  return (
    projectId !== null &&
    worktreeId !== null &&
    !isLoading &&
    error === undefined &&
    isFileIndexStale(entry)
  );
}

export const FILE_TREE_SEARCH_DEBOUNCE_MS = 180;

export const FILE_TREE_SEARCH_RESULT_LIMIT = 500;

export interface FilteredFileTreeFile {
  kind: 'file';
  name: string;
  relativePath: string;
  absolutePath: string;
  isIgnored: boolean;
}

export interface FilteredFileTreeDirectory {
  kind: 'directory';
  name: string;
  relativePath: string;
  absolutePath: string;
  children: FilteredFileTreeNode[];
}

export type FilteredFileTreeNode =
  | FilteredFileTreeDirectory
  | FilteredFileTreeFile;

export interface FilteredFileTree {
  nodes: FilteredFileTreeNode[];
  shownCount: number;
  matchCount: number;
}

interface MutableFilteredDirectory {
  name: string;
  relativePath: string;
  absolutePath: string;
  directories: Map<string, MutableFilteredDirectory>;
  files: FilteredFileTreeFile[];
}

const EMPTY_FILTERED_TREE: FilteredFileTree = {
  nodes: [],
  shownCount: 0,
  matchCount: 0,
};

export function normalizeFileTreeSearchQuery(query: string): string {
  return query.trim().toLowerCase();
}

export function matchesFileTreeSearchQuery(
  relativePath: string,
  normalizedQuery: string,
): boolean {
  if (normalizedQuery.length === 0) return false;
  return relativePath.toLowerCase().includes(normalizedQuery);
}

function resolveAncestorAbsolutePath(
  file: FileIndexEntry,
  ancestorRelativePath: string,
): string {
  const rootPrefixLength = file.absolutePath.length - file.relativePath.length;
  if (rootPrefixLength < 0) return '';
  return file.absolutePath.slice(
    0,
    rootPrefixLength + ancestorRelativePath.length,
  );
}

function createMutableDirectory(
  name: string,
  relativePath: string,
  absolutePath: string,
): MutableFilteredDirectory {
  return {
    name,
    relativePath,
    absolutePath,
    directories: new Map<string, MutableFilteredDirectory>(),
    files: [],
  };
}

function toFilteredNodes(
  directory: MutableFilteredDirectory,
): FilteredFileTreeNode[] {
  const directories = Array.from(directory.directories.values())
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((child): FilteredFileTreeDirectory => ({
      kind: 'directory',
      name: child.name,
      relativePath: child.relativePath,
      absolutePath: child.absolutePath,
      children: toFilteredNodes(child),
    }));
  const files = [...directory.files].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  return [...directories, ...files];
}

export function buildFilteredFileTree(
  files: readonly FileIndexEntry[],
  query: string,
  limit: number = FILE_TREE_SEARCH_RESULT_LIMIT,
): FilteredFileTree {
  const normalizedQuery = normalizeFileTreeSearchQuery(query);
  if (normalizedQuery.length === 0 || limit <= 0) {
    if (normalizedQuery.length === 0) return EMPTY_FILTERED_TREE;
    return {
      nodes: [],
      shownCount: 0,
      matchCount: files.filter((file) =>
        matchesFileTreeSearchQuery(file.relativePath, normalizedQuery),
      ).length,
    };
  }

  const matched: FileIndexEntry[] = [];
  let matchCount = 0;
  for (const file of files) {
    if (!matchesFileTreeSearchQuery(file.relativePath, normalizedQuery)) {
      continue;
    }
    matchCount += 1;
    if (matched.length < limit) {
      matched.push(file);
    }
  }
  if (matched.length === 0) {
    return { nodes: [], shownCount: 0, matchCount };
  }

  matched.sort((left, right) =>
    left.relativePath.localeCompare(right.relativePath),
  );

  const rootDirectory = createMutableDirectory('', '', '');
  for (const file of matched) {
    const segments = file.relativePath.split('/');
    const fileName = segments.pop() ?? file.relativePath;
    let parent = rootDirectory;
    let parentRelativePath = '';
    for (const segment of segments) {
      parentRelativePath =
        parentRelativePath.length === 0
          ? segment
          : `${parentRelativePath}/${segment}`;
      let child = parent.directories.get(segment);
      if (!child) {
        child = createMutableDirectory(
          segment,
          parentRelativePath,
          resolveAncestorAbsolutePath(file, parentRelativePath),
        );
        parent.directories.set(segment, child);
      }
      parent = child;
    }
    parent.files.push({
      kind: 'file',
      name: fileName,
      relativePath: file.relativePath,
      absolutePath: file.absolutePath,
      isIgnored: file.isIgnored,
    });
  }

  return {
    nodes: toFilteredNodes(rootDirectory),
    shownCount: matched.length,
    matchCount,
  };
}

export function getAutoExpandRepoPath(
  roots: FileTreeRoot[],
  didAutoExpand: boolean,
): string | null {
  if (didAutoExpand) return null;
  const coworkRoots = roots.filter(isCoworkWorkspaceFileTreeRoot);
  const [coworkRoot] = coworkRoots;
  if (coworkRoots.length === 1 && coworkRoot) {
    return getRepoTreePath(coworkRoot);
  }
  if (roots.length !== 1) {
    return null;
  }
  const [onlyRoot] = roots;
  return getRepoTreePath(onlyRoot);
}

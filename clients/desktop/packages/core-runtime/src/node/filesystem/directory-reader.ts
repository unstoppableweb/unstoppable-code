import type { Dirent } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { isNativeError } from 'node:util/types';
import type { FilesystemRoot } from './root-catalog';

export interface DirectoryMatchingRules {
  isIndexExcluded(relativePath: string, kind: 'file' | 'directory'): boolean;
}

export interface GitIgnoreReadPort {
  checkIgnoredPaths(
    root: string,
    relativePaths: string[],
  ): Promise<Set<string>>;
}

export interface DirectoryReadOptions {
  matchingRules: DirectoryMatchingRules;
  gitIgnore?: GitIgnoreReadPort;
  onIgnoreStateUnknown?: () => void;
  readBoundary?: FileSystemReadBoundary;
  signal?: AbortSignal;
}

export interface DirectoryReadEntry {
  name: string;
  relativePath: string;
  absolutePath: string;
  kind: 'file' | 'directory';
  isIgnored: boolean;
  isIndexExcluded: boolean;
  isSymlink: boolean;
  hasChildren: boolean;
}

const DEFAULT_IGNORED_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
]);

export function isDefaultIgnoredPath(relativePath: string): boolean {
  return relativePath
    .replace(/\\/g, '/')
    .toLowerCase()
    .split('/')
    .some(
      (segment) =>
        DEFAULT_IGNORED_SEGMENTS.has(segment) || segment.startsWith('.env'),
    );
}

export function hasGitPathSegment(pathValue: string): boolean {
  if (!pathValue.includes('.git')) return false;
  return pathValue
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .some((segment) => segment === '.git');
}

interface FileSystemEntryStats {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface FileSystemReadBoundary {
  assertDirectory(root: string, target: string): Promise<void>;
  readDirectory(root: string, target: string): Promise<Dirent[]>;
  lstatEntry(root: string, target: string): Promise<FileSystemEntryStats>;
}

interface DirectoryEntryData {
  entry: Dirent;
  absolutePath: string;
  relativePath: string;
  kind: 'file' | 'directory';
  isSymlink: boolean;
}

function toRelativePath(root: string, absolutePath: string): string {
  return relative(root, absolutePath).split(sep).join('/');
}

function isMissingError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  return Reflect.get(error, 'code') === 'ENOENT';
}

function isPathInsideRoot(absolutePath: string, root: string): boolean {
  const resolvedPath = resolve(absolutePath);
  const resolvedRoot = resolve(root);
  return (
    resolvedPath === resolvedRoot ||
    resolvedPath.startsWith(`${resolvedRoot}${sep}`)
  );
}

async function ensureDirectoryResolvesInsideRoot(
  root: string,
  directoryAbsolutePath: string,
  readBoundary?: FileSystemReadBoundary,
): Promise<boolean> {
  if (readBoundary) {
    try {
      await readBoundary.assertDirectory(root, directoryAbsolutePath);
      return true;
    } catch (error) {
      if (isMissingError(error)) return false;
      throw error instanceof Error
        ? error
        : new Error('Unable to resolve path');
    }
  }
  let resolvedRoot: string;
  let resolvedDirectory: string;
  try {
    resolvedRoot = await realpath(root);
    resolvedDirectory = await realpath(directoryAbsolutePath);
  } catch (error) {
    if (isMissingError(error)) {
      return false;
    }
    throw error instanceof Error ? error : new Error('Unable to resolve path');
  }

  if (!isPathInsideRoot(resolvedDirectory, resolvedRoot)) {
    throw new Error('Cannot list a directory outside the file tree root');
  }
  return true;
}

interface DirectoryListing {
  readonly root: string;
  readonly childPathPrefix: string;
  readonly parentRelativePath: string;
  readonly parentHasGitSegment: boolean;
  readonly excludedRoots: ReadonlySet<string>;
  readonly readBoundary: FileSystemReadBoundary | undefined;
  resolvedRoot: Promise<string> | undefined;
}

function entryData(
  listing: DirectoryListing,
  entry: Dirent,
  kind: 'file' | 'directory',
  isSymlink: boolean,
): DirectoryEntryData {
  return {
    entry,
    absolutePath: listing.childPathPrefix + entry.name,
    relativePath: listing.parentRelativePath
      ? `${listing.parentRelativePath}/${entry.name}`
      : entry.name,
    kind,
    isSymlink,
  };
}

function classifyKnownDirent(
  listing: DirectoryListing,
  entry: Dirent,
): DirectoryEntryData | null | undefined {
  if (entry.name === '.git') {
    return null;
  }
  if (
    listing.excludedRoots.size > 0 &&
    listing.excludedRoots.has(resolve(listing.childPathPrefix + entry.name))
  ) {
    return null;
  }
  if (listing.parentHasGitSegment || hasGitPathSegment(entry.name)) {
    return null;
  }
  if (listing.readBoundary || entry.isSymbolicLink()) return undefined;
  if (entry.isDirectory()) return entryData(listing, entry, 'directory', false);
  if (entry.isFile()) return entryData(listing, entry, 'file', false);
  return undefined;
}

async function classifyDirentByLookup(
  listing: DirectoryListing,
  entry: Dirent,
): Promise<DirectoryEntryData | null> {
  const { root, readBoundary } = listing;
  const absolutePath = listing.childPathPrefix + entry.name;
  let entryStat = readBoundary
    ? await readBoundary.lstatEntry(root, absolutePath)
    : await lstat(absolutePath);
  const isSymlink = entryStat.isSymbolicLink();
  if (isSymlink) {
    if (readBoundary) return null;
    try {
      listing.resolvedRoot ??= realpath(root);
      const resolvedRoot = await listing.resolvedRoot;
      const resolvedTarget = await realpath(absolutePath);
      if (
        hasGitPathSegment(resolvedTarget) ||
        !isPathInsideRoot(resolvedTarget, resolvedRoot)
      ) {
        return null;
      }
      entryStat = await stat(absolutePath);
    } catch {
      return null;
    }
  }

  if (entryStat.isDirectory()) {
    return entryData(listing, entry, 'directory', isSymlink);
  }

  if (entryStat.isFile()) {
    return entryData(listing, entry, 'file', isSymlink);
  }

  return null;
}

export async function readDirectoryEntries(
  root: string,
  directoryAbsolutePath: string,
  excludedDescendantRoots: readonly string[],
  readBoundary?: FileSystemReadBoundary,
  signal?: AbortSignal,
): Promise<DirectoryEntryData[]> {
  const listed = await listDirectoryEntries(
    root,
    directoryAbsolutePath,
    excludedDescendantRoots,
    readBoundary,
    signal,
  );
  return listed.entries;
}

export interface DirectoryEntryListing {
  entries: DirectoryEntryData[];
  followedLinks: boolean;
}

export async function listDirectoryEntries(
  root: string,
  directoryAbsolutePath: string,
  excludedDescendantRoots: readonly string[],
  readBoundary?: FileSystemReadBoundary,
  signal?: AbortSignal,
): Promise<DirectoryEntryListing> {
  let entries: Dirent[];
  try {
    entries = readBoundary
      ? await readBoundary.readDirectory(root, directoryAbsolutePath)
      : await readdir(directoryAbsolutePath, { withFileTypes: true });
  } catch (error) {
    if (isMissingError(error)) {
      return { entries: [], followedLinks: false };
    }
    throw isNativeError(error) ? error : new Error(String(error));
  }
  signal?.throwIfAborted();

  const parentRelativePath = toRelativePath(root, directoryAbsolutePath);
  const listing: DirectoryListing = {
    root,
    childPathPrefix: join(directoryAbsolutePath, '_').slice(0, -1),
    parentRelativePath,
    parentHasGitSegment: hasGitPathSegment(parentRelativePath),
    excludedRoots: new Set(
      excludedDescendantRoots.map((excludedRoot) => resolve(excludedRoot)),
    ),
    readBoundary,
    resolvedRoot: undefined,
  };
  const classified: Array<DirectoryEntryData | null> = [];
  const lookups: Array<Promise<void>> = [];
  let followedLinks = false;
  for (const entry of entries) {
    const known = classifyKnownDirent(listing, entry);
    const index = classified.push(known ?? null) - 1;
    if (known === undefined && !readBoundary) followedLinks = true;
    if (known === undefined)
      lookups.push(
        classifyDirentByLookup(listing, entry).then((value) => {
          classified[index] = value;
        }),
      );
  }
  if (lookups.length > 0) {
    const settled = await Promise.allSettled(lookups);
    const failed = settled.find(
      (outcome): outcome is PromiseRejectedResult =>
        outcome.status === 'rejected',
    );
    if (failed)
      throw failed.reason instanceof Error
        ? failed.reason
        : new Error(String(failed.reason));
  }
  return {
    entries: classified.flatMap((value) => (value ? [value] : [])),
    followedLinks,
  };
}

const directoryNameCollator = new Intl.Collator();

export function sortDirectoryEntries<
  T extends { kind: 'file' | 'directory'; name: string },
>(entries: T[]): T[] {
  return [...entries].sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'directory' ? -1 : 1;
    }
    return directoryNameCollator.compare(a.name, b.name);
  });
}

async function getIgnoredPaths(
  root: string,
  gitAware: boolean,
  relativePaths: string[],
  gitIgnore?: GitIgnoreReadPort,
  onIgnoreStateUnknown?: () => void,
): Promise<Set<string>> {
  if (!gitAware || !gitIgnore || relativePaths.length === 0) {
    return new Set();
  }
  try {
    return await gitIgnore.checkIgnoredPaths(root, relativePaths);
  } catch {
    onIgnoreStateUnknown?.();
    return new Set(relativePaths.filter(isDefaultIgnoredPath));
  }
}

export async function readFilesystemDirectory(
  catalogRoot: Pick<
    FilesystemRoot,
    'absolutePath' | 'gitAware' | 'excludedDescendantRoots'
  >,
  relativeDir: string,
  options: DirectoryReadOptions,
): Promise<DirectoryReadEntry[]> {
  const root = catalogRoot.absolutePath;
  const excludedDescendantRoots = catalogRoot.excludedDescendantRoots;
  const directoryAbsolutePath = relativeDir
    ? join(root, ...relativeDir.split('/').filter(Boolean))
    : root;
  if (!isPathInsideRoot(directoryAbsolutePath, root)) {
    throw new Error('Cannot list a directory outside the file tree root');
  }
  const directoryExistsInsideRoot = await ensureDirectoryResolvesInsideRoot(
    root,
    directoryAbsolutePath,
    options.readBoundary,
  );
  if (!directoryExistsInsideRoot) {
    return [];
  }

  const entries = await readDirectoryEntries(
    root,
    directoryAbsolutePath,
    excludedDescendantRoots,
    options.readBoundary,
    options.signal,
  );
  const relativePaths = entries.map((entry) => entry.relativePath);
  const ignoredPaths = await getIgnoredPaths(
    root,
    catalogRoot.gitAware,
    relativePaths,
    options.gitIgnore,
    options.onIgnoreStateUnknown,
  );
  const treeEntries = entries.map((entry): DirectoryReadEntry => ({
    name: entry.entry.name,
    relativePath: entry.relativePath,
    absolutePath: entry.absolutePath,
    kind: entry.kind,
    isIgnored: ignoredPaths.has(entry.relativePath),
    isIndexExcluded: options.matchingRules.isIndexExcluded(
      entry.relativePath,
      entry.kind,
    ),
    isSymlink: entry.isSymlink,
    hasChildren: entry.kind === 'directory' && !entry.isSymlink,
  }));
  return sortDirectoryEntries(treeEntries);
}

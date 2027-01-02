import type { FileTreeEntry } from '@canopy/desktop-shared/types';
import type { FileGlobMatcher } from './file-glob-matcher';
import {
  readFilesystemDirectory,
  type FilesystemRoot,
} from '@canopy/core-runtime/node';
import { checkIgnoredPaths } from './git';

export interface FileSystemListingOptions {
  globMatcher: FileGlobMatcher;
  onIgnoreStateUnknown?: () => void;
  signal?: AbortSignal;
}

export async function listDirectory(
  root: Pick<
    FilesystemRoot,
    'absolutePath' | 'gitAware' | 'excludedDescendantRoots'
  >,
  relativeDir: string,
  options: FileSystemListingOptions,
): Promise<FileTreeEntry[]> {
  return readFilesystemDirectory(root, relativeDir, {
    matchingRules: options.globMatcher,
    gitIgnore: {
      checkIgnoredPaths: (cwd, relativePaths): Promise<Set<string>> =>
        checkIgnoredPaths(cwd, relativePaths, { signal: options.signal }),
    },
    ...(options.signal && { signal: options.signal }),
    ...(options.onIgnoreStateUnknown
      ? { onIgnoreStateUnknown: options.onIgnoreStateUnknown }
      : {}),
  });
}

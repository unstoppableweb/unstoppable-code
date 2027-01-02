import { sep } from 'node:path';
import type {
  FileIndexRequest,
  FileIndexResponse,
  FileTreeDirectoryRequest,
  FileTreeDirectoryResponse,
  FileTreeRoot,
  FileTreeRootsRequest,
  FileTreeRootsResponse,
} from '@canopy/desktop-shared/types';
import {
  getFileBrowserRoots,
  type FileBrowserRoot,
} from '../lib/file-browser-roots';
import { buildFileGlobMatcher } from '../lib/file-glob-matcher';
import { listDirectory as listFilesystemDirectory } from '../lib/file-system-listing';
import { readPreferencesFile } from '../lib/preferences-store';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import { createFreshCoalescer } from '@canopy/core-runtime/node/coalesce-fresh';
import { normalizeFileTreeRelativePath as normalizeRelativePath } from './file-tree-relative-path';
import { RemoteControlServiceError } from './remote-control-service-error';

function isPathInsideRoot(pathValue: string, rootPath: string): boolean {
  return pathValue === rootPath || pathValue.startsWith(`${rootPath}${sep}`);
}

async function resolveRoot(
  workspaceLocalId: string,
  worktreeLocalId: string,
  fileRootLocalId?: string,
): Promise<FileBrowserRoot> {
  validateId(workspaceLocalId, 'workspaceLocalId');
  validateId(worktreeLocalId, 'worktreeLocalId');
  validateOptionalRepoId(fileRootLocalId, 'fileRootLocalId');
  const { roots, rootMap } = await getFileBrowserRoots(
    workspaceLocalId,
    worktreeLocalId,
  );
  if (!fileRootLocalId && roots.length !== 1) {
    throw new RemoteControlServiceError(
      'invalid_target',
      'File root is ambiguous; provide repoId.',
    );
  }
  const root = fileRootLocalId ? rootMap.get(fileRootLocalId) : roots[0];
  if (!root) {
    throw new RemoteControlServiceError(
      'not_found',
      `Unknown file root: ${fileRootLocalId ?? 'default'}`,
    );
  }
  return root;
}

export async function resolveRemoteControlChatAssetFileTarget(input: {
  projectId: string;
  worktreeId: string;
  path: string;
}): Promise<FileBrowserRoot | null> {
  validateId(input.projectId, 'projectId');
  validateId(input.worktreeId, 'worktreeId');
  const { roots } = await getFileBrowserRoots(
    input.projectId,
    input.worktreeId,
  );
  const candidates = roots.filter(
    (root) =>
      isPathInsideRoot(input.path, root.absolutePath) &&
      !root.excludedDescendantRoots.some((excluded) =>
        isPathInsideRoot(input.path, excluded),
      ),
  );
  candidates.sort(
    (left, right) => right.absolutePath.length - left.absolutePath.length,
  );
  return candidates[0] ?? null;
}

function toPublicRoot(root: FileBrowserRoot): FileTreeRoot {
  return {
    repoId: root.repoId,
    repoName: root.repoName,
    absolutePath: root.absolutePath,
    rootKind: root.rootKind,
  };
}

export async function listFileTreeRoots(
  request: FileTreeRootsRequest,
): Promise<FileTreeRootsResponse> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  const { roots } = await getFileBrowserRoots(
    request.projectId,
    request.worktreeId,
  );
  return { roots: roots.map(toPublicRoot) };
}

const FILE_INDEX_ENTRY_CAPS = {
  mentions: 100_000,
  'file-explorer': 25_000,
} as const;

export function fileIndexEntriesPerRoot(
  purpose: FileIndexRequest['purpose'],
  rootCount: number,
): number {
  const cap = FILE_INDEX_ENTRY_CAPS[purpose ?? 'mentions'];
  return Math.max(1, Math.floor(cap / Math.max(1, rootCount)));
}

const buildFileIndexFresh = createFreshCoalescer<FileIndexResponse>();

export function coalesceFileIndexBuild(
  request: FileIndexRequest,
  repoId: string | undefined,
  build: () => Promise<FileIndexResponse>,
  lane?: string,
): Promise<FileIndexResponse> {
  const key = [
    request.projectId,
    request.worktreeId,
    request.purpose ?? '',
    repoId ?? '',
    ...(lane !== undefined ? [lane] : []),
  ].join('\0');
  return buildFileIndexFresh(key, build);
}

export async function listFileTreeDirectory(
  request: FileTreeDirectoryRequest,
  signal?: AbortSignal,
): Promise<FileTreeDirectoryResponse> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  validateOptionalRepoId(request.repoId, 'repoId');
  const root = await resolveRoot(
    request.projectId,
    request.worktreeId,
    request.repoId,
  );
  const relativeDir = normalizeRelativePath(request.relativeDir);
  const preferences = await readPreferencesFile();
  const globMatcher = buildFileGlobMatcher(preferences.fileIndexing);
  const ignore = { unknown: false };
  const entries = await listFilesystemDirectory(root, relativeDir, {
    globMatcher,
    ...(signal && { signal }),
    onIgnoreStateUnknown: () => {
      ignore.unknown = true;
    },
  });
  return { entries, ...(ignore.unknown && { ignoreStateUnknown: true }) };
}

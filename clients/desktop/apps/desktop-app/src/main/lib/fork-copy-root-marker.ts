import { lstat, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { isWithin } from '@canopy/core-runtime/node/relocation/transition';
import { MULTI_REPO_CHILD_RELATIVE_PATH } from './org-project-setup-journal';
import type { SidebarItem } from '@canopy/desktop-shared/types';

export interface ForkCopyRootMarker {
  version: 1;
  creationKey: string;
  containerId: string;
  revisionId: string;
  repositories: Array<{ repoId: string; relativePath: string }>;
  published?: true;
}

const MARKER_FILENAME = 'canopy-fork-copy.json';
const STAGING_MARKER_FILENAME = `.${MARKER_FILENAME}`;
const MAX_MARKER_BYTES = 64 * 1024;

function normalizeMarker(value: unknown): ForkCopyRootMarker | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  const record: Record<string, unknown> = Object.fromEntries(
    Object.entries(value),
  );
  const {
    version,
    creationKey,
    containerId,
    revisionId,
    repositories,
    published,
  } = record;
  if (
    version !== 1 ||
    (published !== undefined && published !== true) ||
    typeof creationKey !== 'string' ||
    !/^[0-9a-f]{64}$/.test(creationKey) ||
    typeof containerId !== 'string' ||
    typeof revisionId !== 'string' ||
    !Array.isArray(repositories)
  )
    return null;
  const entries: unknown[] = repositories;
  const normalized: ForkCopyRootMarker['repositories'] = [];
  for (const entry of entries) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !('repoId' in entry) ||
      typeof entry.repoId !== 'string' ||
      !('relativePath' in entry) ||
      typeof entry.relativePath !== 'string' ||
      !MULTI_REPO_CHILD_RELATIVE_PATH.test(entry.relativePath)
    )
      return null;
    normalized.push({ repoId: entry.repoId, relativePath: entry.relativePath });
  }
  return {
    version: 1,
    creationKey,
    containerId,
    revisionId,
    repositories: normalized,
    ...(published === true ? { published: true } : {}),
  };
}

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

async function readMarkerFile(
  path: string,
): Promise<ForkCopyRootMarker | null | 'absent'> {
  const info = await lstat(path).catch((error: unknown) => {
    if (isMissingPathError(error)) return null;
    throw error;
  });
  if (info === null) return 'absent';
  if (!info.isFile() || info.size > MAX_MARKER_BYTES) return null;
  try {
    return normalizeMarker(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    return null;
  }
}

export async function readForkCopyRootMarker(
  root: string,
): Promise<ForkCopyRootMarker | null | 'absent'> {
  const lasting = await readMarkerFile(join(root, '.git', MARKER_FILENAME));
  if (lasting !== 'absent') return lasting;
  return readMarkerFile(join(root, STAGING_MARKER_FILENAME));
}

function comparablePath(path: string): string {
  const os = hostOperatingSystem();
  return os === 'win32' || os === 'darwin' ? path.toLowerCase() : path;
}

async function canonicalPath(path: string): Promise<string> {
  const resolved = await realpath(path).catch((error: unknown): string => {
    if (isMissingPathError(error)) return path;
    throw new Error('copy root references could not be resolved');
  });
  return comparablePath(resolved);
}

export async function isForkCopyRootReferenced(
  root: string,
  items: readonly SidebarItem[],
  attached: ReadonlyArray<{ repoPath: string }>,
): Promise<boolean> {
  const canonicalRoot = await canonicalPath(root);
  const paths = items.flatMap((item) =>
    item.type === 'single-repo'
      ? [item.repoPath]
      : item.type === 'multi-repo'
        ? [item.sourceRepoPath, ...item.repos.map((repo) => repo.repoPath)]
        : [],
  );
  for (const path of [...paths, ...attached.map(({ repoPath }) => repoPath)]) {
    if (!path) continue;
    if (isWithin(canonicalRoot, await canonicalPath(path))) return true;
  }
  return false;
}

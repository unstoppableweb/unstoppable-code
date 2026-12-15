import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import {
  isUnreadablePathError,
  type FilesystemRootCatalog,
} from '@canopy/core-runtime/node';
import { isWindowsDeviceName } from '@canopy/core-runtime/node/identifiers';
import { pipelineLaunchRefusedError } from '@canopy/core-runtime/node/pipeline';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';

/** The wire accepts both path dialects. Resolve only native absolute paths. */
function localPath(value: string, paths: path.PlatformPath): boolean {
  if (!paths.isAbsolute(value) || value.includes('\0')) return false;
  if (paths.sep === '/') return !value.startsWith('//');
  // No drive-relative, UNC, device, alternate stream or trailing-dot aliases.
  return (
    /^[a-z]:[\\/]/i.test(value) &&
    !value.slice(2).includes(':') &&
    !value
      .split(/[\\/]/)
      .some((part) => /[. ]$/.test(part) || isWindowsDeviceName(part))
  );
}

export async function realOrRefuse(value: string): Promise<string> {
  try {
    return await realpath(value);
  } catch (error) {
    // A path the system refused to resolve is not a missing one.
    if (isUnreadablePathError(error)) throw error;
    throw pipelineLaunchRefusedError();
  }
}

/**
 * The scope reader supplies the worktree itself, including in multi-repo
 * workspaces. Never infer a grant over the parent of separate roots.
 */
export async function pipelineWorktreeRoot(
  catalog: FilesystemRootCatalog,
): Promise<string> {
  const workspace = catalog.byId.get(COWORK_WORKSPACE_FILE_ROOT_ID);
  const repos = catalog.roots.filter((root) => root.kind === 'git-repo');
  const root =
    catalog.roots.find((entry) => entry.kind === 'workspace-root') ??
    (workspace?.kind === 'standalone' ? workspace : undefined) ??
    (repos.length === 1 ? repos[0] : undefined);
  if (!root) throw pipelineLaunchRefusedError();
  return verifiedPipelineRoot(root.absolutePath);
}

/** A replaced checkout, data directory or ancestor cannot grant a new root. */
export async function verifiedPipelineRoot(value: string): Promise<string> {
  if (!localPath(value, path) || (await realOrRefuse(value)) !== value)
    throw pipelineLaunchRefusedError();
  return value;
}

/** Pass the resolved name to the executor, never the caller's symlink. */
export async function admitPipelinePath(
  value: string,
  roots: readonly string[],
  paths: path.PlatformPath = path,
  resolve: (value: string) => Promise<string> = realOrRefuse,
): Promise<string> {
  if (!localPath(value, paths)) throw pipelineLaunchRefusedError();
  const canonical = await resolve(value);
  if (!localPath(canonical, paths)) throw pipelineLaunchRefusedError();
  for (const root of roots) {
    const relative = paths.relative(root, canonical);
    if (
      relative !== '..' &&
      !relative.startsWith('..' + paths.sep) &&
      !paths.isAbsolute(relative) &&
      // win32.relative folds case, even in case-sensitive directories.
      paths.resolve(root, relative) === canonical
    )
      return canonical;
  }
  throw pipelineLaunchRefusedError();
}

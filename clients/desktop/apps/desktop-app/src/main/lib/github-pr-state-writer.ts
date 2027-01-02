import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { createGitHubPrStateWriter } from '@canopy/core-runtime/node/github/pr-state-store';
import { basename, dirname } from 'node:path';
import { getGitHubPrStateDir } from './paths';

function isGitHubPrStateDir(directory: string): boolean {
  const repoStorageKey = basename(directory);
  const prDir = dirname(directory);
  if (basename(prDir) !== 'github-pr') return false;
  const worktreeDir = dirname(prDir);
  const worktreeId = basename(worktreeDir);
  const worktreeDataDir = dirname(worktreeDir);
  if (basename(worktreeDataDir) !== 'worktree-data') return false;
  const workspaceId = basename(dirname(worktreeDataDir));
  try {
    return (
      getGitHubPrStateDir(workspaceId, worktreeId, repoStorageKey) === directory
    );
  } catch {
    return false;
  }
}

const writer = createGitHubPrStateWriter({
  platform: hostOperatingSystem(),
  isStateDir: isGitHubPrStateDir,
});

export const mkdir: typeof writer.mkdir = (path, options) =>
  writer.mkdir(path, options);
export const writeFile: typeof writer.writeFile = (path, data, encoding) =>
  writer.writeFile(path, data, encoding);
export const rename: typeof writer.rename = (from, to) =>
  writer.rename(from, to);
export const rm: typeof writer.rm = (path, options) => writer.rm(path, options);
export const promote: typeof writer.promote = (set) => writer.promote(set);

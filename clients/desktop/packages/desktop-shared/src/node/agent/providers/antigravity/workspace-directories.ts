import { stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { antigravityHostPort } from '@canopy/core-runtime/node/agent/providers/antigravity';

function withinCwd(cwd: string, path: string): boolean {
  const fromCwd = relative(cwd, path);
  return (
    fromCwd === '' ||
    (fromCwd !== '..' &&
      !fromCwd.startsWith(`..${sep}`) &&
      !isAbsolute(fromCwd))
  );
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );
}

export async function antigravityAdditionalDirectories(input: {
  projectId: string;
  worktreeId: string;
  cwd: string;
}): Promise<string[]> {
  const host = antigravityHostPort();
  try {
    const target = host.workspace.resolveRegisteredChatWorktree(
      input.projectId,
      input.worktreeId,
    );
    if (host.workspace.getWorkspaceType(target.projectId) !== 'multi-repo')
      return [];
    const cwd = resolve(input.cwd);
    const entries = await host.workspace.listWorkspaceWorktreeRepoEntries(
      target.projectId,
      host.workspace.getWorkspaceWorktreeDir(
        target.projectId,
        target.worktreeId,
      ),
    );
    const candidates = [
      ...new Set(
        entries
          .map((entry) => entry.repoPath)
          .filter((path) => isAbsolute(path))
          .map((path) => resolve(path))
          .filter((path) => !withinCwd(cwd, path)),
      ),
    ];
    const present = await Promise.all(candidates.map(isDirectory));
    return candidates.filter((_, index) => present[index]);
  } catch (error) {
    host.logging.warn(
      '[antigravity-directories] Additional directories unavailable',
      { projectId: input.projectId, worktreeId: input.worktreeId, error },
    );
    return [];
  }
}

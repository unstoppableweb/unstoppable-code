import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';

export interface WorktreeRepository {
  repoId: string;
  rootPath: string;
}

export interface WorktreeRepositoryLayout {
  readonly multiRepo: boolean;
  readonly hasSourceRepo: boolean;
}

function isMissingPathError(error: unknown): boolean {
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENAMETOOLONG';
}

export async function listWorktreeRepositories(
  worktreePath: string,
  layout: WorktreeRepositoryLayout,
  isGitRepo: (directory: string) => Promise<boolean>,
): Promise<WorktreeRepository[]> {
  const repositories: WorktreeRepository[] = [];
  if (
    layout.multiRepo &&
    (layout.hasSourceRepo || (await isGitRepo(worktreePath)))
  ) {
    repositories.push({
      repoId: WORKSPACE_ROOT_REPO_ID,
      rootPath: worktreePath,
    });
  }
  const reposDir = join(worktreePath, 'repos');
  const entries = await readdir(reposDir, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (isMissingPathError(error)) return [];
      throw error;
    },
  );
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    repositories.push({
      repoId: entry.name,
      rootPath: join(reposDir, entry.name),
    });
  }
  return repositories;
}

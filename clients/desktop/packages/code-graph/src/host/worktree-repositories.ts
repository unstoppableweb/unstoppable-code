import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { CodeGraphRepositoryInput } from '../types/code-graph';

export const CODE_GRAPH_WORKSPACE_ROOT_REPO_ID = '__workspace_root__';

export interface CodeGraphWorktreeLayout {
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

export async function listCodeGraphWorktreeRepositories(
  worktreePath: string,
  layout: CodeGraphWorktreeLayout,
  isGitRepo: (directory: string) => Promise<boolean>,
): Promise<CodeGraphRepositoryInput[]> {
  const repositories: CodeGraphRepositoryInput[] = [];
  if (
    layout.multiRepo &&
    (layout.hasSourceRepo || (await isGitRepo(worktreePath)))
  ) {
    repositories.push({
      repoId: CODE_GRAPH_WORKSPACE_ROOT_REPO_ID,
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

export function codeGraphBuildRepositories(
  worktreePath: string,
  multiRepo: boolean,
  listed: readonly CodeGraphRepositoryInput[],
): CodeGraphRepositoryInput[] {
  if (listed.length > 0) return [...listed];
  return multiRepo
    ? []
    : [{ repoId: CODE_GRAPH_WORKSPACE_ROOT_REPO_ID, rootPath: worktreePath }];
}

export function codeGraphReadRepositories(
  worktreePath: string,
  listed: readonly CodeGraphRepositoryInput[],
): CodeGraphRepositoryInput[] {
  return listed.length > 0
    ? [...listed]
    : [{ repoId: CODE_GRAPH_WORKSPACE_ROOT_REPO_ID, rootPath: worktreePath }];
}

import {
  copyFile,
  link,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  gitignoreTextHasReposEntry,
  gitignoreTextWithReposEntry,
} from '@canopy/core-runtime/node/workspace/root-files';

export const WORKSPACE_SOURCE_REPO_INITIAL_COMMIT_MESSAGE =
  'Initialize project source repo';

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export function sanitizeWorkspaceSourceRepoName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    return 'workspace';
  }

  return basename(
    trimmed
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, ''),
  );
}

export async function findAvailableWorkspaceSourceRepoPath(
  baseDir: string,
  preferredName: string,
): Promise<string> {
  let candidate = join(baseDir, preferredName);
  let suffix = 2;

  while (await pathExists(candidate)) {
    candidate = join(baseDir, `${preferredName}-${suffix}`);
    suffix += 1;
  }

  return candidate;
}

export async function linkAgentsMdToClaudeMd(dir: string): Promise<void> {
  const agentsMdPath = join(dir, 'AGENTS.md');
  try {
    await symlink('CLAUDE.md', agentsMdPath);
  } catch (error) {
    const code: unknown =
      typeof error === 'object' && error !== null
        ? Reflect.get(error, 'code')
        : undefined;
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOTSUP') {
      throw error;
    }
    const claudeMdPath = join(dir, 'CLAUDE.md');
    try {
      await link(claudeMdPath, agentsMdPath);
    } catch {
      await copyFile(claudeMdPath, agentsMdPath);
    }
  }
}

export async function gitignoreContainsReposEntry(
  repoPath: string,
): Promise<boolean> {
  const gitignorePath = join(repoPath, '.gitignore');
  if (!(await pathExists(gitignorePath))) {
    return false;
  }

  return gitignoreTextHasReposEntry(await readFile(gitignorePath, 'utf8'));
}

export async function ensureGitignoreContainsReposEntry(
  repoPath: string,
): Promise<void> {
  const gitignorePath = join(repoPath, '.gitignore');
  const existing = (await pathExists(gitignorePath))
    ? await readFile(gitignorePath, 'utf8')
    : '';
  const nextContent = gitignoreTextWithReposEntry(existing);
  if (nextContent === null) {
    return;
  }

  await writeFile(gitignorePath, nextContent, 'utf8');
}

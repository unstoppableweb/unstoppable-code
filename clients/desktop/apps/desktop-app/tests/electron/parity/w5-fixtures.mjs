import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { worktreeCheckoutRootName, writeJson } from '../seeders/fsHelpers.mjs';

export const DEFAULT_COWORK_WORKSPACE_ID = 'cowork-default';

export function git(cwd, args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    { cwd, encoding: 'utf8' },
  ).trim();
}

export function initRepo(repoPath) {
  mkdirSync(repoPath, { recursive: true });
  git(repoPath, ['init', '-q', '-b', 'main']);
  writeFileSync(path.join(repoPath, 'README.md'), '# fixture\n');
  git(repoPath, ['add', 'README.md']);
  git(repoPath, ['commit', '-q', '-m', 'init']);
  return realpathSync(repoPath);
}

export function indexPath(userDataDir) {
  return path.join(userDataDir, 'workspaces', 'index.json');
}

export function readIndex(userDataDir) {
  return JSON.parse(readFileSync(indexPath(userDataDir), 'utf8'));
}

export function readIndexIds(userDataDir) {
  return readIndex(userDataDir).workspaces.map((entry) => entry.id);
}

function manifestPath(userDataDir, workspaceId) {
  return path.join(userDataDir, 'workspaces', workspaceId, 'workspace.json');
}

export function readManifest(userDataDir, workspaceId) {
  return JSON.parse(
    readFileSync(manifestPath(userDataDir, workspaceId), 'utf8'),
  );
}

export function worktreeListPath(userDataDir, workspaceId) {
  return path.join(userDataDir, 'workspaces', workspaceId, 'worktrees.json');
}

export function readWorktreeRows(userDataDir, workspaceId) {
  return JSON.parse(
    readFileSync(worktreeListPath(userDataDir, workspaceId), 'utf8'),
  ).worktrees;
}

export function checkoutPath(userDataDir, workspaceId, worktreeId) {
  return path.join(
    userDataDir,
    'workspaces',
    workspaceId,
    worktreeCheckoutRootName(userDataDir, workspaceId),
    worktreeId,
  );
}

export function seedSingleRepoProject(
  userDataDir,
  { id, name, repoPath, worktrees = [], order = 0 },
) {
  const indexFile = indexPath(userDataDir);
  const existing = existsSync(indexFile)
    ? JSON.parse(readFileSync(indexFile, 'utf8')).workspaces
    : [];
  writeJson(indexFile, {
    version: 1,
    workspaces: [
      ...existing,
      {
        id,
        name,
        type: 'single-repo',
        color: '#7C3AED',
        collapsed: false,
        order,
      },
    ],
  });
  writeJson(manifestPath(userDataDir, id), {
    version: 1,
    type: 'single-repo',
    repoPath,
    repos: [],
  });
  writeJson(worktreeListPath(userDataDir, id), { version: 1, worktrees });
}

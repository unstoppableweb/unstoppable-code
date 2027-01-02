import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';

export interface LegacyWorktreeRow {
  readonly id: string;
  readonly branchName: string;
  readonly createdAt: string;
  readonly [field: string]: unknown;
}

export function legacyWorktreeId(
  row: Pick<LegacyWorktreeRow, 'id' | 'createdAt'>,
  workspaceId = 'a',
): string {
  return deriveWorktreeUuid(workspaceId, row.id, row.createdAt);
}

let incarnation = Date.now();
export function createW5BoundaryFixture(
  worktrees: (createdAt: string) => readonly LegacyWorktreeRow[] = () => [],
  additionalWorkspaceIds: readonly string[] = [],
): { dir: string; root: string; repo: string } {
  const createdAt = new Date(incarnation++).toISOString();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'w5-boundaries-')));
  const root = join(dir, 'data', 'workspaces');
  const repo = join(dir, 'repo');
  mkdirSync(join(root, 'a'), { recursive: true });
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', [
    '-C',
    repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'base',
  ]);
  writeFileSync(
    join(root, 'index.json'),
    JSON.stringify({
      version: 1,
      workspaces: ['a', ...additionalWorkspaceIds].map((id, order) => ({
        id,
        name: id === 'a' ? 'Original' : id,
        type: 'single-repo',
        color: '#7C3AED',
        collapsed: false,
        order,
      })),
    }),
  );
  writeFileSync(
    join(root, 'a', 'workspace.json'),
    JSON.stringify({
      version: 1,
      type: 'single-repo',
      repoPath: repo,
      repos: [],
      itemSortMode: 'manual',
    }),
  );
  writeFileSync(
    join(root, 'a', 'worktrees.json'),
    JSON.stringify({ version: 1, worktrees: worktrees(createdAt) }),
  );
  for (const id of additionalWorkspaceIds) {
    mkdirSync(join(root, id));
    writeFileSync(
      join(root, id, 'workspace.json'),
      JSON.stringify({
        version: 1,
        type: 'single-repo',
        repoPath: repo,
        repos: [],
        sentinel: 'untouched',
      }),
    );
    writeFileSync(
      join(root, id, 'worktrees.json'),
      JSON.stringify({ version: 1, worktrees: [], sentinel: 'untouched' }),
    );
  }
  return { dir, root, repo };
}

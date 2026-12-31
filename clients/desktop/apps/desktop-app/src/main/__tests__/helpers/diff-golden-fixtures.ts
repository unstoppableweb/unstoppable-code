import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import { registerWorkspaceTypes } from '../../lib/workspace-registry';

export const POSIX = process.platform !== 'win32';

export const SINGLE_WS = 'single-ws';
export const MULTI_WS = 'multi-ws';
export const WORKTREE = 'feature-01';
const CREATED_AT = '2026-10-31T00:00:00.000Z';

export const diffGoldenWorktreeUuid = (workspaceId: string): string =>
  deriveWorktreeUuid(workspaceId, WORKTREE, CREATED_AT);

export interface DiffGoldenFixture {
  readonly dir: string;
  readonly dataDir: string;
  worktreePath(this: void, workspaceId: string): string;
  scrub(this: void, value: string): string;
  cleanup(this: void): void;
}

export function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    stdio: 'pipe',
    encoding: 'utf8',
  }).trim();
}

function write(root: string, files: Record<string, unknown>): void {
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }
}
const lines = (prefix: string, count: number): string =>
  Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}\n`).join('');
const commit = (path: string): string =>
  git(path, [
    ...['-c', 'user.email=golden@example.com', '-c', 'user.name=Golden'],
    ...['commit', '-q', '-a', '-m', 'work'],
  ]);

export function createDiffGoldenFixture(prefix: string): DiffGoldenFixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const dataDir = join(dir, 'data');
  const worktreePath = (workspaceId: string): string =>
    join(dataDir, 'workspaces', workspaceId, 'worktrees', WORKTREE);

  const checkout = (
    name: string,
    path: string,
    base: Record<string, string>,
    work: Record<string, string>,
  ): string => {
    const [seed, clone] = [join(dir, 'seeds', name), join(dir, 'clones', name)];
    write(seed, base);
    git(seed, ['init', '-q', '-b', 'main']);
    git(seed, ['add', '-A']);
    commit(seed);
    git(dir, ['clone', '-q', seed, clone]);
    git(clone, ['config', 'core.autocrlf', 'false']);
    git(clone, ['worktree', 'add', '-q', '-b', WORKTREE, path]);
    write(path, work);
    git(path, ['add', '-A']);
    commit(path);
    return clone;
  };

  const single = worktreePath(SINGLE_WS);
  const singleRepo = checkout(
    SINGLE_WS,
    single,
    {
      'keep.txt': 'keep\n',
      'edit.txt': lines('edit', 10),
      'uncommitted-edit.txt': lines('uncommitted', 5),
      'staged-rename.txt': lines('staged', 10),
    },
    { 'edit.txt': lines('edit', 8), 'new-file.txt': lines('new', 3) },
  );
  write(single, {
    'uncommitted-edit.txt': lines('uncommitted', 3),
    'untracked.txt': lines('untracked', 3),
    'untracked.bin': 'u\0u',
    'dir/nested-untracked.txt': 'nested\n',
  });
  git(single, ['rm', '-q', 'keep.txt']);
  git(single, ['mv', 'staged-rename.txt', 'staged-renamed.txt']);

  const root = worktreePath(MULTI_WS);
  const rootRepo = checkout(
    MULTI_WS,
    root,
    { '.gitignore': '/repos/\n', 'root.txt': lines('root', 3) },
    { 'root-committed.txt': lines('root committed', 2) },
  );
  write(root, { 'root.txt': lines('root', 4), 'repos/notes/note.txt': 'note' });
  const members = ['alpha', 'beta'].map((id) => {
    const path = join(root, 'repos', id);
    const repoPath = checkout(
      id,
      path,
      { 'shared.txt': lines(id, 3) },
      { [`${id}-committed.txt`]: lines(id, 2) },
    );
    write(path, {
      'shared.txt': lines(id, 5),
      [`${id}-untracked.txt`]: lines(id, 1),
    });
    return { id, name: id, repoPath };
  });

  const workspaces = [
    { id: SINGLE_WS, type: 'single-repo', repoPath: singleRepo, repos: [] },
    {
      id: MULTI_WS,
      type: 'multi-repo',
      sourceRepoPath: rootRepo,
      repos: members,
    },
  ] as const;
  write(join(dataDir, 'workspaces'), {
    'index.json': {
      version: 1,
      workspaces: workspaces.map(({ id, type }, order) => ({
        id,
        name: id,
        type,
        color: '#38BDF8',
        collapsed: false,
        order,
      })),
    },
  });
  for (const { id, ...manifest } of workspaces)
    write(join(dataDir, 'workspaces', id), {
      'workspace.json': { version: 1, ...manifest },
      'worktrees.json': {
        version: 1,
        worktrees: [
          { id: WORKTREE, branchName: WORKTREE, createdAt: CREATED_AT },
        ],
      },
    });
  registerWorkspaceTypes(new Map(workspaces.map(({ id, type }) => [id, type])));

  return {
    dir,
    dataDir,
    worktreePath,
    scrub: (value) => value.split(dir).join('<root>'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function describeError(
  error: unknown,
  scrub: (value: string) => string,
): Record<string, unknown> {
  return error instanceof Error
    ? {
        name: error.name,
        message: scrub(error.message)
          .replace(/^Command failed: \S+/, 'Command failed: <git>')
          .replace(/[0-9a-f]{40}/g, '<sha>'),
      }
    : { thrown: String(error) };
}

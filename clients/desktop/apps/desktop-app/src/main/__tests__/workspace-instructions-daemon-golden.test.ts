/**
 * CAN-8801: the daemon reads a workspace's instructions from the same file
 * Electron main reads. Over one real data root and one real source repository,
 * the desktop host and the daemon's read-only host answer
 * `core.workspace.instructions.get` alike: a local workspace's own CLAUDE.md
 * (present, missing, unknown workspace, unreadable), a source-backed
 * workspace's project instruction file in every layout the IPC golden pins
 * (alias, mirror, escapes, a directory), a source path that is a linked
 * worktree of the reference repository, a bare repository, a checkout
 * subdirectory, a directory outside Git, and an invalid workspace ID. The
 * daemon finds the reference repository with its own lookup over Git, which
 * answers as Electron main's getRepoRootFromWorktree in every layout. Both
 * entry points to core.workspace.instructions.get, the workspace:load-claude-md
 * channel and the portal.workspace.claude_md.get command, read through it.
 */
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanopyHandlerContext } from '@canopy/core-runtime';

// Jest runs tests in a separate realm, so built-in fs errors fail the
// production `instanceof Error` checks. Rethrow them as same-realm errors with
// the same fields, which is what Electron main and the daemon see.
jest.mock('node:fs/promises', () => {
  const actual =
    jest.requireActual<Record<string, unknown>>('node:fs/promises');
  const sameRealm = (error: unknown): unknown =>
    typeof error === 'object' && error !== null && !(error instanceof Error)
      ? Object.assign(new Error(String(Reflect.get(error, 'message'))), error)
      : error;
  const wrapped = Object.fromEntries(
    ['access', 'lstat', 'readFile', 'readlink', 'realpath', 'stat'].map(
      (name) => {
        const original = actual[name];
        if (typeof original !== 'function') throw new Error(name);
        return [
          name,
          async (...args: unknown[]): Promise<unknown> => {
            try {
              return await Reflect.apply(original, actual, args);
            } catch (error) {
              throw sameRealm(error);
            }
          },
        ];
      },
    ),
  );
  return { ...actual, ...wrapped };
});
jest.mock('../lib/desktop-telemetry', () => ({
  recordWorkspaceCrudTelemetry: jest.fn(),
  recordWorktreeCrudTelemetry: jest.fn(),
}));

import { createCoreWorkspaceInstructionsHandlers } from '@canopy/core-runtime/node/workspace/workspace-instructions';
import {
  createCoreWorkspaceInstructionsReadModule,
  createDaemonWorkspaceInstructionsHost,
  gitReferenceRepoRoot,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';
import { getRepoRootFromWorktree } from '@canopy/desktop-shared/lib/git';
import { desktopWorkspaceInstructionsHost } from '../canopy-runtime/core-workspace-instructions-adapter';

jest.setTimeout(30_000);

let dir: string;
let dataDir: string;
let repo: string;
let worktree: string;
let bare: string;
let nested: string;
let linkedNested: string;
let plain: string;
let originalDataDir: string | undefined;

const context = {
  requestId: 'instructions-daemon-golden',
  caller: {
    principalId: 'local-desktop-user',
    clientInstanceId: 'instructions-daemon-golden',
    authorityId: 'local',
    interfaceKind: 'desktop',
    grants: ['core.workspace.read'],
  },
  metadata: {},
  signal: new AbortController().signal,
} as unknown as CanopyHandlerContext;

function writeWorkspace(id: string, config: Record<string, unknown>): void {
  mkdirSync(join(dataDir, 'workspaces', id), { recursive: true });
  writeFileSync(
    join(dataDir, 'workspaces', id, 'workspace.json'),
    JSON.stringify({ version: 1, repos: [], ...config }),
  );
}

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/** The daemon's common-dir read, `git rev-parse --git-common-dir` in a path. */
const daemonGit = {
  read: (read: { readonly kind: string }, cwd: string): Promise<string> =>
    read.kind === 'common-dir'
      ? Promise.resolve(
          execFileSync('git', ['rev-parse', '--git-common-dir'], {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
          }),
        )
      : Promise.reject(new Error(read.kind)),
};
const daemonRepoRoot = gitReferenceRepoRoot(daemonGit, 10_000);

/** A lookup's root, or that it refused. */
async function rootOf(
  lookup: () => Promise<string>,
): Promise<{ root: string } | { refused: true }> {
  try {
    return { root: await lookup() };
  } catch {
    return { refused: true };
  }
}

/** The answer or the refusal, as a caller of the query sees it. */
async function outcome(
  read: () => Promise<{ content: string }> | { content: string },
): Promise<Record<string, unknown>> {
  try {
    return { content: (await read()).content };
  } catch (error) {
    if (!(error instanceof Error)) return { thrown: String(error) };
    const payload: unknown = Reflect.get(error, 'payload');
    return {
      name: error.name,
      message: error.message.split(dir).join('<root>'),
      ...(payload !== undefined && { payload }),
    };
  }
}

async function both(workspaceId: string): Promise<{
  desktop: Record<string, unknown>;
  daemon: Record<string, unknown>;
}> {
  const desktop = createCoreWorkspaceInstructionsHandlers(
    desktopWorkspaceInstructionsHost,
  ).queries['core.workspace.instructions.get'];
  const daemon = createCoreWorkspaceInstructionsReadModule(
    createDaemonWorkspaceInstructionsHost({
      dataRoot: dataDir,
      repoRoot: daemonRepoRoot,
    }),
  ).handlers.queries['core.workspace.instructions.get'];
  if (!daemon) throw new Error('the daemon module serves no get');
  return {
    desktop: await outcome(() => desktop({ workspaceId }, context)),
    daemon: await outcome(
      () => daemon({ workspaceId }, context) as Promise<{ content: string }>,
    ),
  };
}

beforeAll(() => {
  dir = realpathSync(
    mkdtempSync(join(tmpdir(), 'instructions-daemon-golden-')),
  );
  dataDir = join(dir, 'data');
  repo = join(dir, 'repo');
  worktree = join(dir, 'linked');
  mkdirSync(repo, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main', repo]);
  git(repo, [
    '-c',
    'user.email=golden@example.invalid',
    '-c',
    'user.name=Golden',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'root',
  ]);
  git(repo, ['worktree', 'add', '-q', '-b', 'linked', worktree]);
  bare = join(dir, 'bare.git');
  git(dir, ['init', '-q', '--bare', bare]);
  nested = join(repo, 'nested', 'dir');
  mkdirSync(nested, { recursive: true });
  linkedNested = join(worktree, 'nested');
  mkdirSync(linkedNested, { recursive: true });
  plain = join(dir, 'plain');
  mkdirSync(plain, { recursive: true });
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataDir;
  writeWorkspace('local-ws', { type: 'multi-repo' });
  writeWorkspace('broken-ws', { type: 'multi-repo' });
  mkdirSync(join(dataDir, 'workspaces', 'broken-ws', 'CLAUDE.md'));
  writeWorkspace('linked-ws', { type: 'multi-repo', sourceRepoPath: worktree });
  writeWorkspace('empty-source-ws', { type: 'multi-repo', sourceRepoPath: '' });
  writeWorkspace('bare-ws', { type: 'multi-repo', sourceRepoPath: bare });
  writeWorkspace('nested-ws', { type: 'multi-repo', sourceRepoPath: nested });
  writeWorkspace('plain-ws', { type: 'multi-repo', sourceRepoPath: plain });
  writeWorkspace('missing-ws', {
    type: 'multi-repo',
    sourceRepoPath: join(dir, 'missing'),
  });
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const name of ['AGENTS.md', 'CLAUDE.md'])
    rmSync(join(repo, name), { force: true, recursive: true });
  rmSync(join(dataDir, 'workspaces', 'local-ws', 'CLAUDE.md'), {
    force: true,
  });
});

describe('core.workspace.instructions.get on the daemon (CAN-8801)', () => {
  it('reads a local workspace copy, and empty before one exists', async () => {
    const missing = await both('local-ws');
    writeFileSync(
      join(dataDir, 'workspaces', 'local-ws', 'CLAUDE.md'),
      '# Local',
    );
    const present = await both('local-ws');
    expect(missing).toEqual({
      desktop: { content: '' },
      daemon: { content: '' },
    });
    expect(present).toEqual({
      desktop: { content: '# Local' },
      daemon: { content: '# Local' },
    });
  });

  it('reads an unknown workspace and an empty source path through the local path', async () => {
    const unknown = await both('ghost-ws');
    const emptySource = await both('empty-source-ws');
    expect(unknown.daemon).toEqual(unknown.desktop);
    expect(unknown.daemon).toEqual({ content: '' });
    expect(emptySource.daemon).toEqual(emptySource.desktop);
  });

  it('propagates a non-ENOENT read error alike', async () => {
    const { desktop, daemon } = await both('broken-ws');
    expect(daemon).toEqual(desktop);
    expect(daemon).toMatchObject({ name: 'Error' });
  });

  it.each(['../escape', 'UPPER', ''])(
    'refuses the invalid workspace ID %j alike',
    async (workspaceId) => {
      const { desktop, daemon } = await both(workspaceId);
      expect(daemon).toEqual(desktop);
      expect(daemon).toMatchObject({
        payload: {
          kind: 'invalid_argument',
          code: 'core.workspace.instructions.invalidWorkspaceId',
        },
      });
    },
  );

  it.each([
    ['none', (): void => undefined],
    ['agents-only', (): void => writeFileSync(join(repo, 'AGENTS.md'), '# A')],
    ['claude-only', (): void => writeFileSync(join(repo, 'CLAUDE.md'), '# C')],
    [
      'equal-mirror',
      (): void => {
        writeFileSync(join(repo, 'AGENTS.md'), '# Same');
        writeFileSync(join(repo, 'CLAUDE.md'), '# Same');
      },
    ],
    [
      'unequal-pair',
      (): void => {
        writeFileSync(join(repo, 'AGENTS.md'), '# A');
        writeFileSync(join(repo, 'CLAUDE.md'), '# C');
      },
    ],
    [
      'agents-link',
      (): void => {
        writeFileSync(join(repo, 'CLAUDE.md'), '# C');
        symlinkSync('CLAUDE.md', join(repo, 'AGENTS.md'));
      },
    ],
    [
      'agents-escape',
      (): void => symlinkSync('../outside.md', join(repo, 'AGENTS.md')),
    ],
    [
      'claude-escape',
      (): void => symlinkSync('../outside.md', join(repo, 'CLAUDE.md')),
    ],
    ['claude-directory', (): void => mkdirSync(join(repo, 'CLAUDE.md'))],
  ])(
    'reads a source-backed %s layout from the same file',
    async (layout, arrange) => {
      writeFileSync(join(dir, 'outside.md'), '# Outside');
      arrange();
      // One workspace per layout: main caches each manifest read.
      writeWorkspace(`source-${layout}`, {
        type: 'multi-repo',
        sourceRepoPath: repo,
      });
      const { desktop, daemon } = await both(`source-${layout}`);
      expect(daemon).toEqual(desktop);
    },
  );

  it.each([
    ['a bare repository', 'bare-ws'],
    ['a checkout subdirectory', 'nested-ws'],
    ['a directory outside Git', 'plain-ws'],
    ['a missing path', 'missing-ws'],
  ])('reads a source path that is %s alike', async (_layout, workspaceId) => {
    writeFileSync(join(repo, 'CLAUDE.md'), '# Reference');
    const { desktop, daemon } = await both(workspaceId);
    expect(daemon).toEqual(desktop);
  });

  it("reads a linked worktree source path from the reference repository's file", async () => {
    writeFileSync(join(repo, 'CLAUDE.md'), '# Reference');
    writeFileSync(join(worktree, 'CLAUDE.md'), '# Linked');
    const { desktop, daemon } = await both('linked-ws');
    expect(daemon).toEqual(desktop);
    expect(daemon).toEqual({ content: '# Reference' });
  });

  it.each([
    ['the main checkout', (): string => repo],
    ['a checkout subdirectory', (): string => nested],
    ['a linked worktree', (): string => worktree],
    ['a linked worktree subdirectory', (): string => linkedNested],
    ['a bare repository', (): string => bare],
    ['a directory outside Git', (): string => plain],
    ['a missing path', (): string => join(dir, 'missing')],
  ])(
    'finds the reference repository of %s as getRepoRootFromWorktree does',
    async (_layout, path) => {
      const desktop = await rootOf(() => getRepoRootFromWorktree(path()));
      const daemon = await rootOf(() => daemonRepoRoot(path()));
      expect(daemon).toEqual(desktop);
    },
  );

  // The code graph's lookup passes its caller's signal (CAN-7973).
  it("ends the reference repository lookup when its caller's signal aborts", async () => {
    const stalledGit = {
      read: (
        _read: { readonly kind: string },
        _cwd: string,
        options: { readonly signal?: AbortSignal },
      ): Promise<string> =>
        new Promise((_resolve, reject) => {
          if (options.signal?.aborted) reject(new Error('aborted'));
          options.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    };
    const caller = new AbortController();
    const lookup = rootOf(() =>
      gitReferenceRepoRoot(stalledGit, 60_000)(repo, caller.signal),
    );
    caller.abort();
    const settled = await Promise.race([
      lookup,
      new Promise<'still reading'>((done) =>
        setTimeout(() => done('still reading'), 1_000),
      ),
    ]);
    expect(settled).toEqual({ refused: true });
  });
});

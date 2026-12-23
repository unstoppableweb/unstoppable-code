import { execFileSync, type spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GitRepositoryWriteError,
  type GitHubCredentialLease,
  type GitHubCredentialLeasePort,
  type GitHubCredentialLeaseRefusal,
} from '@canopy/core-runtime/node/git';
import {
  createGitWriteHostWith,
  gitWriteCommandFor,
  type GitWriteHostSeams,
} from '../git-write/host';
import type { SupervisionOperations } from '../supervision/shared';

const posix = process.platform === 'win32' ? describe.skip : describe;
const environment = { PATH: '/usr/bin:/bin', HOME: '/tmp' };

const windowsEnvironment = {
  Path: 'C:\\Windows\\System32',
  SystemRoot: 'C:\\Windows',
  USERPROFILE: 'C:\\Users\\dev',
};
const WINDOWS_GIT = 'C:\\Program Files\\Git\\cmd\\git.exe';

/**
 * CAN-9905: the argv Windows plans for `write`, or the code it refuses with.
 * Windows plans what POSIX plans, except its null device and host paths.
 */
function windowsArgs(write: unknown): readonly string[] | string | undefined {
  try {
    return gitWriteCommandFor('win32', write, windowsEnvironment)(WINDOWS_GIT)
      .args;
  } catch (error) {
    return error instanceof GitRepositoryWriteError ? error.code : undefined;
  }
}
function windowsExpectation(
  write: object,
  args: readonly string[],
): readonly string[] | string {
  const path: unknown = Reflect.get(write, 'path');
  if (typeof path === 'string' && path.startsWith('/'))
    return 'invalid_request';
  return args.map((arg) =>
    arg === 'core.hooksPath=/dev/null' ? 'core.hooksPath=\\\\.\\nul' : arg,
  );
}

/** The code a synchronous refusal carries. */
function refusalCode(refuse: () => unknown): string | undefined {
  try {
    refuse();
  } catch (error) {
    return error instanceof GitRepositoryWriteError ? error.code : undefined;
  }
  return undefined;
}

describe('Git write commands (CAN-4108)', () => {
  it.each([
    [
      {
        kind: 'worktree-add',
        path: '/target',
        branch: 'topic',
        create: true,
        startPoint: 'origin/main',
      },
      [
        '-c',
        'core.hooksPath=/dev/null',
        'worktree',
        'add',
        '-b',
        'topic',
        '/target',
        'origin/main',
      ],
    ],
    [
      {
        kind: 'worktree-add',
        path: '/target',
        branch: 'topic',
        create: false,
        startPoint: null,
      },
      ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '/target', 'topic'],
    ],
    [
      { kind: 'worktree-remove', path: '/target' },
      ['worktree', 'remove', '--force', '--', '/target'],
    ],
    [{ kind: 'worktree-prune' }, ['worktree', 'prune']],
  ])(
    'CAN-5940 plans %o unbounded with forced non-interactive env',
    (write, args) => {
      expect(
        gitWriteCommandFor('linux', write, {
          ...environment,
          GIT_TERMINAL_PROMPT: '1',
          GCM_INTERACTIVE: 'always',
        })('/usr/bin/git'),
      ).toEqual({
        file: '/usr/bin/git',
        args,
        env: {
          ...environment,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
        },
        timeoutMs: undefined,
      });
      expect(windowsArgs(write)).toEqual(windowsExpectation(write, args));
    },
  );
  it.each([
    {
      kind: 'worktree-add',
      path: '../outside',
      branch: 'topic',
      create: true,
      startPoint: null,
    },
    {
      kind: 'worktree-add',
      path: '/target',
      branch: '-b',
      create: true,
      startPoint: null,
    },
    {
      kind: 'worktree-add',
      path: '/target',
      branch: 'topic',
      create: true,
      startPoint: '--detach',
    },
    { kind: 'worktree-remove', path: '/tmp/x\0y' },
    { kind: 'worktree-remove', path: '' },
  ])('CAN-5940 refuses unsafe worktree command %o', (write) => {
    expect(
      refusalCode(() => gitWriteCommandFor('linux', write, environment)),
    ).toBe('invalid_request');
  });

  it('plans desktop argv with Git non-interactive switches added', () => {
    const plan = gitWriteCommandFor(
      'darwin',
      {
        kind: 'checkout-new-branch',
        name: 'feature',
        startPoint: 'origin/main',
      },
      environment,
    )('/usr/bin/git');
    expect(plan).toEqual({
      file: '/usr/bin/git',
      args: ['checkout', '-b', 'feature', 'origin/main'],
      env: {
        ...environment,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
      },
      timeoutMs: undefined,
    });
    expect(
      gitWriteCommandFor(
        'linux',
        { kind: 'fetch-origin-branch', branch: 'pr/1' },
        environment,
      )('/usr/bin/git'),
    ).toMatchObject({
      args: [
        'fetch',
        '--no-tags',
        'origin',
        'refs/heads/pr/1:refs/remotes/origin/pr/1',
      ],
      timeoutMs: 10_000,
    });
    // CAN-10303: main's repair fetch, within the origin fetch refspec,
    // bounded, with the askpass helpers main's fetch runs.
    expect(
      gitWriteCommandFor(
        'linux',
        { kind: 'fetch-origin-bounded' },
        { ...environment, GIT_ASKPASS: '/askpass/git' },
      )('/usr/bin/git'),
    ).toEqual({
      file: '/usr/bin/git',
      args: ['fetch', 'origin'],
      env: {
        ...environment,
        GIT_ASKPASS: '/askpass/git',
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
      },
      timeoutMs: 10_000,
    });
    // CAN-10863: the admission's `askpass: 'off'` runs no askpass helper,
    // configured or inherited, as the review reads run: credential helpers
    // and the SSH agent still answer.
    for (const [write, args] of [
      [
        { kind: 'fetch-origin-bounded', askpass: 'off' },
        ['-c', 'core.askPass=', 'fetch', 'origin'],
      ],
      [
        { kind: 'fetch-origin-bounded', prune: true, askpass: 'off' },
        ['-c', 'core.askPass=', 'fetch', '--prune', 'origin'],
      ],
    ] as const)
      expect(
        gitWriteCommandFor('linux', write, {
          ...environment,
          GIT_ASKPASS: '/askpass/git',
          SSH_ASKPASS: '/askpass/ssh',
          SSH_ASKPASS_REQUIRE: 'force',
        })('/usr/bin/git'),
      ).toEqual({
        file: '/usr/bin/git',
        args,
        env: {
          ...environment,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
          SSH_ASKPASS_REQUIRE: 'never',
        },
        timeoutMs: 10_000,
      });
    for (const askpass of ['on', 'OFF', true, false, null])
      expect(() =>
        gitWriteCommandFor(
          'linux',
          { kind: 'fetch-origin-bounded', askpass },
          environment,
        ),
      ).toThrow(GitRepositoryWriteError);
  });

  it.each([
    [
      { kind: 'rename-current-branch', name: 'renamed' },
      ['branch', '-m', 'renamed'],
    ],
    [{ kind: 'delete-branch', branch: 'old' }, ['branch', '-d', 'old']],
    [{ kind: 'force-delete-branch', branch: 'old' }, ['branch', '-D', 'old']],
    [
      { kind: 'delete-branch-ref', branch: 'old', tip: 'a'.repeat(40) },
      ['update-ref', '-d', 'refs/heads/old', 'a'.repeat(40)],
    ],
    [
      { kind: 'delete-branch-ref', branch: 'old', tip: 'b'.repeat(64) },
      ['update-ref', '-d', 'refs/heads/old', 'b'.repeat(64)],
    ],
    // CAN-10710: forceAtTip's delete names the full id it deleted, and its
    // recreate never moves an existing branch.
    [
      { kind: 'force-delete-branch-reporting', branch: 'old', hashLength: 40 },
      ['-c', 'core.abbrev=40', 'branch', '-D', 'old'],
    ],
    [
      { kind: 'force-delete-branch-reporting', branch: 'old', hashLength: 64 },
      ['-c', 'core.abbrev=64', 'branch', '-D', 'old'],
    ],
    [
      { kind: 'create-branch-at', branch: 'old', commit: 'a'.repeat(40) },
      ['branch', '--no-track', 'old', 'a'.repeat(40)],
    ],
  ])('plans the CAN-5516 ref command %o, unbounded', (write, args) => {
    expect(
      gitWriteCommandFor('linux', write, environment)('/usr/bin/git'),
    ).toMatchObject({ args, timeoutMs: undefined });
  });

  // CAN-10710: only the reporting delete runs in the C locale, over any
  // spelling of the locale keys the request carried.
  it('runs only the reporting branch delete in the C locale', () => {
    const localized = { ...environment, lc_all: 'uk_UA.UTF-8', LANGUAGE: 'uk' };
    expect(
      gitWriteCommandFor(
        'win32',
        {
          kind: 'force-delete-branch-reporting',
          branch: 'old',
          hashLength: 40,
        },
        { ...localized, SystemRoot: 'C:\\Windows', PATH: 'C:\\Git\\cmd' },
      )('C:\\Git\\cmd\\git.exe').env,
    ).toMatchObject({ LC_ALL: 'C', LANGUAGE: 'C' });
    const reporting = gitWriteCommandFor(
      'linux',
      { kind: 'force-delete-branch-reporting', branch: 'old', hashLength: 40 },
      localized,
    )('/usr/bin/git').env;
    expect(reporting).toMatchObject({ LC_ALL: 'C', LANGUAGE: 'C' });
    expect(reporting).not.toHaveProperty('lc_all');
    expect(
      gitWriteCommandFor(
        'linux',
        { kind: 'force-delete-branch', branch: 'old' },
        localized,
      )('/usr/bin/git').env,
    ).toMatchObject({ lc_all: 'uk_UA.UTF-8', LANGUAGE: 'uk' });
  });

  it.each([
    [{ kind: 'rename-current-branch', name: '-M' }],
    [{ kind: 'rename-current-branch', name: '' }],
    [{ kind: 'delete-branch', branch: '--remotes' }],
    [{ kind: 'force-delete-branch', branch: 'a\0b' }],
    [{ kind: 'delete-branch-ref', branch: 'old', tip: 'HEAD' }],
    [{ kind: 'delete-branch-ref', branch: 'old', tip: 'a'.repeat(39) }],
    [{ kind: 'delete-branch-ref', branch: 'old', tip: 'A'.repeat(40) }],
    [{ kind: 'delete-branch-ref', branch: 'old', tip: `${'a'.repeat(40)}^` }],
    [{ kind: 'delete-branch-ref', branch: '-d', tip: 'a'.repeat(40) }],
    [{ kind: 'force-delete-branch-reporting', branch: 'old', hashLength: 12 }],
    [{ kind: 'force-delete-branch-reporting', branch: 'old' }],
    [{ kind: 'force-delete-branch-reporting', branch: '-D', hashLength: 40 }],
    [{ kind: 'create-branch-at', branch: 'old', commit: 'HEAD' }],
    [{ kind: 'create-branch-at', branch: '--force', commit: 'a'.repeat(40) }],
    [{ kind: 'checkout', branch: '-f' }],
    [{ kind: 'checkout', branch: '' }],
    [{ kind: 'checkout', branch: 'a\0b' }],
    [{ kind: 'checkout-new-branch', name: 'x', startPoint: '--orphan' }],
    [{ kind: 'local-branch', branch: 7 }],
    [{ kind: 'reset', branch: 'main' }],
    [null],
  ])('refuses %o before any selection', (write) => {
    expect(
      refusalCode(() => gitWriteCommandFor('darwin', write, environment)),
    ).toBe('invalid_request');
  });

  it.each([
    [{ kind: 'head-sha' }, ['rev-parse', '--verify', 'HEAD']],
    [
      { kind: 'tracking-head-sha', branch: 'topic' },
      ['rev-parse', '--verify', 'refs/remotes/origin/topic'],
    ],
    [{ kind: 'stage-all' }, ['add', '-A']],
    [
      { kind: 'commit-message', message: '  message\n' },
      ['commit', '-m', 'message'],
    ],
    [
      {
        kind: 'push-head',
        key: 'dispatch',
        branch: 'feat/x',
        headSha: 'a'.repeat(40),
      },
      ['push', 'origin', `${'a'.repeat(40)}:refs/heads/feat/x`],
    ],
    [
      { kind: 'set-upstream', branch: 'feat/x' },
      ['branch', '--set-upstream-to=refs/remotes/origin/feat/x', 'feat/x'],
    ],
  ])(
    'plans commit/push %o without force or timeout, on win32 too',
    (write, args) => {
      expect(
        gitWriteCommandFor('linux', write, environment)('/usr/bin/git'),
      ).toMatchObject({
        args,
        timeoutMs: undefined,
        env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      });
      expect(windowsArgs(write)).toEqual(windowsExpectation(write, args));
    },
  );
  it.each([
    { kind: 'commit-message', message: '' },
    { kind: 'commit-message', message: '   ' },
    { kind: 'commit-message', message: 'a\0b' },
    { kind: 'commit-message', message: 'a'.repeat(100001) },
    { kind: 'tracking-head-sha', branch: '-bad' },
    { kind: 'push-head', key: '', branch: 'main', headSha: 'a'.repeat(40) },
    { kind: 'push-head', key: 'k', branch: 'main', headSha: 'HEAD' },
    { kind: 'push-head', key: 'k', branch: '-f', headSha: 'a'.repeat(40) },
    { kind: 'push-head', key: 'k' },
    { kind: 'set-upstream', branch: '--bad' },
  ])('rejects invalid commit/push argv %o', (write) => {
    expect(
      refusalCode(() => gitWriteCommandFor('linux', write, environment)),
    ).toBe('invalid_request');
  });

  it('CAN-9905: plans Windows worktree paths, hooks and environment for a Windows child', () => {
    const plan = gitWriteCommandFor(
      'win32',
      {
        kind: 'worktree-add',
        path: 'C:\\Users\\dev\\wt',
        branch: 'topic',
        create: true,
        startPoint: null,
      },
      {
        ...windowsEnvironment,
        git_terminal_prompt: '1',
        Gcm_Interactive: 'always',
      },
    )(WINDOWS_GIT);
    expect(plan.file).toBe(WINDOWS_GIT);
    expect(plan.args).toEqual([
      '-c',
      'core.hooksPath=\\\\.\\nul',
      'worktree',
      'add',
      '-b',
      'topic',
      'C:\\Users\\dev\\wt',
    ]);
    // One value per case-insensitive key: the forced switches win.
    const keys = Object.keys(plan.env).map((key) => key.toUpperCase());
    expect(new Set(keys).size).toBe(keys.length);
    expect(plan.env).toMatchObject({
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      Path: windowsEnvironment.Path,
      SystemRoot: windowsEnvironment.SystemRoot,
    });
    expect(plan.env).not.toHaveProperty('git_terminal_prompt');
    expect(plan.env).not.toHaveProperty('Gcm_Interactive');
    // A Windows child needs PATH and SystemRoot; a POSIX Git never runs.
    expect(
      refusalCode(() =>
        gitWriteCommandFor('win32', { kind: 'status' }, environment),
      ),
    ).toBe('invalid_request');
    expect(
      refusalCode(() =>
        gitWriteCommandFor(
          'win32',
          { kind: 'status' },
          windowsEnvironment,
        )('/usr/bin/git'),
      ),
    ).toBe('git_unavailable');
    expect(windowsArgs({ kind: 'worktree-remove', path: 'relative\\wt' })).toBe(
      'invalid_request',
    );
    // A drive-relative path names the drive's current folder, not the checkout,
    // and a colon after a name names an NTFS alternate data stream.
    const driveRelative = { kind: 'remove-paths', paths: ['C:notes.txt'] };
    expect(windowsArgs(driveRelative)).toBe('invalid_request');
    expect(
      windowsArgs({ kind: 'remove-paths', paths: ['notes.txt:stream'] }),
    ).toBe('invalid_request');
    expect(
      gitWriteCommandFor('linux', driveRelative, environment)('/usr/bin/git')
        .args,
    ).toEqual(['--literal-pathspecs', 'rm', '-f', '--', 'C:notes.txt']);
    // Disabled hooks on Windows use the null device, never /dev/null.
    expect(windowsArgs({ kind: 'clean-fd', disableHooks: true })).toEqual([
      '-c',
      'core.hooksPath=\\\\.\\nul',
      'clean',
      '-fd',
    ]);
  });

  it('runs only an absolute selected Git', () => {
    const plan = gitWriteCommandFor('linux', { kind: 'status' }, environment);
    expect(refusalCode(() => plan('git'))).toBe('git_unavailable');
  });
});

describe('Git fetch and pull commands (CAN-5517)', () => {
  it.each([
    [{ kind: 'fetch-origin', prune: true }, ['fetch', '--prune', 'origin']],
    [{ kind: 'fetch-origin', prune: false }, ['fetch', 'origin']],
    [
      { kind: 'pull-fast-forward', branch: 'feature/a' },
      ['pull', '--ff-only', 'origin', 'feature/a'],
    ],
    [
      { kind: 'pull-rebase', branch: 'feature/a' },
      ['pull', '--rebase', '--autostash', 'origin', 'feature/a'],
    ],
    [
      { kind: 'rebase-state-path', name: 'rebase-merge' },
      ['rev-parse', '--git-path', 'rebase-merge'],
    ],
    [
      { kind: 'rebase-state-path', name: 'rebase-apply' },
      ['rev-parse', '--git-path', 'rebase-apply'],
    ],
    [{ kind: 'stash-list' }, ['stash', 'list']],
    [{ kind: 'porcelain-status' }, ['status', '--porcelain=v1']],
  ])(
    'plans %o as the desktop pull flow runs it, unbounded and non-interactive',
    (write, args) => {
      expect(
        gitWriteCommandFor('darwin', write, environment)('/usr/bin/git'),
      ).toEqual({
        file: '/usr/bin/git',
        args,
        env: {
          ...environment,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
        },
        timeoutMs: undefined,
      });
    },
  );

  it.each([
    [{ kind: 'fetch-origin' }],
    [{ kind: 'fetch-origin', prune: 'yes' }],
    [{ kind: 'pull-rebase', branch: '--exec=sh' }],
    [{ kind: 'pull-fast-forward', branch: '' }],
    [{ kind: 'pull-fast-forward', branch: 'a\0b' }],
    [{ kind: 'rebase-state-path', name: 'config' }],
    [{ kind: 'rebase-state-path', name: '../../etc' }],
  ])('refuses %o before any selection', (write) => {
    expect(
      refusalCode(() => gitWriteCommandFor('linux', write, environment)),
    ).toBe('invalid_request');
  });

  it('CAN-9905: plans fetch and pull on win32 as on POSIX', () => {
    expect(windowsArgs({ kind: 'fetch-origin', prune: true })).toEqual([
      'fetch',
      '--prune',
      'origin',
    ]);
    expect(windowsArgs({ kind: 'pull-rebase', branch: 'main' })).toEqual([
      'pull',
      '--rebase',
      '--autostash',
      'origin',
      'main',
    ]);
  });
});

posix('Git write host', () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'git-write-host-')));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A stand-in Git that records its argv, then runs `body`. */
  function fakeGit(body: string): string {
    const file = join(dir, 'fake-git');
    writeFileSync(
      file,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\n${body}\n`,
    );
    chmodSync(file, 0o755);
    return file;
  }

  it('runs a command in the trusted directory and answers its exit and stdout', async () => {
    const executable = fakeGit("printf ' M a.txt\\n'; exit 0");
    const host = createGitWriteHostWith(
      {
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        environment,
        selectExecutable: () => Promise.resolve(executable),
      },
      {},
    );
    await expect(host.port.run({ kind: 'status' }, dir)).resolves.toEqual({
      exitCode: 0,
      stdout: ' M a.txt\n',
    });
    expect(readFileSync(join(dir, 'argv'), 'utf8')).toBe(
      'status\n--porcelain\n--untracked-files=normal\n',
    );
    await expect(host.stop(new AbortController().signal)).resolves.toEqual({
      state: 'stopped',
    });
  });

  it("runs a command with the request's forwarded environment, never merged, prompts still off (CAN-5496)", async () => {
    const executable = fakeGit(
      `env | sort > "${dir}/env"; printf '%s %s' "$GIT_TERMINAL_PROMPT" "$GCM_INTERACTIVE" > "${dir}/switches"`,
    );
    const selections: AbortSignal[] = [];
    const host = createGitWriteHostWith(
      {
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        environment: { ...environment, DAEMON_ONLY: 'snapshot' },
        selectExecutable: (signal) => {
          selections.push(signal);
          return Promise.resolve(executable);
        },
      },
      {},
    );
    const childEnv = (): string => readFileSync(join(dir, 'env'), 'utf8');
    await host.port.run({ kind: 'checkout', branch: 'main' }, dir, {
      PATH: '/usr/bin:/bin',
      FORWARDED_ONLY: 'request',
      GIT_TERMINAL_PROMPT: '1',
      GCM_INTERACTIVE: 'always',
    });
    expect(childEnv()).toContain('FORWARDED_ONLY=request\n');
    expect(childEnv()).not.toContain('DAEMON_ONLY');
    expect(readFileSync(join(dir, 'switches'), 'utf8')).toBe('0 never');
    // The next request without one is back on the startup snapshot.
    await host.port.run({ kind: 'status' }, dir);
    expect(childEnv()).toContain('DAEMON_ONLY=snapshot\n');
    expect(childEnv()).not.toContain('FORWARDED_ONLY');
    // A value a child cannot hold is refused before selection or any spawn.
    rmSync(join(dir, 'argv'));
    await expect(
      host.port.run({ kind: 'status' }, dir, { BAD: 'a\0b' }),
    ).rejects.toEqual(new GitRepositoryWriteError('invalid_request'));
    expect(selections).toHaveLength(2);
    expect(() => readFileSync(join(dir, 'argv'))).toThrow();
  });

  it('refuses a stale recipient lease without spawning a push or retrying credentials', async () => {
    const executable = fakeGit('exit 0');
    const revoke = jest.fn((): void => undefined);
    const mint = jest.fn<
      ReturnType<GitHubCredentialLeasePort['mint']>,
      Parameters<GitHubCredentialLeasePort['mint']>
    >(
      (request): ReturnType<GitHubCredentialLeasePort['mint']> =>
        Promise.resolve({
          kind: 'minted',
          lease: {
            ...request,
            deliver: (): Promise<GitHubCredentialLeaseRefusal> =>
              Promise.resolve({ kind: 'refused', reason: 'stale' }),
            revoke,
          },
        }),
    );
    const host = createGitWriteHostWith(
      {
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        environment,
        selectExecutable: () => Promise.resolve(executable),
        githubLeases: { mint },
      },
      {},
    );
    await expect(
      host.port.run(
        {
          kind: 'push-head',
          key: 'one-dispatch',
          branch: 'main',
          headSha: 'a'.repeat(40),
        },
        dir,
        environment,
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'permission_denied', retry: { kind: 'never' } },
    });
    expect(mint).toHaveBeenCalledTimes(1);
    expect(mint).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: 'git-push',
        audience: { operation: 'worker.git.push', key: 'one-dispatch' },
      }),
    );
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(() => readFileSync(join(dir, 'argv'))).toThrow();
    await expect(host.stop(new AbortController().signal)).resolves.toEqual({
      state: 'stopped',
    });
  });

  it('pushes with the request environment and no token when the vault holds no credential, and refuses every other mint refusal (CAN-4731)', async () => {
    const executable = fakeGit(`env > "${dir}/env"; exit 0`);
    const reasons: GitHubCredentialLeaseRefusal['reason'][] = [
      'absent',
      'stale',
      'locked',
      'unavailable',
      'source_failed',
    ];
    for (const reason of reasons) {
      rmSync(join(dir, 'argv'), { force: true });
      rmSync(join(dir, 'env'), { force: true });
      const host = createGitWriteHostWith(
        {
          os: process.platform === 'darwin' ? 'darwin' : 'linux',
          environment,
          selectExecutable: () => Promise.resolve(executable),
          githubLeases: {
            mint: (): Promise<GitHubCredentialLeaseRefusal> =>
              Promise.resolve({ kind: 'refused', reason }),
          },
        },
        {},
      );
      const push = host.port.run(
        {
          kind: 'push-head',
          key: 'one-dispatch',
          branch: 'main',
          headSha: 'a'.repeat(40),
        },
        dir,
        { ...environment, FORWARDED_ONLY: 'request' },
      );
      if (reason === 'absent') {
        await expect(push).resolves.toMatchObject({ exitCode: 0 });
        expect(readFileSync(join(dir, 'argv'), 'utf8')).toBe(
          `push\norigin\n${'a'.repeat(40)}:refs/heads/main\n`,
        );
        const childEnvironment = readFileSync(join(dir, 'env'), 'utf8');
        expect(childEnvironment).toContain('FORWARDED_ONLY=request\n');
        expect(childEnvironment).not.toContain('GH_TOKEN');
      } else if (reason === 'locked') {
        // The one refusal the user can repair: typed, and still no push.
        await expect(push).rejects.toMatchObject({
          payload: {
            kind: 'failed_precondition',
            details: { credential: 'locked' },
            retry: { kind: 'never' },
          },
        });
        expect(() => readFileSync(join(dir, 'argv'))).toThrow();
      } else {
        await expect(push).rejects.toMatchObject({
          payload: { kind: 'permission_denied', retry: { kind: 'never' } },
        });
        expect(() => readFileSync(join(dir, 'argv'))).toThrow();
      }
      await host.stop(new AbortController().signal);
    }
  });

  it('fails a credential-less push to a password-demanding remote at once, never on a prompt (CAN-4731)', async () => {
    // Git prompts only when the switches allow it; this stand-in then hangs.
    const executable = fakeGit(
      [
        `if [ "$GIT_TERMINAL_PROMPT" != 0 ] || [ "$GCM_INTERACTIVE" != never ] || [ -t 0 ]; then sleep 60; fi`,
        `echo "fatal: could not read Username for 'https://github.com': terminal prompts disabled" >&2`,
        'exit 128',
      ].join('\n'),
    );
    const host = createGitWriteHostWith(
      {
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        environment,
        selectExecutable: () => Promise.resolve(executable),
        githubLeases: {
          mint: (): Promise<GitHubCredentialLeaseRefusal> =>
            Promise.resolve({ kind: 'refused', reason: 'absent' }),
        },
      },
      {},
    );
    const started = performance.now();
    await expect(
      host.port.run(
        {
          kind: 'push-head',
          key: 'one-dispatch',
          branch: 'main',
          headSha: 'a'.repeat(40),
        },
        dir,
        { ...environment, GIT_TERMINAL_PROMPT: '1', GCM_INTERACTIVE: 'always' },
      ),
    ).resolves.toEqual({ exitCode: 128, stdout: '', failure: 'authFailed' });
    expect(performance.now() - started).toBeLessThan(10_000);
    await host.stop(new AbortController().signal);
  });

  it('waits for pending mint admission on stop and never spawns its admitted push', async () => {
    const executable = fakeGit('exit 0');
    let admit: (() => void) | undefined;
    let mintStarted: (() => void) | undefined;
    const admission = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const started = new Promise<void>((resolve) => {
      mintStarted = resolve;
    });
    const revoke = jest.fn((): void => undefined);
    const lease: GitHubCredentialLease = {
      purpose: 'git-push',
      audience: { operation: 'worker.git.push', key: 'pending' },
      expiresAt: performance.now() + 30_000,
      deliver: (request, spawn) => {
        expect(request).toEqual({
          purpose: 'git-push',
          audience: { operation: 'worker.git.push', key: 'pending' },
        });
        return Promise.resolve({
          kind: 'delivered',
          value: spawn(new Uint8Array()),
        });
      },
      revoke,
    };
    const host = createGitWriteHostWith(
      {
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        environment,
        selectExecutable: () => Promise.resolve(executable),
        githubLeases: {
          mint: async () => {
            mintStarted?.();
            await admission;
            return { kind: 'minted', lease };
          },
        },
      },
      {},
    );
    const running = host.port.run(
      {
        kind: 'push-head',
        key: 'pending',
        branch: 'main',
        headSha: 'a'.repeat(40),
      },
      dir,
      environment,
    );
    const outcome = expect(running).rejects.toEqual(
      new GitRepositoryWriteError('stopped'),
    );
    await started;
    const stopping = host.stop(new AbortController().signal);
    admit?.();
    await outcome;
    await expect(stopping).resolves.toEqual({ state: 'stopped' });
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(() => readFileSync(join(dir, 'argv'))).toThrow();
  });

  it('never spawns a credential-less push whose absent mint settles after stop (CAN-4731)', async () => {
    const executable = fakeGit('exit 0');
    let answer: (() => void) | undefined;
    let mintStarted: (() => void) | undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const started = new Promise<void>((resolve) => {
      mintStarted = resolve;
    });
    const host = createGitWriteHostWith(
      {
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        environment,
        selectExecutable: () => Promise.resolve(executable),
        githubLeases: {
          mint: async (): Promise<GitHubCredentialLeaseRefusal> => {
            mintStarted?.();
            await answered;
            return { kind: 'refused', reason: 'absent' };
          },
        },
      },
      {},
    );
    const running = host.port.run(
      {
        kind: 'push-head',
        key: 'absent-after-stop',
        branch: 'main',
        headSha: 'a'.repeat(40),
      },
      dir,
      environment,
    );
    const outcome = expect(running).rejects.toEqual(
      new GitRepositoryWriteError('stopped'),
    );
    await started;
    const stopping = host.stop(new AbortController().signal);
    answer?.();
    await outcome;
    await expect(stopping).resolves.toEqual({ state: 'stopped' });
    expect(() => readFileSync(join(dir, 'argv'))).toThrow();
  });

  it('lets a started checkout finish across stop, then refuses new commands', async () => {
    const executable = fakeGit(`sleep 0.3; echo done > "${dir}/finished"`);
    const host = createGitWriteHostWith(
      {
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        environment,
        selectExecutable: () => Promise.resolve(executable),
      },
      {},
    );
    const started = host.port.run({ kind: 'checkout', branch: 'main' }, dir);
    // Let selection finish so the child has spawned.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const stopped = host.stop(new AbortController().signal);
    await expect(started).resolves.toEqual({ exitCode: 0, stdout: '' });
    await expect(stopped).resolves.toEqual({ state: 'stopped' });
    expect(readFileSync(join(dir, 'finished'), 'utf8')).toBe('done\n');
    await expect(
      host.port.run({ kind: 'checkout', branch: 'main' }, dir),
    ).rejects.toEqual(new GitRepositoryWriteError('stopped'));
  });

  it('reports a stop that a running command outlasts as unconfirmed, killing nothing', async () => {
    const executable = fakeGit(`sleep 0.5; echo done > "${dir}/finished"`);
    const host = createGitWriteHostWith(
      {
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        environment,
        selectExecutable: () => Promise.resolve(executable),
      },
      {},
    );
    const started = host.port.run({ kind: 'checkout', branch: 'main' }, dir);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const deadline = new AbortController();
    const stopped = host.stop(deadline.signal);
    deadline.abort();
    await expect(stopped).resolves.toEqual({ state: 'cleanup_unconfirmed' });
    await expect(started).resolves.toMatchObject({ exitCode: 0 });
    expect(readFileSync(join(dir, 'finished'), 'utf8')).toBe('done\n');
  });

  it('kills only the bounded fetch at its timeout', async () => {
    const executable = fakeGit('sleep 5');
    const host = createGitWriteHostWith(
      {
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        environment,
        selectExecutable: () => Promise.resolve(executable),
      },
      { fetchTimeoutMs: 150 },
    );
    await expect(
      host.port.run({ kind: 'fetch-origin-branch', branch: 'late' }, dir),
    ).rejects.toEqual(new GitRepositoryWriteError('timeout'));
  });

  it('never spawns a command whose request was cancelled while Git was being selected (CAN-9912)', async () => {
    const executable = fakeGit('exit 0');
    const selecting = Promise.withResolvers<void>();
    const selected = Promise.withResolvers<string>();
    const host = createGitWriteHostWith(
      {
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        environment,
        selectExecutable: () => {
          selecting.resolve();
          return selected.promise;
        },
      },
      {},
    );
    const request = new AbortController();
    const run = host.port.run(
      { kind: 'remote-set-head', branch: 'main' },
      dir,
      undefined,
      request.signal,
    );
    await selecting.promise;
    request.abort();
    selected.resolve(executable);
    await expect(run).rejects.toEqual(new GitRepositoryWriteError('cancelled'));
    expect(() => readFileSync(join(dir, 'argv'))).toThrow();
    // The control: the same write with a live request signal runs.
    await expect(
      host.port.run(
        { kind: 'remote-set-head', branch: 'main' },
        dir,
        undefined,
        new AbortController().signal,
      ),
    ).resolves.toEqual({ exitCode: 0, stdout: '' });
    expect(readFileSync(join(dir, 'argv'), 'utf8')).toBe(
      'remote\nset-head\norigin\n--\nmain\n',
    );
    await expect(host.stop(new AbortController().signal)).resolves.toEqual({
      state: 'stopped',
    });
  });

  it('answers a failed selection as Git unavailable, without running anything', async () => {
    const host = createGitWriteHostWith(
      {
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        environment,
        selectExecutable: () => Promise.reject(new Error('no git')),
      },
      {},
    );
    await expect(host.port.run({ kind: 'status' }, dir)).rejects.toEqual(
      new GitRepositoryWriteError('git_unavailable'),
    );
    await expect(host.port.run({ kind: 'status' }, 'relative')).rejects.toEqual(
      new GitRepositoryWriteError('invalid_request'),
    );
  });

  it('checks out a real branch with the real Git', async () => {
    const repo = join(dir, 'repo');
    const run = (...args: string[]): string =>
      execFileSync(
        'git',
        ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args],
        { cwd: repo, encoding: 'utf8' },
      ).trim();
    execFileSync('git', ['init', '-q', repo]);
    run('commit', '-q', '--allow-empty', '-m', 'init');
    run('branch', 'other');
    const git = execFileSync('/bin/sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    const host = createGitWriteHostWith(
      {
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        environment: { PATH: process.env.PATH ?? '', HOME: dir },
        selectExecutable: () => Promise.resolve(git),
      },
      {},
    );
    await expect(
      host.port.run({ kind: 'checkout', branch: 'other' }, repo),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(run('symbolic-ref', '--short', 'HEAD')).toBe('other');
    await expect(
      host.port.run({ kind: 'local-branch', branch: 'missing' }, repo),
    ).resolves.toMatchObject({ exitCode: 1 });
  });

  it('captures bounded commitOutput only for non-zero commit-message failures and keeps all other writes value-free (CAN-4731, CAN-7113)', async () => {
    const os = process.platform === 'darwin' ? 'darwin' : 'linux';

    // 1. Pre-commit hook failure on commit-message preserves stderr + stdout diagnostics.
    const hookFailGit = fakeGit(
      [
        `printf 'src/app.ts:12:5 error no-unused-vars\\n'`,
        `printf 'husky - pre-commit script failed (code 1)\\n' >&2`,
        'exit 1',
      ].join('\n'),
    );
    const hookHost = createGitWriteHostWith(
      {
        os,
        environment,
        selectExecutable: () => Promise.resolve(hookFailGit),
      },
      {},
    );
    const commitFailed = await hookHost.port.run(
      { kind: 'commit-message', message: 'feat: test' },
      dir,
    );
    expect(commitFailed).toEqual({
      exitCode: 1,
      stdout: 'src/app.ts:12:5 error no-unused-vars\n',
      failure: 'hookRejected',
      commitOutput:
        'src/app.ts:12:5 error no-unused-vars\nhusky - pre-commit script failed (code 1)',
    });
    // The exact same git output on a non-commit command must never expose
    // commitOutput and must keep non-commit classification unchanged (other).
    const checkoutFailed = await hookHost.port.run(
      { kind: 'checkout', branch: 'missing' },
      dir,
    );
    expect(checkoutFailed.commitOutput).toBeUndefined();
    expect(checkoutFailed).toEqual({
      exitCode: 1,
      stdout: 'src/app.ts:12:5 error no-unused-vars\n',
      failure: 'other',
    });
    await hookHost.stop(new AbortController().signal);

    // 1b. Python pre-commit framework output classifies as hookRejected on commit-message.
    const pyPreCommitGit = fakeGit(
      [
        `printf '%s\\n' 'ruff.....................................................................Failed'`,
        `printf '%s\\n' '- hook id: ruff' '- exit code: 1' 'src/main.py:3:1: F401 unused import' >&2`,
        'exit 1',
      ].join('\n'),
    );
    const pyHost = createGitWriteHostWith(
      {
        os,
        environment,
        selectExecutable: () => Promise.resolve(pyPreCommitGit),
      },
      {},
    );
    const pyFailed = await pyHost.port.run(
      { kind: 'commit-message', message: 'feat: py' },
      dir,
    );
    expect(pyFailed.failure).toBe('hookRejected');
    expect(pyFailed.commitOutput).toContain('F401 unused import');
    const pyCheckoutFailed = await pyHost.port.run(
      { kind: 'checkout', branch: 'missing' },
      dir,
    );
    expect(pyCheckoutFailed.failure).toBe('other');
    expect(pyCheckoutFailed.commitOutput).toBeUndefined();
    await pyHost.stop(new AbortController().signal);

    // 1c. Output containing `- hook id:` and an unrelated "failed" word without
    //     pre-commit's `...Failed` status line stays classified as `other`.
    const passingHookWithLockFailureGit = fakeGit(
      [
        `printf '%s\\n' 'ruff.....................................................................Passed'`,
        `printf '%s\\n' '- hook id: ruff' 'fatal: Unable to create index.lock: failed' >&2`,
        'exit 128',
      ].join('\n'),
    );
    const lockHost = createGitWriteHostWith(
      {
        os,
        environment,
        selectExecutable: () => Promise.resolve(passingHookWithLockFailureGit),
      },
      {},
    );
    const lockFailed = await lockHost.port.run(
      { kind: 'commit-message', message: 'feat: lock' },
      dir,
    );
    expect(lockFailed.failure).toBe('other');
    await lockHost.stop(new AbortController().signal);

    // 1d. SSH commit signing errors classify as gpgFailed on commit-message.
    const sshSignGit = fakeGit(
      `printf '%s\\n' "error: Couldn't load public key /tmp/key.pub: No such file or directory" >&2; exit 128`,
    );
    const sshSignHost = createGitWriteHostWith(
      {
        os,
        environment,
        selectExecutable: () => Promise.resolve(sshSignGit),
      },
      {},
    );
    const sshSignFailed = await sshSignHost.port.run(
      { kind: 'commit-message', message: 'feat: ssh sign' },
      dir,
    );
    expect(sshSignFailed.failure).toBe('gpgFailed');
    expect(sshSignFailed.commitOutput).toContain("Couldn't load public key");
    await sshSignHost.stop(new AbortController().signal);

    // 1e. A pre-commit hook whose output mentions ssh-keygen/sign_and_send_pubkey
    //     classifies as hookRejected (never misclassified as gpgFailed).
    const sshHookGit = fakeGit(
      [
        `printf '%s\\n' 'sign_and_send_pubkey: signing failed' >&2`,
        `printf '%s\\n' 'husky - pre-commit script failed (code 1)' >&2`,
        'exit 1',
      ].join('\n'),
    );
    const sshHookHost = createGitWriteHostWith(
      {
        os,
        environment,
        selectExecutable: () => Promise.resolve(sshHookGit),
      },
      {},
    );
    const sshHookFailed = await sshHookHost.port.run(
      { kind: 'commit-message', message: 'feat: ssh hook' },
      dir,
    );
    expect(sshHookFailed.failure).toBe('hookRejected');
    await sshHookHost.stop(new AbortController().signal);

    // 1f. Non-signing `fatal: failed to write commit object` (e.g. .git/objects
    //     permission error or disk full) stays classified as `other`, never `gpgFailed`.
    const objectDbGit = fakeGit(
      [
        `printf '%s\\n' 'error: insufficient permission for adding an object to repository database .git/objects' >&2`,
        `printf '%s\\n' 'fatal: failed to write commit object' >&2`,
        'exit 128',
      ].join('\n'),
    );
    const objectDbHost = createGitWriteHostWith(
      {
        os,
        environment,
        selectExecutable: () => Promise.resolve(objectDbGit),
      },
      {},
    );
    const objectDbFailed = await objectDbHost.port.run(
      { kind: 'commit-message', message: 'feat: disk full' },
      dir,
    );
    expect(objectDbFailed.failure).toBe('other');
    await objectDbHost.stop(new AbortController().signal);

    // 1g. Passphrase-protected SSH signing key with no agent (`error: Load key`)
    //     classifies as gpgFailed on commit-message.
    const sshLoadKeyGit = fakeGit(
      `printf '%s\\n' 'error: Load key "/home/u/.ssh/id_ed25519": incorrect passphrase supplied to decrypt private key' 'fatal: failed to write commit object' >&2; exit 128`,
    );
    const sshLoadKeyHost = createGitWriteHostWith(
      {
        os,
        environment,
        selectExecutable: () => Promise.resolve(sshLoadKeyGit),
      },
      {},
    );
    const sshLoadKeyFailed = await sshLoadKeyHost.port.run(
      { kind: 'commit-message', message: 'feat: ssh load key' },
      dir,
    );
    expect(sshLoadKeyFailed.failure).toBe('gpgFailed');
    expect(sshLoadKeyFailed.commitOutput).toContain('Load key');
    await sshLoadKeyHost.stop(new AbortController().signal);

    // 1h. SSH signing `Couldn't sign message` classifies as gpgFailed on commit-message.
    const sshCantSignGit = fakeGit(
      `printf '%s\\n' "error: Couldn't sign message: signing failed" >&2; exit 128`,
    );
    const sshCantSignHost = createGitWriteHostWith(
      {
        os,
        environment,
        selectExecutable: () => Promise.resolve(sshCantSignGit),
      },
      {},
    );
    const sshCantSignFailed = await sshCantSignHost.port.run(
      { kind: 'commit-message', message: 'feat: ssh sign msg' },
      dir,
    );
    expect(sshCantSignFailed.failure).toBe('gpgFailed');
    expect(sshCantSignFailed.commitOutput).toContain("Couldn't sign message");
    await sshCantSignHost.stop(new AbortController().signal);

    // 1i. SSH signing `agent refused operation` paired with a Git signing
    //     context marker classifies as gpgFailed on commit-message.
    const sshAgentRefusedGit = fakeGit(
      `printf '%s\\n' 'agent refused operation' 'fatal: failed to write commit object' >&2; exit 128`,
    );
    const sshAgentRefusedHost = createGitWriteHostWith(
      {
        os,
        environment,
        selectExecutable: () => Promise.resolve(sshAgentRefusedGit),
      },
      {},
    );
    const sshAgentRefusedFailed = await sshAgentRefusedHost.port.run(
      { kind: 'commit-message', message: 'feat: ssh agent refused' },
      dir,
    );
    expect(sshAgentRefusedFailed.failure).toBe('gpgFailed');
    expect(sshAgentRefusedFailed.commitOutput).toContain(
      'agent refused operation',
    );
    await sshAgentRefusedHost.stop(new AbortController().signal);

    // 1j. A plain `.git/hooks/pre-commit` script that runs SSH or `ssh-keygen`
    //     and prints `agent refused operation` or `error: Load key` WITHOUT
    //     Git's own `fatal:`/`error:` signing verdict stays `other` (must not
    //     prepend signing guidance).
    const plainHookSshGit = fakeGit(
      `printf '%s\\n' 'ssh-keygen: checking deploy key' 'error: Load key "/home/u/.ssh/deploy": Permission denied' 'agent refused operation' >&2; exit 1`,
    );
    const plainHookSshHost = createGitWriteHostWith(
      {
        os,
        environment,
        selectExecutable: () => Promise.resolve(plainHookSshGit),
      },
      {},
    );
    const plainHookSshFailed = await plainHookSshHost.port.run(
      { kind: 'commit-message', message: 'feat: plain hook ssh' },
      dir,
    );
    expect(plainHookSshFailed.failure).toBe('other');
    expect(plainHookSshFailed.commitOutput).toContain(
      'agent refused operation',
    );
    await plainHookSshHost.stop(new AbortController().signal);

    // 2. nothingToCommit omits commitOutput.
    const cleanGit = fakeGit(
      `printf 'nothing to commit, working tree clean\\n'; exit 1`,
    );
    const cleanHost = createGitWriteHostWith(
      {
        os,
        environment,
        selectExecutable: () => Promise.resolve(cleanGit),
      },
      {},
    );
    const cleanResult = await cleanHost.port.run(
      { kind: 'commit-message', message: 'empty' },
      dir,
    );
    expect(cleanResult.failure).toBe('nothingToCommit');
    expect(cleanResult.commitOutput).toBeUndefined();
    await cleanHost.stop(new AbortController().signal);

    // 3. Huge ANSI-heavy hook output is tail-truncated within the JSON details bound.
    const ansiGit = fakeGit(
      `node -e "process.stderr.write('\\x1b[31m' + 'x'.repeat(20000) + 'FINAL_LINT_LINE\\n')" ; exit 1`,
    );
    const ansiHost = createGitWriteHostWith(
      {
        os,
        environment: {
          ...environment,
          PATH: process.env.PATH ?? '/usr/bin:/bin',
        },
        selectExecutable: () => Promise.resolve(ansiGit),
      },
      {},
    );
    const ansiResult = await ansiHost.port.run(
      { kind: 'commit-message', message: 'ansi' },
      dir,
    );
    expect(ansiResult.commitOutput).toBeDefined();
    expect(ansiResult.commitOutput).toMatch(/^\[output truncated\]\n/);
    expect(ansiResult.commitOutput).toContain('FINAL_LINT_LINE');
    expect(JSON.stringify(ansiResult.commitOutput).length).toBeLessThanOrEqual(
      24 * 1024,
    );
    await ansiHost.stop(new AbortController().signal);

    // 4. Verbose stderr (> 12 KiB) does not discard hook diagnostics written to stdout.
    const dualStreamGit = fakeGit(
      `node -e "process.stdout.write('LINT_STDOUT_DIAGNOSTIC\\n'); process.stderr.write('y'.repeat(16000) + 'STDERR_VERDICT\\n')" ; exit 1`,
    );
    const dualStreamHost = createGitWriteHostWith(
      {
        os,
        environment: {
          ...environment,
          PATH: process.env.PATH ?? '/usr/bin:/bin',
        },
        selectExecutable: () => Promise.resolve(dualStreamGit),
      },
      {},
    );
    const dualStreamResult = await dualStreamHost.port.run(
      { kind: 'commit-message', message: 'dual-stream' },
      dir,
    );
    expect(dualStreamResult.commitOutput).toBeDefined();
    expect(dualStreamResult.commitOutput).toContain('LINT_STDOUT_DIAGNOSTIC');
    expect(dualStreamResult.commitOutput).toContain('STDERR_VERDICT');
    expect(
      JSON.stringify(dualStreamResult.commitOutput).length,
    ).toBeLessThanOrEqual(24 * 1024);
    await dualStreamHost.stop(new AbortController().signal);

    // 5. Mid-line free text mentioning "pre-commit hook failed" does not
    //    falsely classify as hookRejected when not at line start.
    const midLineHookGit = fakeGit(
      `printf '%s\\n' 'note: documentation mentions pre-commit hook failed in prose' >&2; exit 1`,
    );
    const midLineHookHost = createGitWriteHostWith(
      {
        os,
        environment,
        selectExecutable: () => Promise.resolve(midLineHookGit),
      },
      {},
    );
    const midLineHookResult = await midLineHookHost.port.run(
      { kind: 'commit-message', message: 'mid-line prose' },
      dir,
    );
    expect(midLineHookResult.failure).toBe('other');
    await midLineHookHost.stop(new AbortController().signal);

    // 6. Surrogate-pair tail truncation never emits lone UTF-16 surrogates.
    const surrogateGit = fakeGit(
      `node -e "process.stderr.write('\\u{1F680}'.repeat(9000) + '\\n')" ; exit 1`,
    );
    const surrogateHost = createGitWriteHostWith(
      {
        os,
        environment: {
          ...environment,
          PATH: process.env.PATH ?? '/usr/bin:/bin',
        },
        selectExecutable: () => Promise.resolve(surrogateGit),
      },
      {},
    );
    const surrogateResult = await surrogateHost.port.run(
      { kind: 'commit-message', message: 'surrogate tail' },
      dir,
    );
    expect(surrogateResult.commitOutput).toBeDefined();
    expect(surrogateResult.commitOutput?.isWellFormed()).toBe(true);
    expect(
      JSON.stringify(surrogateResult.commitOutput).length,
    ).toBeLessThanOrEqual(24 * 1024);
    await surrogateHost.stop(new AbortController().signal);
  });
});

describe('Git local merge commands (CAN-5884)', () => {
  it.each([
    [{ kind: 'merge-worktree-list' }, ['worktree', 'list', '--porcelain']],
    [
      { kind: 'merge-worktree-add', path: '/tmp/merge', branch: 'main' },
      ['worktree', 'add', '/tmp/merge', 'main'],
    ],
    [
      { kind: 'merge-worktree-remove', path: '/tmp/merge' },
      ['worktree', 'remove', '--force', '--', '/tmp/merge'],
    ],
    [
      { kind: 'merge-local', branch: 'feature' },
      ['merge', '--no-edit', 'feature'],
    ],
    [{ kind: 'merge-abort' }, ['merge', '--abort']],
    [{ kind: 'merge-head' }, ['rev-parse', 'HEAD']],
  ])('plans fixed unbounded argv %o', (write, args) => {
    expect(
      gitWriteCommandFor('darwin', write, environment)('/usr/bin/git'),
    ).toMatchObject({ args, timeoutMs: undefined });
    expect(windowsArgs(write)).toEqual(windowsExpectation(write, args));
  });
  it.each([
    { kind: 'merge-local', branch: '' },
    { kind: 'merge-local', branch: '--abort' },
    { kind: 'merge-local', branch: 'x\0y' },
    { kind: 'merge-worktree-add', path: 'relative', branch: 'main' },
    { kind: 'merge-worktree-remove', path: '/tmp/x\0y' },
  ])('rejects unsafe values %o', (write) => {
    expect(
      refusalCode(() => gitWriteCommandFor('darwin', write, environment)),
    ).toBe('invalid_request');
  });
});

describe('Git checkout, snapshot, patch and remote-attach commands (CAN-9912)', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  it.each([
    [
      { kind: 'restore-from-head', paths: ['src/app.ts', 'old.ts'] },
      [
        '--literal-pathspecs',
        'restore',
        '--source=HEAD',
        '--staged',
        '--worktree',
        '--',
        'src/app.ts',
        'old.ts',
      ],
    ],
    [
      { kind: 'remove-paths', paths: ['tmp/file.txt'] },
      ['--literal-pathspecs', 'rm', '-f', '--', 'tmp/file.txt'],
    ],
    [
      { kind: 'checkout-paths-from-ref', ref: shaA, paths: ['a.ts'] },
      ['--literal-pathspecs', 'checkout', shaA, '--', 'a.ts'],
    ],
    [
      { kind: 'checkout-paths-from-ref', ref: 'HEAD', paths: ['a.ts'] },
      ['--literal-pathspecs', 'checkout', 'HEAD', '--', 'a.ts'],
    ],
    [
      { kind: 'reset-hard', ref: 'HEAD', disableHooks: true },
      ['-c', 'core.hooksPath=/dev/null', 'reset', '--hard', 'HEAD'],
    ],
    [{ kind: 'reset-hard', ref: shaA }, ['reset', '--hard', shaA]],
    [
      { kind: 'clean-fd', disableHooks: true },
      ['-c', 'core.hooksPath=/dev/null', 'clean', '-fd'],
    ],
    [
      { kind: 'delete-head-ref', disableHooks: true },
      ['-c', 'core.hooksPath=/dev/null', 'update-ref', '-d', 'HEAD'],
    ],
    [
      { kind: 'read-tree-empty', disableHooks: true },
      ['-c', 'core.hooksPath=/dev/null', 'read-tree', '--empty'],
    ],
    [
      { kind: 'read-tree-reset', treeSha: shaA, disableHooks: true },
      ['-c', 'core.hooksPath=/dev/null', 'read-tree', '--reset', '-u', shaA],
    ],
    [
      {
        kind: 'update-turn-ref',
        namespace: 'trees',
        workspaceId: 'ws-1',
        storageKey: 'wt-1',
        refSuffix: shaA,
        treeSha: shaA,
      },
      ['update-ref', `refs/app/turn-diff-trees/ws-1/wt-1/${shaA}`, shaA],
    ],
    [
      {
        kind: 'update-turn-ref',
        namespace: 'pairs',
        workspaceId: 'ws-1',
        storageKey: 'wt-1',
        refSuffix: `${shaA}-${shaB}`,
        treeSha: shaB,
      },
      [
        'update-ref',
        `refs/app/turn-diff-pairs/ws-1/wt-1/${shaA}-${shaB}`,
        shaB,
      ],
    ],
    [
      {
        kind: 'apply-patch',
        patch: 'diff --git a/x b/x\n',
        mode: 'index',
        unidiffZero: true,
      },
      ['apply', '--index', '--unidiff-zero'],
    ],
    [
      { kind: 'apply-patch', patch: 'diff --git a/x b/x\n', mode: 'three-way' },
      ['apply', '--3way', '--whitespace=nowarn'],
    ],
    [{ kind: 'unmerged-files' }, ['ls-files', '--unmerged']],
    [{ kind: 'remote-get-origin-url' }, ['remote', 'get-url', 'origin']],
    [
      {
        kind: 'remote-add-origin',
        remoteUrl: 'https://example.com/org/repo.git',
      },
      ['remote', 'add', '--', 'origin', 'https://example.com/org/repo.git'],
    ],
    [{ kind: 'remote-remove-origin' }, ['remote', 'remove', 'origin']],
    [
      { kind: 'remote-set-head', branch: 'main' },
      ['remote', 'set-head', 'origin', '--', 'main'],
    ],
    [{ kind: 'rev-list-head-count' }, ['rev-list', '--count', 'HEAD']],
    [
      {
        kind: 'pull-origin-allow-unrelated',
        branch: 'main',
        strategy: 'theirs',
      },
      [
        'pull',
        '--no-rebase',
        '--no-edit',
        '-X',
        'theirs',
        '--allow-unrelated-histories',
        'origin',
        'refs/heads/main',
      ],
    ],
    [
      { kind: 'push-origin-upstream', targetBranch: 'main' },
      ['push', '-u', 'origin', 'HEAD:main'],
    ],
    [{ kind: 'push-origin-upstream' }, ['push', '-u', 'origin', 'HEAD']],
    [
      { kind: 'remote-symbolic-head' },
      ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
    ],
    [
      { kind: 'ls-remote-symref-head' },
      ['ls-remote', '--symref', 'origin', 'HEAD'],
    ],
  ])('plans fixed argv %o', (write, args) => {
    expect(
      gitWriteCommandFor('darwin', write, environment)('/usr/bin/git'),
    ).toMatchObject({ args });
    expect(windowsArgs(write)).toEqual(windowsExpectation(write, args));
  });

  it.each([
    { kind: 'restore-from-head', paths: [] },
    { kind: 'restore-from-head', paths: ['../escape'] },
    { kind: 'restore-from-head', paths: ['.git/config'] },
    { kind: 'restore-from-head', paths: ['sub/.git/config'] },
    { kind: 'restore-from-head', paths: ['.GIT/config'] },
    { kind: 'restore-from-head', paths: ['.git./config'] },
    { kind: 'restore-from-head', paths: ['GIT~1/config'] },
    { kind: 'remove-paths', paths: ['/etc/passwd'] },
    { kind: 'checkout-paths-from-ref', ref: '--exec=sh', paths: ['a.ts'] },
    { kind: 'reset-hard', ref: '--hard' },
    { kind: 'read-tree-reset', treeSha: 'not-a-sha' },
    {
      kind: 'update-turn-ref',
      namespace: 'trees',
      workspaceId: '../bad',
      storageKey: 'wt-1',
      refSuffix: shaA,
      treeSha: shaA,
    },
    { kind: 'apply-patch', patch: '', mode: 'index' },
    { kind: 'apply-patch', patch: 'a\0b', mode: 'three-way' },
    { kind: 'remote-add-origin', remoteUrl: '--upload-pack=evil' },
    { kind: 'remote-add-origin', remoteUrl: 'ext::sh -c touch /tmp/pwn' },
    { kind: 'remote-add-origin', remoteUrl: 'fd::3/repo' },
    { kind: 'remote-add-origin', remoteUrl: 'custom-helper::target' },
    { kind: 'pull-origin-allow-unrelated', branch: '-x', strategy: 'ours' },
    { kind: 'pull-origin-allow-unrelated', branch: 'main', strategy: 'bad' },
  ])('rejects unsafe checkout/remote write values %o', (write) => {
    expect(
      refusalCode(() => gitWriteCommandFor('darwin', write, environment)),
    ).toBe('invalid_request');
  });
});

/** A Git child a test drives: it exits, closes and writes when told to. */
interface FakeChild extends EventEmitter {
  readonly pid: number;
  exitCode: number | null;
  readonly stdin: null;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
}
function fakeChild(pid: number): FakeChild {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    stdin: null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
}
interface Spawned {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly child: FakeChild;
}
function windowsHost(
  seams: Omit<GitWriteHostSeams, 'spawn'> = {},
  environment: Readonly<Record<string, string>> = windowsEnvironment,
): {
  host: ReturnType<typeof createGitWriteHostWith>;
  spawned: Spawned[];
  next: () => Promise<Spawned>;
} {
  const spawned: Spawned[] = [];
  const spawnFake = ((
    file: string,
    args: readonly string[],
    options: { readonly env: Readonly<Record<string, string>> },
  ) => {
    const child = fakeChild(4100 + spawned.length);
    spawned.push({ file, args, env: options.env, child });
    return child;
  }) as unknown as typeof spawn;
  const host = createGitWriteHostWith(
    {
      os: 'win32',
      environment,
      selectExecutable: () => Promise.resolve(WINDOWS_GIT),
    },
    { pipeDrainMs: 20, ...seams, spawn: spawnFake },
  );
  const next = async (): Promise<Spawned> => {
    const count = spawned.length;
    for (let turn = 0; turn < 100 && spawned.length === count; turn += 1)
      await new Promise((settle) => setImmediate(settle));
    const latest = spawned[count];
    if (!latest) throw new Error('No Git child was spawned.');
    return latest;
  };
  return { host, spawned, next };
}

describe('Git Credential Manager sign-in request (CAN-9905)', () => {
  it('never lets a POSIX host prompt for a request that asks', async () => {
    const seen: Record<string, string>[] = [];
    const spawnFake = ((
      _file: string,
      _args: readonly string[],
      options: { readonly env: Record<string, string> },
    ) => {
      seen.push(options.env);
      const child = fakeChild(4300);
      setImmediate(() => {
        child.exitCode = 0;
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as typeof spawn;
    const host = createGitWriteHostWith(
      {
        os: 'linux',
        environment,
        selectExecutable: () => Promise.resolve('/usr/bin/git'),
      },
      { spawn: spawnFake },
    );
    await host.port.run({ kind: 'fetch-origin', prune: false }, '/repo', {
      ...environment,
      GCM_INTERACTIVE: 'auto',
    });
    expect(seen).toEqual([
      expect.objectContaining({
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
      }),
    ]);
  });
});

describe('Windows Git write host (CAN-9905)', () => {
  it('settles from the exit when a helper keeps the pipes open, then lets them go', async () => {
    const { host, next } = windowsHost();
    const pending = host.port.run({ kind: 'status' }, 'C:\\repo');
    const { file, child } = await next();
    expect(file).toBe(WINDOWS_GIT);
    child.stdout.write(' M a.txt\n');
    child.exitCode = 0;
    child.emit('exit', 0, null);
    // No 'close': an fsmonitor daemon or credential manager holds the pipes.
    await expect(pending).resolves.toEqual({
      exitCode: 0,
      stdout: ' M a.txt\n',
    });
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
    // A late real close changes nothing, and stop() is not held up.
    child.emit('close', 0, null);
    await expect(host.stop(new AbortController().signal)).resolves.toEqual({
      state: 'stopped',
    });
  });

  it('settles once from a close that comes before the drain', async () => {
    const { host, next } = windowsHost({ pipeDrainMs: 30 });
    const pending = host.port.run(
      { kind: 'commit-message', message: 'msg' },
      'C:\\repo',
    );
    const { child } = await next();
    child.stdout.write('nothing to commit, working tree clean\n');
    child.exitCode = 1;
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
    await expect(pending).resolves.toMatchObject({
      exitCode: 1,
      failure: 'nothingToCommit',
    });
    await new Promise((settle) => setTimeout(settle, 60));
    expect(child.stdout.destroyed).toBe(false);
  });

  it('gives a Windows child one value per key, the forced switches winning', async () => {
    const { host, next } = windowsHost(
      {},
      {
        ...windowsEnvironment,
        Language: 'fr',
        git_terminal_prompt: '1',
        gcm_interactive: 'always',
      },
    );
    const pending = host.port.run({ kind: 'status' }, 'C:\\repo');
    const { env, child } = await next();
    const keys = Object.keys(env).map((key) => key.toUpperCase());
    expect(new Set(keys).size).toBe(keys.length);
    expect(env).toMatchObject({
      LANGUAGE: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      SystemRoot: 'C:\\Windows',
    });
    for (const key of ['Language', 'git_terminal_prompt', 'gcm_interactive'])
      expect(env).not.toHaveProperty(key);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    await pending;
  });

  it("kills a timed-out fetch with taskkill from the child's SystemRoot", async () => {
    const run = jest.fn(() => Promise.resolve({ stdout: '', stderr: '' }));
    const { host, next } = windowsHost(
      {
        fetchTimeoutMs: 10,
        operations: {
          run: run as unknown as SupervisionOperations['run'],
          systemRoot: () => 'D:\\Ambient',
        },
      },
      { ...windowsEnvironment, SystemRoot: 'E:\\Child' },
    );
    const pending = host.port.run(
      { kind: 'fetch-origin-branch', branch: 'main' },
      'C:\\repo',
    );
    const { child } = await next();
    await new Promise((settle) => setTimeout(settle, 40));
    expect(run).toHaveBeenCalledWith(
      'E:\\Child\\System32\\taskkill.exe',
      ['/pid', String(child.pid), '/t', '/f'],
      undefined,
      { SystemRoot: 'E:\\Child' },
    );
    child.exitCode = 1;
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
    await expect(pending).rejects.toMatchObject({ code: 'timeout' });
  });

  // CAN-9905: Git Credential Manager signs a user in by prompting. A request
  // whose forwarded environment asks (`GCM_INTERACTIVE=auto`, in every
  // spelling) runs an unbounded command without GCM_INTERACTIVE, so GCM may
  // show its own sign-in; Git's terminal prompt stays off.
  it.each([
    [{ kind: 'fetch-origin', prune: false }],
    [{ kind: 'pull-fast-forward', branch: 'main' }],
    [{ kind: 'checkout', branch: 'topic' }],
    [{ kind: 'merge-local', branch: 'topic' }],
    [{ kind: 'pull-origin-allow-unrelated', branch: 'main', strategy: 'ours' }],
  ])(
    'lets Git Credential Manager prompt for %o when the request asks',
    async (write) => {
      const { host, next } = windowsHost();
      const pending = host.port.run(write as never, 'C:\\repo', {
        ...windowsEnvironment,
        gcm_interactive: 'auto',
        GIT_TERMINAL_PROMPT: '1',
      });
      const { env, child } = await next();
      // No GCM_INTERACTIVE at all, as main's in-process Git: the user's
      // credential.interactive setting still decides.
      expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: '0' });
      expect(
        Object.keys(env).filter(
          (key) => key.toUpperCase() === 'GCM_INTERACTIVE',
        ),
      ).toEqual([]);
      child.exitCode = 0;
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      await pending;
    },
  );

  it('keeps a bounded fetch, a non-asking request and the startup environment non-interactive', async () => {
    // The startup environment never asks, whatever it names.
    const { host, next } = windowsHost(
      {},
      { ...windowsEnvironment, GCM_INTERACTIVE: 'auto' },
    );
    const asked = { ...windowsEnvironment, GCM_INTERACTIVE: 'auto' };
    for (const [write, forwarded] of [
      [{ kind: 'fetch-origin', prune: false }, undefined],
      [{ kind: 'fetch-origin-branch', branch: 'main' }, asked],
      [{ kind: 'ls-remote-symref-head' }, asked],
      [
        { kind: 'fetch-origin', prune: false },
        { ...windowsEnvironment, GCM_INTERACTIVE: 'always' },
      ],
      [
        { kind: 'fetch-origin', prune: false },
        { ...asked, gcm_interactive: 'never' },
      ],
    ] as const) {
      const pending = host.port.run(write, 'C:\\repo', forwarded);
      const { env, child } = await next();
      expect(env).toMatchObject({
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
      });
      child.exitCode = 0;
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      await pending;
    }
  });

  it('surfaces a failed or declined sign-in as authFailed', async () => {
    const { host, next } = windowsHost();
    const pending = host.port.run(
      { kind: 'fetch-origin', prune: false },
      'C:\\repo',
      { ...windowsEnvironment, GCM_INTERACTIVE: 'auto' },
    );
    const { child } = await next();
    child.stderr.write(
      "fatal: could not read Username for 'https://example.invalid': terminal prompts disabled\n",
    );
    child.exitCode = 128;
    child.emit('exit', 128, null);
    child.emit('close', 128, null);
    await expect(pending).resolves.toMatchObject({
      exitCode: 128,
      failure: 'authFailed',
    });
  });

  it('refuses a Windows relative path with a colon before any spawn', async () => {
    const { host, spawned } = windowsHost();
    for (const path of ['C:notes.txt', 'notes.txt:stream'])
      await expect(
        host.port.run({ kind: 'remove-paths', paths: [path] }, 'C:\\repo'),
      ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(spawned).toEqual([]);
  });
});

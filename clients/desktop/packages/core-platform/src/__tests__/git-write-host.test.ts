import { execFileSync, type spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  GitRepositoryWriteError,
  type GitChildEnvironment,
  type GitHubCredentialLeasePort,
  type GitRepositoryWrite,
  type GitRepositoryWriteOutput,
} from '@canopy/core-runtime/node/git';
import {
  createGitWriteHostWith,
  gitWriteCommandFor,
  type GitWriteHost,
  type GitWriteHostOptions,
  type GitWriteHostSeams,
} from '../git-write/host';

const posix = process.platform === 'win32' ? describe.skip : describe;
const environment = { PATH: '/usr/bin:/bin', HOME: '/tmp' };
const windowsEnvironment = {
  Path: 'C:\\Windows\\System32',
  SystemRoot: 'C:\\Windows',
  USERPROFILE: 'C:\\Users\\dev',
};
const WINDOWS_GIT = 'C:\\Program Files\\Git\\cmd\\git.exe';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const silent = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
const code = (value: string): object => ({ code: value });
const live = (): AbortSignal => new AbortController().signal;

type Plan = ReturnType<ReturnType<typeof gitWriteCommandFor>>;
const plan = (
  write: unknown,
  env: Record<string, string> = environment,
): Plan => gitWriteCommandFor('linux', write, env)('/usr/bin/git');
const windowsPlan = (write: unknown, env = windowsEnvironment): Plan =>
  gitWriteCommandFor('win32', write, env)(WINDOWS_GIT);

describe('Git write commands', () => {
  const push = { kind: 'push-head', key: 'k', branch: 'x', headSha: A };
  const add = { kind: 'worktree-add', path: '/w', branch: 'x' };
  const turn = { kind: 'update-turn-ref', workspaceId: 'ws', storageKey: 'wt' };
  const unrelated = { kind: 'pull-origin-allow-unrelated', branch: 'main' };
  const patch = { kind: 'apply-patch', patch: 'diff --git a/x b/x\n' };
  const fromRef = { kind: 'checkout-paths-from-ref', paths: ['a.ts'] };
  const reporting = { kind: 'force-delete-branch-reporting', branch: 'old' };
  const disableHooks = true;

  it.each<[string, object[], string[]]>([
    [
      'branches',
      [
        { kind: 'checkout-new-branch', name: 'x', startPoint: 'origin/main' },
        { kind: 'rename-current-branch', name: 'new' },
        { kind: 'delete-branch', branch: 'old' },
        { kind: 'force-delete-branch', branch: 'old' },
        { ...reporting, hashLength: 64 },
        { kind: 'delete-branch-ref', branch: 'old', tip: A },
        { kind: 'create-branch-at', branch: 'old', commit: A },
        { kind: 'tracking-head-sha', branch: 'x' },
        { kind: 'set-upstream', branch: 'x' },
      ],
      [
        'checkout -b x origin/main',
        'branch -m new',
        'branch -d old',
        'branch -D old',
        '-c core.abbrev=64 branch -D old',
        `update-ref -d refs/heads/old ${A}`,
        `branch --no-track old ${A}`,
        'rev-parse --verify refs/remotes/origin/x',
        'branch --set-upstream-to=refs/remotes/origin/x x',
      ],
    ],
    [
      'commit, push, fetch and pull',
      [
        { kind: 'stage-all' },
        { kind: 'commit-message', message: '  message\n' },
        push,
        { kind: 'fetch-origin', prune: true },
        { kind: 'fetch-origin', prune: false },
        { kind: 'pull-fast-forward', branch: 'x' },
        { kind: 'pull-rebase', branch: 'x' },
        { kind: 'rebase-state-path', name: 'rebase-merge' },
        { kind: 'stash-list' },
        { kind: 'porcelain-status' },
      ],
      [
        'add -A',
        'commit -m message',
        `push origin ${A}:refs/heads/x`,
        'fetch --prune origin',
        'fetch origin',
        'pull --ff-only origin x',
        'pull --rebase --autostash origin x',
        'rev-parse --git-path rebase-merge',
        'stash list',
        'status --porcelain=v1',
      ],
    ],
    [
      'worktrees and merges',
      [
        { ...add, create: true, startPoint: 'origin/main' },
        { ...add, create: false, startPoint: null },
        { kind: 'worktree-remove', path: '/w' },
        { kind: 'worktree-prune' },
        { kind: 'merge-worktree-list' },
        { kind: 'merge-worktree-add', path: '/m', branch: 'main' },
        { kind: 'merge-worktree-remove', path: '/m' },
        { kind: 'merge-local', branch: 'x' },
        { kind: 'merge-abort' },
        { kind: 'merge-head' },
      ],
      [
        '-c core.hooksPath=/dev/null worktree add -b x /w origin/main',
        '-c core.hooksPath=/dev/null worktree add /w x',
        'worktree remove --force -- /w',
        'worktree prune',
        'worktree list --porcelain',
        'worktree add /m main',
        'worktree remove --force -- /m',
        'merge --no-edit x',
        'merge --abort',
        'rev-parse HEAD',
      ],
    ],
    [
      'restoring files and snapshots',
      [
        { kind: 'restore-from-head', paths: ['src/a.ts', 'b.ts'] },
        { kind: 'remove-paths', paths: ['a.txt'] },
        { ...fromRef, ref: A },
        { kind: 'reset-hard', ref: 'HEAD', disableHooks },
        { kind: 'reset-hard', ref: A },
        { kind: 'clean-fd', disableHooks },
        { kind: 'delete-head-ref', disableHooks },
        { kind: 'read-tree-empty', disableHooks },
        { kind: 'read-tree-reset', treeSha: A, disableHooks },
        { ...turn, namespace: 'trees', refSuffix: A, treeSha: A },
        { ...turn, namespace: 'pairs', refSuffix: `${A}-${B}`, treeSha: B },
        { ...patch, mode: 'index', unidiffZero: true },
        { ...patch, mode: 'three-way' },
        { kind: 'unmerged-files' },
      ],
      [
        '--literal-pathspecs restore --source=HEAD --staged --worktree -- src/a.ts b.ts',
        '--literal-pathspecs rm -f -- a.txt',
        `--literal-pathspecs checkout ${A} -- a.ts`,
        '-c core.hooksPath=/dev/null reset --hard HEAD',
        `reset --hard ${A}`,
        '-c core.hooksPath=/dev/null clean -fd',
        '-c core.hooksPath=/dev/null update-ref -d HEAD',
        '-c core.hooksPath=/dev/null read-tree --empty',
        `-c core.hooksPath=/dev/null read-tree --reset -u ${A}`,
        `-c core.hooksPath=/dev/null update-ref refs/app/turn-diff-trees/ws/wt/${A} ${A}`,
        `-c core.hooksPath=/dev/null update-ref refs/app/turn-diff-pairs/ws/wt/${A}-${B} ${B}`,
        'apply --index --unidiff-zero',
        'apply --3way --whitespace=nowarn',
        'ls-files --unmerged',
      ],
    ],
    [
      'connecting a remote',
      [
        { kind: 'remote-get-origin-url' },
        { kind: 'remote-add-origin', remoteUrl: 'https://example.com/o/r.git' },
        { kind: 'remote-remove-origin' },
        { kind: 'remote-set-head', branch: 'main' },
        { kind: 'rev-list-head-count' },
        { ...unrelated, strategy: 'theirs' },
        { kind: 'push-origin-upstream', targetBranch: 'main' },
        { kind: 'push-origin-upstream' },
        { kind: 'remote-symbolic-head' },
        { kind: 'ls-remote-symref-head' },
      ],
      [
        'remote get-url origin',
        'remote add -- origin https://example.com/o/r.git',
        'remote remove origin',
        'remote set-head origin -- main',
        'rev-list --count HEAD',
        'pull --no-rebase --no-edit -X theirs --allow-unrelated-histories origin refs/heads/main',
        'push -u origin HEAD:main',
        'push -u origin HEAD',
        'symbolic-ref --quiet refs/remotes/origin/HEAD',
        'ls-remote --symref origin HEAD',
      ],
    ],
  ])('run exactly these for %s, on Windows too', (_group, writes, expected) => {
    expect(writes.map((write) => plan(write).args.join(' '))).toEqual(expected);
    for (const [index, write] of writes.entries())
      if (Reflect.get(write, 'path'))
        expect(() => windowsPlan(write)).toThrow(GitRepositoryWriteError);
      else
        expect(windowsPlan(write).args.join(' ')).toBe(
          expected[index]?.replace('/dev/null', '\\\\.\\nul'),
        );
  });

  it.each<[string, object[]]>([
    [
      'an option or nothing in place of a branch',
      ['-f', '--exec=sh', '', 'a\0b'].flatMap((branch) => [
        { kind: 'checkout', branch },
        { kind: 'rename-current-branch', name: branch },
        { kind: 'delete-branch', branch },
        { kind: 'force-delete-branch', branch },
        { ...reporting, branch, hashLength: 40 },
        { kind: 'delete-branch-ref', branch, tip: A },
        { kind: 'create-branch-at', branch, commit: A },
        { kind: 'tracking-head-sha', branch },
        { kind: 'set-upstream', branch },
        { ...push, branch },
        { kind: 'pull-rebase', branch },
        { kind: 'pull-fast-forward', branch },
        { kind: 'merge-local', branch },
        { ...unrelated, branch, strategy: 'ours' },
        { ...add, branch, create: true, startPoint: null },
        { ...add, create: true, startPoint: branch },
        { kind: 'checkout-new-branch', name: 'x', startPoint: branch },
        { ...fromRef, ref: branch },
        { kind: 'reset-hard', ref: branch },
      ]),
    ],
    [
      'something other than a commit id',
      ['HEAD', 'a'.repeat(39), 'A'.repeat(40), `${A}^`].flatMap((id) => [
        { kind: 'delete-branch-ref', branch: 'old', tip: id },
        { kind: 'create-branch-at', branch: 'old', commit: id },
        { kind: 'read-tree-reset', treeSha: id },
        { ...push, headSha: id },
      ]),
    ],
    [
      'a worktree folder that is not absolute',
      ['../outside', 'relative', '', '/tmp/x\0y'].flatMap((path) => [
        { ...add, path, create: true, startPoint: null },
        { kind: 'worktree-remove', path },
        { kind: 'merge-worktree-add', path, branch: 'main' },
        { kind: 'merge-worktree-remove', path },
      ]),
    ],
    [
      'files outside the worktree or inside .git',
      [
        ...['../escape', '/etc/passwd', '.git/config', 'sub/.git/config'],
        ...['.GIT/config', '.git./config', 'GIT~1/config'],
      ].flatMap((path) => [
        { kind: 'restore-from-head', paths: [path] },
        { kind: 'remove-paths', paths: [path] },
        { ...fromRef, ref: 'HEAD', paths: [path] },
      ]),
    ],
    [
      'a remote that runs a program',
      [
        ...['--upload-pack=evil', 'ext::sh -c touch /tmp/pwn', 'fd::3/repo'],
        'custom-helper::target',
      ].map((remoteUrl) => ({ kind: 'remote-add-origin', remoteUrl })),
    ],
    [
      'unknown or incomplete commands',
      [
        { kind: 'reset', branch: 'main' },
        { kind: 'local-branch', branch: 7 },
        { ...reporting, hashLength: 12 },
        { ...push, key: '' },
        ...['', '   ', 'a\0b', 'a'.repeat(100_001)].map((message) => ({
          kind: 'commit-message',
          message,
        })),
        { kind: 'fetch-origin' },
        { kind: 'fetch-origin-bounded', askpass: 'on' },
        { kind: 'rebase-state-path', name: '../../etc' },
        { kind: 'restore-from-head', paths: [] },
        {
          ...turn,
          namespace: 'trees',
          refSuffix: A,
          treeSha: A,
          workspaceId: '../bad',
        },
        { ...patch, mode: 'index', patch: '' },
        { ...patch, mode: 'three-way', patch: 'a\0b' },
        { ...unrelated, strategy: 'bad' },
      ],
    ],
  ])('refuse %s', (_rule, writes) => {
    const accepted = writes.filter((write) => {
      try {
        return plan(write);
      } catch (error) {
        expect(error).toEqual(new GitRepositoryWriteError('invalid_request'));
        return false;
      }
    });
    expect(accepted).toEqual([]);
  });

  it('never prompt, and only bounded fetches have a time limit', () => {
    const asking = {
      ...environment,
      GIT_TERMINAL_PROMPT: '1',
      GCM_INTERACTIVE: 'always',
      GIT_ASKPASS: '/askpass/git',
    };
    const bounded = { kind: 'fetch-origin-bounded' };
    expect(plan({ kind: 'pull-rebase', branch: 'x' }, asking)).toEqual({
      file: '/usr/bin/git',
      args: ['pull', '--rebase', '--autostash', 'origin', 'x'],
      env: { ...asking, ...silent },
      timeoutMs: undefined,
    });
    expect(plan({ kind: 'fetch-origin-branch', branch: 'pr/1' })).toMatchObject(
      {
        args: [
          ...['fetch', '--no-tags', 'origin'],
          'refs/heads/pr/1:refs/remotes/origin/pr/1',
        ],
        timeoutMs: 10_000,
      },
    );
    expect(plan(bounded, asking)).toMatchObject({
      args: ['fetch', 'origin'],
      env: { ...asking, ...silent },
      timeoutMs: 10_000,
    });
    expect(
      plan(
        { ...bounded, prune: true, askpass: 'off' },
        { ...asking, SSH_ASKPASS: '/askpass/ssh' },
      ),
    ).toMatchObject({
      args: ['-c', 'core.askPass=', 'fetch', '--prune', 'origin'],
      env: { ...environment, ...silent, SSH_ASKPASS_REQUIRE: 'never' },
      timeoutMs: 10_000,
    });
  });

  it('read the reported tip of a deleted branch in any language', () => {
    const localized = { ...environment, lc_all: 'uk_UA.UTF-8', LANGUAGE: 'uk' };
    const { env } = plan({ ...reporting, hashLength: 40 }, localized);
    expect(env).toMatchObject({ LC_ALL: 'C', LANGUAGE: 'C' });
    expect(env).not.toHaveProperty('lc_all');
  });

  it('run only an absolute Git, and on Windows only plain absolute paths', () => {
    const status = { kind: 'status' };
    expect(() =>
      gitWriteCommandFor('linux', status, environment)('git'),
    ).toThrow(new GitRepositoryWriteError('git_unavailable'));
    expect(() =>
      gitWriteCommandFor('win32', status, windowsEnvironment)('/usr/bin/git'),
    ).toThrow(new GitRepositoryWriteError('git_unavailable'));
    const added = { ...add, create: true, startPoint: null, path: 'C:\\wt' };
    expect(windowsPlan(added).args.at(-1)).toBe('C:\\wt');
    for (const write of [
      { kind: 'worktree-remove', path: 'relative\\wt' },
      { kind: 'remove-paths', paths: ['C:notes.txt'] },
      { kind: 'remove-paths', paths: ['notes.txt:stream'] },
    ])
      expect(() => windowsPlan(write)).toThrow(
        new GitRepositoryWriteError('invalid_request'),
      );
    expect(
      plan({ kind: 'remove-paths', paths: ['C:notes.txt'] }).args,
    ).toContain('C:notes.txt');
  });
});

posix('Git write host', () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'git-write-host-')));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function hostOf(
    body: string,
    options: Partial<GitWriteHostOptions> = {},
    seams: GitWriteHostSeams = {},
  ): GitWriteHost {
    const file = join(dir, 'fake-git');
    writeFileSync(
      file,
      `#!/bin/sh\necho "$*" > "${dir}/argv"\nenv > "${dir}/env"\n${body}\n`,
    );
    chmodSync(file, 0o755);
    return createGitWriteHostWith(
      {
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        environment,
        selectExecutable: () => Promise.resolve(file),
        ...options,
      },
      seams,
    );
  }
  const seen = (name: 'argv' | 'env'): string =>
    readFileSync(join(dir, name), 'utf8');
  const ran = (): boolean => existsSync(join(dir, 'argv'));
  const pushFrom = (
    host: GitWriteHost,
    env: GitChildEnvironment = environment,
  ): Promise<GitRepositoryWriteOutput> =>
    host.port.run(
      { kind: 'push-head', key: 'k', branch: 'main', headSha: A },
      dir,
      env,
    );

  it("runs in the folder with the request's environment or its own, never merged", async () => {
    const host = hostOf("pwd > pwd; printf ' M a.txt\\n'", {
      environment: { ...environment, DAEMON_ONLY: 'yes' },
    });
    await expect(host.port.run({ kind: 'status' }, dir)).resolves.toEqual({
      exitCode: 0,
      stdout: ' M a.txt\n',
    });
    expect(seen('argv')).toBe('status --porcelain --untracked-files=normal\n');
    expect(seen('env')).toContain('DAEMON_ONLY=yes\n');
    expect(readFileSync(join(dir, 'pwd'), 'utf8')).toBe(`${dir}\n`);
    const forwarded = {
      ...environment,
      FORWARDED: 'yes',
      GIT_TERMINAL_PROMPT: '1',
    };
    await host.port.run({ kind: 'status' }, dir, forwarded);
    expect(seen('env')).toContain('FORWARDED=yes\n');
    expect(seen('env')).toContain('GIT_TERMINAL_PROMPT=0\n');
    expect(seen('env')).not.toContain('DAEMON_ONLY');
    rmSync(join(dir, 'argv'));
    for (const [cwd, env] of [
      [dir, { BAD: 'a\0b' }],
      ['relative', environment],
    ] as const)
      await expect(
        host.port.run({ kind: 'status' }, cwd, env),
      ).rejects.toMatchObject(code('invalid_request'));
    expect(ran()).toBe(false);
  });

  it('pushes with the leased token, or without one only when none is stored', async () => {
    const revoke = jest.fn();
    let reason: 'absent' | 'stale' | 'locked' | 'source_failed' | undefined;
    const mint: GitHubCredentialLeasePort['mint'] = (request) =>
      Promise.resolve(
        reason && reason !== 'stale'
          ? { kind: 'refused', reason }
          : {
              kind: 'minted',
              lease: {
                ...request,
                revoke,
                deliver: (_request, use) =>
                  Promise.resolve(
                    reason
                      ? { kind: 'refused', reason }
                      : {
                          kind: 'delivered',
                          value: use(Buffer.from('leased')),
                        },
                  ),
              },
            },
      );
    const host = hostOf('', { githubLeases: { mint } });
    await expect(pushFrom(host)).resolves.toMatchObject({ exitCode: 0 });
    expect(seen('env')).toContain('GH_TOKEN=leased\n');
    expect(revoke).toHaveBeenCalledTimes(1);
    reason = 'absent';
    await expect(pushFrom(host)).resolves.toMatchObject({ exitCode: 0 });
    expect(seen('env')).not.toContain('GH_TOKEN');
    await expect(
      pushFrom(host, { ...environment, GH_TOKEN: 'mine' }),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    rmSync(join(dir, 'argv'));
    for (const [next, payload] of [
      ['stale', { kind: 'permission_denied' }],
      ['source_failed', { kind: 'permission_denied' }],
      [
        'locked',
        { kind: 'failed_precondition', details: { credential: 'locked' } },
      ],
    ] as const) {
      reason = next;
      await expect(pushFrom(host)).rejects.toMatchObject({
        payload: { ...payload, retry: { kind: 'never' } },
      });
    }
    expect(ran()).toBe(false);
    expect(revoke).toHaveBeenCalledTimes(2);
  });

  it.each(['minted', 'absent'])(
    'never starts a push whose credential (%s) arrives after stop',
    async (kind) => {
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      const mint: GitHubCredentialLeasePort['mint'] = async (request) => {
        asked.resolve();
        await answer.promise;
        return kind === 'absent'
          ? { kind: 'refused', reason: 'absent' }
          : {
              kind: 'minted',
              lease: {
                ...request,
                revoke: () => undefined,
                deliver: (_request, use) =>
                  Promise.resolve({
                    kind: 'delivered',
                    value: use(new Uint8Array()),
                  }),
              },
            };
      };
      const host = hostOf('', { githubLeases: { mint } });
      const refused = expect(pushFrom(host)).rejects.toMatchObject(
        code('stopped'),
      );
      await asked.promise;
      const stopping = host.stop(live());
      answer.resolve();
      await refused;
      await expect(stopping).resolves.toEqual({ state: 'stopped' });
      expect(ran()).toBe(false);
    },
  );

  it.each([
    ['waits for', 'stopped'],
    ['admits it did not wait for', 'cleanup_unconfirmed'],
  ])(
    '%s a running checkout on stop, and never kills it',
    async (_how, state) => {
      const host = hostOf(`sleep 0.4; echo done > "${dir}/finished"`);
      const checkout = { kind: 'checkout', branch: 'main' } as const;
      const started = host.port.run(checkout, dir);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const deadline = new AbortController();
      const stopped = host.stop(deadline.signal);
      if (state !== 'stopped') deadline.abort();
      await expect(stopped).resolves.toEqual({ state });
      await expect(started).resolves.toEqual({ exitCode: 0, stdout: '' });
      expect(existsSync(join(dir, 'finished'))).toBe(true);
      await expect(host.port.run(checkout, dir)).rejects.toMatchObject(
        code('stopped'),
      );
    },
  );

  it('gives up on a bounded fetch, a cancelled request, and when there is no Git', async () => {
    await expect(
      hostOf('sleep 5', {}, { fetchTimeoutMs: 150 }).port.run(
        { kind: 'fetch-origin-branch', branch: 'late' },
        dir,
      ),
    ).rejects.toMatchObject(code('timeout'));
    rmSync(join(dir, 'argv'), { force: true });
    const request = new AbortController();
    const selectExecutable = (): Promise<string> => {
      request.abort();
      return Promise.resolve(join(dir, 'fake-git'));
    };
    await expect(
      hostOf('', { selectExecutable }).port.run(
        { kind: 'remote-set-head', branch: 'main' },
        dir,
        undefined,
        request.signal,
      ),
    ).rejects.toMatchObject(code('cancelled'));
    expect(ran()).toBe(false);
    const none = (): Promise<string> => Promise.reject(new Error('no git'));
    await expect(
      hostOf('', { selectExecutable: none }).port.run({ kind: 'status' }, dir),
    ).rejects.toMatchObject(code('git_unavailable'));
  });

  it('checks out a branch with the real Git', async () => {
    const repo = join(dir, 'repo');
    const git = (...args: string[]): string =>
      execFileSync(
        'git',
        ['-c', 'user.name=T', '-c', 'user.email=t@t.co', ...args],
        { cwd: repo, encoding: 'utf8' },
      ).trim();
    execFileSync('git', ['init', '-q', repo]);
    git('commit', '-q', '--allow-empty', '-m', 'init');
    git('branch', 'other');
    const found = execFileSync('/bin/sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    const host = hostOf('', {
      environment: { PATH: process.env.PATH, HOME: dir },
      selectExecutable: () => Promise.resolve(found),
    });
    await expect(
      host.port.run({ kind: 'checkout', branch: 'other' }, repo),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(git('symbolic-ref', '--short', 'HEAD')).toBe('other');
  });

  const failing = async (
    stderr: string,
    stdout = '',
    kind: 'commit-message' | 'fetch-origin' = 'commit-message',
  ): Promise<GitRepositoryWriteOutput> => {
    writeFileSync(join(dir, 'stderr'), stderr);
    writeFileSync(join(dir, 'stdout'), stdout);
    return hostOf('cat stdout; cat stderr >&2; exit 1').port.run(
      kind === 'fetch-origin' ? { kind, prune: false } : { kind, message: 'm' },
      dir,
    );
  };
  const HUSKY = 'husky - pre-commit script failed (code 1)';
  const UNWRITTEN = 'fatal: failed to write commit object';

  it.each<[string, string, string?]>([
    ['hookRejected', HUSKY],
    ['hookRejected', '- hook id: ruff\n- exit code: 1', 'ruff......Failed'],
    ['hookRejected', `sign_and_send_pubkey: signing failed\n${HUSKY}`],
    ['gpgFailed', "error: Couldn't load public key /tmp/key.pub: No such file"],
    ['gpgFailed', `error: Load key "/k": incorrect passphrase\n${UNWRITTEN}`],
    ['gpgFailed', "error: Couldn't sign message: signing failed"],
    ['gpgFailed', `agent refused operation\n${UNWRITTEN}`],
    [
      'other',
      'ssh-keygen: checking deploy key\nerror: Load key "/k": Permission denied\nagent refused operation',
    ],
    [
      'other',
      '- hook id: ruff\nfatal: Unable to create index.lock: failed',
      'ruff......Passed',
    ],
    [
      'other',
      `error: insufficient permission for adding an object\n${UNWRITTEN}`,
    ],
    ['other', 'note: documentation mentions pre-commit hook failed in prose'],
  ])(
    'says a commit failed for %s: %s',
    async (...[failure, stderr, stdout]) => {
      const result = await failing(`${stderr}\n`, stdout && `${stdout}\n`);
      expect(result).toMatchObject({ exitCode: 1, failure });
      expect(result.commitOutput).toBe(
        stdout ? `${stdout}\n${stderr}` : stderr,
      );
    },
  );

  it('shows output only of a failed commit, and keeps its end, readable and within bounds', async () => {
    const clean = await failing('', 'nothing to commit, working tree clean\n');
    expect(clean.failure).toBe('nothingToCommit');
    expect(clean).not.toHaveProperty('commitOutput');
    const fetched = await failing(`${HUSKY}\n`, '', 'fetch-origin');
    expect(fetched.failure).toBe('other');
    expect(fetched).not.toHaveProperty('commitOutput');
    const prompt =
      "fatal: could not read Username for 'https://github.com': terminal prompts disabled";
    expect(await failing(prompt, '', 'fetch-origin')).toMatchObject({
      failure: 'authFailed',
    });
    for (const [stderr, stdout, kept] of [
      [`\x1b[31m${'x'.repeat(20_000)}LAST\n`, '', ['LAST']],
      [`${'y'.repeat(16_000)}VERDICT\n`, 'LINT\n', ['LINT', 'VERDICT']],
      [`${'\u{1F680}'.repeat(9000)}\n`, '', ['\u{1F680}']],
      ['\\'.repeat(20_000), '', ['\\']],
    ] as const) {
      const { commitOutput = '' } = await failing(stderr, stdout);
      expect(commitOutput).toContain('[output truncated]\n');
      expect(commitOutput).not.toContain('\x1b');
      expect(commitOutput.isWellFormed()).toBe(true);
      expect(JSON.stringify(commitOutput).length).toBeLessThanOrEqual(24_576);
      for (const text of kept) expect(commitOutput).toContain(text);
    }
  });
});

describe('Windows Git write host', () => {
  class FakeChild extends EventEmitter {
    readonly pid = 4100;
    readonly stdin = null;
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    exitCode: number | null = null;
    exit(exitCode: number): void {
      this.exitCode = exitCode;
      this.emit('exit', exitCode, null);
    }
    end(exitCode = 0): void {
      this.exit(exitCode);
      this.emit('close', exitCode, null);
    }
  }
  type Environment = Readonly<Record<string, string>>;
  async function start(
    write: GitRepositoryWrite,
    forwarded?: Environment,
    own: Environment = windowsEnvironment,
    seams: GitWriteHostSeams = {},
    os: 'win32' | 'linux' = 'win32',
  ): Promise<{
    env: Environment;
    child: FakeChild;
    result: Promise<GitRepositoryWriteOutput>;
  }> {
    const child = new FakeChild();
    const spawned = Promise.withResolvers<Environment>();
    const spawnFake = ((
      _file: string,
      _args: readonly string[],
      options: { readonly env: Environment },
    ) => {
      spawned.resolve(options.env);
      return child;
    }) as unknown as typeof spawn;
    const host = createGitWriteHostWith(
      {
        os,
        environment: own,
        selectExecutable: () =>
          Promise.resolve(os === 'win32' ? WINDOWS_GIT : '/usr/bin/git'),
      },
      { pipeDrainMs: 20, ...seams, spawn: spawnFake },
    );
    const cwd = os === 'win32' ? 'C:\\repo' : '/repo';
    const result = host.port.run(write, cwd, forwarded);
    return { env: await spawned.promise, child, result };
  }
  const fetchOrigin = { kind: 'fetch-origin', prune: false } as const;
  const asking = { ...windowsEnvironment, gcm_interactive: 'auto' };

  it('settles from the exit when a helper keeps the pipes open, then lets them go', async () => {
    const { child, result } = await start({ kind: 'status' });
    child.stdout.write(' M a.txt\n');
    child.exit(0);
    await expect(result).resolves.toEqual({
      exitCode: 0,
      stdout: ' M a.txt\n',
    });
    expect([child.stdout, child.stderr].every((s) => s.destroyed)).toBe(true);
  });

  it('gives the child one value per key, the forced ones winning', async () => {
    const { env, child, result } = await start({ kind: 'status' }, undefined, {
      ...windowsEnvironment,
      Language: 'fr',
      git_terminal_prompt: '1',
      gcm_interactive: 'always',
    });
    expect(env).toMatchObject({ LANGUAGE: 'C', ...silent });
    const keys = Object.keys(env).map((key) => key.toUpperCase());
    expect(new Set(keys).size).toBe(keys.length);
    child.end();
    await result;
  });

  it("ends a late fetch with taskkill from the child's SystemRoot", async () => {
    const files: string[] = [];
    const { child, result } = await start(
      { kind: 'fetch-origin-branch', branch: 'main' },
      undefined,
      { ...windowsEnvironment, SystemRoot: 'E:\\Child' },
      {
        fetchTimeoutMs: 10,
        operations: {
          systemRoot: () => 'D:\\Ambient',
          run: (file, args) => {
            files.push([file, ...args].join(' '));
            child.end(1);
            return Promise.resolve('');
          },
        },
      },
    );
    await expect(result).rejects.toMatchObject(code('timeout'));
    expect(files).toEqual([
      'E:\\Child\\System32\\taskkill.exe /pid 4100 /t /f',
    ]);
  });

  it.each<GitRepositoryWrite>([
    fetchOrigin,
    { kind: 'pull-fast-forward', branch: 'main' },
    { kind: 'checkout', branch: 'topic' },
    { kind: 'merge-local', branch: 'topic' },
  ])('lets a person sign in when the request asks: $kind', async (write) => {
    const { env, child, result } = await start(write, asking);
    expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: '0' });
    expect(Object.keys(env).join().toUpperCase()).not.toContain('GCM_INTER');
    child.end();
    await result;
  });

  it.each<[string, GitRepositoryWrite, Environment?, 'linux'?]>([
    ['without a request that asks', fetchOrigin],
    [
      'for a bounded fetch',
      { kind: 'fetch-origin-branch', branch: 'x' },
      asking,
    ],
    ['for a look at the remote', { kind: 'ls-remote-symref-head' }, asking],
    [
      'for another value',
      fetchOrigin,
      { ...asking, gcm_interactive: 'always' },
    ],
    ['for mixed answers', fetchOrigin, { ...asking, GCM_INTERACTIVE: 'never' }],
    [
      'off Windows',
      fetchOrigin,
      { ...environment, GCM_INTERACTIVE: 'auto' },
      'linux',
    ],
  ])(
    'never asks a person to sign in %s',
    async (...[, write, forwarded, os]) => {
      const own = {
        ...(os ? environment : windowsEnvironment),
        GCM_INTERACTIVE: 'auto',
      };
      const { env, child, result } = await start(write, forwarded, own, {}, os);
      expect(env).toMatchObject(silent);
      child.end();
      await result;
    },
  );
});

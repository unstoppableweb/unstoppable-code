import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GIT_BRANCH_LIST_REF_ARGS } from '@canopy/core-runtime/node/git';
import {
  bareInitEnvironment,
  dischargesFsmonitor,
  gitRepositoryCommandFor,
  isRepositoryCommand,
  lazyFetchRefused,
  planGitReadCommand,
  readsWorkingTree,
  requiresWindowsContainment,
  windowsChildEnvironment,
  type GitReadCommand,
  type GitReadPlan,
} from '../git-read/commands';

type Os = 'darwin' | 'linux' | 'win32';
type Environment = Record<string, string>;
const HOSTS = ['darwin', 'linux', 'win32'] as const;
const MiB = 1024 * 1024;
const OID = 'a'.repeat(40);
const OID256 = 'b'.repeat(64);
const AUDITED = 'git version 2.47.1.windows.2';
const git = '/opt/git';
const input = new Uint8Array([0x61, 0, 0xff, 0]);
const invalid = { code: 'invalid_request' };
const quiet = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

const PROBE_ENV = {
  PATH: '/usr/bin',
  HOME: '/home/u',
  SHELL: '/bin/fish',
  GIT_DIR: '/elsewhere',
  LANG: 'C',
};
const ENV: Environment = {
  ...PROBE_ENV,
  NODE_OPTIONS: '--require x',
  NODE_PATH: '/x',
  ld_preload: 'x.so',
  DYLD_FALLBACK_LIBRARY_PATH: '/x',
  BASH_FUNC_f: '() { :; }',
  BASH_ENV: '/x',
  Env: '/x',
  shellopts: 'x',
  BASHOPTS: 'x',
  GCONV_PATH: '/x',
  GLIBC_TUNABLES: 'x',
  PYTHONPATH: '/x',
  pythonstartup: '/x',
};
const WIN = { SystemRoot: 'C:\\Windows', PATH: 'C:\\Git\\cmd' };
const ASKING = {
  GIT_ALLOW_PROTOCOL: 'ext',
  GIT_ASKPASS: '/x/askpass',
  SSH_ASKPASS: '/x/ssh-askpass',
};
const lowercased = (env: Environment): Environment =>
  Object.fromEntries(
    Object.entries(env).map(([key, value]) => [key.toLowerCase(), value]),
  );

const outcome = (run: () => unknown): unknown => {
  try {
    return run();
  } catch (error) {
    return error;
  }
};
const commandFor = (os: Os, read: unknown): GitReadCommand =>
  gitRepositoryCommandFor(os, read)(os === 'win32' ? 'git.exe' : git);
const planRead = (
  os: Os,
  read: unknown,
  env: Environment = os === 'win32' ? WIN : PROBE_ENV,
): GitReadPlan => planGitReadCommand(os, commandFor(os, read), env);
const valuesOf = (env: object, key: RegExp): unknown[] =>
  Object.entries(env)
    .filter(([name]) => key.test(name))
    .map(([, value]): unknown => value);

describe('reading a repository', () => {
  const CHANGES = '--no-optional-locks -c core.fsmonitor= ';
  const LOCAL = `${CHANGES}-c core.askPass= -c protocol.allow=never -c fetch.recurseSubmodules=canopy-activity-read-no-fetch `;
  const TRANSPORTS = ['file', 'git', 'http', 'https', 'ssh'];
  const isolated = true;
  const objects = { kind: 'objects', base: OID, head: OID256 };
  const longRef = `refs/heads/${'b'.repeat(250)}`;
  const file = { revision: 'HEAD', filePath: 'src/a.ts' };
  type Limits = [maxBuffer: number, timeoutMs: number | undefined, string];
  interface Policy {
    readonly askpass?: 'off' | 'none';
    readonly protocol?: string;
    readonly mayFetch?: true;
    readonly contained?: true;
  }
  const NORMAL: Limits = [8 * MiB, undefined, 'graceful'];
  const FACT: Limits = [8 * MiB, 5000, 'graceful'];
  const REMOTE: Limits = [8 * MiB, 30_000, 'force'];
  const BRANCH: Limits = [8 * MiB, 30_000, 'graceful'];
  const CHANGE: Limits = [32 * MiB, undefined, 'graceful'];

  it.each<[string, Policy, [object, string, Limits?][]]>([
    [
      'repository facts',
      { mayFetch: true },
      [
        [{ kind: 'branch-refs' }, GIT_BRANCH_LIST_REF_ARGS.join(' ')],
        [{ kind: 'common-dir' }, 'rev-parse --git-common-dir'],
        [{ kind: 'worktree-list' }, 'worktree list --porcelain'],
        [{ kind: 'origin-url' }, 'remote get-url origin'],
        [{ kind: 'remote-names' }, 'remote'],
        [{ kind: 'hooks-folder' }, 'rev-parse --git-path hooks'],
        [{ kind: 'git-dir' }, 'rev-parse --git-dir'],
        [{ kind: 'toplevel' }, 'rev-parse --show-toplevel'],
        [
          { kind: 'inside-work-tree' },
          'rev-parse --is-inside-work-tree',
          [MiB, 5000, 'graceful'],
        ],
        [{ kind: 'remote-head' }, 'ls-remote --symref origin HEAD', REMOTE],
        [
          { kind: 'origin-head' },
          'symbolic-ref refs/remotes/origin/HEAD',
          REMOTE,
        ],
        [
          { kind: 'origin-branch', branch: 'develop' },
          'rev-parse --verify refs/remotes/origin/develop',
          BRANCH,
        ],
        [{ kind: 'symbolic-head' }, 'symbolic-ref --quiet HEAD', FACT],
        [
          { kind: 'ref-object', ref: 'refs/heads/x' },
          'rev-parse --verify --quiet --end-of-options refs/heads/x^{object}',
          FACT,
        ],
        [
          { kind: 'origin-ref-object', branchRef: longRef },
          `rev-parse --verify --quiet --end-of-options ${longRef.replace('heads', 'remotes/origin')}^{object}`,
          FACT,
        ],
        [
          { kind: 'merge-base', ref: 'origin/x' },
          'merge-base -- origin/x HEAD',
          FACT,
        ],
        [
          { kind: 'merge-base', ref: 'origin/x', timeoutMs: 15_000 },
          'merge-base -- origin/x HEAD',
          [8 * MiB, 15_000, 'graceful'],
        ],
        [
          { kind: 'merge-base', ref: 'origin/x', timeoutMs: 60_000 },
          'merge-base -- origin/x HEAD',
          FACT,
        ],
        [
          { kind: 'head-commit' },
          'rev-parse --verify --quiet HEAD^{commit}',
          [4096, 2000, 'graceful'],
        ],
      ],
    ],
    [
      'the default branch, silently',
      { mayFetch: true, askpass: 'off' },
      [
        [
          { kind: 'remote-head', silent: true },
          '-c core.askPass= ls-remote --symref origin HEAD',
          REMOTE,
        ],
      ],
    ],
    [
      'changed files and what a review covers',
      {},
      [
        [
          {
            kind: 'diff-name-status',
            range: { kind: 'worktree', base: 'HEAD' },
          },
          `${CHANGES}diff HEAD --name-status -z --find-renames --find-copies --no-ext-diff`,
          CHANGE,
        ],
        [
          { kind: 'diff-numstat', range: objects, filePath: 'not-used' },
          `${CHANGES}diff ${OID}..${OID256} --numstat -z --find-renames --find-copies --no-ext-diff`,
          CHANGE,
        ],
        [
          { kind: 'untracked-files' },
          `${CHANGES}ls-files --others --exclude-standard -z`,
          CHANGE,
        ],
        [
          { kind: 'unmerged-files' },
          `${CHANGES}ls-files --unmerged -z`,
          CHANGE,
        ],
        [
          { kind: 'object-exists', object: OID256 },
          `${CHANGES}rev-parse --verify --quiet ${OID256}^{object}`,
          CHANGE,
        ],
        [
          { kind: 'review-head' },
          `${CHANGES}rev-parse --verify --quiet HEAD^{commit}`,
        ],
        [
          { kind: 'review-ref-exists', ref: 'refs/heads/x' },
          `${CHANGES}show-ref --verify --quiet --end-of-options refs/heads/x`,
        ],
        [
          { kind: 'review-merge-base', ref: 'refs/heads/x' },
          `${CHANGES}-c core.warnAmbiguousRefs=false merge-base --end-of-options refs/heads/x HEAD`,
        ],
        [
          { kind: 'review-untracked' },
          `${CHANGES}ls-files --others --exclude-standard -z`,
        ],
      ],
    ],
    [
      'the patch of a review, which may download over known transports',
      { mayFetch: true, askpass: 'off', protocol: TRANSPORTS.join(':') },
      [
        [
          { kind: 'review-patch', base: OID },
          `${CHANGES}-c protocol.allow=never ${TRANSPORTS.map((name) => `-c protocol.${name}.allow=always `).join('')}-c core.askPass= diff --no-ext-diff --no-textconv --end-of-options ${OID}`,
          [8 * MiB, undefined, 'force'],
        ],
      ],
    ],
    [
      'whether one commit contains another, offline',
      { askpass: 'none', protocol: '' },
      [
        [
          { kind: 'split-base-contains', ancestor: OID, descendant: OID256 },
          `${LOCAL}merge-base --is-ancestor --end-of-options ${OID} ${OID256}`,
        ],
      ],
    ],
    [
      'files and branches for the activity view, offline',
      { askpass: 'none', protocol: '', contained: true },
      [
        [
          { kind: 'path-numstat', range: objects, filePath: 'src/a.ts' },
          `${LOCAL}--literal-pathspecs diff ${OID}..${OID256} --numstat -z --no-renames --no-ext-diff --no-textconv -- src/a.ts`,
          [16 * 1024, undefined, 'force'],
        ],
        [
          { kind: 'blob-size', ...file },
          `${LOCAL}cat-file -s --end-of-options HEAD:src/a.ts`,
          [256, undefined, 'force'],
        ],
        [
          {
            kind: 'blob-content',
            ...file,
            maxBytes: 9,
            truncateAtMaxBytes: true,
          },
          `${LOCAL}cat-file blob --end-of-options HEAD:src/a.ts`,
          [9, undefined, 'force'],
        ],
        [
          { kind: 'ref-object', ref: 'refs/heads/x', isolated },
          `${LOCAL}rev-parse --verify --quiet --end-of-options refs/heads/x^{object}`,
          FACT,
        ],
        [
          { kind: 'merge-base', ref: 'origin/x', isolated },
          `${LOCAL}merge-base -- origin/x HEAD`,
          FACT,
        ],
        [
          { kind: 'origin-head', isolated },
          `${LOCAL}symbolic-ref refs/remotes/origin/HEAD`,
          REMOTE,
        ],
        [
          { kind: 'origin-branch', branch: 'main', isolated },
          `${LOCAL}rev-parse --verify refs/remotes/origin/main`,
          BRANCH,
        ],
      ],
    ],
    [
      'the default branch for the activity view, from origin',
      { mayFetch: true, askpass: 'off', contained: true },
      [
        [
          { kind: 'remote-head', isolated },
          `${CHANGES}-c core.askPass= ls-remote --symref origin HEAD`,
          REMOTE,
        ],
      ],
    ],
  ])(
    'uses one fixed command per read, never prompts, and is the same on every host: %s',
    (_group, { askpass, protocol, mayFetch, contained }, reads) => {
      for (const os of HOSTS)
        for (const [read, argv, limits = NORMAL] of reads) {
          const command = commandFor(os, read);
          expect(isRepositoryCommand(command.kind)).toBe(true);
          expect(requiresWindowsContainment(command)).toBe(contained ?? false);
          const env = {
            ...(os === 'win32'
              ? { ...WIN, ...lowercased(ASKING) }
              : { ...PROBE_ENV, ...ASKING }),
            git_terminal_prompt: '1',
            Gcm_Interactive: 'always',
          };
          const plan = planRead(os, read, env);
          expect(plan.args.join(' ')).toBe(argv);
          expect([read, plan.maxBuffer, plan.timeoutMs, plan.killMode]).toEqual(
            [read, ...limits],
          );
          expect(plan.env).toMatchObject({ PATH: env.PATH, ...quiet });
          expect(valuesOf(plan.env, /^gcm_interactive$/i)).toEqual(['never']);
          expect(valuesOf(plan.env, /^git_terminal_prompt$/i)).toEqual(['0']);
          expect(valuesOf(plan.env, /^git_no_lazy_fetch$/i)).toEqual(
            mayFetch ? [] : ['1'],
          );
          expect(valuesOf(plan.env, /^git_allow_protocol$/i)).toEqual([
            protocol ?? 'ext',
          ]);
          expect(valuesOf(plan.env, /askpass/i).sort()).toEqual(
            askpass === 'none'
              ? []
              : askpass === 'off'
                ? ['never']
                : [ASKING.GIT_ASKPASS, ASKING.SSH_ASKPASS],
          );
        }
    },
  );

  it('enters another folder with -C, and keeps those messages in English', () => {
    for (const [os, directory] of [
      ['darwin', '/Users/me/widget'],
      ['win32', '\\\\server\\share\\widget'],
      ['win32', 'C:\\work\\widget'],
    ] as const) {
      const env = {
        ...(os === 'win32' ? WIN : PROBE_ENV),
        LANGUAGE: 'de',
        lc_all: 'de_DE.UTF-8',
      };
      const entered = planRead(os, { kind: 'toplevel', directory }, env);
      expect(entered.args).toEqual([
        ...['-C', directory, 'rev-parse', '--show-toplevel'],
      ]);
      expect(valuesOf(entered.env, /^(lc_all|language)$/i)).toEqual(['C']);
      expect(planRead(os, { kind: 'toplevel' }, env).env).toMatchObject({
        lc_all: 'de_DE.UTF-8',
      });
    }
  });

  it('names a backslash path as the host does', () => {
    const last = (os: Os): unknown =>
      planRead(os, {
        kind: 'blob-size',
        revision: 'HEAD',
        filePath: 'a\\b',
      }).args.at(-1);
    expect(HOSTS.map(last)).toEqual(['HEAD:a\\b', 'HEAD:a\\b', 'HEAD:a/b']);
    expect(
      planRead('linux', {
        kind: 'blob-content',
        ...file,
        maxBytes: 4096,
        truncateAtMaxBytes: true,
      }),
    ).toMatchObject({ binary: true, truncateOnMaxBuffer: true });
  });

  const revisions = [
    ...['main', 'HEAD~1', `${OID}..${OID}`, '--output=/tmp/x', '-p', 'head'],
    ...['A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41), '', 42, undefined],
  ];
  it.each<[string, unknown[]]>([
    [
      'a revision other than HEAD or a commit id',
      [
        ...revisions.flatMap((base) => [
          { kind: 'diff-name-status', range: { kind: 'worktree', base } },
          { kind: 'diff-numstat', range: { ...objects, head: base } },
          { kind: 'object-exists', object: base },
          { kind: 'blob-size', revision: base, filePath: 'a.ts' },
          { kind: 'split-base-contains', ancestor: base, descendant: OID },
          { kind: 'split-base-contains', ancestor: OID, descendant: base },
        ]),
        { kind: 'split-base-contains', ancestor: 'HEAD', descendant: OID },
        { kind: 'diff-numstat', range: { ...objects, base: 'HEAD' } },
      ],
    ],
    [
      'an unsafe or overlong ref',
      ['-x', 'HEAD~1', 'HEAD:path', 'a..b', '@{u}', 'a'.repeat(257)].flatMap(
        (ref) => [
          { kind: 'ref-object', ref },
          { kind: 'merge-base', ref },
        ],
      ),
    ],
    [
      'anything but a branch for its origin ref',
      [
        { kind: 'origin-ref-object', ref: 'refs/remotes/origin/x' },
        ...[
          ...['main', 'refs/tags/x', 'refs/remotes/origin/x', 'refs/heads/'],
          ...['-x/../y', 'a..b', 'a@{u}', 'a~1', 'a:b', 'a\u0001b', 'a//b'].map(
            (name) => `refs/heads/${name}`,
          ),
          ...['a.lock', 'a/', `${'c/'.repeat(2040)}c`].map(
            (name) => `refs/heads/${name}`,
          ),
        ].map((branchRef) => ({ kind: 'origin-ref-object', branchRef })),
      ],
    ],
    [
      'a file outside the repository',
      [
        ...['../secret', '/etc/passwd', 'C:\\Windows\\win.ini', 'C:notes.txt'],
        ...['\\\\server\\share\\notes.txt', 'a\\..\\b', ''],
      ].flatMap((filePath) => [
        { kind: 'path-numstat', range: objects, filePath },
        { kind: 'blob-size', revision: 'HEAD', filePath },
      ]),
    ],
    [
      'no or too much content',
      [0, 100 * MiB].map((maxBytes) => ({
        kind: 'blob-content',
        ...file,
        maxBytes,
        truncateAtMaxBytes: false,
      })),
    ],
    [
      'an unknown or incomplete read',
      [
        undefined,
        { kind: 'set-head' },
        { kind: 'git', args: ['remote', 'set-head'] },
        { kind: 'toString' },
        { kind: 'origin-branch', branch: 'main; rm' },
        { kind: 'origin-branch' },
        { kind: 'diff-numstat', range: { kind: 'no-index', base: OID } },
        { kind: 'diff-name-status', range: 'HEAD' },
      ],
    ],
  ])('refuses %s', (_rule, reads) => {
    for (const os of ['linux', 'win32'] as const)
      for (const read of reads)
        expect([read, outcome(() => commandFor(os, read))]).toEqual([
          read,
          expect.objectContaining(invalid),
        ]);
  });

  it('refuses to enter a folder that is not a plain absolute one', () => {
    for (const [os, directory] of [
      ['darwin', 'work/widget'],
      ['linux', ''],
      ['linux', 42],
      ['linux', '/work/wid\0get'],
      ['win32', '\\work\\widget'],
      ['win32', '\\\\?\\C:\\work\\widget'],
      ['win32', '\\\\.\\C:\\work\\widget'],
      ['win32', 'C:work\\widget'],
    ] as const)
      for (const kind of ['git-dir', 'toplevel'])
        expect(
          outcome(() => commandFor(os, { kind, directory })),
        ).toMatchObject(invalid);
  });

  it('is unaffected by a request that changes after it was checked', () => {
    const range = { kind: 'worktree', base: 'HEAD' };
    const command = commandFor('linux', { kind: 'diff-numstat', range });
    range.base = '--output=/tmp/x';
    expect(planGitReadCommand('linux', command, ENV).args).toContain('HEAD');
    for (const [read, field, value] of [
      [{ kind: 'object-exists', object: 'HEAD' }, 'object', '--output=/tmp/x'],
      [{ kind: 'origin-branch', branch: 'main' }, 'branch', 'x'],
      [{ kind: 'git-dir', directory: '/work' }, 'directory', 'work'],
      [{ kind: 'untracked-files' }, 'executable', ''],
    ] as const) {
      const changed = { ...commandFor('linux', read) };
      Reflect.set(changed, field, value);
      expect(
        outcome(() => planGitReadCommand('linux', changed, ENV)),
      ).toMatchObject(invalid);
    }
  });

  const real = process.platform === 'win32' ? describe.skip : describe;
  real('with the real Git', () => {
    let root = '';
    let env: Environment = {};
    const run = (cwd: string, ...args: string[]): string =>
      execFileSync('git', args, { cwd, encoding: 'utf8', env });
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'git-read-commands-'));
      env = {
        PATH: process.env.PATH ?? '/usr/bin',
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        ...Object.fromEntries(
          ['AUTHOR', 'COMMITTER'].flatMap((who) => [
            [`GIT_${who}_NAME`, 't'],
            [`GIT_${who}_EMAIL`, 't@example.invalid'],
          ]),
        ),
      };
      mkdirSync(join(root, 'repo'));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it('tells a binary file from text, under both names of a rename', () => {
      const repo = join(root, 'repo');
      run(repo, 'init', '-q');
      writeFileSync(join(repo, '.gitattributes'), '*.dat -diff\n');
      writeFileSync(join(repo, 'old.dat'), 'plain text\n');
      writeFileSync(join(repo, 'text.txt'), 'x\n');
      run(repo, 'add', '.');
      run(repo, 'commit', '-qm', 'base');
      const base = run(repo, 'rev-parse', 'HEAD').trim();
      run(repo, 'mv', 'old.dat', 'new.dat');
      run(repo, 'commit', '-qm', 'rename');
      appendFileSync(join(repo, 'text.txt'), 'y\n');
      const range = { kind: 'worktree', base };
      const isBinary = (filePath: string): boolean =>
        run(
          repo,
          ...planRead('linux', { kind: 'path-numstat', range, filePath }).args,
        ).startsWith('-\t-\t');
      expect(['old.dat', 'new.dat', 'text.txt'].map(isBinary)).toEqual([
        true,
        true,
        false,
      ]);
    });

    it('never downloads a missing file, even with a Git that ignores the switch', () => {
      const origin = join(root, 'repo');
      const clone = join(root, 'clone');
      run(origin, 'init', '-q');
      writeFileSync(join(origin, 'a.txt'), 'hello\n');
      run(origin, 'add', '.');
      run(origin, 'commit', '-qm', 'base');
      run(origin, 'config', 'uploadpack.allowFilter', 'true');
      run(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
      run(
        root,
        'clone',
        '-q',
        '--filter=blob:none',
        '--no-checkout',
        `file://${origin}`,
        clone,
      );
      const config = readFileSync(join(clone, '.git/config'), 'utf8');
      const read = { kind: 'blob-size', revision: 'HEAD', filePath: 'a.txt' };
      const plan = planRead('linux', read, env);
      const { GIT_NO_LAZY_FETCH: lazy, ...oldGit } = plan.env;
      expect(lazy).toBe('1');
      const error = outcome(() =>
        execFileSync('git', [...plan.args], {
          cwd: clone,
          env: oldGit,
          stdio: 'pipe',
        }),
      );
      expect(
        lazyFetchRefused(String(Reflect.get(Object(error), 'stderr'))),
      ).toBe(true);
      expect(readFileSync(join(clone, '.git/config'), 'utf8')).toBe(config);
    });
  });

  it('recognises a download that Git was not allowed to make', () => {
    for (const [stderr, refused] of [
      [
        'warning: lazy fetching disabled; some objects may not be available\n',
        true,
      ],
      ["fatal: transport 'https' not allowed\n", true],
      [
        'fatal: bad fetch.recursesubmodules argument: canopy-activity-read-no-fetch\n',
        true,
      ],
      ['fatal: path a.txt does not exist\n', false],
    ] as const)
      expect([stderr, lazyFetchRefused(stderr)]).toEqual([stderr, refused]);
  });
});

describe('finding and checking Git', () => {
  const LISTING =
    'ls-files --others --ignored --exclude-standard --directory -z';
  type Row = [Os[], GitReadCommand, string, number, number | undefined, string];
  const graceful = 'graceful';

  it.each<Row>([
    [
      ['darwin', 'win32'],
      { kind: 'git-version', executable: 'git' },
      'git --version',
      MiB,
      5000,
      graceful,
    ],
    [
      ['linux'],
      { kind: 'git-version', executable: 'git' },
      'git --version',
      MiB,
      5000,
      'force',
    ],
    [
      ['darwin', 'linux', 'win32'],
      { kind: 'git-check-ignore', executable: 'git', input },
      'git check-ignore -z --stdin',
      8 * MiB,
      undefined,
      graceful,
    ],
    [
      ['darwin', 'linux', 'win32'],
      { kind: 'git-ls-files-ignored', executable: 'git' },
      `git ${LISTING}`,
      64 * MiB,
      undefined,
      graceful,
    ],
    [
      ['darwin'],
      { kind: 'git-bare-init-smoke', executable: 'git', temporaryRoot: '/t' },
      'git -c init.templateDir= init --bare /t/x',
      8192,
      5000,
      graceful,
    ],
    [
      ['darwin'],
      { kind: 'xcode-select-print-path' },
      '/usr/bin/xcode-select --print-path',
      4096,
      5000,
      graceful,
    ],
    [
      ['darwin'],
      { kind: 'macos-login-shell-path' },
      '/bin/fish -lic exec /usr/bin/printf \'%s\\n\' "$PATH"',
      MiB,
      10_000,
      'force',
    ],
    [
      ['linux'],
      { kind: 'linux-login-shell-path', shell: '/bin/bash' },
      '/bin/bash -lic exec /usr/bin/printf \'__CANOPY_LOGIN_PATH__%s\\n\' "$PATH"',
      65_536,
      10_000,
      'force',
    ],
    [
      ['linux'],
      { kind: 'getent-passwd', uid: 501 },
      '/usr/bin/getent passwd 501',
      16_384,
      1000,
      'force',
    ],
    [['win32'], { kind: 'where-git' }, 'where.exe git', MiB, 5000, graceful],
    [
      ['win32'],
      { kind: 'where-winget' },
      'where.exe winget',
      MiB,
      5000,
      graceful,
    ],
  ])(
    'only %j runs %j',
    (hosts, command, line, maxBuffer, timeoutMs, killMode) => {
      for (const os of HOSTS) {
        const env = os === 'win32' ? WIN : ENV;
        const planned = (): GitReadPlan =>
          planGitReadCommand(os, command, env, '/t/x');
        if (hosts.includes(os)) {
          const plan = planned();
          expect([plan.file, ...plan.args].join(' ')).toBe(line);
          expect([plan.maxBuffer, plan.timeoutMs, plan.killMode]).toEqual([
            maxBuffer,
            timeoutMs,
            killMode,
          ]);
          expect(plan.input).toBe(
            command.kind === 'git-check-ignore' ? input : undefined,
          );
        } else if (command.kind !== 'git-version')
          expect(outcome(planned)).toMatchObject({
            code: 'unsupported_command',
          });
      }
    },
  );

  it('keeps settings that inject code out of Linux checks, and repository settings out of the macOS one', () => {
    const { env } = planGitReadCommand(
      'linux',
      { kind: 'git-version', executable: git },
      ENV,
    );
    expect(env).toEqual(PROBE_ENV);
    expect(
      bareInitEnvironment({ GIT_DIR: '/x', GIT_ASKPASS: '/y', HOME: '/h' }),
    ).toEqual({
      HOME: '/h',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    });
    const unset: Environment[] = [{}, { SHELL: '' }];
    for (const env of unset)
      expect(
        planGitReadCommand('darwin', { kind: 'macos-login-shell-path' }, env)
          .file,
      ).toBe('/bin/zsh');
  });

  it('turns the file monitor off only for audited Git for Windows', () => {
    const argsOf = (
      os: Os,
      executable: string,
      version: string | undefined,
    ): string[][] =>
      [
        { kind: 'git-check-ignore', executable, input, version } as const,
        { kind: 'git-ls-files-ignored', executable, version } as const,
      ].map((command) => [
        ...planGitReadCommand(os, command, os === 'win32' ? WIN : ENV).args,
      ]);
    for (const [executable, version, off] of [
      ['git.exe', AUDITED, true],
      ['C:\\Program Files\\Git\\cmd\\GIT.EXE', AUDITED, true],
      ['git', 'git version 2.36.0.windows.1', true],
      ['git', 'git version 2.56.0.windows.2', true],
      ['C:\\nodejs\\node.exe', AUDITED, false],
      ['C:\\tools\\git.cmd', AUDITED, false],
      ['C:\\tools\\git.exe.bak', AUDITED, false],
      ...[
        ...['git version 2.35.1.windows.1', 'git version 2.57.0.windows.1'],
        ...['git version 3.0.0.windows.1', 'git version 2.47.1', undefined],
        ...['git version 2.47.0.vfs.0.1', 'git version 2.48.0-rc1.windows.1'],
        'git version 2.47.1.windows.1.1.g1a2b3c4',
      ].map((version) => ['git.exe', version, false] as const),
    ] as const)
      for (const args of argsOf('win32', executable, version))
        expect([
          executable,
          version,
          dischargesFsmonitor(args),
          args.join(' ').startsWith('-c core.fsmonitor=false '),
        ]).toEqual([executable, version, off, off]);
    for (const args of argsOf('linux', 'git', AUDITED))
      expect(dischargesFsmonitor(args)).toBe(false);
    expect(readsWorkingTree('git-ls-files-ignored')).toBe(true);
    expect(readsWorkingTree('git-check-ignore')).toBe(true);
  });

  const ignore = (executable: string): GitReadCommand => ({
    kind: 'git-check-ignore',
    executable,
    input,
  });
  const where = { kind: 'where-git' } as const;
  const shell = { kind: 'macos-login-shell-path' } as const;
  const SystemRoot = 'C:\\Windows';

  it.each<[string, Os, GitReadCommand, Environment]>([
    ['an empty program', 'linux', ignore(''), PROBE_ENV],
    ['NUL in the program', 'linux', ignore('g\0it'), PROBE_ENV],
    ['a program in the current folder', 'linux', ignore('./git'), PROBE_ENV],
    ['a program in a subfolder', 'linux', ignore('bin/git'), PROBE_ENV],
    ['a parent folder', 'linux', ignore('..'), PROBE_ENV],
    ['only relative PATH entries', 'linux', ignore('git'), { PATH: ':bin:.' }],
    ['no PATH', 'darwin', ignore('git'), { HOME: '/h' }],
    ['a lowercase path off Windows', 'linux', ignore('git'), { path: '/bin' }],
    ['a relative SHELL without PATH', 'darwin', shell, { SHELL: 'zsh' }],
    [
      'a SHELL in a subfolder',
      'darwin',
      shell,
      { SHELL: 'bin/zsh', PATH: '/bin' },
    ],
    [
      'a relative Linux shell',
      'linux',
      { kind: 'linux-login-shell-path', shell: 'bash' },
      PROBE_ENV,
    ],
    [
      'a shell with a newline',
      'linux',
      { kind: 'linux-login-shell-path', shell: '/bin/b\nsh' },
      PROBE_ENV,
    ],
    ['a negative uid', 'linux', { kind: 'getent-passwd', uid: -1 }, PROBE_ENV],
    ['a drive-relative Git', 'win32', ignore('C:git.exe'), WIN],
    ['a rooted Git without a drive', 'win32', ignore('\\Git\\git.exe'), WIN],
    ['a Windows Git in this folder', 'win32', ignore('.\\git.exe'), WIN],
    ['a Windows Git in a subfolder', 'win32', ignore('sub/git.exe'), WIN],
    ['Windows without PATH', 'win32', where, { SystemRoot }],
    [
      'relative Windows PATH entries',
      'win32',
      where,
      { SystemRoot, PATH: 'bin;.;C:relative' },
    ],
    [
      'a PATH that is absolute only inside quotes',
      'win32',
      where,
      { SystemRoot, PATH: '"bin;C:\\Git"' },
    ],
    [
      'an empty PATH that wins over Path',
      'win32',
      where,
      { SystemRoot, PATH: '', Path: 'C:\\Git' },
    ],
    ...[
      ...['', 'Windows', 'C:/Windows', '\\\\server\\Windows'],
      'C:\\Win\ndows',
    ].map((root): [string, Os, GitReadCommand, Environment] => [
      `SystemRoot ${JSON.stringify(root)}`,
      'win32',
      { kind: 'git-version', executable: 'C:\\git.exe' },
      { ...WIN, SystemRoot: root },
    ]),
  ])('refuses %s', (_name, os, command, env) => {
    expect(
      outcome(() => planGitReadCommand(os, command, env, '/t/x')),
    ).toMatchObject(invalid);
  });

  it.each<[string, Os, GitReadCommand, Environment]>([
    [
      'one absolute PATH entry',
      'linux',
      ignore('git'),
      { PATH: ':bin:/usr/bin' },
    ],
    ['an absolute Git without PATH', 'linux', ignore(git), {}],
    ['a bare SHELL with PATH', 'darwin', shell, { SHELL: 'zsh', PATH: '/bin' }],
    ['a mixed-case Path', 'win32', where, { SystemRoot, Path: 'C:\\Git' }],
    [
      'a quoted PATH entry',
      'win32',
      where,
      { SystemRoot, PATH: '"C:\\Git;cmd"' },
    ],
    ['a network Git', 'win32', ignore('\\\\server\\share\\git.exe'), WIN],
  ])('accepts %s', (_name, os, command, env) => {
    expect(planGitReadCommand(os, command, env)).toHaveProperty('args');
  });

  it('gives a Windows child one variant of each key and every key it needs', () => {
    expect(
      windowsChildEnvironment({
        systemroot: 'C:\\Win',
        windir: 'C:\\Win',
        Path: 'C:\\Git',
        PATH: 'C:\\Kept',
        TEMP: '',
      }),
    ).toEqual({
      systemroot: 'C:\\Win',
      windir: 'C:\\Win',
      PATH: 'C:\\Kept',
      TEMP: '',
      ...Object.fromEntries(
        [
          ...['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'SYSTEMDRIVE'],
          ...['USERDOMAIN', 'USERNAME', 'USERPROFILE'],
        ].map((key) => [key, '']),
      ),
    });
  });
});

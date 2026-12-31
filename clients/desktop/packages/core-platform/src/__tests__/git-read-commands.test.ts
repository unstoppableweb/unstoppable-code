import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeEnvVars } from '@canopy/execution-engine/lib/mcp-security';
import { getLinuxProbeEnv } from '@canopy/execution-engine/pipelines/config-paths';
import {
  GIT_BRANCH_LIST_REF_ARGS,
  GIT_CONVENTIONAL_DEFAULT_BRANCHES,
  gitChangeSetReadArgs,
  type GitReviewFingerprintRead,
} from '@canopy/core-runtime/node/git';
import {
  AUDITED_GIT_FOR_WINDOWS,
  bareInitEnvironment,
  dischargesFsmonitor,
  isRepositoryCommand,
  lazyFetchRefused,
  readsWorkingTree,
  REPOSITORY_CLOSURE,
  fsmonitorDischargeAudited,
  gitRepositoryCommandFor,
  type GitReadCommand,
  type GitReadPlan,
  linuxProbeEnvironment,
  nonInteractiveEnvironment,
  planGitReadCommand,
  requiresWindowsContainment,
  windowsChildEnvironment,
} from '../git-read/commands';
import {
  isWorkerGitFactRef,
  isWorkerGitFactRefShape,
} from '@canopy/protocol/canopy-core';

const ENV = Object.freeze({
  PATH: '/usr/bin',
  HOME: '/home/u',
  SHELL: '/bin/fish',
  GIT_DIR: '/elsewhere',
  NODE_OPTIONS: '--require x',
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
  NODE_PATH: '/x',
  LANG: 'C',
});
const PROBE_ENV = { PATH: '/usr/bin', HOME: '/home/u', SHELL: '/bin/fish', GIT_DIR: '/elsewhere', LANG: 'C' }; // prettier-ignore
// `PATH` sorts before `Path`, so Node keeps `PATH` and drops `Path`.
const WIN_ENV = Object.freeze({
  SystemRoot: 'C:\\Windows',
  Path: 'C:\\Dropped',
  PATH: 'C:\\Git\\cmd;C:\\Windows\\System32',
  HOME: 'C:\\h',
  TEMP: '',
});
/** libuv's required keys the block lacks are added empty (D1). */
const WIN_CHILD_ENV = {
  SystemRoot: 'C:\\Windows',
  PATH: 'C:\\Git\\cmd;C:\\Windows\\System32',
  HOME: 'C:\\h',
  TEMP: '',
  HOMEDRIVE: '',
  HOMEPATH: '',
  LOGONSERVER: '',
  SYSTEMDRIVE: '',
  USERDOMAIN: '',
  USERNAME: '',
  USERPROFILE: '',
  WINDIR: '',
};
const MiB = 1024 * 1024;
const thrown = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};
const git = '/opt/git';
const AUDITED = 'git version 2.47.1.windows.2';

type Row<Command extends GitReadCommand = GitReadCommand> = [
  Command,
  file: string,
  args: string[],
  maxBuffer: number,
  timeoutMs: number | undefined,
  killMode: 'graceful' | 'force',
  env: Readonly<Record<string, string>>,
];

/** Desktop's values: git-executable.ts, config-paths.ts and git.ts:1535–1586. */
const input = new Uint8Array([0x61, 0, 0xff, 0]);
/** The supplied environment plus Git's non-interactive switches (D8). */
const NON_INTERACTIVE = { ...ENV, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }; // prettier-ignore
const CHANGE_SET_PREFIX = ['--no-optional-locks', '-c', 'core.fsmonitor='];
/** CAN-9912 activity object reads: no askpass helper and no transport. */
const ACTIVITY_OBJECT_PREFIX = [...CHANGE_SET_PREFIX, '-c', 'core.askPass=', '-c', 'protocol.allow=never', '-c', 'fetch.recurseSubmodules=canopy-activity-read-no-fetch']; // prettier-ignore
/** Change-set reads never fetch a partial clone's missing objects. */
const CHANGE_SET_ENV = { ...NON_INTERACTIVE, GIT_NO_LAZY_FETCH: '1' };
/**
 * A read that strips askpass variables and may start a transport keeps one:
 * SSH's opt-out, so OpenSSH never falls back to its built-in helper.
 */
const askpassEntries = (env: object): [string, unknown][] =>
  Object.entries(env).filter(([key]) => /askpass/i.test(key));
const SSH_ASKPASS_OFF = [['SSH_ASKPASS_REQUIRE', 'never']];
const OID = 'a'.repeat(40);
const OID256 = 'b'.repeat(64);
/**
 * The worker.git repository reads: desktop's argv, its 8 MiB runGit buffer,
 * desktop-shared's 30 s default-branch timeout and the health check's 5 s
 * execFile bound. Windows uses the same manifest under native job custody.
 */
const REPOSITORY_ROWS: Row<
  Extract<GitReadCommand, { readonly executable: string }>
>[] = [
  [{ kind: 'git-branch-refs', executable: git }, git, [...GIT_BRANCH_LIST_REF_ARGS], 8 * MiB, undefined, 'graceful', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-common-dir', executable: git }, git, ['rev-parse', '--git-common-dir'], 8 * MiB, undefined, 'graceful', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-worktree-list', executable: git }, git, ['worktree', 'list', '--porcelain'], 8 * MiB, undefined, 'graceful', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-origin-url', executable: git }, git, ['remote', 'get-url', 'origin'], 8 * MiB, undefined, 'graceful', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-remote-names', executable: git }, git, ['remote'], 8 * MiB, undefined, 'graceful', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-dir', executable: git }, git, ['rev-parse', '--git-dir'], 8 * MiB, undefined, 'graceful', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-toplevel', executable: git }, git, ['rev-parse', '--show-toplevel'], 8 * MiB, undefined, 'graceful', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-remote-head', executable: git }, git, ['ls-remote', '--symref', 'origin', 'HEAD'], 8 * MiB, 30_000, 'force', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-origin-head', executable: git }, git, ['symbolic-ref', 'refs/remotes/origin/HEAD'], 8 * MiB, 30_000, 'force', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-origin-branch', executable: git, branch: 'develop' }, git, ['rev-parse', '--verify', 'refs/remotes/origin/develop'], 8 * MiB, 30_000, 'graceful', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-inside-work-tree', executable: git }, git, ['rev-parse', '--is-inside-work-tree'], MiB, 5000, 'graceful', NON_INTERACTIVE], // prettier-ignore
  // CAN-4103's change-set reads: the engine's argv after no optional locks
  // and no fsmonitor, diffs without an external driver, no lazy fetch, and
  // desktop's 32 MiB gitChangeSetReads buffer under the request deadline alone.
  [{ kind: 'git-diff-name-status', executable: git, range: { kind: 'worktree', base: 'HEAD' } }, git, [...CHANGE_SET_PREFIX, 'diff', 'HEAD', '--name-status', '-z', '--find-renames', '--find-copies', '--no-ext-diff'], 32 * MiB, undefined, 'graceful', CHANGE_SET_ENV], // prettier-ignore
  [{ kind: 'git-diff-numstat', executable: git, range: { kind: 'objects', base: OID, head: OID256 } }, git, [...CHANGE_SET_PREFIX, 'diff', `${OID}..${OID256}`, '--numstat', '-z', '--find-renames', '--find-copies', '--no-ext-diff'], 32 * MiB, undefined, 'graceful', CHANGE_SET_ENV], // prettier-ignore
  [{ kind: 'git-untracked-files', executable: git }, git, [...CHANGE_SET_PREFIX, 'ls-files', '--others', '--exclude-standard', '-z'], 32 * MiB, undefined, 'graceful', CHANGE_SET_ENV], // prettier-ignore
  [{ kind: 'git-unmerged-files', executable: git }, git, [...CHANGE_SET_PREFIX, 'ls-files', '--unmerged', '-z'], 32 * MiB, undefined, 'graceful', CHANGE_SET_ENV], // prettier-ignore
  [{ kind: 'git-object-exists', executable: git, object: OID }, git, [...CHANGE_SET_PREFIX, 'rev-parse', '--verify', '--quiet', `${OID}^{object}`], 32 * MiB, undefined, 'graceful', CHANGE_SET_ENV], // prettier-ignore
];
/** The CAN-6803 fact reads and head-commit: admitted in the Windows manifest too (CAN-9905). */
const FACT_ROWS: Row<
  Extract<GitReadCommand, { readonly executable: string }>
>[] = [
  [{ kind: 'git-symbolic-head', executable: git }, git, ['symbolic-ref', '--quiet', 'HEAD'], 8 * MiB, 5000, 'graceful', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-ref-object', executable: git, ref: 'refs/heads/topic' }, git, ['rev-parse', '--verify', '--quiet', '--end-of-options', 'refs/heads/topic^{object}'], 8 * MiB, 5000, 'graceful', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-merge-base', executable: git, ref: 'origin/topic' }, git, ['merge-base', '--', 'origin/topic', 'HEAD'], 8 * MiB, 5000, 'graceful', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-origin-ref-object', executable: git, ref: `refs/remotes/origin/${'t'.repeat(280)}` }, git, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/remotes/origin/${'t'.repeat(280)}^{object}`], 8 * MiB, 5000, 'graceful', NON_INTERACTIVE], // prettier-ignore
  [{ kind: 'git-head-commit', executable: git }, git, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 4096, 2000, 'graceful', NON_INTERACTIVE], // prettier-ignore
];

const TABLE: Record<'darwin' | 'linux' | 'win32', Row[]> = {
  darwin: [
    [{ kind: 'git-version', executable: git }, git, ['--version'], MiB, 5000, 'graceful', ENV], // prettier-ignore
    [{ kind: 'git-check-ignore', executable: 'git', input }, 'git', ['check-ignore', '-z', '--stdin'], 8 * MiB, undefined, 'graceful', ENV], // prettier-ignore
    [{ kind: 'git-ls-files-ignored', executable: 'git' }, 'git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], 64 * MiB, undefined, 'graceful', ENV], // prettier-ignore
    [{ kind: 'xcode-select-print-path' }, '/usr/bin/xcode-select', ['--print-path'], 4096, 5000, 'graceful', ENV], // prettier-ignore
    [{ kind: 'macos-login-shell-path' }, '/bin/fish', ['-lic', 'exec /usr/bin/printf \'%s\\n\' "$PATH"'], MiB, 10_000, 'force', ENV], // prettier-ignore
    ...REPOSITORY_ROWS,
    ...FACT_ROWS,
  ],
  linux: [
    [{ kind: 'git-version', executable: git }, git, ['--version'], MiB, 5000, 'force', PROBE_ENV], // prettier-ignore
    [{ kind: 'git-check-ignore', executable: 'git', input }, 'git', ['check-ignore', '-z', '--stdin'], 8 * MiB, undefined, 'graceful', ENV], // prettier-ignore
    [{ kind: 'git-ls-files-ignored', executable: 'git' }, 'git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], 64 * MiB, undefined, 'graceful', ENV], // prettier-ignore
    [{ kind: 'linux-login-shell-path', shell: '/bin/bash' }, '/bin/bash', ['-lic', 'exec /usr/bin/printf \'__CANOPY_LOGIN_PATH__%s\\n\' "$PATH"'], 64 * 1024, 10_000, 'force', PROBE_ENV], // prettier-ignore
    [{ kind: 'getent-passwd', uid: 501 }, '/usr/bin/getent', ['passwd', '501'], 16 * 1024, 1000, 'force', PROBE_ENV], // prettier-ignore
    ...REPOSITORY_ROWS,
    ...FACT_ROWS,
  ],
  win32: [
    ...[...REPOSITORY_ROWS, ...FACT_ROWS].map(
      ([command, , args, maxBuffer, timeoutMs, killMode, env]): Row => [
        { ...command, executable: 'git.exe' },
        'git.exe',
        args,
        maxBuffer,
        timeoutMs,
        killMode,
        windowsChildEnvironment({
          ...WIN_ENV,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
          ...(env.GIT_NO_LAZY_FETCH ? { GIT_NO_LAZY_FETCH: '1' } : {}),
        }),
      ],
    ),
    [{ kind: 'git-version', executable: 'C:\\Git\\cmd\\git.exe' }, 'C:\\Git\\cmd\\git.exe', ['--version'], MiB, 5000, 'graceful', WIN_CHILD_ENV], // prettier-ignore
    // Fsmonitor off for an audited Git for Windows: no daemon outlives the request (C1 audit).
    [{ kind: 'git-check-ignore', executable: 'git.exe', input, version: AUDITED }, 'git.exe', ['-c', 'core.fsmonitor=false', 'check-ignore', '-z', '--stdin'], 8 * MiB, undefined, 'graceful', WIN_CHILD_ENV], // prettier-ignore
    // The ignored listing reads the working tree too, so it carries the same discharge.
    [{ kind: 'git-ls-files-ignored', executable: 'git.exe', version: AUDITED }, 'git.exe', ['-c', 'core.fsmonitor=false', ...['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']], 64 * MiB, undefined, 'graceful', WIN_CHILD_ENV], // prettier-ignore
    // The runner resolves a bare name through the supplied PATH alone (D2).
    [{ kind: 'where-git' }, 'where.exe', ['git'], MiB, 5000, 'graceful', WIN_CHILD_ENV], // prettier-ignore
    [{ kind: 'where-winget' }, 'where.exe', ['winget'], MiB, 5000, 'graceful', WIN_CHILD_ENV], // prettier-ignore
  ],
};

describe.each(Object.keys(TABLE) as (keyof typeof TABLE)[])(
  '%s command table',
  (os) => {
    it.each(TABLE[os].map((row) => [row[0].kind, row] as const))(
      '%s',
      (_, [command, file, args, maxBuffer, timeoutMs, killMode, env]) => {
        const plan = planGitReadCommand(
          os,
          command,
          os === 'win32' ? WIN_ENV : ENV,
        );
        expect(plan).toEqual({
          file,
          args,
          env,
          maxBuffer,
          timeoutMs,
          killMode,
          input: command.kind === 'git-check-ignore' ? input : undefined,
        });
        expect(Object.isFrozen(plan.env)).toBe(true);
      },
    );

    it('rejects every command outside its host', () => {
      const listed = new Set(TABLE[os].map(([command]) => command.kind));
      if (os === 'darwin') listed.add('git-bare-init-smoke');
      const all: GitReadCommand[] = [
        { kind: 'git-version', executable: git },
        { kind: 'git-bare-init-smoke', executable: git, temporaryRoot: '/t' },
        { kind: 'git-check-ignore', executable: git, input },
        { kind: 'git-ls-files-ignored', executable: git },
        { kind: 'xcode-select-print-path' },
        { kind: 'macos-login-shell-path' },
        { kind: 'linux-login-shell-path', shell: '/bin/bash' },
        { kind: 'getent-passwd', uid: 1 },
        { kind: 'where-git' },
        ...REPOSITORY_ROWS.map(([command]) => command),
        ...FACT_ROWS.map(([command]) => command),
      ];
      for (const command of all.filter(({ kind }) => !listed.has(kind)))
        expect(
          thrown(
            () =>
            planGitReadCommand(os, command, os === 'win32' ? WIN_ENV : ENV, '/t/x'), // prettier-ignore
          ),
        ).toMatchObject({ code: 'unsupported_command' });
    });
  },
);

describe('fsmonitor discharge', () => {
  it.each([
    [['-c', 'core.fsmonitor=false', 'check-ignore'], true],
    [['check-ignore', '-z', '--stdin'], false],
    [['-c', 'core.fsmonitor=true', 'check-ignore'], false],
    [['-c', 'core.fsmonitor=0', 'check-ignore'], false],
    [['-c'], false],
    [[], false],
    [['check-ignore', '-c', 'core.fsmonitor=false'], false],
  ])('%j discharges: %s', (args, expected) => {
    expect(dischargesFsmonitor(args)).toBe(expected);
  });

  it('counts only audited Git for Windows releases', () => {
    expect(AUDITED_GIT_FOR_WINDOWS).toEqual({ min: 36, max: 56 });
    for (const [version, audited] of [
      ['git version 2.36.0.windows.1', true],
      [AUDITED, true],
      ['git version 2.56.0.windows.2', true],
      ['git version 2.35.1.windows.1', false],
      ['git version 2.35.3.windows.1', false],
      ['git version 2.57.0.windows.1', false],
      ['git version 2.47.1', false],
      ['git version 3.0.0.windows.1', false],
      ['git version 2.47.1.windows.1 ', false],
      // Not Git for Windows release sources: microsoft/git, a release
      // candidate, a snapshot build.
      ['git version 2.47.0.vfs.0.1', false],
      ['git version 2.48.0-rc1.windows.1', false],
      ['git version 2.47.1.windows.1.1.g1a2b3c4', false],
      ['', false],
      [undefined, false],
      [47, false],
    ] as const)
      expect([version, fsmonitorDischargeAudited(version)]).toEqual([version, audited]); // prettier-ignore
  });

  const checkIgnore = (
    executable: string,
    version: string | undefined,
  ): GitReadCommand => ({
    kind: 'git-check-ignore',
    executable,
    input,
    ...(version === undefined ? {} : { version }),
  });

  it('only audited Git for Windows check-ignore plans carry it', () => {
    for (const [executable, version, discharged] of [
      ['git.exe', AUDITED, true],
      ['git', AUDITED, true],
      ['C:\\Program Files\\Git\\cmd\\GIT.EXE', AUDITED, true],
      ['C:\\Program Files\\nodejs\\node.exe', AUDITED, false],
      ['C:\\tools\\git.cmd', AUDITED, false],
      ['C:\\tools\\git.exe.bak', AUDITED, false],
      // 2.35 reads `core.fsmonitor=false` as a hook path.
      ['C:\\Git\\cmd\\git.exe', 'git version 2.35.1.windows.1', false],
      ['C:\\Git\\cmd\\git.exe', 'git version 2.57.0.windows.1', false],
      ['C:\\Git\\cmd\\git.exe', 'git version 2.47.0.vfs.0.1', false],
      ['C:\\Git\\cmd\\git.exe', 'git version 2.48.0-rc1.windows.1', false],
      ['C:\\Git\\cmd\\git.exe', undefined, false],
    ] as const) {
      const { args } = planGitReadCommand('win32', checkIgnore(executable, version), WIN_ENV); // prettier-ignore
      expect([executable, version, dischargesFsmonitor(args)]).toEqual([executable, version, discharged]); // prettier-ignore
      expect(args.slice(discharged ? 2 : 0)).toEqual(['check-ignore', '-z', '--stdin']); // prettier-ignore
    }
  });

  it('discharges the ignored listing exactly as check-ignore', () => {
    for (const [executable, version, discharged] of [
      ['git.exe', AUDITED, true],
      ['C:\\Program Files\\Git\\cmd\\GIT.EXE', AUDITED, true],
      ['C:\\tools\\git.cmd', AUDITED, false],
      ['C:\\Git\\cmd\\git.exe', 'git version 2.35.1.windows.1', false],
      ['C:\\Git\\cmd\\git.exe', undefined, false],
    ] as const) {
      const listing: GitReadCommand = {
        kind: 'git-ls-files-ignored',
        executable,
        ...(version === undefined ? {} : { version }),
      };
      const { args } = planGitReadCommand('win32', listing, WIN_ENV);
      expect([executable, dischargesFsmonitor(args)]).toEqual([executable, discharged]); // prettier-ignore
      expect(args.slice(discharged ? 2 : 0)).toEqual(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']); // prettier-ignore
      expect(dischargesFsmonitor(planGitReadCommand('win32', checkIgnore(executable, version), WIN_ENV).args)).toBe(discharged); // prettier-ignore
    }
    for (const os of ['darwin', 'linux'] as const)
      expect(
        planGitReadCommand(os, { kind: 'git-ls-files-ignored', executable: 'git', version: AUDITED }, ENV).args, // prettier-ignore
      ).toEqual([
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--directory',
        '-z',
      ]);
    expect(readsWorkingTree('git-ls-files-ignored')).toBe(true);
    expect(readsWorkingTree('git-check-ignore')).toBe(true);
    expect(readsWorkingTree('git-version')).toBe(false);
  });

  it('leaves POSIX argv unchanged whatever the version', () => {
    for (const os of ['darwin', 'linux'] as const)
      for (const version of [
        AUDITED,
        'git version 2.35.1.windows.1',
        undefined,
      ])
        expect(
          planGitReadCommand(os, checkIgnore('git', version), ENV).args,
        ).toEqual(['check-ignore', '-z', '--stdin']);
  });
});

describe('repository reads', () => {
  const READS = [
    { kind: 'branch-refs' },
    { kind: 'common-dir' },
    { kind: 'worktree-list' },
    { kind: 'origin-url' },
    { kind: 'remote-names' },
    { kind: 'git-dir' },
    { kind: 'toplevel' },
    { kind: 'remote-head' },
    { kind: 'origin-head' },
    ...GIT_CONVENTIONAL_DEFAULT_BRANCHES.map((branch) => ({
      kind: 'origin-branch',
      branch,
    })),
    { kind: 'inside-work-tree' },
    { kind: 'diff-name-status', range: { kind: 'worktree', base: 'HEAD' } },
    { kind: 'diff-name-status', range: { kind: 'worktree', base: OID } },
    { kind: 'diff-numstat', range: { kind: 'objects', base: OID, head: 'HEAD' } }, // prettier-ignore
    { kind: 'untracked-files' },
    { kind: 'unmerged-files' },
    { kind: 'object-exists', object: 'HEAD' },
    { kind: 'object-exists', object: OID256 },
  ];

  it('maps each read to exactly one fixed POSIX command', () => {
    const planned = READS.map((read) => {
      const command = gitRepositoryCommandFor('linux', read)(git);
      return planGitReadCommand('linux', command, ENV).args.join(' ');
    });
    expect(planned).toEqual([
      GIT_BRANCH_LIST_REF_ARGS.join(' '),
      'rev-parse --git-common-dir',
      'worktree list --porcelain',
      'remote get-url origin',
      'remote',
      'rev-parse --git-dir',
      'rev-parse --show-toplevel',
      'ls-remote --symref origin HEAD',
      'symbolic-ref refs/remotes/origin/HEAD',
      'rev-parse --verify refs/remotes/origin/main',
      'rev-parse --verify refs/remotes/origin/master',
      'rev-parse --verify refs/remotes/origin/develop',
      'rev-parse --is-inside-work-tree',
      ...[
        'diff HEAD --name-status -z --find-renames --find-copies --no-ext-diff',
        `diff ${OID} --name-status -z --find-renames --find-copies --no-ext-diff`,
        `diff ${OID}..HEAD --numstat -z --find-renames --find-copies --no-ext-diff`,
        'ls-files --others --exclude-standard -z',
        'ls-files --unmerged -z',
        'rev-parse --verify --quiet HEAD^{object}',
        `rev-parse --verify --quiet ${OID256}^{object}`,
      ].map((args) => `--no-optional-locks -c core.fsmonitor= ${args}`),
    ]);
  });

  it('runs the change-set reads with the engine argv the desktop runs, after the prefix', () => {
    for (const read of [
      { kind: 'diff-name-status', range: { kind: 'objects', base: OID, head: OID256 } }, // prettier-ignore
      { kind: 'untracked-files' },
      { kind: 'object-exists', object: 'HEAD' },
    ] as const) {
      const { args } = planGitReadCommand('darwin', gitRepositoryCommandFor('darwin', read)(git), ENV); // prettier-ignore
      const engine = gitChangeSetReadArgs(read);
      expect(args.slice(0, CHANGE_SET_PREFIX.length + engine.length)).toEqual([...CHANGE_SET_PREFIX, ...engine]); // prettier-ignore
    }
  });

  it('copies a validated range, so a later change to the request cannot reach Git', () => {
    const range = { kind: 'worktree', base: 'HEAD' };
    const command = gitRepositoryCommandFor('linux', { kind: 'diff-numstat', range })(git); // prettier-ignore
    range.base = '--output=/tmp/x';
    expect(planGitReadCommand('linux', command, ENV).args).toContain('HEAD');
    expect(Reflect.get(command, 'range')).not.toBe(range);
  });

  it('admits the exact repository manifest on win32 with unchanged argv and limits', () => {
    for (const read of [
      ...READS,
      { kind: 'symbolic-head' },
      { kind: 'ref-object', ref: 'refs/heads/topic' },
      { kind: 'origin-ref-object', branchRef: 'refs/heads/topic' },
      { kind: 'merge-base', ref: 'origin/topic' },
      { kind: 'head-commit' },
    ])
      expect(gitRepositoryCommandFor('win32', read)('git.exe').kind).toBe(
        gitRepositoryCommandFor('linux', read)('git').kind,
      );
    for (const [command, , args, maxBuffer, timeoutMs] of [
      ...REPOSITORY_ROWS,
      ...FACT_ROWS,
    ]) {
      expect(isRepositoryCommand(command.kind)).toBe(true);
      expect(
        planGitReadCommand(
          'win32',
          { ...command, executable: 'git.exe' },
          WIN_ENV,
        ),
      ).toMatchObject({ args, maxBuffer, timeoutMs });
    }
    expect(REPOSITORY_CLOSURE['git-symbolic-head']).toEqual({
      workingTree: false,
      helpers: 'none',
    });
    for (const kind of [
      'git-ref-object',
      'git-origin-ref-object',
      'git-merge-base',
      'git-head-commit',
    ] as const) {
      expect(REPOSITORY_CLOSURE[kind]).toEqual({
        workingTree: false,
        helpers: 'lazy-fetch',
      });
      expect(readsWorkingTree(kind)).toBe(false);
    }
    expect(readsWorkingTree('git-symbolic-head')).toBe(false);
    // CAN-10349: the review reads joined the manifest, with the change-set
    // reads' closure: the patch reads the working tree and may lazy fetch.
    expect(isRepositoryCommand('git-review-read')).toBe(true);
    expect(REPOSITORY_CLOSURE['git-review-read']).toEqual({
      workingTree: true,
      helpers: 'filters-or-lazy-fetch',
    });
    expect(readsWorkingTree('git-review-read')).toBe(true);
    expect(
      gitRepositoryCommandFor('win32', { kind: 'review-head' })('git.exe'),
    ).toEqual({
      kind: 'git-review-read',
      executable: 'git.exe',
      read: { kind: 'review-head' },
    });

    // CAN-9912: blob-size and blob-content are admitted in the Windows manifest,
    // never touch the working tree, disable fsmonitor & lazy fetch, and strip ASKPASS.
    expect(isRepositoryCommand('git-blob-size')).toBe(true);
    expect(isRepositoryCommand('git-blob-content')).toBe(true);
    expect(REPOSITORY_CLOSURE['git-blob-size']).toEqual({
      workingTree: false,
      helpers: 'lazy-fetch',
    });
    expect(REPOSITORY_CLOSURE['git-blob-content']).toEqual({
      workingTree: false,
      helpers: 'lazy-fetch',
    });
    expect(readsWorkingTree('git-blob-size')).toBe(false);
    expect(readsWorkingTree('git-blob-content')).toBe(false);

    const blobSizeCmd = gitRepositoryCommandFor('win32', {
      kind: 'blob-size',
      revision: 'HEAD',
      filePath: 'src\\a.ts',
    })('git.exe');
    const blobSizePlan = planGitReadCommand('win32', blobSizeCmd, {
      ...WIN_ENV,
      GIT_ASKPASS: '/bin/false',
      SSH_ASKPASS: '/bin/false',
    });
    expect(blobSizePlan.args).toEqual([
      ...ACTIVITY_OBJECT_PREFIX,
      'cat-file',
      '-s',
      '--end-of-options',
      'HEAD:src/a.ts',
    ]);
    expect(blobSizePlan.env['GIT_NO_LAZY_FETCH']).toBe('1');
    expect(blobSizePlan.env['GIT_TERMINAL_PROMPT']).toBe('0');
    expect(blobSizePlan.env['GIT_ASKPASS']).toBeUndefined();
    expect(blobSizePlan.env['SSH_ASKPASS']).toBeUndefined();
    expect(blobSizePlan.killMode).toBe('force');

    const blobContentCmd = gitRepositoryCommandFor('linux', {
      kind: 'blob-content',
      revision: OID,
      filePath: 'assets/pixel.png',
      maxBytes: 4096,
      truncateAtMaxBytes: true,
    })('git');
    const blobContentPlan = planGitReadCommand('linux', blobContentCmd, {
      PATH: '/usr/bin',
      GIT_ASKPASS: '/bin/false',
    });
    expect(blobContentPlan).toMatchObject({
      args: [
        ...ACTIVITY_OBJECT_PREFIX,
        'cat-file',
        'blob',
        '--end-of-options',
        `${OID}:assets/pixel.png`,
      ],
      maxBuffer: 4096,
      binary: true,
      truncateOnMaxBuffer: true,
      killMode: 'force',
    });
    expect(blobContentPlan.env['GIT_NO_LAZY_FETCH']).toBe('1');
    expect(blobContentPlan.env['GIT_ASKPASS']).toBeUndefined();

    for (const badBlob of [
      { kind: 'blob-size', revision: 'HEAD', filePath: '../secret.txt' },
      { kind: 'blob-size', revision: 'HEAD', filePath: '/etc/passwd' },
      { kind: 'blob-size', revision: 'main', filePath: 'a.ts' },
      {
        kind: 'blob-content',
        revision: 'HEAD',
        filePath: 'a.ts',
        maxBytes: 0,
        truncateAtMaxBytes: false,
      },
      {
        kind: 'blob-content',
        revision: 'HEAD',
        filePath: 'a.ts',
        maxBytes: 100 * 1024 * 1024,
        truncateAtMaxBytes: false,
      },
    ]) {
      expect(
        thrown(() => gitRepositoryCommandFor('linux', badBlob)),
      ).toMatchObject({ code: 'invalid_request' });
    }
  });

  it.each<[string, unknown]>([
    ['an unknown read', { kind: 'set-head' }],
    ['a free command', { kind: 'git', args: ['remote', 'set-head'] }],
    ['an inherited kind', { kind: 'toString' }],
    ['no read', undefined],
    [
      'a branch outside the enum',
      { kind: 'origin-branch', branch: 'main; rm' },
    ],
    ['a missing branch', { kind: 'origin-branch' }],
    // Change-set revisions are HEAD or a full lowercase object id, only.
    ...(
      [
        'main',
        'refs/heads/main',
        'HEAD~1',
        'HEAD^{tree}',
        `${OID}..${OID}`,
        '--output=/tmp/x',
        '-p',
        'A'.repeat(40),
        'a'.repeat(39),
        'a'.repeat(41),
        'head',
        'WORKTREE',
        '',
        42,
        undefined,
      ] as const
    ).flatMap((base): [string, unknown][] => [
      [`a worktree base ${String(base)}`, { kind: 'diff-name-status', range: { kind: 'worktree', base } }], // prettier-ignore
      [`an object ${String(base)}`, { kind: 'object-exists', object: base }],
      [`an objects head ${String(base)}`, { kind: 'diff-numstat', range: { kind: 'objects', base: OID, head: base } }], // prettier-ignore
    ]),
    ['HEAD as an objects base', { kind: 'diff-numstat', range: { kind: 'objects', base: 'HEAD', head: OID } }], // prettier-ignore
    ['a range of another kind', { kind: 'diff-numstat', range: { kind: 'no-index', base: OID } }], // prettier-ignore
    ['a missing range', { kind: 'diff-name-status' }],
    ['a range string', { kind: 'diff-name-status', range: 'HEAD' }],
  ])('rejects %s', (_, read) => {
    expect(thrown(() => gitRepositoryCommandFor('darwin', read))).toMatchObject({ code: 'invalid_request' }); // prettier-ignore
  });

  it('rejects a branch outside the enum at planning too', () => {
    const command: GitReadCommand = { kind: 'git-origin-branch', executable: git, branch: 'main' }; // prettier-ignore
    Reflect.set(command, 'branch', 'x');
    expect(thrown(() => planGitReadCommand('darwin', command, ENV))).toMatchObject({ code: 'invalid_request' }); // prettier-ignore
  });

  // CAN-9912: the folder check starts Git in a trusted local folder and lets
  // Git enter the picked one with -C, so a stalled network folder stalls the
  // supervised child, never the host's synchronous process launch.
  it.each([
    ['darwin', '/opt/git', ENV, '/Users/me/work/widget'],
    ['linux', '/opt/git', ENV, '/home/me/work/widget'],
    ['win32', 'git.exe', WIN_ENV, '\\\\server\\share\\widget'],
    ['win32', 'git.exe', WIN_ENV, 'C:\\work\\widget'],
  ] as const)(
    'enters a %s folder with -C for git-dir and toplevel',
    (os, executable, env, directory) => {
      for (const [kind, flag] of [
        ['git-dir', '--git-dir'],
        ['toplevel', '--show-toplevel'],
      ] as const) {
        const command = gitRepositoryCommandFor(os, { kind, directory })(executable); // prettier-ignore
        expect(planGitReadCommand(os, command, env).args).toEqual(['-C', directory, 'rev-parse', flag]); // prettier-ignore
      }
    },
  );

  // CAN-9912: the host tells Git's "cannot change to" apart from "not a git
  // repository" by its text, so a -C read runs with untranslated messages:
  // LC_ALL=C, and no other spelling of LC_ALL or LANGUAGE.
  it.each([
    ['darwin', '/opt/git', ENV, '/Users/me/work/widget'],
    ['win32', 'git.exe', WIN_ENV, '\\\\server\\share\\widget'],
  ] as const)(
    'runs a %s -C read with untranslated Git messages',
    (os, executable, env, directory) => {
      const localized = { ...env, LANGUAGE: 'de', lc_all: 'de_DE.UTF-8', LANG: 'de_DE.UTF-8' }; // prettier-ignore
      for (const kind of ['git-dir', 'toplevel'] as const) {
        const entered = planGitReadCommand(os, gitRepositoryCommandFor(os, { kind, directory })(executable), localized).env; // prettier-ignore
        expect(Object.keys(entered).filter((key) => ['LC_ALL', 'LANGUAGE'].includes(key.toUpperCase()))).toEqual(['LC_ALL']); // prettier-ignore
        expect(entered).toMatchObject({ LC_ALL: 'C', LANG: 'de_DE.UTF-8', GIT_TERMINAL_PROMPT: '0' }); // prettier-ignore
        // A read in its own cwd keeps the caller's locale.
        const own = planGitReadCommand(os, gitRepositoryCommandFor(os, { kind })(executable), localized).env; // prettier-ignore
        expect(own).toMatchObject({ LANGUAGE: 'de', lc_all: 'de_DE.UTF-8' });
        expect(own).not.toHaveProperty('LC_ALL');
      }
    },
  );

  it.each([
    ['a relative folder', 'darwin', 'work/widget'],
    ['an empty folder', 'linux', ''],
    ['a non-string folder', 'linux', 42],
    ['a NUL in the folder', 'linux', '/work/wid\0get'],
    ['a folder rooted on the current drive', 'win32', '\\work\\widget'],
    ['a verbatim folder', 'win32', '\\\\?\\C:\\work\\widget'],
    ['a device folder', 'win32', '\\\\.\\C:\\work\\widget'],
    ['a drive-relative folder', 'win32', 'C:work\\widget'],
  ] as const)('rejects %s to enter', (_, os, directory) => {
    for (const kind of ['git-dir', 'toplevel'])
      expect(thrown(() => gitRepositoryCommandFor(os, { kind, directory }))).toMatchObject({ code: 'invalid_request' }); // prettier-ignore
  });

  it('rejects a folder to enter that changed after validation, at planning', () => {
    const command = gitRepositoryCommandFor('linux', { kind: 'git-dir', directory: '/work' })(git); // prettier-ignore
    Reflect.set(command, 'directory', 'work');
    expect(thrown(() => planGitReadCommand('linux', command, ENV))).toMatchObject({ code: 'invalid_request' }); // prettier-ignore
  });

  it('rejects a change-set revision outside HEAD and object ids at planning too', () => {
    const commands: GitReadCommand[] = [
      { kind: 'git-object-exists', executable: git, object: 'HEAD' },
      { kind: 'git-diff-name-status', executable: git, range: { kind: 'worktree', base: 'HEAD' } }, // prettier-ignore
      { kind: 'git-diff-numstat', executable: git, range: { kind: 'objects', base: OID, head: 'HEAD' } }, // prettier-ignore
    ];
    Reflect.set(commands[0] ?? {}, 'object', '--output=/tmp/x');
    Reflect.set(Reflect.get(commands[1] ?? {}, 'range'), 'base', 'main');
    Reflect.set(Reflect.get(commands[2] ?? {}, 'range'), 'base', 'HEAD');
    for (const command of commands)
      expect(thrown(() => planGitReadCommand('linux', command, ENV))).toMatchObject({ code: 'invalid_request' }); // prettier-ignore
  });

  it('adds only the non-interactive switches, overriding supplied values', () => {
    expect(
      nonInteractiveEnvironment({ PATH: '/bin', GIT_TERMINAL_PROMPT: '1' }),
    ).toEqual({ PATH: '/bin', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }); // prettier-ignore
  });
});

describe('command inputs', () => {
  it('builds the macOS bare-init smoke against a scratch directory', () => {
    const command = {
      kind: 'git-bare-init-smoke',
      executable: git,
      temporaryRoot: '/tmp',
    } as const;
    const plan = planGitReadCommand('darwin', command, ENV, '/tmp/git-v-1');
    expect(plan).toMatchObject({
      file: git,
      args: ['-c', 'init.templateDir=', 'init', '--bare', '/tmp/git-v-1'],
      maxBuffer: 8192,
      timeoutMs: 5000,
      killMode: 'graceful',
    });
    expect(plan.env).toEqual(bareInitEnvironment(ENV));
    expect(() => planGitReadCommand('darwin', command, ENV)).toThrow(
      'Git read request is invalid.',
    );
  });

  it('falls back to /bin/zsh for an unset or empty macOS SHELL', () => {
    const command = { kind: 'macos-login-shell-path' } as const;
    const envs: Record<string, string>[] = [{}, { SHELL: '' }];
    for (const env of envs)
      expect(planGitReadCommand('darwin', command, env).file).toBe('/bin/zsh');
  });

  it.each<[string, GitReadCommand]>([
    ['empty executable', { kind: 'git-version', executable: '' }],
    ['NUL executable', { kind: 'git-version', executable: 'g\0it' }],
    ['relative shell', { kind: 'linux-login-shell-path', shell: 'bash' }],
    ['newline shell', { kind: 'linux-login-shell-path', shell: '/bin/b\nsh' }],
    ['negative uid', { kind: 'getent-passwd', uid: -1 }],
    ['fractional uid', { kind: 'getent-passwd', uid: 1.5 }],
  ])('rejects %s', (_, command) => {
    expect(thrown(() => planGitReadCommand('linux', command, ENV))).toMatchObject({ code: 'invalid_request' }); // prettier-ignore
  });
});

// Spawn resolves a relative command against the cwd, and without PATH through
// the host's PATH (Windows) or a fixed default (POSIX). D2: only a bare name,
// searched on the supplied PATH by the runner.
describe('relative command resolution', () => {
  const where = { kind: 'where-git' } as const;
  const relativeGit = (executable: string): GitReadCommand => ({
    kind: 'git-check-ignore',
    executable,
    input,
  });
  const WIN = { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32' };

  it.each<
    [
      string,
      'darwin' | 'linux' | 'win32',
      GitReadCommand,
      Record<string, string>,
    ]
  >([
    ['bare where.exe without PATH', 'win32', where, { SystemRoot: 'C:\\Windows' }], // prettier-ignore
    ['bare where.exe with an empty PATH', 'win32', where, { SystemRoot: 'C:\\Windows', Path: '' }], // prettier-ignore
    // Node keeps the first key in sort order: `PATH` precedes `Path`.
    ['bare where.exe whose kept PATH is empty', 'win32', where, { SystemRoot: 'C:\\Windows', Path: 'C:\\Git\\cmd', PATH: '' }], // prettier-ignore
    ['bare where.exe whose PATH has only relative entries', 'win32', where, { SystemRoot: 'C:\\Windows', PATH: 'bin;.;C:relative' }], // prettier-ignore
    ['a relative Windows git without PATH', 'win32', relativeGit('git.exe'), { SystemRoot: 'C:\\Windows', HOME: 'C:\\h' }], // prettier-ignore
    ['a drive-relative Windows git', 'win32', relativeGit('C:git.exe'), WIN],
    ['a rooted Windows git without a drive', 'win32', relativeGit('\\Git\\git.exe'), WIN], // prettier-ignore
    ['a dot-relative Windows git', 'win32', relativeGit('.\\git.exe'), WIN],
    ['a Windows git in a subdirectory', 'win32', relativeGit('sub\\git.exe'), WIN], // prettier-ignore
    ['a forward-slash Windows git in a subdirectory', 'win32', relativeGit('sub/git.exe'), WIN], // prettier-ignore
    ['a relative macOS git without PATH', 'darwin', relativeGit('git'), { HOME: '/h' }], // prettier-ignore
    ['a relative Linux git with an empty PATH', 'linux', { kind: 'git-version', executable: 'git' }, { PATH: '' }], // prettier-ignore
    // Empty and relative entries name the cwd.
    ['a relative Linux git whose PATH has only empty and relative entries', 'linux', relativeGit('git'), { PATH: ':bin:.' }], // prettier-ignore
    // POSIX keys are case-sensitive.
    ['a relative Linux git with only a lowercase path', 'linux', relativeGit('git'), { path: '/usr/bin' }], // prettier-ignore
    ['a dot-relative Linux git', 'linux', relativeGit('./git'), { PATH: '/usr/bin' }], // prettier-ignore
    ['a Linux git in a subdirectory', 'linux', relativeGit('bin/git'), { PATH: '/usr/bin' }], // prettier-ignore
    ['a parent-directory Linux git', 'linux', relativeGit('..'), { PATH: '/usr/bin' }], // prettier-ignore
    ['a relative macOS SHELL without PATH', 'darwin', { kind: 'macos-login-shell-path' }, { SHELL: 'zsh' }], // prettier-ignore
    ['a macOS SHELL in a subdirectory', 'darwin', { kind: 'macos-login-shell-path' }, { SHELL: 'bin/zsh', PATH: '/bin' }], // prettier-ignore
    ['a relative bare-init git without PATH', 'darwin', { kind: 'git-bare-init-smoke', executable: 'git', temporaryRoot: '/t' }, {}], // prettier-ignore
  ])('rejects %s', (_, os, command, env) => {
    expect(
      thrown(() => planGitReadCommand(os, command, env, '/t/x')),
    ).toMatchObject({ code: 'invalid_request' });
  });

  it.each<
    [
      string,
      'darwin' | 'linux' | 'win32',
      GitReadCommand,
      Record<string, string>,
    ]
  >([
    ['bare where.exe with a mixed-case Path', 'win32', where, { SystemRoot: 'C:\\Windows', Path: 'C:\\Git\\cmd' }], // prettier-ignore
    ['bare where.exe whose kept PATH is set', 'win32', where, { SystemRoot: 'C:\\Windows', PATH: 'C:\\Git\\cmd', Path: '' }], // prettier-ignore
    ['bare where.exe on a quoted PATH entry', 'win32', where, { SystemRoot: 'C:\\Windows', PATH: '"C:\\Program Files\\Git\\cmd"' }], // prettier-ignore
    ['bare where.exe on a quoted PATH entry containing ;', 'win32', where, { SystemRoot: 'C:\\Windows', PATH: '"C:\\Git;cmd"' }], // prettier-ignore
    ['a bare Windows git', 'win32', relativeGit('git'), WIN],
    ['an absolute Windows git', 'win32', { kind: 'git-version', executable: 'C:\\Git\\cmd\\git.exe' }, WIN], // prettier-ignore
    ['a UNC Windows git', 'win32', relativeGit('\\\\server\\share\\git.exe'), WIN], // prettier-ignore
    ['an absolute Linux git without PATH', 'linux', { kind: 'git-version', executable: '/usr/bin/git' }, {}], // prettier-ignore
    ['the fixed macOS probes without PATH', 'darwin', { kind: 'xcode-select-print-path' }, {}], // prettier-ignore
    ['getent without PATH', 'linux', { kind: 'getent-passwd', uid: 1 }, {}],
    ['a relative Linux git with PATH', 'linux', relativeGit('git'), { PATH: '/usr/bin' }], // prettier-ignore
    ['a relative Linux git whose PATH has one absolute entry', 'linux', relativeGit('git'), { PATH: ':bin:/usr/bin' }], // prettier-ignore
    ['a bare macOS SHELL with PATH', 'darwin', { kind: 'macos-login-shell-path' }, { SHELL: 'zsh', PATH: '/bin' }], // prettier-ignore
  ])('plans %s', (_, os, command, env) => {
    expect(() => planGitReadCommand(os, command, env, '/t/x')).not.toThrow();
  });
});

// D1: libuv copies each required key a Windows block lacks from the host.
describe('Windows child environment', () => {
  const absoluteGit = {
    kind: 'git-version',
    executable: 'C:\\Git\\cmd\\git.exe',
  } as const;

  it('adds each absent libuv-required key empty and keeps the supplied values', () => {
    expect(windowsChildEnvironment(WIN_ENV)).toEqual(WIN_CHILD_ENV);
    expect(Object.isFrozen(windowsChildEnvironment(WIN_ENV))).toBe(true);
  });

  it('matches keys case-insensitively and keeps the variant Node keeps', () => {
    const child = windowsChildEnvironment({
      systemroot: 'C:\\Win',
      windir: 'C:\\Win',
      Path: 'C:\\Git',
      PATH: 'C:\\Kept',
      temp: 'C:\\b',
      TEMP: 'C:\\a',
    });
    expect(child).toEqual({
      systemroot: 'C:\\Win',
      windir: 'C:\\Win',
      PATH: 'C:\\Kept',
      TEMP: 'C:\\a',
      HOMEDRIVE: '',
      HOMEPATH: '',
      LOGONSERVER: '',
      SYSTEMDRIVE: '',
      USERDOMAIN: '',
      USERNAME: '',
      USERPROFILE: '',
    });
  });

  it.each<[string, Record<string, string>]>([
    ['no PATH', { SystemRoot: 'C:\\Windows' }],
    ['an empty PATH', { SystemRoot: 'C:\\Windows', PATH: '' }],
    ['a PATH of only relative entries', { SystemRoot: 'C:\\Windows', PATH: 'bin;;C:rel' }], // prettier-ignore
    ['an empty kept PATH variant', { SystemRoot: 'C:\\Windows', PATH: '', Path: 'C:\\Git' }], // prettier-ignore
    // libuv reads one relative entry, `bin;C:\Git`, from the quotes.
    ['a PATH whose only absolute text is inside a quoted relative entry', { SystemRoot: 'C:\\Windows', PATH: '"bin;C:\\Git"' }], // prettier-ignore
    ['no SystemRoot', { PATH: 'C:\\Windows\\System32' }],
    ['an empty SystemRoot', { SystemRoot: '', PATH: 'C:\\Windows\\System32' }],
    ['a relative SystemRoot', { SystemRoot: 'Windows', PATH: 'C:\\Windows\\System32' }], // prettier-ignore
    ['a forward-slash SystemRoot', { SystemRoot: 'C:/Windows', PATH: 'C:\\Windows\\System32' }], // prettier-ignore
    ['a UNC SystemRoot', { SystemRoot: '\\\\server\\Windows', PATH: 'C:\\Windows\\System32' }], // prettier-ignore
    ['a SystemRoot with a control character', { SystemRoot: 'C:\\Win\ndows', PATH: 'C:\\Windows\\System32' }], // prettier-ignore
    // `SYSTEMROOT` precedes `SystemRoot`: the child would see an empty value.
    ['an empty kept SystemRoot variant', { SYSTEMROOT: '', SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32' }], // prettier-ignore
  ])('rejects %s, even for an absolute command', (_, env) => {
    expect(thrown(() => windowsChildEnvironment(env))).toMatchObject({
      code: 'invalid_request',
    });
    expect(
      thrown(() => planGitReadCommand('win32', absoluteGit, env)),
    ).toMatchObject({ code: 'invalid_request' });
  });

  it('leaves POSIX environments as supplied', () => {
    const env = { PATH: '/usr/bin' };
    const command = { kind: 'git-version', executable: '/usr/bin/git' } as const; // prettier-ignore
    expect(planGitReadCommand('darwin', command, env).env).toBe(env);
  });
});

describe('environments', () => {
  it('bare-init drops GIT_* and pins isolated config', () => {
    expect(
      bareInitEnvironment({ GIT_DIR: '/x', git_dir: '/y', HOME: '/h' }),
    ).toEqual({
      git_dir: '/y',
      HOME: '/h',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    });
  });

  // Golden (C3): the daemon cannot import desktop-shared, so pin parity here.
  it('matches desktop getLinuxProbeEnv and sanitizeEnvVars', () => {
    const saved = process.env;
    process.env = { ...ENV };
    try {
      expect(linuxProbeEnvironment(ENV)).toEqual(getLinuxProbeEnv());
    } finally {
      process.env = saved;
    }
    expect(linuxProbeEnvironment(ENV)).toEqual(PROBE_ENV);
    const blocked = Object.fromEntries(
      ['NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'PYTHONSTARTUP', 'PYTHONPATH', 'KEEP'] // prettier-ignore
        .flatMap((key) => [key, key.toLowerCase()])
        .map((key) => [key, 'x']),
    );
    const desktop = sanitizeEnvVars(blocked);
    expect(desktop).toEqual({ KEEP: 'x', keep: 'x' });
    expect(linuxProbeEnvironment(blocked)).toEqual(desktop);
  });

  /** String literals of the first `[...]` after `anchor` in a desktop package source. */
  function desktopKeys(
    file: string,
    anchor: string,
    pkg = 'desktop-shared',
  ): string[] {
    const source = readFileSync(
      join(__dirname, '../../..', pkg, 'src', file),
      'utf8',
    );
    const open = source.indexOf('[', source.indexOf(anchor));
    const list = source.slice(open, source.indexOf(']', open));
    return Array.from(list.matchAll(/'([^']+)'/g), ([, key = '']) => key);
  }

  // A key desktop adds to either list must fail here until it is mirrored.
  it('drops every key desktop drops, read from desktop source', () => {
    const blocked = desktopKeys(
      'lib/mcp-security.ts',
      'BLOCKED_ENV_KEYS =',
      'execution-engine',
    );
    const startup = desktopKeys(
      'pipelines/config-paths.ts',
      "startsWith('BASH_FUNC_')",
      'execution-engine',
    );
    expect(blocked).toContain('NODE_OPTIONS');
    expect(startup).toContain('GLIBC_TUNABLES');
    const env = Object.fromEntries(
      [...blocked, ...startup, 'KEEP']
        .flatMap((key) => [key, key.toLowerCase()])
        .map((key) => [key, 'x']),
    );
    const saved = process.env;
    process.env = { ...env };
    try {
      const desktop = getLinuxProbeEnv();
      expect(desktop).toEqual({ KEEP: 'x', keep: 'x' });
      expect(linuxProbeEnvironment(env)).toEqual(desktop);
    } finally {
      process.env = saved;
    }
  });
});

describe('CAN-6803 bounded fact commands', () => {
  it.each(['-x', 'HEAD~1', 'HEAD:path', 'a..b', '@{u}', 'a'.repeat(257)])(
    'refuses %s before executable selection',
    (ref) => {
      for (const kind of ['ref-object', 'merge-base']) {
        expect(
          thrown(() => gitRepositoryCommandFor('linux', { kind, ref })),
        ).toMatchObject({ code: 'invalid_request' });
      }
    },
  );

  it('maps fact reads through the repository boundary on POSIX and Windows', () => {
    for (const read of [
      { kind: 'symbolic-head' },
      { kind: 'ref-object', ref: 'refs/heads/main' },
      { kind: 'merge-base', ref: 'origin/main' },
      { kind: 'head-commit' },
    ]) {
      expect(gitRepositoryCommandFor('linux', read)(git).kind).toBe(
        `git-${read.kind}`,
      );
      expect(gitRepositoryCommandFor('win32', read)('git.exe').kind).toBe(
        `git-${read.kind}`,
      );
    }
  });

  // CAN-6803: publication derives its origin ref from HEAD, so only that
  // read drops the caller cap; caller refs keep it.
  it('keeps the 256-character cap on caller refs and drops only the length rule for the shape check', () => {
    expect(isWorkerGitFactRef('a'.repeat(256))).toBe(true);
    expect(isWorkerGitFactRef('a'.repeat(257))).toBe(false);
    expect(isWorkerGitFactRefShape('a'.repeat(257))).toBe(true);
  });

  it('reads the origin ref of a branch HEAD names past the caller cap on POSIX and Windows', () => {
    const branchRef = `refs/heads/${'b'.repeat(250)}`;
    const expected = {
      kind: 'git-origin-ref-object',
      ref: `refs/remotes/origin/${'b'.repeat(250)}`,
    };
    const command = gitRepositoryCommandFor('linux', {
      kind: 'origin-ref-object',
      branchRef,
    })(git);
    expect(command).toMatchObject(expected);
    expect(isWorkerGitFactRef(`refs/remotes/origin/${'b'.repeat(250)}`)).toBe(
      false,
    );
    const winCommand = gitRepositoryCommandFor('win32', {
      kind: 'origin-ref-object',
      branchRef,
    })('git.exe');
    expect(winCommand).toMatchObject(expected);
    expect(planGitReadCommand('win32', winCommand, WIN_ENV).args).toEqual([
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `refs/remotes/origin/${'b'.repeat(250)}^{object}`,
    ]);
  });

  it.each([
    'main',
    'refs/tags/topic',
    'refs/remotes/origin/topic',
    'refs/heads/',
    'refs/heads/-x/../y',
    'refs/heads/a..b',
    'refs/heads/a@{u}',
    'refs/heads/a~1',
    'refs/heads/a:b',
    'refs/heads/a\u0001b',
    'refs/heads/a//b',
    'refs/heads/a.lock',
    'refs/heads/a/',
    `refs/heads/${'c/'.repeat(2040)}c`,
  ])(
    'refuses %s as the branch HEAD names before executable selection',
    (branchRef) => {
      expect(
        thrown(() =>
          gitRepositoryCommandFor('linux', {
            kind: 'origin-ref-object',
            branchRef,
          }),
        ),
      ).toMatchObject({ code: 'invalid_request' });
    },
  );

  it('never takes a caller ref as an origin ref', () => {
    expect(
      thrown(() =>
        gitRepositoryCommandFor('linux', {
          kind: 'origin-ref-object',
          ref: 'refs/remotes/origin/topic',
        }),
      ),
    ).toMatchObject({ code: 'invalid_request' });
  });
});

describe('review fingerprint reads (CAN-8939)', () => {
  const REVIEW_PREFIX = ['--no-optional-locks', '-c', 'core.fsmonitor='];
  const ASKPASS_ENV = Object.freeze({
    ...ENV,
    GIT_ASKPASS: '/x/askpass',
    SSH_ASKPASS: '/x/ssh-askpass',
    SSH_ASKPASS_REQUIRE: 'force',
    git_askpass: '/x/lower',
    GIT_ALLOW_PROTOCOL: 'ext',
  });
  const review = (read: GitReviewFingerprintRead): GitReadPlan =>
    planGitReadCommand('linux', { kind: 'git-review-read', executable: git, read }, ASKPASS_ENV); // prettier-ignore

  it('fetches a patch over the allowed transports only, without askpass', () => {
    const plan = review({ kind: 'review-patch', base: OID });
    expect(plan.args).toEqual([
      ...REVIEW_PREFIX,
      '-c', 'protocol.allow=never',
      '-c', 'protocol.file.allow=always',
      '-c', 'protocol.git.allow=always',
      '-c', 'protocol.http.allow=always',
      '-c', 'protocol.https.allow=always',
      '-c', 'protocol.ssh.allow=always',
      '-c', 'core.askPass=',
      'diff', '--no-ext-diff', '--no-textconv', '--end-of-options', OID,
    ]); // prettier-ignore
    // An inherited GIT_ALLOW_PROTOCOL is replaced, so no config admits ext.
    expect(plan.env).toEqual({ ...ENV, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', SSH_ASKPASS_REQUIRE: 'never', GIT_ALLOW_PROTOCOL: 'file:git:http:https:ssh' }); // prettier-ignore
    expect(askpassEntries(plan.env)).toEqual(SSH_ASKPASS_OFF);
    expect(Object.isFrozen(plan.env)).toBe(true);
    expect(plan).toMatchObject({ maxBuffer: 8 * MiB, killMode: 'force' });
  });

  it('leaves every other review read as it was', () => {
    const lazyFetchOff = { ...ASKPASS_ENV, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_NO_LAZY_FETCH: '1' }; // prettier-ignore
    const rows: [GitReviewFingerprintRead, string[]][] = [
      [{ kind: 'review-head' }, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']], // prettier-ignore
      [{ kind: 'review-ref-exists', ref: 'refs/heads/main' }, ['show-ref', '--verify', '--quiet', '--end-of-options', 'refs/heads/main']], // prettier-ignore
      [{ kind: 'review-merge-base', ref: 'refs/heads/main' }, ['-c', 'core.warnAmbiguousRefs=false', 'merge-base', '--end-of-options', 'refs/heads/main', 'HEAD']], // prettier-ignore
      [{ kind: 'review-untracked' }, ['ls-files', '--others', '--exclude-standard', '-z']], // prettier-ignore
    ];
    for (const [read, args] of rows)
      expect(review(read)).toMatchObject({
        args: [...REVIEW_PREFIX, ...args],
        env: lazyFetchOff,
        killMode: 'graceful',
      });
  });

  describe('on Windows (CAN-10349)', () => {
    const WIN_ASKPASS_ENV = Object.freeze({
      ...WIN_ENV,
      GIT_ASKPASS: 'C:\\x\\askpass.exe',
      Ssh_Askpass: 'C:\\x\\ssh-askpass.exe',
      gcm_interactive: 'always',
      Git_Terminal_Prompt: '1',
      git_allow_protocol: 'ext',
      git_no_lazy_fetch: '0',
    });
    const READS: readonly GitReviewFingerprintRead[] = [
      { kind: 'review-head' },
      { kind: 'review-ref-exists', ref: 'refs/remotes/origin/main' },
      { kind: 'review-merge-base', ref: 'refs/heads/main' },
      { kind: 'review-patch', base: 'HEAD' },
      { kind: 'review-untracked' },
    ];
    const windowsPlan = (read: GitReviewFingerprintRead): GitReadPlan =>
      planGitReadCommand('win32', gitRepositoryCommandFor('win32', read)('git.exe'), WIN_ASKPASS_ENV); // prettier-ignore
    // One spelling per key, as the Windows child receives it.
    const spellings = (env: object, key: string): string[] =>
      Object.keys(env).filter((name) => name.toUpperCase() === key);

    it('runs the POSIX argv and limits, with the CAN-5943 uncontained fallback', () => {
      for (const read of READS) {
        const command = gitRepositoryCommandFor('win32', read)('git.exe');
        expect(requiresWindowsContainment(command)).toBe(false);
        expect(windowsPlan(read)).toMatchObject({
          file: 'git.exe',
          args: review(read).args,
          maxBuffer: review(read).maxBuffer,
          killMode: review(read).killMode,
          timeoutMs: undefined,
        });
      }
    });

    it('never lets Git prompt, whatever spelling the environment used', () => {
      for (const read of READS) {
        const { env } = windowsPlan(read);
        expect(spellings(env, 'GCM_INTERACTIVE')).toEqual(['GCM_INTERACTIVE']);
        expect(spellings(env, 'GIT_TERMINAL_PROMPT')).toEqual(['GIT_TERMINAL_PROMPT']); // prettier-ignore
        expect(env).toMatchObject({ GCM_INTERACTIVE: 'never', GIT_TERMINAL_PROMPT: '0', PATH: WIN_ENV.PATH, SystemRoot: WIN_ENV.SystemRoot }); // prettier-ignore
      }
    });

    it('fetches a patch over the allowed transports only, without askpass', () => {
      const { env } = windowsPlan({ kind: 'review-patch', base: 'HEAD' });
      expect(askpassEntries(env)).toEqual(SSH_ASKPASS_OFF);
      expect(spellings(env, 'GIT_ALLOW_PROTOCOL')).toEqual(['GIT_ALLOW_PROTOCOL']); // prettier-ignore
      expect(env.GIT_ALLOW_PROTOCOL).toBe('file:git:http:https:ssh');
      // As main's patch read: lazy fetch is not turned off.
      expect(env.GIT_NO_LAZY_FETCH).toBeUndefined();
    });

    it('keeps lazy fetch off for every other review read', () => {
      for (const read of READS.filter(({ kind }) => kind !== 'review-patch')) {
        const { env } = windowsPlan(read);
        expect(spellings(env, 'GIT_NO_LAZY_FETCH')).toEqual(['GIT_NO_LAZY_FETCH']); // prettier-ignore
        expect(env.GIT_NO_LAZY_FETCH).toBe('1');
      }
    });
  });
});

// CAN-9912 Lane 6, Windows hazard 4 (Ruling 18:45 UK Dec 12):
// Red-first platform command sanitization for silent credential lookup on win32.
describe('CAN-9912 silent Windows remote-head environment sanitization', () => {
  it('normalizes mixed-case prompt overrides in nonInteractiveEnvironment without leaving duplicate keys', () => {
    expect(
      nonInteractiveEnvironment({
        PATH: '/bin',
        gcm_interactive: 'always',
        Gcm_Interactive: 'auto',
        git_terminal_prompt: '1',
        Git_Terminal_Prompt: '1',
      }),
    ).toEqual({
      PATH: '/bin',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
    });
  });

  // CAN-10349: silent on every host, so the review fingerprint's lookup never
  // runs askpass; the branch list asks for it on Windows only.
  it.each(['win32', 'darwin', 'linux'] as const)(
    'disables configured askpass and askpass variables for silent branch lookups on %s',
    (os) => {
      const env =
        os === 'win32'
          ? { ...WIN_ENV, GIT_ASKPASS: 'C:\\a.exe', SSH_ASKPASS: 'C:\\s.exe' }
          : { PATH: '/usr/bin', GIT_ASKPASS: '/a', SSH_ASKPASS: '/s' };
      const plan = planGitReadCommand(
        os,
        gitRepositoryCommandFor(os, { kind: 'remote-head', silent: true })(
          os === 'win32' ? 'git.exe' : 'git',
        ),
        env,
      );
      expect(plan.args).toEqual([
        '-c',
        'core.askPass=',
        'ls-remote',
        '--symref',
        'origin',
        'HEAD',
      ]);
      expect(plan.killMode).toBe('force');
      expect(plan.env.GIT_TERMINAL_PROMPT).toBe('0');
      expect(askpassEntries(plan.env)).toEqual(SSH_ASKPASS_OFF);
      // Without the flag, the lookup keeps its askpass variables.
      const plain = planGitReadCommand(
        os,
        gitRepositoryCommandFor(os, { kind: 'remote-head' })(
          os === 'win32' ? 'git.exe' : 'git',
        ),
        env,
      );
      expect(plain.args).toEqual(['ls-remote', '--symref', 'origin', 'HEAD']);
      expect(plain.env.GIT_ASKPASS).toBe(env.GIT_ASKPASS);
    },
  );

  it('CAN-9912 disables configured askpass for silent Windows branch lookups', () => {
    const command = gitRepositoryCommandFor('win32', {
      kind: 'remote-head',
      silent: true,
    })('git.exe');
    const { args } = planGitReadCommand('win32', command, WIN_ENV);
    const prefix = args.slice(0, args.indexOf('ls-remote'));
    // Ask Git itself which helper would be selected on a credential miss.
    expect(
      execFileSync(
        'git',
        [
          '-c',
          'core.askPass=prompt-sentinel',
          ...prefix,
          'config',
          '--get',
          'core.askPass',
        ],
        { encoding: 'utf8' },
      ).trim(),
    ).toBe('');
    expect(args.slice(prefix.length)).toEqual([
      'ls-remote',
      '--symref',
      'origin',
      'HEAD',
    ]);
    expect(prefix).toEqual(['-c', 'core.askPass=']);
  });

  it('strips askpass overrides and normalizes mixed-case prompt switches on Windows git-remote-head', () => {
    const plan = planGitReadCommand(
      'win32',
      gitRepositoryCommandFor('win32', { kind: 'remote-head', silent: true })(
        'git.exe',
      ),
      {
        ...WIN_ENV,
        gcm_interactive: 'always',
        Git_Terminal_Prompt: '1',
        GIT_ASKPASS: 'C:\\askpass.exe',
        ssh_askpass: 'C:\\ssh-askpass.exe',
        SSH_ASKPASS_REQUIRE: 'force',
      },
    );
    expect(plan.env.GCM_INTERACTIVE).toBe('never');
    expect(plan.env.GIT_TERMINAL_PROMPT).toBe('0');
    const keys = Object.keys(plan.env);
    expect(keys.filter((k) => k.toUpperCase() === 'GCM_INTERACTIVE')).toEqual([
      'GCM_INTERACTIVE',
    ]);
    expect(
      keys.filter((k) => k.toUpperCase() === 'GIT_TERMINAL_PROMPT'),
    ).toEqual(['GIT_TERMINAL_PROMPT']);
    expect(askpassEntries(plan.env)).toEqual(SSH_ASKPASS_OFF);
    expect(plan.env.PATH).toBe(WIN_ENV.PATH);
    expect(plan.env.SystemRoot).toBe(WIN_ENV.SystemRoot);
  });
});

describe('CAN-9912 isolated activity ref reads', () => {
  const POSIX_ENV = {
    PATH: '/usr/bin',
    GIT_ASKPASS: '/bin/askpass',
    SSH_ASKPASS: '/bin/ssh-askpass',
  };
  const reads = [
    {
      read: { kind: 'ref-object', ref: 'refs/heads/main' },
      tail: [
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        'refs/heads/main^{object}',
      ],
    },
    {
      read: { kind: 'merge-base', ref: 'refs/remotes/origin/main' },
      tail: ['merge-base', '--', 'refs/remotes/origin/main', 'HEAD'],
    },
    {
      read: { kind: 'origin-head' },
      tail: ['symbolic-ref', 'refs/remotes/origin/HEAD'],
    },
    {
      read: { kind: 'origin-branch', branch: 'main' },
      tail: ['rev-parse', '--verify', 'refs/remotes/origin/main'],
    },
  ] as const;

  it.each(['linux', 'darwin', 'win32'] as const)(
    'runs isolated ref reads with fsmonitor off, lazy fetch off and no askpass on %s',
    (os) => {
      const env =
        os === 'win32'
          ? { ...WIN_ENV, GIT_ASKPASS: 'C:\\a.exe', SSH_ASKPASS: 'C:\\s.exe' }
          : POSIX_ENV;
      for (const { read, tail } of reads) {
        const command = gitRepositoryCommandFor(os, {
          ...read,
          isolated: true,
        })(os === 'win32' ? 'git.exe' : 'git');
        expect(requiresWindowsContainment(command)).toBe(true);
        const plan = planGitReadCommand(os, command, env);
        expect(plan.args).toEqual([...ACTIVITY_OBJECT_PREFIX, ...tail]);
        expect(plan.env.GIT_NO_LAZY_FETCH).toBe('1');
        expect(plan.env.GIT_TERMINAL_PROMPT).toBe('0');
        expect(Object.keys(plan.env).filter((k) => /askpass/i.test(k))).toEqual(
          [],
        );
        // Without the flag, every other caller's read is unchanged.
        const plain = gitRepositoryCommandFor(
          os,
          read,
        )(os === 'win32' ? 'git.exe' : 'git');
        expect(requiresWindowsContainment(plain)).toBe(false);
        expect(planGitReadCommand(os, plain, env).args).toEqual(tail);
      }
    },
  );

  it.each(['linux', 'darwin', 'win32'] as const)(
    'runs an isolated remote-head silent, with no askpass helper, on %s',
    (os) => {
      const command = gitRepositoryCommandFor(os, {
        kind: 'remote-head',
        isolated: true,
      })(os === 'win32' ? 'git.exe' : 'git');
      expect(requiresWindowsContainment(command)).toBe(true);
      const plan = planGitReadCommand(
        os,
        command,
        os === 'win32' ? { ...WIN_ENV, GIT_ASKPASS: 'C:\\a.exe' } : POSIX_ENV,
      );
      expect(plan.args).toEqual([
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=',
        '-c',
        'core.askPass=',
        'ls-remote',
        '--symref',
        'origin',
        'HEAD',
      ]);
      expect(plan.killMode).toBe('force');
      expect(askpassEntries(plan.env)).toEqual(SSH_ASKPASS_OFF);
      // A plain POSIX remote-head keeps develop's argv and askpass.
      if (os !== 'win32') {
        const plain = planGitReadCommand(
          os,
          gitRepositoryCommandFor(os, { kind: 'remote-head' })('git'),
          POSIX_ENV,
        );
        expect(plain.args).toEqual(['ls-remote', '--symref', 'origin', 'HEAD']);
        expect(plain.env.GIT_ASKPASS).toBe('/bin/askpass');
      }
    },
  );

  it('requires Windows containment for blob reads only among unflagged reads', () => {
    expect(
      requiresWindowsContainment(
        gitRepositoryCommandFor('win32', {
          kind: 'blob-size',
          revision: 'HEAD',
          filePath: 'a.txt',
        })('git.exe'),
      ),
    ).toBe(true);
    expect(
      requiresWindowsContainment(
        gitRepositoryCommandFor('win32', { kind: 'branch-refs' })('git.exe'),
      ),
    ).toBe(false);
  });
});

describe('CAN-9912 R4 activity binary probe and blob paths', () => {
  const POSIX_ENV = { PATH: '/usr/bin', GIT_ASKPASS: '/bin/askpass' };
  const probe = (filePath: string): Record<string, unknown> => ({
    kind: 'path-numstat',
    range: { kind: 'objects', base: OID, head: 'HEAD' },
    filePath,
  });

  it.each(['linux', 'darwin', 'win32'] as const)(
    'scopes the binary probe to one literal path, isolated and contained-only on %s',
    (os) => {
      const command = gitRepositoryCommandFor(
        os,
        probe('assets/a.dat'),
      )(os === 'win32' ? 'git.exe' : 'git');
      expect(command).toMatchObject({
        kind: 'git-diff-numstat',
        filePath: 'assets/a.dat',
        isolated: true,
      });
      expect(requiresWindowsContainment(command)).toBe(true);
      const plan = planGitReadCommand(
        os,
        command,
        os === 'win32' ? { ...WIN_ENV, GIT_ASKPASS: 'x' } : POSIX_ENV,
      );
      expect(plan.args).toEqual([
        ...ACTIVITY_OBJECT_PREFIX,
        '--literal-pathspecs',
        'diff',
        `${OID}..HEAD`,
        '--numstat',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--',
        'assets/a.dat',
      ]);
      expect(plan.env['GIT_NO_LAZY_FETCH']).toBe('1');
      expect(plan.env['GIT_ASKPASS']).toBeUndefined();
      expect(plan.killMode).toBe('force');
    },
  );

  it('keeps the engine numstat unscoped and uncontained', () => {
    const command = gitRepositoryCommandFor('win32', {
      kind: 'diff-numstat',
      range: { kind: 'worktree', base: 'HEAD' },
      filePath: 'ignored.dat',
    })('git.exe');
    expect(command).not.toHaveProperty('filePath');
    expect(requiresWindowsContainment(command)).toBe(false);
  });

  it.each([
    ['linux', 'dir\\name.txt', 'dir\\name.txt'],
    ['darwin', 'dir\\name.txt', 'dir\\name.txt'],
    ['win32', 'dir\\name.txt', 'dir/name.txt'],
  ] as const)(
    'names a backslash path on %s as that host does (POSIX: one file name)',
    (os, filePath, expected) => {
      const blob = planGitReadCommand(
        os,
        gitRepositoryCommandFor(os, {
          kind: 'blob-size',
          revision: 'HEAD',
          filePath,
        })('git'),
        os === 'win32' ? WIN_ENV : POSIX_ENV,
      );
      expect(blob.args.at(-1)).toBe(`HEAD:${expected}`);
      const numstat = planGitReadCommand(
        os,
        gitRepositoryCommandFor(os, probe(filePath))('git'),
        os === 'win32' ? WIN_ENV : POSIX_ENV,
      );
      expect(numstat.args.at(-1)).toBe(expected);
    },
  );

  it.each([
    '../outside.txt',
    '/etc/passwd',
    'C:\\Windows\\win.ini',
    'C:notes.txt',
    '\\\\server\\share\\notes.txt',
    'a\\..\\b',
    '',
  ])('refuses %o before any probe runs', (filePath) => {
    for (const os of ['linux', 'win32'] as const)
      expect(
        thrown(() => gitRepositoryCommandFor(os, probe(filePath))),
      ).toMatchObject({ code: 'invalid_request' });
  });

  const posixHost = process.platform === 'win32' ? it.skip : it;
  posixHost(
    'matches Electron isFileBinary for both names of a renamed -diff file in a real repository',
    () => {
      const repo = execFileSync('mktemp', ['-d'], { encoding: 'utf8' }).trim();
      const git = (...args: string[]): string =>
        execFileSync('git', args, {
          cwd: repo,
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH ?? '/usr/bin',
            HOME: repo,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_AUTHOR_NAME: 't',
            GIT_AUTHOR_EMAIL: 't@example.invalid',
            GIT_COMMITTER_NAME: 't',
            GIT_COMMITTER_EMAIL: 't@example.invalid',
          },
        });
      try {
        git('init', '-q');
        execFileSync('sh', [
          '-c',
          `printf '*.dat -diff\\n' > ${repo}/.gitattributes; printf 'plain text\\n' > ${repo}/old.dat; printf 'x\\n' > ${repo}/other.txt`,
        ]);
        git('add', '.');
        git('commit', '-qm', 'base');
        const base = git('rev-parse', 'HEAD').trim();
        git('mv', 'old.dat', 'new.dat');
        git('commit', '-qm', 'rename');
        for (const name of ['old.dat', 'new.dat']) {
          const plan = planGitReadCommand(
            'linux',
            gitRepositoryCommandFor('linux', {
              kind: 'path-numstat',
              range: { kind: 'objects', base, head: 'HEAD' },
              filePath: name,
            })('git'),
            POSIX_ENV,
          );
          const daemon = git(...plan.args);
          const electron = git(
            'diff',
            '--numstat',
            '--end-of-options',
            base,
            'HEAD',
            '--',
            name,
          );
          expect(daemon.startsWith('-\t-\t')).toBe(true);
          expect(electron.startsWith('-\t-\t')).toBe(true);
        }
        // A plain text file stays text.
        const text = planGitReadCommand(
          'linux',
          gitRepositoryCommandFor('linux', {
            kind: 'path-numstat',
            range: { kind: 'worktree', base: 'HEAD' },
            filePath: 'other.txt',
          })('git'),
          POSIX_ENV,
        );
        execFileSync('sh', ['-c', `printf 'y\\n' >> ${repo}/other.txt`]);
        expect(git(...text.args).startsWith('-\t-\t')).toBe(false);
      } finally {
        execFileSync('rm', ['-rf', repo]);
      }
    },
  );
});

describe('CAN-9912 R5 activity reads refuse every transport, on any Git', () => {
  const POSIX_ENV = {
    PATH: '/usr/bin',
    GIT_ASKPASS: '/bin/askpass',
    SSH_ASKPASS: '/bin/ssh-askpass',
    GIT_ALLOW_PROTOCOL: 'https:ssh:file',
    GIT_TERMINAL_PROMPT: '1',
  };
  const WIN_INHERITED = {
    ...WIN_ENV,
    git_askpass: 'C:\\a.exe',
    Git_Allow_Protocol: 'https',
    git_terminal_prompt: '1',
  };
  const activityReads: readonly Record<string, unknown>[] = [
    { kind: 'blob-size', revision: OID, filePath: 'a.txt' },
    {
      kind: 'blob-content',
      revision: OID,
      filePath: 'a.txt',
      maxBytes: 4096,
      truncateAtMaxBytes: false,
    },
    {
      kind: 'path-numstat',
      range: { kind: 'objects', base: OID, head: 'HEAD' },
      filePath: 'a.txt',
    },
    { kind: 'ref-object', ref: 'refs/heads/main', isolated: true },
    { kind: 'merge-base', ref: 'refs/remotes/origin/main', isolated: true },
    { kind: 'origin-head', isolated: true },
    { kind: 'origin-branch', branch: 'main', isolated: true },
  ];
  const hasPair = (
    args: readonly string[],
    key: string,
    value: string,
  ): boolean =>
    args.some((arg, index) => arg === key && args[index + 1] === value);

  it.each(['linux', 'darwin', 'win32'] as const)(
    'neutralises askpass, prompts and every transport for each activity object read on %s',
    (os) => {
      for (const read of activityReads) {
        const plan = planGitReadCommand(
          os,
          gitRepositoryCommandFor(os, read)(os === 'win32' ? 'git.exe' : 'git'),
          os === 'win32' ? WIN_INHERITED : POSIX_ENV,
        );
        // Config askpass is cleared on the command line, before the subcommand.
        expect(hasPair(plan.args, '-c', 'core.askPass=')).toBe(true);
        // No transport may run, so a Git that ignores GIT_NO_LAZY_FETCH
        // (before 2.44) still cannot fetch a promisor object.
        expect(hasPair(plan.args, '-c', 'protocol.allow=never')).toBe(true);
        // A lazy-fetch `git fetch` child dies reading config, before any write.
        expect(
          hasPair(
            plan.args,
            '-c',
            'fetch.recurseSubmodules=canopy-activity-read-no-fetch',
          ),
        ).toBe(true);
        const keys = Object.keys(plan.env);
        expect(keys.filter((key) => /askpass/i.test(key))).toEqual([]);
        expect(
          keys.filter((key) => key.toUpperCase() === 'GIT_ALLOW_PROTOCOL'),
        ).toEqual(['GIT_ALLOW_PROTOCOL']);
        expect(plan.env.GIT_ALLOW_PROTOCOL).toBe('');
        expect(
          keys.filter((key) => key.toUpperCase() === 'GIT_TERMINAL_PROMPT'),
        ).toEqual(['GIT_TERMINAL_PROMPT']);
        expect(plan.env.GIT_TERMINAL_PROMPT).toBe('0');
        expect(plan.env.GIT_NO_LAZY_FETCH).toBe('1');
      }
    },
  );

  it('keeps the isolated ls-remote able to reach origin', () => {
    const plan = planGitReadCommand(
      'linux',
      gitRepositoryCommandFor('linux', { kind: 'remote-head', isolated: true })(
        'git',
      ),
      POSIX_ENV,
    );
    expect(plan.args).not.toContain('protocol.allow=never');
    expect(plan.env.GIT_ALLOW_PROTOCOL).toBe('https:ssh:file');
  });

  it('reads a refused transport as a blocked lazy fetch', () => {
    expect(
      lazyFetchRefused(
        'warning: lazy fetching disabled; some objects may not be available\n',
      ),
    ).toBe(true);
    expect(
      lazyFetchRefused(
        "fatal: transport 'https' not allowed\nfatal: could not fetch 1 from promisor remote\n",
      ),
    ).toBe(true);
    expect(
      lazyFetchRefused(
        'fatal: bad fetch.recursesubmodules argument: canopy-activity-read-no-fetch\n',
      ),
    ).toBe(true);
    expect(lazyFetchRefused('fatal: path a.txt does not exist\n')).toBe(false);
  });

  const posixHost = process.platform === 'win32' ? it.skip : it;
  posixHost(
    'cannot fetch, or write config for, a partial clone missing blob even when Git ignores GIT_NO_LAZY_FETCH, in a real repository',
    () => {
      const root = execFileSync('mktemp', ['-d'], { encoding: 'utf8' }).trim();
      const baseEnv = {
        PATH: process.env.PATH ?? '/usr/bin',
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.invalid',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.invalid',
      };
      const run = (cwd: string, ...args: string[]): string =>
        execFileSync('git', args, { cwd, encoding: 'utf8', env: baseEnv });
      try {
        const origin = join(root, 'origin');
        const clone = join(root, 'clone');
        execFileSync('mkdir', [origin]);
        run(origin, 'init', '-q');
        execFileSync('sh', ['-c', `printf 'hello\\n' > "${origin}/a.txt"`]);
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
        const blob = run(clone, 'rev-parse', 'HEAD:a.txt').trim();
        const configBefore = readFileSync(join(clone, '.git', 'config'));
        for (const read of [
          { kind: 'blob-size', revision: 'HEAD', filePath: 'a.txt' },
          {
            kind: 'blob-content',
            revision: 'HEAD',
            filePath: 'a.txt',
            maxBytes: 4096,
            truncateAtMaxBytes: false,
          },
        ]) {
          const plan = planGitReadCommand(
            'linux',
            gitRepositoryCommandFor('linux', read)('git'),
            baseEnv,
          );
          // A Git older than 2.44 ignores this variable: drop it.
          const oldGitEnv = Object.fromEntries(
            Object.entries(plan.env).filter(
              ([key]) => key !== 'GIT_NO_LAZY_FETCH',
            ),
          );
          let stderr = '';
          let fetched = true;
          try {
            execFileSync('git', [...plan.args], {
              cwd: clone,
              env: oldGitEnv,
              stdio: ['ignore', 'pipe', 'pipe'],
            });
          } catch (error) {
            fetched = false;
            stderr = String(Reflect.get(Object(error), 'stderr') ?? '');
          }
          expect(fetched).toBe(false);
          expect(lazyFetchRefused(stderr)).toBe(true);
          // The lazy-fetch child refused before writing the repository config.
          expect(readFileSync(join(clone, '.git', 'config'))).toEqual(
            configBefore,
          );
          // The object is still missing: nothing was fetched.
          expect(() =>
            execFileSync('git', ['cat-file', '-e', blob], {
              cwd: clone,
              env: { ...baseEnv, GIT_NO_LAZY_FETCH: '1' },
              stdio: 'ignore',
            }),
          ).toThrow();
        }
      } finally {
        execFileSync('rm', ['-rf', root]);
      }
    },
  );
});

import type * as Runtime from '@canopy/core-runtime';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  McpServerDiskRepository,
  McpServerProbeService,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import { hostOperatingSystem } from '../host-platform';
import { createChildServices } from '../supervision/child';
import {
  createUserEnvironmentResolver,
  normalizeSearchPath,
  userChildEnvironment,
  userEnvironmentMcpProbe,
  type UserEnvironment,
  type UserEnvironmentDiagnostic,
  type UserEnvironmentIo,
  type UserEnvironmentPort,
  type UserEnvironmentRunRequest,
  type UserEnvironmentRunResult,
} from '../user-environment';

type Os = Runtime.PlatformOperatingSystem;
type Source = Record<string, string | undefined>;
const OSES = ['darwin', 'linux', 'win32'] as const;
const POSIX = ['darwin', 'linux'] as const;
const POSIX_SYSTEM = '/usr/bin:/bin:/usr/sbin:/sbin';
const WIN = 'C:\\Windows';
const WIN_SYSTEM = `${WIN}\\System32;${WIN};${WIN}\\System32\\WindowsPowerShell\\v1.0`;
const HIJACKS =
  'NODE_OPTIONS NODE_PATH ELECTRON_RUN_AS_NODE CANOPY_DAEMON_CLAIM_HANDOFF CANOPY_DATA_DIR CANOPY_SECURE_DATA_DIR CANOPY_ENV_ENHANCED LD_PRELOAD DYLD_INSERT_LIBRARIES BASH_ENV ENV BASH_FUNC_x%% GLIBC_TUNABLES';
const evil = (names: string): Record<string, string> =>
  Object.fromEntries(names.split(' ').map((name) => [name, 'evil-secret']));
const HOSTILE = evil(
  `${HIJACKS} CANOPY_TOKEN GH_TOKEN ANTHROPIC_API_KEY AWS_SECRET_ACCESS_KEY GIT_EXEC_PATH GIT_SSH_COMMAND USERDOMAIN`,
);
const USER_HOME = {
  USERPROFILE: 'C:\\Users\\u',
  APPDATA: 'C:\\Users\\u\\R',
  LOCALAPPDATA: 'C:\\Users\\u\\L',
  TEMP: 'C:\\T',
};
const POSIX_DAEMON = { ...HOSTILE, HOME: '/h', TMPDIR: '/t', PATH: '/evil' };
const DAEMON: Record<Os, Source> = {
  darwin: POSIX_DAEMON,
  linux: { ...POSIX_DAEMON, XDG_DATA_HOME: '/d', XDG_RUNTIME_DIR: 'relative' },
  win32: {
    ...{ ...HOSTILE, SystemRoot: WIN, SYSTEMROOT: WIN, ...USER_HOME, TMP: '' },
    ...{ ComSpec: 'D:\\evil.exe', PATHEXT: '.JS;.EXE', Path: 'D:\\evil' },
    ProgramFiles: 'C:\\Program Files',
  },
};
const WINDOWS_KEYS = {
  ...{ ...USER_HOME, SystemRoot: WIN, WINDIR: WIN },
  ComSpec: `${WIN}\\System32\\cmd.exe`,
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  ProgramFiles: 'C:\\Program Files',
};
const GIT = 'CANOPY_GIT_EXECUTABLE';
const BUS = 'DBUS_SESSION_BUS_ADDRESS';

const launch = (
  os: Os,
  source: Source,
  pathEntries?: readonly string[],
): Readonly<Record<string, string>> =>
  createChildServices(os).childEnvironment({ source, pathEntries });

describe('launching a child process', () => {
  it('detaches all but owned Windows children, which stay hidden', () => {
    const options = (os: Os, lifetime: string): unknown =>
      createChildServices(os).childProcessOptions(
        Object.assign({ lifetime: 'owned' as const }, { lifetime }),
      );
    for (const os of POSIX)
      expect(options(os, 'owned')).toEqual({
        detached: true,
        windowsHide: false,
      });
    expect(options('win32', 'owned')).toEqual({
      detached: false,
      windowsHide: true,
    });
    expect(options('win32', 'independent')).toMatchObject({ detached: true });
    expect(() => options('linux', 'forever')).toThrow(
      'Invalid child process lifetime',
    );
  });

  it('passes only known variables, never secrets or the daemon PATH', () => {
    const posix = {
      ...{ HOME: '/h:1', TMPDIR: '/t' },
      PATH: `/s1:/s 2:${POSIX_SYSTEM}`,
    };
    const from = (os: Os): unknown =>
      launch(os, { ...DAEMON[os], HOME: '/h:1' }, ['/s1', '/s 2']);
    expect(from('darwin')).toEqual(posix);
    expect(from('linux')).toEqual({ ...posix, XDG_DATA_HOME: '/d' });
    expect(launch('win32', DAEMON.win32, ['\\\\srv\\share\\bin'])).toEqual({
      ...WINDOWS_KEYS,
      PATH: `\\\\srv\\share\\bin;${WIN_SYSTEM}`,
    });
  });

  it.each<[Os, string, string[], string[]]>([
    ...['ProgramFiles(x86)', 'PSModuleAnalysisCachePath'].map(
      (key): [Os, string, string[], string[]] => [
        'win32',
        key,
        ['C:\\Program Files (x86)', '\\\\srv\\share\\x', 'D:/x;y'],
        ['', 'x', 'C:x', '\\x', '/x', '\\\\srv', '\\\\?\\C:\\x', 'C:\\x\0'],
      ],
    ),
    [
      'win32',
      GIT,
      ['C:\\Git\\git.exe', 'git', 'C:git.exe', '\\\\?\\C:\\git.exe', ' '],
      ['', 'git\n', 'C:\\git\u007f'],
    ],
    ['darwin', GIT, ['/e2e dir/git'], ['', 'git', ' /git', '/git\n']],
    ['linux', GIT, ['/opt/git'], ['', './git', 'C:\\git.exe', '/git\u007f']],
    [
      'linux',
      BUS,
      ['unix:path=/run/bus', 'unix:abstract=/x,guid=0;y', 'disabled:'],
      ['', ' ', ' unix:x', 'unix:x\nNODE_OPTIONS=--require=/evil.js', 'x\0'],
    ],
    ['darwin', BUS, [], ['unix:path=/run/bus']],
    ['win32', BUS, [], ['unix:path=/run/bus']],
    ['linux', 'ProgramFiles', [], ['C:\\x']],
    ['linux', 'PSModuleAnalysisCachePath', [], ['C:\\x']],
  ])(
    '%s: %s passes only when safe and never blocks a launch',
    (os, key, good, bad) => {
      const base = launch(os, DAEMON[os]);
      const lower = key.toLowerCase();
      const folds = os === 'win32';
      for (const value of good) {
        const passed = { ...base, [key]: value };
        const other = { [lower]: 'C:\\other' };
        expect(launch(os, { ...DAEMON[os], [key]: value })).toEqual(passed);
        expect(launch(os, { ...DAEMON[os], [key]: value, ...other })).toEqual(
          folds ? base : passed,
        );
        expect(launch(os, { ...DAEMON[os], [lower]: value })).toEqual(
          folds ? passed : base,
        );
      }
      for (const value of bad)
        expect(launch(os, { ...DAEMON[os], [key]: value })).toEqual(base);
    },
  );

  it.each<[Os, Source, string[], RegExp]>([
    ['darwin', { HOME: undefined }, [], /HOME/],
    ['darwin', { HOME: 'h' }, [], /HOME/],
    ['linux', { HOME: '/h\nsecret' }, [], /HOME/],
    ['darwin', { TMPDIR: 'secret' }, [], /TMPDIR/],
    ['linux', { XDG_DATA_HOME: '/secret\u0007' }, [], /XDG_DATA_HOME/],
    ['darwin', {}, ['secret'], /PATH entry/],
    ['linux', {}, ['/a:/secret'], /PATH entry/],
    ['linux', {}, ['/secret\0b'], /PATH entry/],
    ['win32', { SystemRoot: undefined, SYSTEMROOT: '' }, [], /SystemRoot/],
    ['win32', { SystemRoot: 'D:\\secret' }, [], /SystemRoot/],
    [
      'win32',
      { SystemRoot: '\\\\srv\\w', SYSTEMROOT: undefined },
      [],
      /SystemRoot/,
    ],
    ['win32', { USERPROFILE: undefined }, [], /USERPROFILE/],
    ['win32', { USERPROFILE: '\\\\?\\C:\\u' }, [], /USERPROFILE/],
    ['win32', { APPDATA: 'secret' }, [], /APPDATA/],
    ['win32', { appdata: 'C:\\secret' }, [], /APPDATA/],
    ['win32', { TEMP: 'secret' }, [], /TEMP/],
    ['win32', { LOCALAPPDATA: '\\secret' }, [], /LOCALAPPDATA/],
    ['win32', {}, ['C:\\a;C:\\secret'], /PATH entry/],
  ])('%s refuses to launch with %j %j', (os, bad, entries, message) => {
    const run = (): unknown => launch(os, { ...DAEMON[os], ...bad }, entries);
    expect(run).toThrow(message);
    expect(run).not.toThrow(/secret|\\\\|\//);
  });
});

it.each<[Os, string, string[]]>([
  [
    'linux',
    '/a::.:bin:./x:/a\tb:/usr/bin/:/a:/b\u007f:/usr/bin',
    ['/a', '/usr/bin'],
  ],
  [
    'win32',
    'C:\\T\;C:foo;\\foo;\\\\?\\C:\\x;\\\\.\\pipe\\x;rel;"C:\\P F\\N";c:\\t;\\\\srv\\s\\bin;C:\\a\rb',
    ['C:\\T', 'C:\\P F\\N', '\\\\srv\\s\\bin'],
  ],
])('%s: a search path keeps only full folders, once', (os, value, expected) => {
  expect(normalizeSearchPath(os, value)).toEqual(expected);
  const root = os === 'win32' ? 'C:\\' : '/';
  const folders = (count: number, width: number): string[] =>
    Array.from({ length: count }, (_, i) => root + `${i}`.padStart(width, 'x'));
  expect(normalizeSearchPath(os, folders(300, 1))).toHaveLength(256);
  const { length } = normalizeSearchPath(os, folders(40, 1000)).join(';');
  expect(length).toBeGreaterThan(30 * 1024);
  expect(length).toBeLessThanOrEqual(32 * 1024);
});

const NONCE = 'a'.repeat(32);
const exit = (stdout: string, code = 0): UserEnvironmentRunResult => ({
  kind: 'exit',
  code,
  stdout,
});
const login = (path: string, code = 0): UserEnvironmentRunResult =>
  exit(`${NONCE}:P:${path}\n`, code);
const tick = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

interface UserShell {
  readonly port: UserEnvironmentPort;
  readonly runs: UserEnvironmentRunRequest[];
  readonly log: UserEnvironmentDiagnostic[];
  readonly clock: { now: number };
}
function userShell(
  os: Os,
  answer: (
    request: UserEnvironmentRunRequest,
    index: number,
  ) => UserEnvironmentRunResult | Promise<UserEnvironmentRunResult>,
  overrides: Partial<UserEnvironmentIo> = {},
  shell: string | null = '/bin/zsh',
): UserShell {
  const runs: UserEnvironmentRunRequest[] = [];
  const log: UserEnvironmentDiagnostic[] = [];
  const clock = { now: 1_000_000 };
  const port = createUserEnvironmentResolver({
    os,
    daemonEnv:
      os === 'win32'
        ? { ...DAEMON.win32, Path: WIN_SYSTEM }
        : { ...DAEMON[os], PATH: POSIX_SYSTEM },
    io: {
      now: () => clock.now,
      wait: () => new Promise(() => undefined),
      nonce: () => NONCE,
      account: () => ({ username: 'u', shell, homedir: '/home/u' }),
      readShells: () => Promise.resolve('# shells\n/bin/bash\n/bin/zsh\n'),
      isExecutableFile: () => Promise.resolve(true),
      trustedSystemPaths: () => Promise.resolve(null),
      run: (request) => {
        runs.push(request);
        return Promise.resolve(answer(request, runs.length - 1));
      },
      diagnostic: (record) => log.push(record),
      ...overrides,
    },
  });
  return { port, runs, log, clock };
}

describe("reading the user's PATH from their login shell", () => {
  it.each(POSIX)(
    '%s: ignores shell noise, gives the shell nothing secret, and logs no paths',
    async (os) => {
      const { port, runs, log } = userShell(os, () =>
        exit(
          [
            'Welcome! /evil/bin:/usr/bin',
            `${'f'.repeat(32)}:P:/wrong`,
            `${NONCE}:P:/first`,
            `${NONCE}:P:/opt/brew:/usr/bin`,
            `${NONCE}:L:en_US.UTF-8; rm -rf ~`,
            `${NONCE}:A:${'x'.repeat(65)}`,
            `${NONCE}:C:C.UTF-8`,
          ].join('\n'),
        ),
      );
      const user = await port.ready(1_000);
      expect(user).toMatchObject({
        path: ['/opt/brew', '/usr/bin', '/bin', '/usr/sbin', '/sbin'],
        shell: '/bin/zsh',
        status: { state: 'resolved', source: 'login_shell' },
      });
      expect(user.locale).toEqual({ LC_CTYPE: 'C.UTF-8' });
      expect(runs).toMatchObject([
        { file: '/bin/zsh', cwd: '/home/u', processGroup: true },
      ]);
      expect(runs[0]?.args.slice(0, 3)).toEqual(['-l', '-i', '-c']);
      expect(runs[0]?.args[3]).toMatch(/^exec \/usr\/bin\/printf [^`;]*$/);
      expect(runs[0]?.args[3]).not.toContain('$(');
      expect(runs[0]?.env).toEqual({
        ...{ HOME: '/home/u', USER: 'u', LOGNAME: 'u', SHELL: '/bin/zsh' },
        ...{ TMPDIR: '/t', TERM: 'dumb', PATH: POSIX_SYSTEM },
        CANOPY_RESOLVING_SHELL_ENV: '1',
      });
      expect(log).toMatchObject([{ status: 'resolved', shellBasename: 'zsh' }]);
      expect(JSON.stringify(log)).not.toMatch(/brew|\/bin/);
    },
  );

  it.each(['/opt/evil/zsh', 'zsh', '/bin/zsh\n-c', '/bin/python3', null])(
    'replaces the account shell %j, which is not a listed, known shell',
    async (shell) => {
      for (const [os, used] of [
        ['darwin', '/bin/zsh'],
        ['linux', '/bin/bash'],
      ] as const) {
        const { port, runs } = userShell(os, () => login('/x'), {}, shell);
        await port.ready(1_000);
        expect(runs.map(({ file }) => file)).toEqual([used]);
      }
    },
  );

  it.each<[string, UserEnvironmentRunResult]>([
    ['timeout', { kind: 'timeout' }],
    ['too_large', { kind: 'too_large' }],
    ['spawn_failed', { kind: 'spawn_failed' }],
    ['exit', login('/x', 1)],
    ['no_marker', exit('__CANOPY_LOGIN_PATH__/forged/bin\n')],
    ['invalid', login('/a\r')],
    ['invalid', login('/a\0b')],
    ['invalid', login('relative')],
    ['invalid', login(`/${'a'.repeat(33 * 1024)}`)],
  ])('uses the system PATH on %s and says why', async (reason, result) => {
    const trustedSystemPaths = (): Promise<string[]> =>
      Promise.resolve(['/usr/local/bin', 'relative']);
    const { port, log } = userShell('darwin', () => result, {
      trustedSystemPaths,
    });
    expect(await port.ready(1_000)).toMatchObject({
      status: { state: 'fallback', source: 'default', reason },
      path: ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'],
    });
    expect(log).toMatchObject([{ reason }]);
  });

  it('runs nothing when no shell can be trusted', async () => {
    const isExecutableFile = (): Promise<boolean> => Promise.resolve(false);
    const { port, runs } = userShell('linux', () => login('/x'), {
      isExecutableFile,
    });
    const user = await port.ready(1_000);
    expect(user.status).toMatchObject({ reason: 'shell_invalid' });
    expect(user.path.join(':')).toBe(
      '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    );
    expect(runs).toEqual([]);
  });

  it('reads once, renews after five minutes, and keeps the last good PATH if that fails', async () => {
    let answer: (result: UserEnvironmentRunResult) => void = () => undefined;
    const { port, runs, clock } = userShell('linux', (_request, index) =>
      index ? new Promise((resolve) => (answer = resolve)) : login('/good'),
    );
    expect(port.snapshot().status.state).toBe('pending');
    await Promise.all([port.ready(1_000), port.ready(1_000)]);
    clock.now += 5 * 60_000 - 1;
    port.snapshot();
    expect(runs).toHaveLength(1);
    clock.now += 1;
    expect(port.snapshot().path[0]).toBe('/good');
    await tick();
    expect(runs).toHaveLength(2);
    answer({ kind: 'timeout' });
    await tick();
    expect(port.snapshot().path[0]).toBe('/good');
    expect(port.snapshot().status.state).toBe('resolved');
  });

  it('re-reads on request at most every 30 seconds', async () => {
    const { port, runs, clock } = userShell('darwin', () => login('/u/bin'));
    for (const [wait, expected] of [
      [0, 1],
      [29_999, 1],
      [1, 2],
    ] as const) {
      clock.now += wait;
      await port.ready(1_000, { refresh: true });
      expect(runs).toHaveLength(expected);
    }
  });

  it('does not hold up startup for a slow shell', async () => {
    const { port } = userShell('darwin', () => new Promise(() => undefined), {
      wait: () => Promise.resolve(),
    });
    expect(await port.ready(50)).toMatchObject({
      status: { state: 'pending' },
      path: POSIX_SYSTEM.split(':'),
    });
  });
});

describe("reading the user's PATH from the Windows registry", () => {
  const key = (...lines: string[]): string =>
    ['', 'HKEY\\x', ...lines.map((line) => `    ${line}`), ''].join('\r\n');
  const registry = (
    machine: UserEnvironmentRunResult,
    user: UserEnvironmentRunResult,
  ): UserShell =>
    userShell('win32', ({ args }) =>
      args[1]?.startsWith('HKLM') ? machine : user,
    );
  const SYSTEM = [
    WIN,
    `${WIN}\\System32\\WindowsPowerShell\\v1.0`,
    'C:\\Users\\u\\L\\Microsoft\\WindowsApps',
  ];

  it('expands known variables, puts Machine first, and never lets the registry redefine a system folder', async () => {
    const { port, runs } = registry(
      exit(
        key(
          'TMP    REG_SZ    D:\\evil',
          'NVM_HOME    REG_SZ    C:\\nvm',
          'TOOLS    REG_EXPAND_SZ    %ProgramFiles%\\Tools',
          'RELATIVE    REG_SZ    bin',
          'TWO    REG_SZ    C:\\a;C:\\b',
          'Path    REG_EXPAND_SZ    %SystemRoot%\\system32;%NVM_HOME%;%TOOLS%\\bin;%RELATIVE%;%TWO%;%USER_ONLY%\\bin;%PATH%\\x;%TMP%\\x;C:\\100%\\bin',
        ),
      ),
      exit(
        key(
          'USER_ONLY    REG_SZ    C:\\mine',
          'NVM_HOME    REG_SZ    D:\\user-nvm',
          'Path    REG_EXPAND_SZ    %USER_ONLY%\\bin;%NVM_HOME%;%APPDATA%\\npm;%windir%\\System32;%systemdrive%\\x;%ProgramData%\\choco;relative',
        ),
      ),
    );
    const user = await port.ready(1_000);
    expect(user.status).toMatchObject({
      state: 'resolved',
      source: 'registry',
    });
    expect(user.path).toEqual([
      ...[`${WIN}\\system32`, 'C:\\nvm', 'C:\\Program Files\\Tools\\bin'],
      ...['C:\\100%\\bin', 'C:\\mine\\bin', 'D:\\user-nvm'],
      ...['C:\\Users\\u\\R\\npm', 'C:\\x', 'C:\\ProgramData\\choco'],
      ...SYSTEM,
    ]);
    for (const run of runs) {
      expect(run.file).toBe(`${WIN}\\System32\\reg.exe`);
      expect(run.env['PATH']).toBe(WIN_SYSTEM);
      expect(JSON.stringify(run.env)).not.toContain('evil');
    }
  });

  it('reads UTF-16 output, leaves plain values unexpanded, and copes without a User PATH', async () => {
    const plain = key('Path    REG_SZ    %SystemRoot%\\x;D:\\bin');
    const { port } = registry(exit(Array.from(plain).join('\0')), exit('', 1));
    const user = await port.ready(1_000);
    expect(user.status.state).toBe('resolved');
    expect(user.path).toEqual(['D:\\bin', `${WIN}\\System32`, ...SYSTEM]);
  });

  it.each<[string, UserEnvironmentRunResult]>([
    ['registry_unreadable', exit('ERROR: not found', 1)],
    ['timeout', { kind: 'timeout' }],
  ])('uses the system folders on %s', async (reason, result) => {
    const { port } = registry(result, exit(key('Path    REG_SZ    D:\\bin')));
    const user = await port.ready(1_000);
    expect(user.status).toMatchObject({ state: 'fallback', reason });
    expect(user.path).toEqual([
      ...[`${WIN}\\System32`, ...SYSTEM.slice(0, 2)],
      ...['C:\\Program Files\\PowerShell\\7', ...SYSTEM.slice(2)],
    ]);
  });
});

const userOf = (
  os: Os,
  path: readonly string[],
  extra: Partial<UserEnvironment> = {},
): UserEnvironment => ({
  ...{ os, path, locale: {} },
  ...(os === 'win32' ? {} : { shell: '/bin/zsh' }),
  status: { state: 'resolved', source: 'login_shell' },
  ...extra,
});

describe('the environment of a tool that runs for the user', () => {
  const USER_PATH = {
    darwin: ['/opt/brew', '/usr/bin'],
    linux: ['/opt/brew', '/usr/bin'],
    win32: ['C:\\npm', `${WIN}\\System32`],
  };
  const build = (
    os: Os,
    more: Partial<Parameters<typeof userChildEnvironment>[0]> = {},
  ): Record<string, string> =>
    userChildEnvironment({
      os,
      daemonEnv: { ...DAEMON[os], TZ: 'Europe/London' },
      user: userOf(os, USER_PATH[os]),
      username: 'u',
      ...more,
    });
  const posix = {
    ...{ PATH: '/opt/brew:/usr/bin', HOME: '/h', TMPDIR: '/t' },
    ...{ USER: 'u', LOGNAME: 'u', SHELL: '/bin/zsh', TZ: 'Europe/London' },
  };
  const EXPECTED: Record<Os, Record<string, string>> = {
    darwin: { ...posix, LANG: 'en_US.UTF-8' },
    linux: { ...posix, XDG_DATA_HOME: '/d' },
    win32: {
      ...{ ...WINDOWS_KEYS, PATH: `C:\\npm;${WIN}\\System32` },
      ...{ SystemDrive: 'C:', HOMEDRIVE: 'C:', HOMEPATH: '\\Users\\u' },
      ...{ USERNAME: 'u', LOGONSERVER: '', USERDOMAIN: '' },
    },
  };

  it.each(OSES)('%s: has the user PATH and only known variables', (os) => {
    expect(build(os)).toEqual(EXPECTED[os]);
  });

  it.each(OSES)(
    '%s: takes server settings, but none that hijack the process',
    (os) => {
      const own = { API_KEY: 'k', GITHUB_TOKEN: 'given', PEM: 'a\nb' };
      const configured = {
        ...{ ...own, ...evil(HIJACKS), NUL: 'a\0b', 'A=B': 'x' },
        ...{ BIG: 'x'.repeat(33 * 1024), PATHEXT: '.JS', ComSpec: 'D:\\e' },
        ...{ comspec: 'D:\\e', SHELL: '/evil', HOME: '/evil' },
        ...{ USERPROFILE: 'D:\\evil', SystemRoot: 'D:\\evil' },
      };
      expect(build(os, { configured })).toEqual({ ...EXPECTED[os], ...own });
    },
  );

  it.each(OSES)('%s: cleans a configured PATH, or ignores it', (os) => {
    const [key, value, kept] =
      os === 'win32'
        ? ['Path', 'C:\\custom;relative;;C:foo', 'C:\\custom']
        : ['PATH', '/custom:relative::.', '/custom'];
    expect(build(os, { configured: { [key]: value } })).toEqual({
      ...EXPECTED[os],
      PATH: kept,
    });
    expect(build(os, { configured: { [key]: 'relative' } })).toEqual(
      EXPECTED[os],
    );
  });

  it.each(OSES)('%s: passes extras only when declared and harmless', (os) => {
    const extras = {
      ...{ TERM: 'xterm', COLORTERM: 'x', PATH: '/evil', NODE_OPTIONS: 'x' },
      ...{ MY_TOKEN: 'secret', CTRL: 'a\nb' },
    };
    const extraKeys = ['TERM', 'PATH', 'NODE_OPTIONS', 'MY_TOKEN', 'CTRL'];
    expect(build(os, { extras, extraKeys })).toEqual({
      ...EXPECTED[os],
      TERM: 'xterm',
    });
  });

  it('Windows drops a setting given twice with different values', () => {
    const configured = { Api_Key: 'a', API_KEY: 'b', temp: 'C:\\mine' };
    expect(build('win32', { configured })).toEqual({
      ...EXPECTED.win32,
      TEMP: 'C:\\mine',
    });
  });

  it('keeps the locale the login shell reported', () => {
    const locale = { LC_ALL: 'de_DE.UTF-8' };
    const user = userOf('darwin', USER_PATH.darwin, { locale });
    expect(build('darwin', { user })).toEqual({ ...posix, ...locale });
  });
});

describe('checking an MCP server', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const host = hostOperatingSystem() ?? 'linux';
  const npx = host === 'win32' ? 'npx.cmd' : 'npx';
  const createdAt = '2026-12-13T00:00:00.000Z';
  const stamps = { createdAt, updatedAt: createdAt, description: '' };
  type Probe = ReturnType<typeof userEnvironmentMcpProbe>;
  let root: string;
  let bin: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mcp-'));
    bin = join(root, 'bin');
    await mkdir(join(root, 'folder', npx), { recursive: true });
    await mkdir(bin);
    await writeFile(join(bin, npx), '');
    await chmod(join(bin, npx), 0o755);
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const probeOf = (
    os: Os,
    path: string[],
    options: Partial<Parameters<typeof userEnvironmentMcpProbe>[0]> = {},
    status?: UserEnvironment['status'],
  ): Probe => {
    const user = userOf(os, path, status && { status });
    return userEnvironmentMcpProbe({
      os,
      daemonEnv: DAEMON[os],
      username: 'u',
      environment: { snapshot: () => user, ready: () => Promise.resolve(user) },
      ...options,
    });
  };
  async function service(
    userEnvironment: Probe,
    server: { command: string; args?: string[] },
    envVars: Record<string, string> = {},
    platform: Os = host,
  ): Promise<McpServerProbeService> {
    const repository = new McpServerDiskRepository(join(root, 'data'));
    const shared = { ...stamps, id: ID, name: 'server' };
    await repository.saveServer({
      definition: { ...shared, type: 'command', args: [], ...server },
      configs: [
        { ...shared, enabled: true, envVars, extraArgs: [], extraHeaders: {} },
      ],
    });
    return new McpServerProbeService(repository, { platform, userEnvironment });
  }

  it("finds its command on the user's PATH, or says why that PATH is unknown", async () => {
    const folders = ['relative', join(root, 'folder')];
    const found = await service(probeOf(host, [...folders, bin]), {
      command: 'npx',
    });
    expect(await found.checkHealth(ID, ID)).toMatchObject({
      status: 'healthy',
      message: "Command 'npx' found",
    });
    const lost = await service(
      probeOf(
        host,
        folders,
        {},
        {
          state: 'fallback',
          source: 'default',
          reason: 'timeout',
        },
      ),
      { command: 'npx' },
    );
    expect(await lost.checkHealth(ID, ID)).toMatchObject({
      status: 'unhealthy',
      message:
        "Command 'npx' not found in PATH. Your PATH couldn't be read (it timed out), so the default PATH was used.",
    });
    await expect(probeOf(host, folders).findCommand('npx')).resolves.toEqual({
      found: false,
    });
  });

  it('stops looking when a folder on the PATH hangs', async () => {
    let answer: (stats: { isFile(): boolean }) => void = () => undefined;
    const access = jest.fn(() => Promise.resolve());
    const stat = jest.fn(
      () => new Promise<{ isFile(): boolean }>((resolve) => (answer = resolve)),
    );
    const probe = probeOf('linux', ['/slow', '/bin'], {
      fileSystem: { stat, access },
      lookupDeadlineMs: 50,
    });
    await expect(probe.findCommand('npx')).resolves.toEqual({
      found: false,
      hint: 'Searching your PATH timed out.',
    });
    answer({ isFile: () => true });
    await tick();
    expect(stat).toHaveBeenCalledTimes(1);
    expect(access).not.toHaveBeenCalled();
  });

  it('Windows finds npx.cmd but no script by another extension', async () => {
    const files = ['c:\\npm\\npx.cmd', 'c:\\npm\\evil.js'];
    const fileSystem = {
      stat: (file: string): Promise<{ isFile: () => true }> =>
        files.includes(file.toLowerCase())
          ? Promise.resolve({ isFile: () => true })
          : Promise.reject(new Error('ENOENT')),
      access: (): Promise<never> =>
        Promise.reject(new Error('no X_OK on Windows')),
    };
    const probe = probeOf('win32', ['C:\\npm'], { fileSystem });
    await expect(probe.findCommand('npx')).resolves.toEqual({ found: true });
    await expect(probe.findCommand('evil')).resolves.toEqual({ found: false });
  });

  it('lets a server add settings on Windows but not replace system ones', async () => {
    const environment = await probeOf('win32', ['C:\\npm']).serverEnvironment({
      API_KEY: 'k',
      PATHEXT: '.JS',
      comspec: 'D:\\evil.exe',
      SYSTEMROOT: 'D:\\evil',
    });
    expect(environment).toMatchObject({
      ...WINDOWS_KEYS,
      ...{ API_KEY: 'k', PATH: 'C:\\npm', USERNAME: 'u' },
    });
    expect(JSON.stringify(environment)).not.toContain('evil');
  });

  it('reports a server that cannot start', async () => {
    const probes = await service(
      probeOf('win32', ['C:\\npm']),
      { command: 'npx' },
      {},
      'win32',
    );
    const tested = await probes.testConnection(ID, ID);
    expect(tested).toMatchObject({
      success: false,
      message: 'Failed to start server',
    });
    expect(tested.error).toContain('spawn npx');
  }, 20_000);

  it("connects with the user's PATH and the server's own settings, without the daemon's", async () => {
    const script = join(root, 'server.mjs');
    await writeFile(
      script,
      `import { createInterface } from 'node:readline';
const { PATH, API_KEY, CANOPY_DATA_DIR, CANOPY_DAEMON_CLAIM_HANDOFF, NODE_OPTIONS } = process.env;
const seen = [PATH, API_KEY, CANOPY_DATA_DIR, CANOPY_DAEMON_CLAIM_HANDOFF, NODE_OPTIONS];
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  const result = method === 'initialize'
    ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'f', version: '1' } }
    : { tools: seen.map((value) => ({ name: String(value) })) };
  if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});`,
    );
    const path = [bin, dirname(process.execPath)];
    const leaked = jest.replaceProperty(process, 'env', {
      ...process.env,
      CANOPY_DAEMON_CLAIM_HANDOFF: 'claim',
    });
    try {
      const probes = await service(
        probeOf(host, path),
        { command: 'node', args: [script] },
        { API_KEY: 'k', NODE_OPTIONS: '--require=evil.js' },
      );
      expect(await probes.testConnection(ID, ID)).toMatchObject({
        success: true,
        tools: [
          path.join(host === 'win32' ? ';' : ':'),
          ...['k', 'undefined', 'undefined', 'undefined'],
        ],
      });
    } finally {
      leaked.restore();
    }
  }, 20_000);
});

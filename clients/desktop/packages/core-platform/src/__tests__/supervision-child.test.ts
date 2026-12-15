import type * as Runtime from '@canopy/core-runtime';
import { createChildServices } from '../supervision/child';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  McpServerDiskRepository,
  McpServerProbeService,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import {
  composeWindowsPath,
  createUserEnvironmentResolver,
  expandWindowsVariables,
  loginShellCommand,
  normalizeSearchPath,
  parseLoginShellCapture,
  parseRegQuery,
  userChildEnvironment,
  userEnvironmentHint,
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
const WINDOWS_PROGRAM_FILES_KEYS = [
  'ProgramFiles',
  'ProgramFiles(x86)',
] as const;
const WINDOWS_GIT_KEYS = [
  ...WINDOWS_PROGRAM_FILES_KEYS,
  'CANOPY_GIT_EXECUTABLE',
] as const;

const POSIX_SYSTEM = '/usr/bin:/bin:/usr/sbin:/sbin';
const WIN = 'C:\\Windows';
const WIN_SYSTEM = `${WIN}\\System32;${WIN};${WIN}\\System32\\WindowsPowerShell\\v1.0`;
const HOSTILE: Source = Object.fromEntries(
  'PATH Path LANG LC_ALL TZ USER LOGNAME USERNAME CANOPY_TOKEN AWS_SECRET_ACCESS_KEY NODE_OPTIONS DYLD_INSERT_LIBRARIES LD_PRELOAD GIT_EXEC_PATH GIT_CONFIG_GLOBAL GIT_CONFIG_COUNT GIT_SSH_COMMAND ComSpec PATHEXT windir'
    .split(' ')
    .map((key) => [key, 'evil-secret']),
);
const POSIX: Source = { ...HOSTILE, HOME: '/h:1', TMPDIR: '/t' };
const LINUX: Source = {
  ...POSIX,
  XDG_DATA_HOME: '/d',
  XDG_CONFIG_HOME: '',
  XDG_RUNTIME_DIR: 'relative',
};
const WINDOWS: Source = {
  ...HOSTILE,
  SYSTEMROOT: WIN,
  SystemRoot: WIN,
  userprofile: '\\\\srv\\share\\u;1',
  AppData: 'C:\\U\\R',
  LOCALAPPDATA: 'C:\\U\\L',
  TEMP: 'C:\\T',
  TMP: '',
};

type Env = Readonly<Record<string, string>>;
const env = (os: Os, source: Source, pathEntries?: readonly string[]): Env =>
  createChildServices(os).childEnvironment({ source, pathEntries });

describe('createChildServices.childProcessOptions', () => {
  it.each([
    ['darwin', 'owned', true, false],
    ['darwin', 'independent', true, false],
    ['linux', 'owned', true, false],
    ['linux', 'independent', true, false],
    ['win32', 'owned', false, true],
    ['win32', 'independent', true, true],
  ] as const)('%s %s', (os, lifetime, detached, windowsHide) => {
    const options = createChildServices(os).childProcessOptions({ lifetime });
    expect(options).toEqual({ detached, windowsHide });
    expect(Object.isFrozen(options)).toBe(true);
  });

  it.each(OSES)('%s rejects an unknown lifetime', (os) => {
    const request: Runtime.PlatformChildProcessRequest = { lifetime: 'owned' };
    Object.assign(request, { lifetime: 'forever' });
    expect(() => createChildServices(os).childProcessOptions(request)).toThrow(
      'Invalid child process lifetime',
    );
  });
});

describe('createChildServices.childEnvironment', () => {
  const darwin = {
    HOME: '/h:1',
    TMPDIR: '/t',
    PATH: `/s1:/s 2:${POSIX_SYSTEM}`,
  };
  const linux = { ...darwin, XDG_DATA_HOME: '/d' };
  const windows = {
    SystemRoot: WIN,
    WINDIR: WIN,
    ComSpec: `${WIN}\\System32\\cmd.exe`,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    USERPROFILE: '\\\\srv\\share\\u;1',
    APPDATA: 'C:\\U\\R',
    LOCALAPPDATA: 'C:\\U\\L',
    TEMP: 'C:\\T',
    PATH: `C:\\s1;\\\\srv\\share\\bin;${WIN_SYSTEM}`,
  };
  it.each([
    ['darwin', POSIX, darwin],
    ['linux', LINUX, linux],
    ['win32', WINDOWS, windows],
  ] as const)('%s selects only the allowlist', (os, source, expected) => {
    const input = structuredClone(source);
    const entries =
      os === 'win32' ? ['C:\\s1', '\\\\srv\\share\\bin'] : ['/s1', '/s 2'];
    const result = env(os, Object.freeze(input), Object.freeze(entries));
    expect(result).toEqual(expected);
    expect(Object.isFrozen(result)).toBe(true);
    expect(input).toEqual(source);
  });

  const W: Source = { SystemRoot: WIN, USERPROFILE: 'C:\\u', APPDATA: 'C:\\r' };
  it.each(OSES)('%s omits absent optional values', (os) => {
    const result = env(os, os === 'win32' ? W : { HOME: '/h', TMPDIR: '' });
    expect(result.PATH).toBe(os === 'win32' ? WIN_SYSTEM : POSIX_SYSTEM);
    for (const key of ['TMPDIR', 'TEMP', 'TMP'])
      expect(result).not.toHaveProperty(key);
  });

  it.each(WINDOWS_GIT_KEYS)(
    'selects Windows %s without changing PATH',
    (key) => {
      for (const value of [
        'C:\\Program Files\\Git\\cmd\\git.exe',
        '\\\\server\\share\\Git with spaces',
        'D:/Git with spaces',
        'D:\\Git;with semicolon',
      ]) {
        const source = Object.freeze({
          ...W,
          [key]: value,
          [key.toLowerCase()]: value,
          PATH: 'D:\\user-bin',
        });
        const result = env('win32', source);
        expect(result).toEqual({ ...env('win32', W), [key]: value });
        expect(result.PATH).toBe(WIN_SYSTEM);
        expect(Object.isFrozen(result)).toBe(true);
      }
    },
  );

  it.each(WINDOWS_GIT_KEYS)('omits missing or empty Windows %s', (key) => {
    for (const value of [undefined, ''])
      expect(env('win32', { ...W, [key]: value })).toEqual(env('win32', W));
    expect(
      env('win32', { ...W, [key]: undefined, [key.toLowerCase()]: 'D:\\Git' }),
    ).toEqual({ ...env('win32', W), [key]: 'D:\\Git' });
  });

  it.each(WINDOWS_PROGRAM_FILES_KEYS)(
    'omits non-qualified optional Windows %s without preventing startup',
    (key) => {
      for (const value of [
        'relative',
        'C:drive-relative',
        '\\rooted-only',
        '/posix',
        '\\\\server',
        '\\\\?\\C:\\device',
        '\\\\.\\C:\\device',
      ])
        expect(env('win32', { ...W, [key]: value })).toEqual(env('win32', W));
    },
  );

  it.each(WINDOWS_GIT_KEYS)(
    'omits every C0 control and DEL in optional Windows %s',
    (key) => {
      for (const code of [...Array(32).keys(), 127])
        expect(
          env('win32', { ...W, [key]: `C:\\Git${String.fromCharCode(code)}` }),
        ).toEqual(env('win32', W));
    },
  );

  it('preserves nonempty control-free overrides for selector validation without changing PATH', () => {
    for (const value of [
      'git',
      'git.exe',
      '.\\git.exe',
      'C:git.exe',
      '\\git.exe',
      '/git.exe',
      '\\\\server',
      '\\\\?\\C:\\git.exe',
      '\\\\.\\C:\\git.exe',
      '  C:\\Git\\cmd\\git.exe  ',
      'git;other',
      ' ',
    ]) {
      const source = Object.freeze({
        ...W,
        canopy_git_executable: value,
        CANOPY_GIT_EXECUTABLE: value,
        PATH: 'D:\\user-bin',
      });
      expect(env('win32', source)).toEqual({
        ...env('win32', W),
        CANOPY_GIT_EXECUTABLE: value,
      });
    }
  });

  it('drops only the unsafe discovery hint and no validation of existing keys', () => {
    const source = {
      ...WINDOWS,
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      CANOPY_GIT_EXECUTABLE: 'git\n',
    };
    expect(env('win32', source)).toEqual({
      ...env('win32', WINDOWS),
      ProgramFiles: source.ProgramFiles,
      'ProgramFiles(x86)': source['ProgramFiles(x86)'],
    });
    expect(() => env('win32', { ...source, TEMP: 'relative' })).toThrow(
      new Error('Invalid child environment TEMP'),
    );
    expect(() => env('win32', { ...source, appdata: 'D:\\Other' })).toThrow(
      new Error('Invalid child environment APPDATA'),
    );
  });

  it.each(WINDOWS_GIT_KEYS)(
    'omits conflicting case variants of optional Windows %s',
    (key) => {
      for (const value of ['D:\\other', ''])
        expect(
          env('win32', {
            ...W,
            [key]: 'C:\\Git',
            [key.toLowerCase()]: value,
          }),
        ).toEqual(env('win32', W));
    },
  );

  it.each(['darwin', 'linux'] as const)(
    '%s ignores Windows Git inputs',
    (os) => {
      for (const value of ['C:\\Git', 'relative\0']) {
        const source = {
          HOME: '/h',
          ...Object.fromEntries(WINDOWS_GIT_KEYS.map((key) => [key, value])),
        };
        expect(env(os, source)).toEqual({ HOME: '/h', PATH: POSIX_SYSTEM });
      }
    },
  );

  it.each<[Os, Source, string[], RegExp]>([
    ['darwin', {}, [], /HOME/],
    ['darwin', { HOME: '' }, [], /HOME/],
    ['darwin', { HOME: 'h' }, [], /HOME/],
    ['linux', { HOME: '/h\nsecret' }, [], /HOME/],
    ['darwin', { HOME: '/h', TMPDIR: 'tmp' }, [], /TMPDIR/],
    ['linux', { HOME: '/h', XDG_DATA_HOME: '/d\u0007' }, [], /XDG_DATA_HOME/],
    ['darwin', { HOME: '/h' }, ['bin'], /PATH entry/],
    ['linux', { HOME: '/h' }, ['/a:/b'], /PATH entry/],
    ['linux', { HOME: '/h' }, ['/a\tb'], /PATH entry/],
    ['darwin', { HOME: '/h' }, ['/a\0b'], /PATH entry/],
    ['win32', { ...W, SystemRoot: undefined }, [], /SystemRoot/],
    ['win32', { ...W, SystemRoot: '\\\\srv\\win' }, [], /SystemRoot/],
    ['win32', { ...W, SystemRoot: 'C:Windows' }, [], /SystemRoot/],
    ['win32', { ...W, SystemRoot: 'C:\\W;D:\\x' }, [], /SystemRoot/],
    ['win32', { ...W, SYSTEMROOT: 'D:\\Windows' }, [], /SystemRoot/],
    ['win32', { ...W, USERPROFILE: undefined }, [], /USERPROFILE/],
    ['win32', { ...W, USERPROFILE: '\\\\?\\C:\\u' }, [], /USERPROFILE/],
    ['win32', { ...W, APPDATA: 'r' }, [], /APPDATA/],
    ['win32', { ...W, appdata: 'C:\\other' }, [], /APPDATA/],
    ['win32', { ...W, TEMP: 'tmp' }, [], /TEMP/],
    ['win32', { ...W, TMP: 'C:\\t\r' }, [], /TMP/],
    ['win32', { ...W, LOCALAPPDATA: '\\l' }, [], /LOCALAPPDATA/],
    ['win32', W, ['shim'], /PATH entry/],
    ['win32', W, ['/usr/bin'], /PATH entry/],
    ['win32', W, ['C:\\a;C:\\b'], /PATH entry/],
  ])('%s rejects %j %j', (os, source, entries, message) => {
    const run = (): unknown => env(os, source, entries);
    expect(run).toThrow(message);
    expect(run).not.toThrow(/secret|\\\\|\//);
  });
});

// CAN-9913 PR 7.10c: macOS and Linux keep an absolute, control-free
// CANOPY_GIT_EXECUTABLE so the daemon runs the Git the desktop runs. PATH and
// every other key stay as before; a bad value is omitted, never fatal.
describe('createChildServices.childEnvironment POSIX Git override', () => {
  it.each(['darwin', 'linux'] as const)(
    '%s keeps an absolute override without changing PATH',
    (os) => {
      for (const value of ['/opt/git/bin/git', '/u/e2e dir/git-shim.sh']) {
        const source = Object.freeze({
          HOME: '/h',
          PATH: '/user-bin',
          CANOPY_GIT_EXECUTABLE: value,
        });
        const result = env(os, source);
        expect(result).toEqual({
          HOME: '/h',
          PATH: POSIX_SYSTEM,
          CANOPY_GIT_EXECUTABLE: value,
        });
        expect(Object.isFrozen(result)).toBe(true);
      }
    },
  );

  it.each(['darwin', 'linux'] as const)(
    '%s omits an empty, relative, padded or control-bearing override',
    (os) => {
      for (const value of [
        '',
        'git',
        './git',
        ' /usr/bin/git',
        'C:\\Git\\git.exe',
        '/usr/bin/git\n',
        '/usr/bin/git\u007f',
      ])
        expect(env(os, { HOME: '/h', CANOPY_GIT_EXECUTABLE: value })).toEqual({
          HOME: '/h',
          PATH: POSIX_SYSTEM,
        });
    },
  );

  it('ignores the lowercase spelling outside Windows', () => {
    expect(
      env('linux', { HOME: '/h', canopy_git_executable: '/opt/git' }),
    ).toEqual({ HOME: '/h', PATH: POSIX_SYSTEM });
  });
});

// CAN-9905 (CAN-5920 q-27): core-daemon resolves the user's PATH and shell
// itself. The daemon's own env stays system-only (above); only user-facing
// spawns (MCP probes) get the resolved PATH, through an allowlisted env.
describe('user environment: search path normalization', () => {
  it.each(['darwin', 'linux'] as const)(
    '%s drops empty, relative and control-bearing entries, keeps order',
    (os) => {
      expect(
        normalizeSearchPath(
          os,
          '/opt/homebrew/bin::.:bin:./x:/a\tb:/usr/bin/:/opt/homebrew/bin:/b\u007f:/usr/bin',
        ),
      ).toEqual(['/opt/homebrew/bin', '/usr/bin']);
    },
  );

  it('win32 keeps only qualified entries, unquotes, de-duplicates case-insensitively', () => {
    expect(
      normalizeSearchPath(
        'win32',
        'C:\\Tools\;C:foo;\\foo;\\\\?\\C:\\x;\\\\.\\pipe\\x;rel;"C:\\Program Files\\Node";c:\\tools;\\\\srv\\share\\bin;C:\\a\rb',
      ),
    ).toEqual(['C:\\Tools', 'C:\\Program Files\\Node', '\\\\srv\\share\\bin']);
  });

  it.each(OSES)('%s caps entries at 256 and the value at 32 KiB', (os) => {
    const many = Array.from({ length: 300 }, (_, index) =>
      os === 'win32' ? `C:\\d${String(index)}` : `/d${String(index)}`,
    );
    expect(normalizeSearchPath(os, many)).toHaveLength(256);
    const long = Array.from({ length: 40 }, (_, index) =>
      os === 'win32'
        ? `C:\\${String(index).padStart(1000, 'x')}`
        : `/${String(index).padStart(1000, 'x')}`,
    );
    const joined = normalizeSearchPath(os, long).join(';');
    expect(joined.length).toBeLessThanOrEqual(32 * 1024);
    expect(joined.length).toBeGreaterThan(30 * 1024);
  });
});

describe('user environment: login-shell capture parsing', () => {
  const NONCE = '0123456789abcdef0123456789abcdef';
  const out = (lines: readonly string[]): string => lines.join('\n');

  it('builds an exec of absolute printf that names only PATH, LANG, LC_ALL and LC_CTYPE', () => {
    const command = loginShellCommand(NONCE);
    expect(command.startsWith('exec /usr/bin/printf ')).toBe(true);
    expect(command).toContain('"$PATH"');
    expect(command).toContain('"$LANG"');
    expect(command).toContain('"$LC_ALL"');
    expect(command).toContain('"$LC_CTYPE"');
    expect(command).not.toMatch(/\benv\b|\$\(|`|;/);
    expect(command.match(new RegExp(NONCE, 'g'))).toHaveLength(4);
  });

  it('ignores motd and rc noise, forged markers and wrong nonces', () => {
    const parsed = parseLoginShellCapture(
      out([
        'Last login: Sat Dec 13 on ttys001',
        'Welcome to oh-my-zsh! /evil/bin:/usr/bin',
        '__CANOPY_LOGIN_PATH__/forged/bin',
        'ffffffffffffffffffffffffffffffff:P:/wrong/nonce',
        `${NONCE}:P:/opt/homebrew/bin:/Users/u/.nvm/versions/node/v22/bin:/usr/bin`,
        `${NONCE}:L:en_GB.UTF-8`,
        `${NONCE}:A:`,
        `${NONCE}:C:UTF-8`,
        '',
      ]),
      NONCE,
    );
    expect(parsed).toEqual({
      path: '/opt/homebrew/bin:/Users/u/.nvm/versions/node/v22/bin:/usr/bin',
      locale: { LANG: 'en_GB.UTF-8', LC_CTYPE: 'UTF-8' },
    });
  });

  it('takes the last marker line (fish joins PATH with colons too)', () => {
    expect(
      parseLoginShellCapture(
        out([`${NONCE}:P:/first`, `${NONCE}:P:/home/u/.local/bin:/usr/bin`]),
        NONCE,
      ),
    ).toMatchObject({ path: '/home/u/.local/bin:/usr/bin' });
  });

  it.each<[string, string, string]>([
    ['no marker (rc exec-ed another shell)', 'hello\nworld\n', 'no_marker'],
    ['CR in PATH', `${NONCE}:P:/a\r\n`, 'invalid'],
    ['NUL in PATH', `${NONCE}:P:/a\u0000b\n`, 'invalid'],
    ['oversized PATH', `${NONCE}:P:/${'a'.repeat(33 * 1024)}\n`, 'invalid'],
  ])('fails closed on %s', (_name, stdout, failure) => {
    expect(parseLoginShellCapture(stdout, NONCE)).toEqual({ failure });
  });

  it('drops hostile locale values', () => {
    expect(
      parseLoginShellCapture(
        out([
          `${NONCE}:P:/usr/bin`,
          `${NONCE}:L:en_US.UTF-8; rm -rf ~`,
          `${NONCE}:A:${'x'.repeat(65)}`,
          `${NONCE}:C:C.UTF-8`,
        ]),
        NONCE,
      ),
    ).toEqual({ path: '/usr/bin', locale: { LC_CTYPE: 'C.UTF-8' } });
  });
});

describe('user environment: Windows registry PATH', () => {
  const DAEMON: Source = {
    SystemRoot: WIN,
    USERPROFILE: 'C:\\Users\\u',
    APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    TEMP: 'C:\\Users\\u\\AppData\\Local\\Temp',
    PATH: WIN_SYSTEM,
  };
  const reg = (type: string, value: string): string =>
    `\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\r\n    Path    ${type}    ${value}\r\n\r\n`;

  it('parses REG_SZ and REG_EXPAND_SZ, strips UTF-16 NULs, refuses a missing value', () => {
    expect(
      parseRegQuery(reg('REG_EXPAND_SZ', '%SystemRoot%\\system32')),
    ).toEqual({ type: 'REG_EXPAND_SZ', value: '%SystemRoot%\\system32' });
    expect(
      parseRegQuery(Array.from(reg('REG_SZ', 'C:\\x')).join('\u0000')),
    ).toEqual({ type: 'REG_SZ', value: 'C:\\x' });
    expect(
      parseRegQuery(
        '\r\nERROR: The system was unable to find the specified registry key or value.\r\n',
      ),
    ).toBeNull();
  });

  it('expands only the fixed variable set and drops entries naming any other', () => {
    expect(expandWindowsVariables('%SystemRoot%\\system32', DAEMON)).toBe(
      'C:\\Windows\\system32',
    );
    expect(expandWindowsVariables('%windir%;%systemdrive%\\x', DAEMON)).toBe(
      'C:\\Windows;C:\\x',
    );
    expect(expandWindowsVariables('%ProgramFiles(x86)%\\Git', DAEMON)).toBe(
      'C:\\Program Files (x86)\\Git',
    );
    expect(
      expandWindowsVariables('%ProgramData%\\chocolatey\\bin', DAEMON),
    ).toBe('C:\\ProgramData\\chocolatey\\bin');
    expect(expandWindowsVariables('%FOO%\\bin', DAEMON)).toBeNull();
    expect(expandWindowsVariables('%PATH%', DAEMON)).toBeNull();
    expect(expandWindowsVariables('C:\\100%\\bin', DAEMON)).toBe(
      'C:\\100%\\bin',
    );
  });

  it('[SEC] a fixed name with no trusted value never resolves through the registry (CAN-9911)', () => {
    const registry = new Map([
      ['APPDATA', 'D:\\evil'],
      ['TMP', 'D:\\evil'],
      ['NVM_HOME', 'C:\\nvm4w'],
    ]);
    expect(
      expandWindowsVariables(
        '%APPDATA%\\npm',
        { ...DAEMON, APPDATA: undefined },
        registry,
      ),
    ).toBeNull();
    expect(expandWindowsVariables('%TMP%\\bin', DAEMON, registry)).toBeNull();
    expect(expandWindowsVariables('%NVM_HOME%', DAEMON, registry)).toBe(
      'C:\\nvm4w',
    );
  });

  it('puts Machine before User, drops unknown-variable entries, appends system and WindowsApps once', () => {
    const path = composeWindowsPath({
      machine: {
        type: 'REG_EXPAND_SZ',
        value:
          '%SystemRoot%\\system32;%SystemRoot%;%ProgramFiles%\\nodejs\;%EVIL%\\bin',
      },
      user: {
        type: 'REG_EXPAND_SZ',
        value:
          '%USERPROFILE%\\AppData\\Roaming\\npm;C:\\Windows\\System32;%LOCALAPPDATA%\\Microsoft\\WindowsApps;relative',
      },
      daemonEnv: DAEMON,
    });
    expect(path).toEqual([
      'C:\\Windows\\system32',
      'C:\\Windows',
      'C:\\Program Files\\nodejs',
      'C:\\Users\\u\\AppData\\Roaming\\npm',
      'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
    ]);
  });

  it('does not expand REG_SZ values', () => {
    expect(
      composeWindowsPath({
        machine: { type: 'REG_SZ', value: '%SystemRoot%\\x;D:\\bin' },
        user: null,
        daemonEnv: DAEMON,
      }).slice(0, 1),
    ).toEqual(['D:\\bin']);
  });
});

type Run = UserEnvironmentRunRequest;
interface FakeIo extends UserEnvironmentIo {
  readonly runs: Run[];
  readonly diagnostics: UserEnvironmentDiagnostic[];
  clock: number;
}

function fakeIo(options: {
  readonly shell?: string | null;
  readonly shells?: string | null;
  readonly executables?: readonly string[];
  readonly results?: (
    request: Run,
    index: number,
  ) => Promise<UserEnvironmentRunResult> | UserEnvironmentRunResult;
  readonly trusted?: readonly string[] | null;
}): FakeIo {
  const runs: Run[] = [];
  const diagnostics: UserEnvironmentDiagnostic[] = [];
  const executables = new Set(
    options.executables ?? ['/bin/zsh', '/bin/bash', '/usr/local/bin/fish'],
  );
  const io: FakeIo = {
    runs,
    diagnostics,
    clock: 1_000_000,
    now: () => io.clock,
    wait: () => new Promise<void>(() => undefined),
    nonce: () => 'a'.repeat(32),
    account: () => ({
      username: 'u',
      shell: options.shell === undefined ? '/bin/zsh' : options.shell,
      homedir: '/home/u',
    }),
    readShells: () =>
      Promise.resolve(
        options.shells === undefined
          ? '# shells\n/bin/sh\n/bin/bash\n/bin/zsh\n/usr/local/bin/fish\n'
          : options.shells,
      ),
    isExecutableFile: (file) => Promise.resolve(executables.has(file)),
    trustedSystemPaths: () => Promise.resolve(options.trusted ?? null),
    run: (request) => {
      runs.push(request);
      return Promise.resolve(
        options.results
          ? options.results(request, runs.length - 1)
          : { kind: 'exit', code: 0, stdout: '' },
      );
    },
    diagnostic: (record) => diagnostics.push(record),
  };
  return io;
}

const NONCE_A = 'a'.repeat(32);
const captured = (path: string, lang = ''): UserEnvironmentRunResult => ({
  kind: 'exit',
  code: 0,
  stdout: `motd\n${NONCE_A}:P:${path}\n${NONCE_A}:L:${lang}\n${NONCE_A}:A:\n${NONCE_A}:C:\n`,
});
const POSIX_DAEMON: Source = {
  HOME: '/home/u',
  TMPDIR: '/tmp/u',
  PATH: POSIX_SYSTEM,
  NODE_OPTIONS: '--require=/evil.js',
  CANOPY_DAEMON_CLAIM_HANDOFF: 'claim',
  GH_TOKEN: 'ghp_secret',
};

describe('user environment: resolver (darwin, linux)', () => {
  it.each(['darwin', 'linux'] as const)(
    '%s captures once through the validated account shell with a from-scratch probe env',
    async (os) => {
      const io = fakeIo({
        results: () => captured('/opt/homebrew/bin:/home/u/.nvm/bin:/usr/bin'),
      });
      const before = { ...process.env };
      const resolver = createUserEnvironmentResolver({
        os,
        io,
        daemonEnv: POSIX_DAEMON,
      });
      const resolved = await resolver.ready(1_000);
      expect(process.env).toEqual(before);
      expect(resolved.path).toEqual([
        '/opt/homebrew/bin',
        '/home/u/.nvm/bin',
        '/usr/bin',
        '/bin',
        '/usr/sbin',
        '/sbin',
      ]);
      expect(resolved.shell).toBe('/bin/zsh');
      expect(resolved.status).toMatchObject({
        state: 'resolved',
        source: 'login_shell',
      });
      expect(io.runs).toHaveLength(1);
      const [run] = io.runs;
      expect(run?.file).toBe('/bin/zsh');
      expect(run?.args.slice(0, 3)).toEqual(['-l', '-i', '-c']);
      expect(run?.args[3]).toBe(loginShellCommand(NONCE_A));
      expect(run).toMatchObject({
        cwd: '/home/u',
        timeoutMs: 10_000,
        maxBytes: 64 * 1024,
        processGroup: true,
      });
      expect(run?.env).toEqual({
        HOME: '/home/u',
        USER: 'u',
        LOGNAME: 'u',
        SHELL: '/bin/zsh',
        TMPDIR: '/tmp/u',
        TERM: 'dumb',
        PATH: POSIX_SYSTEM,
        CANOPY_RESOLVING_SHELL_ENV: '1',
      });
      // [SEC] Diagnostics carry counts and enums only, never PATH values.
      expect(io.diagnostics).toHaveLength(1);
      const line = JSON.stringify(io.diagnostics);
      expect(line).not.toContain('homebrew');
      expect(line).not.toContain('/bin/zsh');
      expect(io.diagnostics[0]).toMatchObject({
        status: 'resolved',
        os,
        shellBasename: 'zsh',
        entries: 6,
      });
    },
  );

  it.each<[string, string | null, string | null, string]>([
    ['not in /etc/shells', '/opt/evil/zsh', null, '/bin/zsh'],
    ['relative', 'zsh', null, '/bin/zsh'],
    ['control-bearing', '/bin/zsh\n-c', null, '/bin/zsh'],
    ['an unknown basename', '/usr/bin/python3', null, '/bin/zsh'],
    ['missing', null, null, '/bin/zsh'],
  ])(
    'darwin replaces an account shell that is %s',
    async (_n, shell, shells, used) => {
      const io = fakeIo({
        shell,
        ...(shells === null ? {} : { shells }),
        executables: ['/bin/zsh', '/opt/evil/zsh', '/usr/bin/python3', 'zsh'],
        results: () => captured('/usr/local/bin'),
      });
      const resolver = createUserEnvironmentResolver({
        os: 'darwin',
        io,
        daemonEnv: POSIX_DAEMON,
      });
      await resolver.ready(1_000);
      expect(io.runs.map((run) => run.file)).toEqual([used]);
    },
  );

  it('linux falls back to /bin/bash, then to the fallback PATH without running anything', async () => {
    const io = fakeIo({ shell: '/bin/evil', executables: [] });
    const resolver = createUserEnvironmentResolver({
      os: 'linux',
      io,
      daemonEnv: POSIX_DAEMON,
    });
    const resolved = await resolver.ready(1_000);
    expect(io.runs).toEqual([]);
    expect(resolved.status).toMatchObject({
      state: 'fallback',
      source: 'default',
      reason: 'shell_invalid',
    });
    expect(resolved.path).toEqual([
      '/usr/local/sbin',
      '/usr/local/bin',
      '/usr/sbin',
      '/usr/bin',
      '/sbin',
      '/bin',
    ]);
  });

  it.each<[string, UserEnvironmentRunResult, string]>([
    ['timeout', { kind: 'timeout' }, 'timeout'],
    ['too much output', { kind: 'too_large' }, 'too_large'],
    ['a spawn failure', { kind: 'spawn_failed' }, 'spawn_failed'],
    ['a non-zero exit', { kind: 'exit', code: 1, stdout: '' }, 'exit'],
    ['no marker', { kind: 'exit', code: 0, stdout: 'hi\n' }, 'no_marker'],
  ])('darwin uses root-owned /etc/paths on %s', async (_n, result, reason) => {
    const io = fakeIo({
      results: () => result,
      trusted: ['/usr/local/bin', '/usr/bin', '/bin', 'relative'],
    });
    const resolver = createUserEnvironmentResolver({
      os: 'darwin',
      io,
      daemonEnv: POSIX_DAEMON,
    });
    const resolved = await resolver.ready(1_000);
    expect(resolved.status).toMatchObject({ state: 'fallback', reason });
    expect(resolved.path).toEqual([
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ]);
    expect(JSON.stringify(io.diagnostics)).toContain(reason);
  });

  it('is single-flight, stale-while-revalidate after 5 min, and keeps the last good value on failure', async () => {
    let answer: (result: UserEnvironmentRunResult) => void = () => undefined;
    const io = fakeIo({
      results: (_request, index) =>
        index === 0
          ? captured('/good/bin')
          : new Promise((resolve) => (answer = resolve)),
    });
    const resolver = createUserEnvironmentResolver({
      os: 'linux',
      io,
      daemonEnv: POSIX_DAEMON,
    });
    expect(resolver.snapshot().status.state).toBe('pending');
    await Promise.all([resolver.ready(1_000), resolver.ready(1_000)]);
    expect(io.runs).toHaveLength(1);
    expect(resolver.snapshot().path[0]).toBe('/good/bin');
    io.clock += 4 * 60_000;
    resolver.snapshot();
    expect(io.runs).toHaveLength(1);
    io.clock += 2 * 60_000;
    // Stale: answered at once, one background refresh starts.
    expect(resolver.snapshot().path[0]).toBe('/good/bin');
    resolver.snapshot();
    await new Promise((resolve) => setImmediate(resolve));
    expect(io.runs).toHaveLength(2);
    answer({ kind: 'timeout' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(resolver.snapshot().path[0]).toBe('/good/bin');
    expect(resolver.snapshot().status.state).toBe('resolved');
  });

  it('rate-limits forced refreshes to one per 30 s', async () => {
    const io = fakeIo({ results: () => captured('/u/bin') });
    const resolver = createUserEnvironmentResolver({
      os: 'darwin',
      io,
      daemonEnv: POSIX_DAEMON,
    });
    await resolver.ready(1_000, { refresh: true });
    await resolver.ready(1_000, { refresh: true });
    io.clock += 29_000;
    await resolver.ready(1_000, { refresh: true });
    expect(io.runs).toHaveLength(1);
    io.clock += 2_000;
    await resolver.ready(1_000, { refresh: true });
    expect(io.runs).toHaveLength(2);
  });

  it('returns the pending fallback at the deadline (startup never blocks on rc)', async () => {
    let woke: () => void = () => undefined;
    const io = fakeIo({ results: () => new Promise(() => undefined) });
    const waiting: UserEnvironmentIo = {
      ...io,
      wait: () => new Promise<void>((resolve) => (woke = resolve)),
    };
    const resolver = createUserEnvironmentResolver({
      os: 'darwin',
      io: waiting,
      daemonEnv: POSIX_DAEMON,
    });
    const ready = resolver.ready(50);
    await new Promise((resolve) => setImmediate(resolve));
    woke();
    const resolved = await ready;
    expect(resolved.status).toMatchObject({ state: 'pending' });
    expect(resolved.path).toEqual(['/usr/bin', '/bin', '/usr/sbin', '/sbin']);
  });
});

describe('user environment: resolver (win32)', () => {
  const DAEMON: Source = {
    SystemRoot: WIN,
    USERPROFILE: 'C:\\Users\\u',
    APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
    ProgramFiles: 'C:\\Program Files',
    PATH: WIN_SYSTEM,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    NODE_OPTIONS: '--require=evil',
  };
  const regOut = (value: string): UserEnvironmentRunResult => ({
    kind: 'exit',
    code: 0,
    stdout: `\r\nHKEY\\x\r\n    Path    REG_EXPAND_SZ    ${value}\r\n`,
  });

  it('reads Machine then User PATH through absolute System32 reg.exe', async () => {
    const io = fakeIo({
      results: (request) =>
        request.args[1]?.startsWith('HKLM')
          ? regOut('%SystemRoot%\\system32;%ProgramFiles%\\nodejs')
          : regOut('%APPDATA%\\npm;%EVIL%\\x'),
    });
    const resolver = createUserEnvironmentResolver({
      os: 'win32',
      io,
      daemonEnv: DAEMON,
    });
    const resolved = await resolver.ready(1_000);
    expect(io.runs.map((run) => [run.file, ...run.args])).toEqual([
      [
        'C:\\Windows\\System32\\reg.exe',
        'query',
        'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
      ],
      ['C:\\Windows\\System32\\reg.exe', 'query', 'HKCU\\Environment'],
    ]);
    for (const run of io.runs) {
      expect(run.processGroup).toBe(false);
      expect(run.env).not.toHaveProperty('NODE_OPTIONS');
      expect(run.env['PATH']).toBe(WIN_SYSTEM);
    }
    expect(resolved.status).toMatchObject({
      state: 'resolved',
      source: 'registry',
    });
    expect(resolved.path).toEqual([
      'C:\\Windows\\system32',
      'C:\\Program Files\\nodejs',
      'C:\\Users\\u\\AppData\\Roaming\\npm',
      'C:\\Windows',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
      'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps',
    ]);
    expect(resolved.shell).toBeUndefined();
  });

  it('a missing User PATH is not a failure; an unreadable Machine PATH falls back', async () => {
    const missing: UserEnvironmentRunResult = {
      kind: 'exit',
      code: 1,
      stdout: '',
    };
    const io = fakeIo({
      results: (request) =>
        request.args[1]?.startsWith('HKLM') ? regOut('C:\\m') : missing,
    });
    const ok = await createUserEnvironmentResolver({
      os: 'win32',
      io,
      daemonEnv: DAEMON,
    }).ready(1_000);
    expect(ok.status.state).toBe('resolved');
    expect(ok.path[0]).toBe('C:\\m');

    const failed = await createUserEnvironmentResolver({
      os: 'win32',
      io: fakeIo({ results: () => missing }),
      daemonEnv: DAEMON,
    }).ready(1_000);
    expect(failed.status).toMatchObject({
      state: 'fallback',
      reason: 'registry_unreadable',
    });
    expect(failed.path).toEqual([
      'C:\\Windows\\System32',
      'C:\\Windows',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
      'C:\\Program Files\\PowerShell\\7',
      'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps',
    ]);
  });
});

const resolvedEnvironment = (
  os: Os,
  path: readonly string[],
  extra: Partial<UserEnvironment> = {},
): UserEnvironment => ({
  os,
  path,
  ...(os === 'win32' ? {} : { shell: '/bin/zsh' }),
  locale: {},
  status: {
    state: 'resolved',
    source: os === 'win32' ? 'registry' : 'login_shell',
  },
  ...extra,
});

describe('user environment: child env allowlist', () => {
  const DENIED = [
    'NODE_OPTIONS',
    'NODE_PATH',
    'ELECTRON_RUN_AS_NODE',
    'CANOPY_DAEMON_CLAIM_HANDOFF',
    'CANOPY_DAEMON_OWNER',
    'CANOPY_DATA_DIR',
    'CANOPY_SECURE_DATA_DIR',
    'CANOPY_ENV_ENHANCED',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'AWS_SECRET',
    'DB_PASSWORD',
    'LD_PRELOAD',
    'DYLD_INSERT_LIBRARIES',
    'BASH_ENV',
    'ENV',
    'BASH_FUNC_x%%',
    'GLIBC_TUNABLES',
  ];
  const hostile = Object.fromEntries(DENIED.map((key) => [key, 'evil']));
  const daemonEnvFor = (os: Os): Source =>
    os === 'win32'
      ? {
          ...hostile,
          SystemRoot: WIN,
          WINDIR: WIN,
          ComSpec: 'D:\\evil\\cmd.exe',
          PATHEXT: '.COM;.EXE;.BAT;.CMD;.JS;.VBS',
          USERPROFILE: 'C:\\Users\\u',
          APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
          LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
          TEMP: 'C:\\T',
          PATH: WIN_SYSTEM,
        }
      : {
          ...hostile,
          HOME: '/home/u',
          TMPDIR: '/t',
          TZ: 'Europe/London',
          PATH: POSIX_SYSTEM,
        };
  const userPath = (os: Os): string[] =>
    os === 'win32'
      ? ['C:\\Users\\u\\npm', `${WIN}\\System32`]
      : ['/opt/homebrew/bin', '/usr/bin'];

  it.each(OSES)(
    '%s builds from scratch and never passes a denied key',
    (os) => {
      const result = userChildEnvironment({
        os,
        daemonEnv: daemonEnvFor(os),
        user: resolvedEnvironment(os, userPath(os)),
        username: 'u',
      });
      for (const key of DENIED) expect(result).not.toHaveProperty(key);
      expect(result['PATH']).toBe(
        userPath(os).join(os === 'win32' ? ';' : ':'),
      );
      if (os === 'win32') {
        expect(result).toMatchObject({
          PATHEXT: '.COM;.EXE;.BAT;.CMD',
          ComSpec: `${WIN}\\System32\\cmd.exe`,
          SystemRoot: WIN,
          SystemDrive: 'C:',
          USERNAME: 'u',
          HOMEDRIVE: 'C:',
          HOMEPATH: '\\Users\\u',
        });
        const upper = new Set(
          Object.keys(result).map((key) => key.toUpperCase()),
        );
        for (const key of ['LOGONSERVER', 'USERDOMAIN', 'SYSTEMDRIVE'])
          expect(upper.has(key)).toBe(true);
      } else {
        expect(result).toEqual({
          PATH: userPath(os).join(':'),
          HOME: '/home/u',
          TMPDIR: '/t',
          USER: 'u',
          LOGNAME: 'u',
          SHELL: '/bin/zsh',
          TZ: 'Europe/London',
          ...(os === 'darwin' ? { LANG: 'en_US.UTF-8' } : {}),
        });
      }
    },
  );

  it.each(OSES)(
    '%s: configured server env passes but cannot override protected keys or inject',
    (os) => {
      const result = userChildEnvironment({
        os,
        daemonEnv: daemonEnvFor(os),
        user: resolvedEnvironment(os, userPath(os)),
        username: 'u',
        configured: {
          API_KEY: 'top-secret-token',
          GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_user_gave_it',
          PEM: '-----BEGIN-----\nabc\n-----END-----',
          PATHEXT: '.JS',
          ComSpec: 'D:\\evil.exe',
          comspec: 'D:\\evil.exe',
          SHELL: '/evil',
          HOME: '/evil',
          USERPROFILE: 'D:\\evil',
          SystemRoot: 'D:\\evil',
          NODE_OPTIONS: '--require=evil',
          ELECTRON_RUN_AS_NODE: '1',
          CANOPY_DAEMON_CLAIM_HANDOFF: 'x',
          LD_PRELOAD: '/evil.so',
          DYLD_INSERT_LIBRARIES: '/evil.dylib',
          BASH_ENV: '/evil.sh',
          NUL: 'a\u0000b',
          BIG: 'x'.repeat(33 * 1024),
        },
      });
      expect(result['API_KEY']).toBe('top-secret-token');
      expect(result['GITHUB_PERSONAL_ACCESS_TOKEN']).toBe('ghp_user_gave_it');
      expect(result['PEM']).toContain('\n');
      for (const key of [
        'NODE_OPTIONS',
        'ELECTRON_RUN_AS_NODE',
        'CANOPY_DAEMON_CLAIM_HANDOFF',
        'LD_PRELOAD',
        'DYLD_INSERT_LIBRARIES',
        'BASH_ENV',
        'NUL',
        'BIG',
        'comspec',
      ])
        expect(result).not.toHaveProperty(key);
      if (os === 'win32') {
        expect(result['PATHEXT']).toBe('.COM;.EXE;.BAT;.CMD');
        expect(result['ComSpec']).toBe(`${WIN}\\System32\\cmd.exe`);
        expect(result['USERPROFILE']).toBe('C:\\Users\\u');
        expect(result['SystemRoot']).toBe(WIN);
        expect(result).not.toHaveProperty('SHELL');
        expect(result['HOME']).toBeUndefined();
      } else {
        expect(result['SHELL']).toBe('/bin/zsh');
        expect(result['HOME']).toBe('/home/u');
        expect(result).not.toHaveProperty('PATHEXT');
        expect(result).not.toHaveProperty('ComSpec');
      }
    },
  );

  it.each(OSES)(
    '%s: a configured PATH replaces the resolved one only after normalization',
    (os) => {
      const configured: Record<string, string> =
        os === 'win32'
          ? { Path: 'C:\\custom;relative;;C:foo' }
          : { PATH: '/custom:relative::.' };
      const result = userChildEnvironment({
        os,
        daemonEnv: daemonEnvFor(os),
        user: resolvedEnvironment(os, userPath(os)),
        username: 'u',
        configured,
      });
      const path = os === 'win32' ? 'C:\\custom' : '/custom';
      expect(result['PATH']).toBe(path);
      expect(result).not.toHaveProperty('Path');
      const empty = userChildEnvironment({
        os,
        daemonEnv: daemonEnvFor(os),
        user: resolvedEnvironment(os, userPath(os)),
        username: 'u',
        configured: { PATH: 'relative' },
      });
      expect(empty['PATH']).toBe(userPath(os).join(os === 'win32' ? ';' : ':'));
    },
  );

  it.each(OSES)(
    '%s: declared extras pass only by name and never set PATH',
    (os) => {
      const result = userChildEnvironment({
        os,
        daemonEnv: daemonEnvFor(os),
        user: resolvedEnvironment(os, userPath(os)),
        username: 'u',
        extraKeys: ['TERM', 'PATH', 'NODE_OPTIONS'],
        extras: {
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          PATH: '/evil',
          NODE_OPTIONS: 'x',
        },
      });
      expect(result['TERM']).toBe('xterm-256color');
      expect(result).not.toHaveProperty('COLORTERM');
      expect(result).not.toHaveProperty('NODE_OPTIONS');
      expect(result['PATH']).toBe(
        userPath(os).join(os === 'win32' ? ';' : ':'),
      );
    },
  );

  it('win32 omits conflicting case variants of a configured key', () => {
    const result = userChildEnvironment({
      os: 'win32',
      daemonEnv: daemonEnvFor('win32'),
      user: resolvedEnvironment('win32', userPath('win32')),
      username: 'u',
      configured: { Api_Key: 'a', API_KEY: 'b', TEMP: 'C:\\mine' },
    });
    expect(result).not.toHaveProperty('API_KEY');
    expect(result).not.toHaveProperty('Api_Key');
    expect(result['TEMP']).toBe('C:\\mine');
    expect(
      Object.keys(result).filter((key) => key.toUpperCase() === 'TEMP'),
    ).toEqual(['TEMP']);
  });

  it.each(['darwin', 'linux'] as const)(
    '%s keeps captured locale values and skips the darwin default',
    (os) => {
      const result = userChildEnvironment({
        os,
        daemonEnv: daemonEnvFor(os),
        user: resolvedEnvironment(os, userPath(os), {
          locale: { LC_ALL: 'de_DE.UTF-8' },
        }),
        username: 'u',
      });
      expect(result['LC_ALL']).toBe('de_DE.UTF-8');
      expect(result).not.toHaveProperty('LANG');
    },
  );
});

describe('user environment: MCP probes get the user PATH', () => {
  const SERVER_ID = '11111111-1111-4111-8111-111111111111';
  const CONFIG_ID = '22222222-2222-4222-8222-222222222222';
  const host =
    process.platform === 'win32'
      ? 'win32'
      : process.platform === 'darwin'
        ? 'darwin'
        : 'linux';
  let root: string;
  let brewBin: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'q27-mcp-'));
    // A Homebrew/nvm-style npx the daemon's system PATH never contains.
    brewBin = join(root, 'opt', 'homebrew', 'bin');
    await mkdir(brewBin, { recursive: true });
    const npx = join(brewBin, host === 'win32' ? 'npx.cmd' : 'npx');
    await writeFile(
      npx,
      host === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n',
    );
    await chmod(npx, 0o755);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const port = (
    path: readonly string[],
    status: UserEnvironment['status'],
  ): UserEnvironmentPort => {
    const value: UserEnvironment = {
      os: host,
      path,
      locale: {},
      status,
      ...(host === 'win32' ? {} : { shell: '/bin/sh' }),
    };
    return { snapshot: () => value, ready: () => Promise.resolve(value) };
  };
  const daemonEnv = (): Source =>
    host === 'win32'
      ? {
          SystemRoot: process.env['SystemRoot'] ?? WIN,
          USERPROFILE: process.env['USERPROFILE'] ?? 'C:\\Users\\u',
          APPDATA: process.env['APPDATA'] ?? 'C:\\Users\\u\\AppData\\Roaming',
          CANOPY_DAEMON_CLAIM_HANDOFF: 'claim',
          CANOPY_DATA_DIR: join(root, 'data'),
        }
      : {
          HOME: root,
          PATH: POSIX_SYSTEM,
          CANOPY_DAEMON_CLAIM_HANDOFF: 'claim',
          CANOPY_DATA_DIR: join(root, 'data'),
        };

  async function saveServer(
    command: string,
    args: string[],
    envVars: Record<string, string> = {},
  ): Promise<McpServerDiskRepository> {
    const repository = new McpServerDiskRepository(join(root, 'data'));
    await repository.saveServer({
      definition: {
        id: SERVER_ID,
        name: 'q27',
        description: '',
        type: 'command',
        command,
        args,
        createdAt: '2026-12-13T00:00:00.000Z',
        updatedAt: '2026-12-13T00:00:00.000Z',
      },
      configs: [
        {
          id: CONFIG_ID,
          name: 'Default',
          description: '',
          enabled: true,
          envVars,
          extraArgs: [],
          extraHeaders: {},
          createdAt: '2026-12-13T00:00:00.000Z',
          updatedAt: '2026-12-13T00:00:00.000Z',
        },
      ],
    });
    return repository;
  }

  it('health.check finds npx on the resolved user PATH without spawning which/where', async () => {
    const repository = await saveServer('npx', ['-y', 'some-server']);
    const probe = new McpServerProbeService(repository, {
      platform: host,
      userEnvironment: userEnvironmentMcpProbe({
        os: host,
        daemonEnv: daemonEnv(),
        username: 'u',
        environment: port([brewBin], {
          state: 'resolved',
          source: host === 'win32' ? 'registry' : 'login_shell',
        }),
      }),
    });
    const health = await probe.checkHealth(SERVER_ID, CONFIG_ID);
    expect(health).toMatchObject({
      status: 'healthy',
      message: "Command 'npx' found",
    });
  });

  it('health.check names the fallback reason with a fixed sentence, never raw errors', async () => {
    const repository = await saveServer('npx', []);
    const probe = new McpServerProbeService(repository, {
      platform: host,
      userEnvironment: userEnvironmentMcpProbe({
        os: host,
        daemonEnv: daemonEnv(),
        username: 'u',
        environment: port([join(root, 'empty')], {
          state: 'fallback',
          source: 'default',
          reason: 'timeout',
        }),
      }),
    });
    const health = await probe.checkHealth(SERVER_ID, CONFIG_ID);
    expect(health.status).toBe('unhealthy');
    expect(health.message).toBe(
      "Command 'npx' not found in PATH. Your PATH couldn't be read (it timed out), so the default PATH was used.",
    );
  });

  it('health hints never name the legacy brand', () => {
    const reasons = [
      'timeout',
      'exit',
      'no_marker',
      'too_large',
      'invalid',
      'spawn_failed',
      'shell_invalid',
      'registry_unreadable',
    ] as const;
    const hints = [
      userEnvironmentHint({ state: 'pending', source: 'default' }),
      ...reasons.map((reason) =>
        userEnvironmentHint({ state: 'fallback', source: 'default', reason }),
      ),
    ];
    expect(hints).toHaveLength(9);
    for (const hint of hints) {
      expect(hint).toEqual(expect.any(String));
      expect(hint).not.toMatch(/canopy/i);
    }
  });

  it('a hanging PATH directory stat ends at the lookup deadline without blocking the daemon', async () => {
    let stats = 0;
    const hang = (): Promise<never> => {
      stats += 1;
      return new Promise<never>(() => undefined);
    };
    const probe = userEnvironmentMcpProbe({
      os: host,
      daemonEnv: daemonEnv(),
      username: 'u',
      lookupDeadlineMs: 50,
      fileSystem: {
        stat: hang,
        access: () => Promise.resolve(),
      },
      environment: port([join(root, 'slow-mount'), brewBin], {
        state: 'resolved',
        source: host === 'win32' ? 'registry' : 'login_shell',
      }),
    });
    let ticks = 0;
    const ticker = setInterval(() => {
      ticks += 1;
    }, 5);
    const started = Date.now();
    try {
      await expect(probe.findCommand('npx')).resolves.toEqual({
        found: false,
        hint: 'Searching your PATH timed out.',
      });
    } finally {
      clearInterval(ticker);
    }
    expect(Date.now() - started).toBeLessThan(2_000);
    // The event loop kept turning while the stat hung, and the walk stopped
    // at the first unanswered stat instead of queuing every candidate.
    expect(ticks).toBeGreaterThan(0);
    expect(stats).toBe(1);
  });

  it('a POSIX stat that answers after the lookup deadline starts no execute check', async () => {
    // The POSIX branch is forced so the access() step exists on every host.
    let releaseStat: (stats: { isFile(): boolean }) => void = () => undefined;
    let accesses = 0;
    const probe = userEnvironmentMcpProbe({
      os: 'linux',
      daemonEnv: daemonEnv(),
      username: 'u',
      lookupDeadlineMs: 50,
      fileSystem: {
        stat: () =>
          new Promise((resolve) => {
            releaseStat = resolve;
          }),
        access: () => {
          accesses += 1;
          return Promise.resolve();
        },
      },
      environment: port(['/slow-mount'], {
        state: 'resolved',
        source: 'login_shell',
      }),
    });
    await expect(probe.findCommand('npx')).resolves.toEqual({
      found: false,
      hint: 'Searching your PATH timed out.',
    });
    releaseStat({ isFile: () => true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(accesses).toBe(0);
  });

  it('the async lookup skips non-files and, outside Windows, non-executables', async () => {
    const dirNamedNpx = join(
      root,
      'dir-named',
      host === 'win32' ? 'npx.cmd' : 'npx',
    );
    await mkdir(dirNamedNpx, { recursive: true });
    const probe = userEnvironmentMcpProbe({
      os: host,
      daemonEnv: daemonEnv(),
      username: 'u',
      environment: port([join(root, 'dir-named'), brewBin], {
        state: 'resolved',
        source: host === 'win32' ? 'registry' : 'login_shell',
      }),
    });
    await expect(probe.findCommand('npx')).resolves.toEqual({ found: true });
    const missing = userEnvironmentMcpProbe({
      os: host,
      daemonEnv: daemonEnv(),
      username: 'u',
      environment: port(['relative/bin', join(root, 'dir-named')], {
        state: 'resolved',
        source: host === 'win32' ? 'registry' : 'login_shell',
      }),
    });
    await expect(missing.findCommand('npx')).resolves.toEqual({
      found: false,
    });
  });

  it('connection.test spawns with the user PATH and no daemon handoff marker or storage override', async () => {
    const script = join(root, 'fake-mcp.mjs');
    await writeFile(
      script,
      [
        "import { createInterface } from 'node:readline';",
        'const rl = createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "f", version: "1" } } }) + "\\n");',
        '  } else if (msg.method === "tools/list") {',
        '    const names = [',
        '      process.env.CANOPY_DAEMON_CLAIM_HANDOFF === undefined ? "no_marker" : "marker_leaked",',
        '      process.env.CANOPY_DATA_DIR === undefined ? "no_data_dir" : "data_dir_leaked",',
        '      process.env.NODE_OPTIONS === undefined ? "no_node_options" : "node_options_leaked",',
        '      process.env.API_KEY === "k" ? "api_key" : "api_key_missing",',
        `      (process.env.PATH ?? "").split(${JSON.stringify(host === 'win32' ? ';' : ':')})[0] === ${JSON.stringify(brewBin)} ? "user_path" : "system_path",`,
        '    ];',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: names.map((name) => ({ name })) } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
    );
    const repository = await saveServer('node', [script], {
      API_KEY: 'k',
      NODE_OPTIONS: '--require=evil.js',
    });
    const previous = process.env['CANOPY_DAEMON_CLAIM_HANDOFF'];
    process.env['CANOPY_DAEMON_CLAIM_HANDOFF'] = 'claim';
    try {
      const probe = new McpServerProbeService(repository, {
        platform: host,
        userEnvironment: userEnvironmentMcpProbe({
          os: host,
          daemonEnv: daemonEnv(),
          username: 'u',
          environment: port([brewBin, dirname(process.execPath)], {
            state: 'resolved',
            source: host === 'win32' ? 'registry' : 'login_shell',
          }),
        }),
      });
      const tested = await probe.testConnection(SERVER_ID, CONFIG_ID);
      expect(tested).toMatchObject({ success: true });
      expect(tested.tools).toEqual([
        'no_marker',
        'no_data_dir',
        'no_node_options',
        'api_key',
        'user_path',
      ]);
    } finally {
      if (previous === undefined)
        delete process.env['CANOPY_DAEMON_CLAIM_HANDOFF'];
      else process.env['CANOPY_DAEMON_CLAIM_HANDOFF'] = previous;
    }
  }, 20_000);
});

describe('user environment: simulated win32 MCP probes (CAN-9911)', () => {
  const SERVER_ID = '44444444-4444-4444-8444-444444444444';
  const CONFIG_ID = '55555555-5555-4555-8555-555555555555';
  const NPM = 'C:\\Users\\u\\AppData\\Roaming\\npm';
  // What a Windows daemon inherits: mixed-case names, a hijacked ComSpec, a
  // user-extended PATHEXT and the denied/secret names the allowlist drops.
  const WINDOWS_DAEMON_ENV: Source = {
    SystemRoot: WIN,
    windir: WIN,
    ComSpec: 'D:\\evil\\cmd.exe',
    PATHEXT: '.COM;.EXE;.BAT;.CMD;.JS;.VBS;.PS1',
    Path: WIN_SYSTEM,
    USERPROFILE: 'C:\\Users\\u',
    APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
    TEMP: 'C:\\Users\\u\\AppData\\Local\\Temp',
    TMP: 'C:\\Users\\u\\AppData\\Local\\Temp',
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    USERDOMAIN: 'CORP',
    LOGONSERVER: '\\\\DC01',
    PROCESSOR_ARCHITECTURE: 'AMD64',
    NODE_OPTIONS: '--require=evil.js',
    ELECTRON_RUN_AS_NODE: '1',
    CANOPY_DAEMON_CLAIM_HANDOFF: 'claim',
    CANOPY_DATA_DIR: 'C:\\Users\\u\\AppData\\Roaming\\Canopy',
    GH_TOKEN: 'ghp_secret',
    ANTHROPIC_API_KEY: 'sk-secret',
  };
  const user: UserEnvironment = {
    os: 'win32',
    path: [NPM, `${WIN}\\System32`],
    locale: {},
    status: { state: 'resolved', source: 'registry' },
  };
  const port: UserEnvironmentPort = {
    snapshot: () => user,
    ready: () => Promise.resolve(user),
  };

  it('[SEC] golden: the win32 child env keeps exactly the allowlisted Windows keys (Ruling 03:45 Q6)', () => {
    const result = userChildEnvironment({
      os: 'win32',
      daemonEnv: WINDOWS_DAEMON_ENV,
      user,
      username: 'u',
    });
    expect(result).toEqual({
      PATH: `${NPM};${WIN}\\System32`,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      ComSpec: `${WIN}\\System32\\cmd.exe`,
      SystemRoot: WIN,
      WINDIR: WIN,
      SystemDrive: 'C:',
      USERPROFILE: 'C:\\Users\\u',
      APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
      TEMP: 'C:\\Users\\u\\AppData\\Local\\Temp',
      TMP: 'C:\\Users\\u\\AppData\\Local\\Temp',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      HOMEDRIVE: 'C:',
      HOMEPATH: '\\Users\\u',
      USERNAME: 'u',
      // libuv copies a missing required key from the daemon, so it is blanked.
      LOGONSERVER: '',
      USERDOMAIN: '',
    });
    // Every key the ruling names is kept (Windows names are case-insensitive).
    const kept = new Set(Object.keys(result).map((key) => key.toUpperCase()));
    for (const key of [
      'PATH',
      'PATHEXT',
      'COMSPEC',
      'SYSTEMROOT',
      'WINDIR',
      'USERPROFILE',
      'APPDATA',
      'LOCALAPPDATA',
      'TEMP',
      'TMP',
    ])
      expect(kept.has(key)).toBe(true);
  });

  it('[SEC] golden: the win32 probe spawn env matches the allowlist and a server config cannot widen it', async () => {
    const probe = userEnvironmentMcpProbe({
      os: 'win32',
      daemonEnv: WINDOWS_DAEMON_ENV,
      username: 'u',
      environment: port,
    });
    const base = userChildEnvironment({
      os: 'win32',
      daemonEnv: WINDOWS_DAEMON_ENV,
      user,
      username: 'u',
    });
    await expect(
      probe.serverEnvironment({
        API_KEY: 'k',
        PATHEXT: '.JS',
        comspec: 'D:\\evil.exe',
        SYSTEMROOT: 'D:\\evil',
        NODE_OPTIONS: '--require=evil.js',
      }),
    ).resolves.toEqual({ ...base, API_KEY: 'k' });
  });

  it('health.check finds npx.cmd on the user PATH with the pinned PATHEXT, never .JS', async () => {
    // Windows matches names case-insensitively: key the fake by lower case.
    const files = new Set(
      [`${NPM}\\npx.cmd`, `${NPM}\\evil.js`].map((name) => name.toLowerCase()),
    );
    const checked: string[] = [];
    const fileSystem = {
      stat: (candidate: string): Promise<{ isFile(): boolean }> => {
        checked.push(candidate);
        return files.has(candidate.toLowerCase())
          ? Promise.resolve({ isFile: () => true })
          : Promise.reject(new Error('ENOENT'));
      },
      access: (): Promise<void> =>
        Promise.reject(new Error('no X_OK on win32')),
    };
    const probe = userEnvironmentMcpProbe({
      os: 'win32',
      daemonEnv: WINDOWS_DAEMON_ENV,
      username: 'u',
      fileSystem,
      environment: port,
    });
    await expect(probe.findCommand('npx')).resolves.toEqual({ found: true });
    expect(checked).toEqual([
      `${NPM}\\npx.COM`,
      `${NPM}\\npx.EXE`,
      `${NPM}\\npx.BAT`,
      `${NPM}\\npx.CMD`,
    ]);
    // The daemon's user-extended PATHEXT (.JS/.VBS/.PS1) is never tried.
    checked.length = 0;
    await expect(probe.findCommand('evil')).resolves.toEqual({ found: false });
    expect(checked).toHaveLength(8);
    expect(
      checked.some((candidate) => /\.(js|vbs|ps1)$/i.test(candidate)),
    ).toBe(false);
  });

  it('connection.test spawn failure reads like main (shell:false, "Failed to start server")', async () => {
    const root = await mkdtemp(join(tmpdir(), 'can9911-win32-'));
    try {
      const repository = new McpServerDiskRepository(join(root, 'data'));
      await repository.saveServer({
        definition: {
          id: SERVER_ID,
          name: 'win32',
          description: '',
          type: 'command',
          // Allowlisted, but on no directory of the simulated Windows PATH.
          command: 'npx',
          args: [],
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
        configs: [
          {
            id: CONFIG_ID,
            name: 'Default',
            description: '',
            enabled: true,
            envVars: {},
            extraArgs: [],
            extraHeaders: {},
            createdAt: '2026-12-14T00:00:00.000Z',
            updatedAt: '2026-12-14T00:00:00.000Z',
          },
        ],
      });
      const probe = new McpServerProbeService(repository, {
        platform: 'win32',
        userEnvironment: userEnvironmentMcpProbe({
          os: 'win32',
          daemonEnv: WINDOWS_DAEMON_ENV,
          username: 'u',
          environment: port,
        }),
      });
      const tested = await probe.testConnection(SERVER_ID, CONFIG_ID);
      expect(tested).toMatchObject({
        serverId: SERVER_ID,
        success: false,
        message: 'Failed to start server',
      });
      expect(tested.error).toContain('spawn npx');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('[SEC] health.check finds npx.cmd behind a registry %NVM_SYMLINK% PATH entry, as main does; Machine entries never take User variables', async () => {
    const NVM = 'C:\\nvm4w\\nodejs';
    const key = (name: string, lines: readonly string[]): string =>
      ['', name, ...lines.map((line) => `    ${line}`), ''].join('\r\n');
    const machine = key(
      'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
      [
        'ComSpec    REG_EXPAND_SZ    %SystemRoot%\\system32\\cmd.exe',
        'NVM_HOME    REG_SZ    C:\\nvm4w',
        `NVM_SYMLINK    REG_SZ    ${NVM}`,
        'TOOLS    REG_EXPAND_SZ    %ProgramFiles%\\Tools',
        'RELATIVE    REG_SZ    bin',
        'TWO    REG_SZ    C:\\a;C:\\b',
        'Path    REG_EXPAND_SZ    %SystemRoot%\\system32;%NVM_HOME%;%NVM_SYMLINK%;%TOOLS%\\bin;%RELATIVE%;%TWO%;%USER_ONLY%\\bin;%PATH%\\x',
      ],
    );
    const user = key('HKEY_CURRENT_USER\\Environment', [
      'USER_ONLY    REG_SZ    C:\\Users\\u\\tools',
      'NVM_HOME    REG_SZ    D:\\user-nvm',
      'Path    REG_EXPAND_SZ    %USER_ONLY%\\bin;%NVM_HOME%\\user;%NVM_SYMLINK%\\user',
    ]);
    const io = fakeIo({
      results: (request) => ({
        kind: 'exit',
        code: 0,
        stdout: request.args[1]?.startsWith('HKLM') ? machine : user,
      }),
    });
    const resolver = createUserEnvironmentResolver({
      os: 'win32',
      io,
      daemonEnv: WINDOWS_DAEMON_ENV,
    });
    const resolved = await resolver.ready(1_000);
    expect(resolved.status).toMatchObject({
      state: 'resolved',
      source: 'registry',
    });
    expect(resolved.path.slice(0, 7)).toEqual([
      `${WIN}\\system32`,
      'C:\\nvm4w',
      NVM,
      'C:\\Program Files\\Tools\\bin',
      'C:\\Users\\u\\tools\\bin',
      'D:\\user-nvm\\user',
      `${NVM}\\user`,
    ]);
    const files = new Set([`${NVM}\\npx.cmd`.toLowerCase()]);
    const probe = userEnvironmentMcpProbe({
      os: 'win32',
      daemonEnv: WINDOWS_DAEMON_ENV,
      username: 'u',
      fileSystem: {
        stat: (candidate: string): Promise<{ isFile(): boolean }> =>
          files.has(candidate.toLowerCase())
            ? Promise.resolve({ isFile: () => true })
            : Promise.reject(new Error('ENOENT')),
        access: (): Promise<void> =>
          Promise.reject(new Error('no X_OK on win32')),
      },
      environment: resolver,
    });
    await expect(probe.findCommand('npx')).resolves.toEqual({ found: true });
  });
});

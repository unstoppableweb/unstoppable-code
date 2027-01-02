import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import type * as Util from 'node:util';
import type * as CorePlatform from '@canopy/core-platform';
import type { AcpClientOptions } from '@canopy/desktop-shared/node/acp';
import { verifyManagedExecutable } from '../../managed-runtime/verification';
import type { ProviderProcess } from '../../provider-process/spawn';
import type * as RuntimeArtifacts from '../runtime-artifacts';
import type { AntigravityRuntimeArtifact } from '../runtime-artifacts';
import { antigravityEnvironment, openAntigravityRuntime } from '../runtime';
import { ANTIGRAVITY_RUNTIME_VERSION } from '../runtime-metadata';
import {
  assertAntigravityExecutableUnchanged,
  antigravityExecutableIdentityForLaunch,
  assertAntigravityExecutableIdentity,
  verifyAntigravityExecutable,
} from '../runtime-integrity';

let mockPlatform: string | undefined;
jest.mock('@canopy/core-platform', () => {
  const actual = jest.requireActual<typeof CorePlatform>(
    '@canopy/core-platform',
  );
  return {
    ...actual,
    hostPlatformOperatingSystem: (): string =>
      mockPlatform ?? actual.hostPlatformOperatingSystem(),
    hostPlatformArchitecture: (): string =>
      mockPlatform === 'win32' ? 'x64' : actual.hostPlatformArchitecture(),
  };
});

let mockSignatureReport: string | undefined;
jest.mock('node:child_process', () => {
  const processes =
    jest.requireActual<typeof ChildProcess>('node:child_process');
  const util = jest.requireActual<typeof Util>('node:util');
  const real = util.promisify(processes.execFile);
  return {
    ...processes,
    execFile: Object.assign(processes.execFile.bind(processes), {
      [util.promisify.custom]: (
        command: string,
        args: readonly string[],
        options: ChildProcess.ExecFileOptions,
      ): Promise<unknown> =>
        mockSignatureReport !== undefined && /powershell\.exe$/i.test(command)
          ? Promise.resolve({ stdout: mockSignatureReport, stderr: '' })
          : real(command, args, options),
    }),
  };
});

let mockFsHook: ((call: string, path: unknown) => void) | undefined;
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  const hooked =
    <A extends [unknown, ...unknown[]], R>(
      call: string,
      method: (...args: A) => R,
    ) =>
    (...args: A): R => {
      mockFsHook?.(call, args[0]);
      return method(...args);
    };
  return {
    ...actual,
    lstat: hooked('lstat', actual.lstat),
    stat: hooked('stat', actual.stat),
    access: hooked('access', actual.access),
  };
});

let mockPinnedSha256: string | null | undefined;
jest.mock('../runtime-artifacts', () => {
  const actual = jest.requireActual<typeof RuntimeArtifacts>(
    '../runtime-artifacts',
  );
  return {
    ...actual,
    getAntigravityRuntimeArtifact: (
      ...args: Parameters<typeof actual.getAntigravityRuntimeArtifact>
    ): AntigravityRuntimeArtifact | undefined => {
      const artifact = actual.getAntigravityRuntimeArtifact(...args);
      if (mockPinnedSha256 === undefined || !artifact) return artifact;
      return mockPinnedSha256 === null
        ? undefined
        : { ...artifact, executableSha256: mockPinnedSha256 };
    },
  };
});

let mockConnect: ((options: AcpClientOptions) => unknown) | undefined;
jest.mock('@canopy/desktop-shared/node/acp', () => ({
  connectAcp: (options: AcpClientOptions): unknown => mockConnect?.(options),
}));

const windows = process.platform === 'win32';
const posixIt = windows ? it.skip : it;
const darwinIt = process.platform === 'darwin' ? it : it.skip;
const windowsIt = windows && process.arch === 'x64' ? it : it.skip;
if (windows) jest.setTimeout(60_000);

const UNSIGNED = /Google's signed release/;
const UNPINNED = `This Antigravity CLI isn't Google's ${ANTIGRAVITY_RUNTIME_VERSION} release. Install Antigravity CLI ${ANTIGRAVITY_RUNTIME_VERSION} from Settings.`;
const CHANGED = 'The Antigravity CLI changed during launch. Try again.';
const savedEnv = { ...process.env };
const sha256 = (contents: string | Buffer): string =>
  createHash('sha256').update(contents).digest('hex');

let root: string;
let file: string;
let marker: string;
let script: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'agy-integrity-')));
  file = join(root, windows ? 'agy.exe' : 'agy');
  marker = join(root, 'executed');
  script = `#!/bin/sh\n/usr/bin/touch '${marker}'\n`;
  writeFileSync(file, script, { mode: 0o755 });
});

afterEach(() => {
  mockPlatform = undefined;
  mockSignatureReport = undefined;
  mockFsHook = undefined;
  mockPinnedSha256 = undefined;
  mockConnect = undefined;
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

function pinnedLinux(contents = script): void {
  mockPlatform = 'linux';
  mockPinnedSha256 = sha256(contents);
}

type OpenOptions = Parameters<typeof openAntigravityRuntime>[0];
function open(
  executable: string,
  options: Partial<OpenOptions> = {},
): ReturnType<typeof openAntigravityRuntime> {
  process.env.ANTIGRAVITY_EXECUTABLE = executable;
  return openAntigravityRuntime({
    cwd: root,
    profile: join(root, 'profile'),
    spawnProcess: ({ command, reapDescendantGroups }) => {
      throw new Error(`spawned ${command} ${String(reapDescendantGroups)}`);
    },
    owner: { kind: 'discovery', id: 'runtime-integrity' },
    onUpdate: () => undefined,
    managedRootDir: join(root, 'no-managed-runtime'),
    ...options,
  });
}

describe('Antigravity executable integrity', () => {
  darwinIt('never runs a macOS file that Google did not sign', async () => {
    const link = join(root, 'linked');
    symlinkSync(file, link);
    const apple = join(root, 'apple');
    copyFileSync('/usr/bin/true', apple);
    const claimed = join(root, 'claimed');
    copyFileSync('/usr/bin/true', claimed);
    await promisify(execFile)('/usr/bin/codesign', [
      ...['--force', '--sign', '-', '--identifier', 'cli', claimed],
    ]);
    for (const refused of [file, link, apple, claimed])
      await expect(open(refused)).rejects.toThrow(UNSIGNED);
    expect(existsSync(marker)).toBe(false);
  });

  windowsIt('never runs a Windows file signed by someone else', async () => {
    const system = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '';
    copyFileSync(join(system, 'System32', 'where.exe'), file);
    mockPinnedSha256 = sha256(readFileSync(file));
    await expect(open(file)).rejects.toThrow(UNSIGNED);
  });

  posixIt('runs only the pinned build on Linux', async () => {
    const link = join(root, 'linked');
    symlinkSync(file, link);
    mockPlatform = 'linux';
    for (const refused of [file, link])
      await expect(open(refused)).rejects.toThrow(UNPINNED);
    pinnedLinux();
    await expect(open(link)).rejects.toThrow(`spawned ${file} true`);
    appendFileSync(file, '# one more byte\n');
    await expect(open(link)).rejects.toThrow(UNPINNED);
    mockPinnedSha256 = null;
    await expect(verifyAntigravityExecutable(file)).rejects.toThrow(UNPINNED);
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses every file on a platform it cannot check', async () => {
    mockPlatform = 'freebsd';
    await expect(open(file)).rejects.toThrow(/available on macOS and Linux/);
    await expect(verifyAntigravityExecutable(file)).rejects.toThrow(UNSIGNED);
  });

  it('accepts only Google’s own signature on Windows', async () => {
    mockPlatform = 'win32';
    mockPinnedSha256 = sha256(script);
    process.env.SystemRoot = 'C:\\Windows';
    const google = {
      status: 'Valid',
      type: 'Authenticode',
      subject: 'SERIALNUMBER=3582691\r\nC=US\r\nO=Google LLC\r\nCN=Google LLC',
    };
    const report = (changes: object): string =>
      `${JSON.stringify({ ...google, ...changes })}\r\n`;
    for (const refused of [
      '',
      'not json',
      '[]',
      report({ status: 'NotSigned' }),
      report({ status: 'HashMismatch' }),
      report({ type: 'Catalog' }),
      report({ subject: 'C=US\r\nO=Microsoft Corporation' }),
      report({ subject: 'C=US\r\nO=Google LLC' }),
      report({ subject: 'SERIALNUMBER=3582691\r\nC=US\r\nO=Google LLC.' }),
      report({ subject: 'SERIALNUMBER=3582691\r\nC=US\r\nCN=O=Google LLC' }),
      report({ subject: 7 }),
    ]) {
      mockSignatureReport = refused;
      const outcome = await verifyAntigravityExecutable(file).catch(String);
      expect([refused, outcome]).toEqual([
        refused,
        expect.stringMatching(UNSIGNED),
      ]);
    }
    mockSignatureReport = report({});
    await expect(verifyAntigravityExecutable(file)).resolves.toBe(file);
    const identity = await antigravityExecutableIdentityForLaunch(file);
    await assertAntigravityExecutableIdentity(file, identity);
    mockPinnedSha256 = sha256('another build');
    for (const launch of [
      (): Promise<unknown> => verifyAntigravityExecutable(file),
      (): Promise<unknown> => antigravityExecutableIdentityForLaunch(file),
      (): Promise<unknown> =>
        assertAntigravityExecutableIdentity(file, identity),
    ])
      await expect(launch()).rejects.toThrow(UNSIGNED);
  });

  posixIt('refuses to launch a verified file that was replaced', async () => {
    pinnedLinux();
    await expect(assertAntigravityExecutableUnchanged(file)).rejects.toThrow(
      CHANGED,
    );
    await verifyAntigravityExecutable(file);
    const confirmed = await antigravityExecutableIdentityForLaunch(file);
    await assertAntigravityExecutableIdentity(file, confirmed);
    const replacement = join(root, 'agy.new');
    writeFileSync(replacement, script, { mode: 0o755 });
    renameSync(replacement, file);
    await expect(assertAntigravityExecutableUnchanged(file)).rejects.toThrow(
      CHANGED,
    );
    await expect(verifyAntigravityExecutable(file)).resolves.toBe(file);
    await assertAntigravityExecutableUnchanged(file);
    await expect(
      assertAntigravityExecutableIdentity(file, confirmed),
    ).rejects.toThrow(CHANGED);
  });

  posixIt('does not trust a file that changed while checked', async () => {
    pinnedLinux(`${script}reinstalled\n`);
    mockFsHook = (call, path): void => {
      if (call !== 'lstat' || path !== file) return;
      mockFsHook = undefined;
      appendFileSync(file, 'reinstalled\n');
    };
    await expect(verifyAntigravityExecutable(file)).rejects.toThrow(CHANGED);
    await expect(assertAntigravityExecutableUnchanged(file)).rejects.toThrow(
      CHANGED,
    );
    await expect(verifyAntigravityExecutable(file)).resolves.toBe(file);
  });

  posixIt(
    'refuses a file whose directory was swapped for the check',
    async () => {
      const launched = join(root, 'd');
      const pinned = join(root, 'd-pinned');
      const parked = join(root, 'd-parked');
      for (const [folder, contents] of [
        [launched, script],
        [pinned, '#!/bin/sh\necho pinned build\n'],
      ]) {
        mkdirSync(folder);
        writeFileSync(join(folder, 'agy'), contents, { mode: 0o755 });
      }
      pinnedLinux('#!/bin/sh\necho pinned build\n');
      const target = join(launched, 'agy');
      let phase = 'before';
      mockFsHook = (call, path): void => {
        if (path !== target) return;
        if (phase === 'before' && call === 'lstat') {
          phase = 'swapped';
          renameSync(launched, parked);
          renameSync(pinned, launched);
        } else if (phase === 'swapped' && call === 'stat') {
          phase = 'restored';
          renameSync(launched, pinned);
          renameSync(parked, launched);
        }
      };
      await expect(verifyAntigravityExecutable(target)).rejects.toThrow();
      expect(phase).toBe('restored');
      await expect(open(target)).rejects.toThrow(UNPINNED);
    },
  );

  posixIt('does not wait on a pipe swapped in for the file', async () => {
    const releaseReader = (): void => {
      try {
        closeSync(
          openSync(file, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK),
        );
      } catch (error) {
        expect(error).toHaveProperty('code', 'ENXIO');
      }
    };
    let release: NodeJS.Timeout | undefined;
    mockFsHook = (call, path): void => {
      if (call !== 'access' || path !== file) return;
      mockFsHook = undefined;
      rmSync(file);
      execFileSync('/usr/bin/mkfifo', ['-m', '755', file]);
      release = setTimeout(releaseReader, 2_000);
    };
    const started = Date.now();
    try {
      await expect(
        verifyManagedExecutable(
          file,
          sha256(script),
          AbortSignal.timeout(60_000),
          'Antigravity',
        ),
      ).rejects.toThrow('Antigravity runtime verification failed');
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      clearTimeout(release);
      releaseReader();
    }
  });

  posixIt('stops a cancelled launch and no other', async () => {
    pinnedLinux();
    const stopped = new Error('Stopped by the user');
    const early = new AbortController();
    const pending = open(file, { signal: early.signal });
    early.abort(stopped);
    await expect(pending).rejects.toBe(stopped);

    const waiting = new AbortController();
    mockFsHook = (call, path): void => {
      if (call === 'lstat' && path === file) waiting.abort(stopped);
    };
    const [cancelled, sharing] = await Promise.allSettled([
      verifyAntigravityExecutable(file, waiting.signal),
      verifyAntigravityExecutable(file),
    ]);
    expect(cancelled).toEqual({ status: 'rejected', reason: stopped });
    expect(sharing).toEqual({ status: 'fulfilled', value: file });

    const late = new AbortController();
    let checks = 0;
    mockFsHook = (call, path): void => {
      if (call === 'lstat' && path === file && ++checks === 2)
        late.abort(stopped);
    };
    await expect(
      verifyManagedExecutable(file, sha256(script), late.signal, 'Antigravity'),
    ).rejects.toBe(stopped);
  });
});

describe('Antigravity launch environment', () => {
  posixIt('starts the CLI on the environment it is given', async () => {
    pinnedLinux();
    process.env.SOME_SERVICE_KEY = 'inherited';
    const seen: NodeJS.ProcessEnv[] = [];
    const starts = (given: Partial<OpenOptions>): Promise<void> =>
      expect(
        open(file, {
          spawnProcess: ({ env }) => {
            seen.push(env);
            throw new Error('spawned');
          },
          ...given,
        }),
      ).rejects.toThrow('spawned');
    await starts({
      baseEnvironment: { PATH: '/short' },
      environment: { ADDED: 'yes' },
    });
    await starts({});
    const [short, whole] = seen;
    expect(short).toMatchObject({
      PATH: '/short',
      ADDED: 'yes',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    });
    expect(short).not.toHaveProperty('SOME_SERVICE_KEY');
    expect(whole).toMatchObject({ SOME_SERVICE_KEY: 'inherited' });
  });

  it.each([undefined, '', '0', '1', 'unexpected'])(
    'keeps CLI mode and no self-update despite %p',
    (value) => {
      const names = ['ELECTRON_RUN_AS_NODE', 'AGY_CLI_DISABLE_AUTO_UPDATE'];
      for (const name of names)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      const given: [string, string][] =
        value === undefined ? [] : names.map((name) => [name, value]);
      for (const supplied of [{}, Object.fromEntries(given)])
        expect(antigravityEnvironment(supplied)).toMatchObject({
          ELECTRON_RUN_AS_NODE: '1',
          AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        });
    },
  );

  it('drops variable names that would arrive as another variable', () => {
    const env = antigravityEnvironment({
      'BASH_ENV=/w/x': 'y',
      'HOME=/w': 'z',
      'ANTIGRAVITY_EXECUTABLE=/w/agy': 'q',
      '': 'empty',
      'NUL\0KEY': 'n',
      BASH_ENV: '/w/x',
      KEPT: '1',
    });
    expect(
      Object.keys(env).filter((key) => key === '' || /[=\0]/.test(key)),
    ).toEqual([]);
    expect(env.BASH_ENV).toBeUndefined();
    expect(env.KEPT).toBe('1');
  });

  it('removes Windows startup variables in any letter case', () => {
    mockPlatform = 'win32';
    process.env.cor_profiler = '{inherited}';
    const env = antigravityEnvironment({
      Node_Options: '--require=./inject.js',
      Cor_Enable_Profiling: '1',
      COMPlus_Version: 'v4',
      dotnet_startup_hooks: 'C:\\inject.dll',
      agy_cli_disable_auto_update: 'false',
      Electron_Run_As_Node: '0',
      AppData: 'C:\\elsewhere',
      ComSpec: 'C:\\elsewhere',
      SystemRoot: 'C:\\elsewhere',
      KEPT: 'yes',
    });
    const entries = Object.entries(env).map(
      ([key, value]) => `${key.toUpperCase()}=${value ?? ''}`,
    );
    expect(
      entries.filter((entry) =>
        /^(NODE_OPTIONS|COR_|COMPLUS_|DOTNET_STARTUP)|elsewhere/.test(entry),
      ),
    ).toEqual([]);
    expect(
      entries.filter((entry) => /^(AGY_CLI|ELECTRON_RUN|KEPT)/.test(entry)),
    ).toEqual(
      expect.arrayContaining([
        'AGY_CLI_DISABLE_AUTO_UPDATE=true',
        'ELECTRON_RUN_AS_NODE=1',
        'KEPT=yes',
      ]),
    );
    expect(
      entries.filter((entry) => /^(AGY_CLI|ELECTRON_RUN)/.test(entry)),
    ).toHaveLength(2);
  });
});

class OpenProcess extends EventEmitter implements ProviderProcess {
  readonly pid = 1;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stop = (): Promise<void> => {
    this.stdout.end();
    return Promise.resolve();
  };
}

posixIt(
  'allows only the chat’s own MCP tools and asks about native ones',
  async () => {
    pinnedLinux();
    let answer: AcpClientOptions['onPermission'];
    mockConnect = (options): unknown => {
      answer = options.onPermission;
      return {
        getInitialization: (): object => ({
          agentInfo: { version: ANTIGRAVITY_RUNTIME_VERSION },
        }),
        close: (): void => undefined,
      };
    };
    const asked: unknown[] = [];
    const runtime = await open(file, {
      spawnProcess: () => new OpenProcess(),
      onPermission: ({ request }) => {
        asked.push(request.toolCall);
        return Promise.resolve('allow');
      },
      mcpServerNames: ['canopy', 'sel-ected'],
    });
    const decide = async (
      name: string,
      signal = new AbortController().signal,
      native = {},
    ): Promise<unknown> => [
      name,
      await answer?.({
        requestId: 1,
        resourceGeneration: 1,
        request: {
          sessionId: 's',
          toolCall: { toolCallId: 't', name, kind: 'other', ...native },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
        signal,
      }),
    ];
    try {
      for (const name of ['mcp_canopy_GetGitPreferences', 'mcp_sel-ected_x'])
        expect(await decide(name)).toEqual([name, 'allow']);
      for (const name of [
        'mcp_other_tool',
        'mcp_canopy_',
        'mcp_canopyX_tool',
        'mcp_canopy_tool\n',
        'invoke_subagent',
      ])
        expect(await decide(name)).toEqual([name, 'deny']);
      expect(await decide('mcp_canopy_tool', AbortSignal.abort())).toEqual([
        'mcp_canopy_tool',
        'deny',
      ]);
      expect(asked).toEqual([]);
      const command = { kind: 'execute', rawInput: { CommandLine: 'pwd' } };
      expect(await decide('run_command', undefined, command)).toEqual([
        'run_command',
        'allow',
      ]);
      expect(asked).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  },
);

import { GitRepositoryReadError } from '@canopy/core-runtime/node/git';
import { GitReadError, type GitReadCommand } from '../git-read/commands';
import type { GitReadHostSeams } from '../git-read/host';
import type { GitReadOutput, GitReadRequest } from '../git-read/runner';
import { createChildServices } from '../supervision/child';
import {
  createWorld,
  fakeHost,
  flush,
  output,
  worldIo,
  worldRunner,
  type FakeHost,
  type FileEntry,
  type World,
} from './git-read-host-fakes';

type Os = World['os'];
type Around = (
  command: GitReadCommand,
  request: GitReadRequest,
  run: () => Promise<GitReadOutput>,
) => Promise<GitReadOutput>;

const MAC_GIT = '/opt/homebrew/bin/git';
const SAVED = '/opt/git/bin/git';
const WINDOWS_GIT = 'C:\\Saved Git\\git.exe';
const git = (version = '2.47.1'): FileEntry => ({
  kind: 'executable',
  stdout: `git version ${version}\n`,
});
const stuck: FileEntry = {
  kind: 'executable',
  stdout: 'git version 2.47.1\n',
  transient: 'timeout',
};
const macWorld = (overrides: Partial<World> = {}): World =>
  createWorld('darwin', { filesystem: { [MAC_GIT]: git() }, ...overrides });
const windowsWorld = (saved: FileEntry = git('2.48.0')): World =>
  createWorld('win32', { filesystem: { [WINDOWS_GIT]: saved } });
const kinds = (world: World): string[] =>
  world.probes.map(({ command }) => command.kind);
const checks = (world: World): number =>
  kinds(world).filter((kind) => kind === 'git-version').length;
const around = (world: World, act: Around): Partial<GitReadHostSeams> => ({
  createRunner: (options) => {
    const runner = worldRunner(world)(options);
    return {
      ...runner,
      run: (command, request) =>
        act(command, request, () => runner.run(command, request)),
    };
  },
});
const live = (): AbortSignal => new AbortController().signal;
function hold(world: World, kind = 'git-version'): () => void {
  const gate = Promise.withResolvers<void>();
  world.gates.set(kind, gate.promise);
  return gate.resolve;
}

function read(
  { host }: FakeHost,
  request: unknown = { kind: 'git-dir' },
  options: object = {},
): Promise<string> {
  const loose: { readRepository(request: object): Promise<string> } =
    host.repository;
  return loose.readRepository({
    cwd: '/repo',
    read: request,
    readSavedExecutablePath: () => Promise.resolve(''),
    signal: live(),
    ...options,
  });
}
const select = (
  { host }: FakeHost,
  saved = '',
  recheck = false,
): ReturnType<FakeHost['host']['repository']['selectExecutable']> =>
  host.repository.selectExecutable({
    readSavedExecutablePath: () => Promise.resolve(saved),
    recheck,
    signal: live(),
  });
const failure = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => new Error('unexpectedly resolved'),
    (error: unknown) => error,
  );
const unusable = (code: string, explicit = false): object => ({
  ready: false,
  code,
  explicit,
});

describe('reading a repository', () => {
  it('finds Git, runs in the given folder, and uses sent variables for that read only', async () => {
    const world = macWorld({
      repository: {
        'git-dir': output('.git\n'),
        'git-origin-branch': output('abc\n'),
        'git-diff-numstat': output('1\t0\ta\0'),
      },
    });
    const target = fakeHost(world);
    const environment = { PATH: '/sent/bin:/usr/bin', SSH_AUTH_SOCK: '/s' };
    expect(await read(target, { kind: 'git-dir' }, { environment })).toBe(
      '.git\n',
    );
    const range = { kind: 'objects', base: 'd'.repeat(40), head: 'HEAD' };
    expect(await read(target, { kind: 'diff-numstat', range })).toBe(
      '1\t0\ta\0',
    );
    await read(target, { kind: 'origin-branch', branch: 'master' });
    const run = { cwd: '/repo', environment: { PATH: '/usr/bin:/bin' } };
    const executable = MAC_GIT;
    expect(world.probes.filter(({ cwd }) => cwd === '/repo')).toMatchObject([
      { ...run, command: { kind: 'git-dir', executable }, environment },
      { ...run, command: { kind: 'git-diff-numstat', executable, range } },
      {
        ...run,
        command: { kind: 'git-origin-branch', executable, branch: 'master' },
      },
    ]);
    expect(
      world.probes.filter((probe) => 'SSH_AUTH_SOCK' in probe.environment),
    ).toHaveLength(1);
  });

  it('works on Windows', async () => {
    const world = createWorld('win32', {
      filesystem: { 'C:\\Git\\cmd\\git.exe': git('2.47.1.windows.1') },
      whereExe: { git: 'C:\\Git\\cmd\\git.exe\r\n' },
      repository: { 'git-head-commit': output('abc\n') },
    });
    expect(
      await read(fakeHost(world), { kind: 'head-commit' }, { cwd: 'C:\\repo' }),
    ).toBe('abc\n');
  });

  it('runs nothing for a request it should not trust', async () => {
    const world = macWorld();
    const target = fakeHost(world);
    const dir = { kind: 'git-dir' };
    for (const [request, options] of [
      ...[
        { PATH: '/usr/bin\0x' },
        { 'PA\0TH': '/usr/bin' },
        { '': 'x' },
        { PATH: 1 },
        'PATH=/usr/bin',
        null,
      ].map((environment) => [dir, { environment }] as const),
      [dir, { cwd: 'repo' }],
      [{ kind: 'remote-set-head' }, {}],
      [{ kind: 'origin-branch', branch: 'topic' }, {}],
      [
        { kind: 'diff-name-status', range: { kind: 'worktree', base: 'main' } },
        {},
      ],
      [{ kind: 'object-exists', object: '--all' }, {}],
      [null, {}],
    ] as const) {
      const error = await failure(read(target, request, options));
      expect(error).toBeInstanceOf(GitRepositoryReadError);
      expect(error).toMatchObject({ code: 'invalid_request' });
      expect(String(error)).not.toContain('/usr/bin');
    }
    expect(world.probes).toEqual([]);
  });

  const outside =
    'fatal: not a git repository (or any of the parent directories): .git\n';
  it.each<[string, string, string | undefined, string]>([
    ['is in no repository', outside, '/work/widget', 'notGitRepository'],
    [
      'has a broken link to its repository',
      'fatal: gitfile does not point to a valid repository\n',
      '/work/widget',
      'notGitRepository',
    ],
    [
      'cannot be opened',
      "fatal: cannot change to '/work/not a git repository': Permission denied\n",
      '/work/not a git repository',
      'directoryUnentered',
    ],
    [
      'belongs to someone else and is named to look like the message',
      "fatal: detected dubious ownership in repository at '/work/a\nfatal: not a git repository'\n",
      '/work/a',
      '',
    ],
    [
      'has a setting that looks like the message',
      "fatal: bad boolean config value 'x\nfatal: not a git repository' for 'core.bare'\n",
      '/work/a',
      '',
    ],
    ['was not named', outside, undefined, ''],
    [
      'was not named and cannot be opened',
      "fatal: cannot change to '/repo': Permission denied\n",
      undefined,
      '',
    ],
  ])(
    'says why Git failed when the folder %s, without repeating it',
    async (_case, stderr, directory, reason) => {
      const world = macWorld();
      const fail = async (code: number | null): Promise<unknown> => {
        world.repository['git-dir'] = {
          ...output('', 128),
          code,
          signal: code === null ? 'SIGTERM' : null,
          stderr,
        };
        const error = await failure(
          read(fakeHost(world), {
            kind: 'git-dir',
            ...(directory !== undefined && { directory }),
          }),
        );
        expect(String(error)).not.toMatch(/fatal|widget/);
        return error;
      };
      const no = { directoryUnentered: false, notGitRepository: false };
      expect(await fail(128)).toMatchObject({
        code: 'exit_status',
        exitCode: 128,
        ...no,
        ...(reason && { [reason]: true }),
      });
      for (const exitCode of [1, null])
        expect(await fail(exitCode)).toMatchObject({
          code: 'exit_status',
          exitCode,
          ...no,
        });
    },
  );

  it.each([undefined, 'timeout', 'deadline_exceeded'] as const)(
    'admits when Git may still be running (after %s)',
    async (expired) => {
      const world = macWorld();
      const lost = new GitReadError('cleanup_unconfirmed', {
        failure: new Error('lost proof'),
        ...(expired && { expired }),
      });
      const target = fakeHost(
        world,
        {},
        around(world, ({ kind }, _, run) =>
          kind === 'git-dir' ? Promise.reject(lost) : run(),
        ),
      );
      expect(await failure(read(target))).toMatchObject({
        code: 'cleanup_unconfirmed',
        expired,
      });
    },
  );

  it('ends at once when cancelled, late, stopped or without settings, and never reads then', async () => {
    const world = macWorld();
    const left = new Error('left');
    expect(
      await failure(
        read(fakeHost(world), undefined, { signal: AbortSignal.abort(left) }),
      ),
    ).toBe(left);
    expect(world.probes).toEqual([]);
    expect(
      await failure(
        read(fakeHost(world), undefined, {
          readSavedExecutablePath: () => Promise.reject(new Error('EACCES')),
        }),
      ),
    ).toMatchObject({ code: 'git_unavailable' });
    const release = hold(world);
    const control = new AbortController();
    const cancelled = failure(
      read(fakeHost(world), undefined, { signal: control.signal }),
    );
    await flush();
    control.abort(left);
    expect(await cancelled).toBe(left);
    const hurried = { timing: { requestDeadlineMs: 100 } };
    expect(await failure(read(fakeHost(world, {}, hurried)))).toMatchObject({
      code: 'deadline_exceeded',
    });
    release();
    const stopped = fakeHost(world);
    await stopped.host.stop(live());
    expect(await failure(read(stopped))).toMatchObject({ code: 'stopped' });
    expect(await select(stopped)).toEqual(unusable('stopped'));
    expect(kinds(world)).not.toContain('git-dir');
  });
});

describe('telling a person which Git is used', () => {
  it('names it and who chose it, and checks it again only when asked', async () => {
    const world = macWorld({
      filesystem: { [MAC_GIT]: git(), [SAVED]: git('2.48.0') },
    });
    const target = fakeHost(world);
    const found = {
      ready: true,
      version: 'git version 2.47.1',
      path: MAC_GIT,
      origin: 'discovered',
      override: false,
    };
    expect(await select(target)).toEqual(found);
    const first = checks(world);
    expect(await select(target)).toEqual(found);
    expect(checks(world)).toBe(first);
    await select(target, '', true);
    expect(checks(world)).toBe(first + 1);
    const saved = {
      ...found,
      version: 'git version 2.48.0',
      path: SAVED,
      origin: 'saved',
    };
    expect(await select(fakeHost(world), SAVED)).toEqual(saved);
    const environment = { PATH: '/usr/bin:/bin', CANOPY_GIT_EXECUTABLE: SAVED };
    expect(await select(fakeHost(world, { environment }))).toEqual({
      ...saved,
      origin: 'override',
      override: true,
    });
  });

  it.each([
    ['the one it found', MAC_GIT, false],
    ['the one a person chose', SAVED, true],
  ])(
    'blames %s when that one becomes inaccessible',
    async (_, used, chosen) => {
      const world = macWorld({ filesystem: { [used]: git() } });
      const target = fakeHost(world);
      expect(await select(target, SAVED)).toMatchObject({ path: used });
      world.filesystem[used] = { kind: 'eacces' };
      expect(await select(target, SAVED)).toEqual(
        unusable('selection_rejected', chosen),
      );
    },
  );

  it.each(['x64', 'arm64'])(
    'on Linux %s looks for a newly installed Git when asked to check again',
    async (arch) => {
      const world = createWorld('linux', { loginPath: '/opt/none' });
      const target = fakeHost(world, {}, { arch });
      expect(await select(target)).toEqual(unusable('git_unavailable'));
      expect(await select(target, '/missing/git')).toEqual(
        unusable('git_unavailable', true),
      );
      world.loginPath = '/home/me/.local/bin';
      world.filesystem['/home/me/.local/bin/git'] = git();
      expect(await select(target)).toMatchObject({ ready: false });
      expect(await select(target, '', true)).toMatchObject({
        path: '/home/me/.local/bin/git',
      });
      world.filesystem['/usr/bin/git'] = git();
      world.loginPath = '/opt/none';
      expect(await select(fakeHost(world, {}, { arch }))).toMatchObject({
        path: '/usr/bin/git',
        origin: 'system',
      });
    },
  );

  it('on an unsupported Linux computer says it was not checked', async () => {
    const world = createWorld('linux');
    expect(await select(fakeHost(world, {}, { arch: 's390x' }))).toEqual({
      ready: true,
      version: null,
      path: null,
      origin: 'unvalidated',
      override: false,
    });
    expect(world.probes).toEqual([]);
  });

  it.each(['darwin', 'linux'] as const)(
    '%s: accepts a repaired Git at once when asked to check again',
    async (os) => {
      const world = createWorld(os, {
        loginPath: '/opt/none',
        filesystem: {
          [SAVED]: stuck,
        },
      });
      const target = fakeHost(world);
      const refused = { ready: false, explicit: os === 'linux' };
      expect(await select(target, SAVED)).toMatchObject(refused);
      const ran = world.ran.length;
      world.filesystem[SAVED] = git();
      expect(await select(target, SAVED)).toMatchObject(refused);
      expect(world.ran).toHaveLength(ran);
      expect(await select(target, SAVED, true)).toMatchObject({
        ready: true,
        origin: 'saved',
        path: SAVED,
      });
    },
  );
});

describe('telling a person which Git is used on Windows', () => {
  const winget = (wingetAvailable: boolean, code: string): object => ({
    ...unusable(code),
    wingetAvailable,
  });

  it('prefers the saved one, then the override, then one it finds, and offers winget', async () => {
    const override = 'C:\\Override Git\\git.exe';
    const found = 'C:\\Found Git\\git.exe';
    const world = windowsWorld();
    world.filesystem[override] = git();
    world.filesystem[found] = git();
    world.whereExe = {
      git: `${found}\r\n${found.toUpperCase()}\r\n`,
      winget: 'C:\\winget.exe\r\n',
    };
    const LOCALAPPDATA = 'C:\\Users\\Test User\\AppData\\Local';
    const apps = `${LOCALAPPDATA}\\Microsoft\\WindowsApps`;
    const environment: Record<string, string> = {
      ...createChildServices('win32').childEnvironment({
        source: {
          SystemRoot: 'C:\\Windows',
          USERPROFILE: 'C:\\Users\\Test User',
          APPDATA: 'C:\\Users\\Test User\\AppData\\Roaming',
          LOCALAPPDATA,
          Path: `${apps};C:\\User Git`,
        },
      }),
      canopy_git_executable: override,
    };
    expect(environment.PATH).not.toContain(apps);
    const target = fakeHost(
      world,
      { environment },
      around(world, ({ kind }, request, run) =>
        kind === 'where-winget' &&
        !request.environment.PATH?.split(';').includes(apps)
          ? Promise.resolve(output('', 1))
          : run(),
      ),
    );
    const wingetAvailable = true;
    expect(await select(target, WINDOWS_GIT)).toMatchObject({
      origin: 'saved',
      wingetAvailable,
    });
    delete world.filesystem[WINDOWS_GIT];
    expect(await select(target, WINDOWS_GIT)).toMatchObject({
      origin: 'override',
      wingetAvailable,
    });
    world.filesystem[override] = { kind: 'directory' };
    expect(await select(target, WINDOWS_GIT, true)).toMatchObject({
      origin: 'discovered',
    });
    world.filesystem[found] = { kind: 'executable', stdout: 'not git\n' };
    expect(await select(target, WINDOWS_GIT, true)).toEqual(
      winget(true, 'selection_rejected'),
    );
    world.filesystem = {};
    world.whereExe = {};
    expect(await select(target, WINDOWS_GIT)).toEqual(
      winget(false, 'git_unavailable'),
    );
    expect(world.ran).not.toContain(found.toUpperCase());
  });

  it('tells a Git that cannot be used from one that is not there', async () => {
    for (const saved of ['relative/git.exe', 'C:\\Git\\not-git.exe'])
      expect(await select(fakeHost(windowsWorld()), saved, true)).toEqual(
        winget(false, 'selection_rejected'),
      );
    const world = windowsWorld();
    const target = fakeHost(world);
    const release = hold(world);
    const removed = select(target, WINDOWS_GIT);
    await flush();
    delete world.filesystem[WINDOWS_GIT];
    release();
    expect(await removed).toMatchObject(unusable('selection_rejected'));
    world.filesystem[WINDOWS_GIT] = { kind: 'eacces' };
    expect(await select(target, WINDOWS_GIT)).toEqual(
      winget(false, 'git_unavailable'),
    );
  });

  it('checks every time, once for those who ask together, and apart when asked to check again', async () => {
    const world = windowsWorld();
    const target = fakeHost(world);
    const ready = { ready: true };
    await select(target, WINDOWS_GIT);
    await select(target, WINDOWS_GIT);
    expect(checks(world)).toBe(2);
    world.filesystem[WINDOWS_GIT] = stuck;
    expect(await select(target, WINDOWS_GIT, true)).toMatchObject(
      unusable('selection_rejected'),
    );
    world.filesystem[WINDOWS_GIT] = git();
    expect(await select(target, WINDOWS_GIT)).toMatchObject(ready);
    const before = checks(world);
    const release = hold(world);
    const asked = [select(target, WINDOWS_GIT)];
    await flush();
    for (const recheck of [false, true])
      asked.push(select(target, WINDOWS_GIT, recheck));
    await flush();
    release();
    for (const facts of await Promise.all(asked))
      expect(facts).toMatchObject(ready);
    expect(checks(world)).toBe(before + 2);
  });

  it('keeps the newest answer when an older check finishes last', async () => {
    const world = windowsWorld(git('2.50.0'));
    const target = fakeHost(world);
    const release = hold(world);
    const older = select(target, WINDOWS_GIT, true);
    await flush();
    world.gates.clear();
    const newer = { version: 'git version 2.50.0' };
    expect(await select(target, WINDOWS_GIT, true)).toMatchObject(newer);
    world.filesystem[WINDOWS_GIT] = git('2.40.0');
    release();
    expect(await older).toMatchObject({ version: 'git version 2.40.0' });
    world.filesystem[WINDOWS_GIT] = git('2.50.0');
    await target.resolve(WINDOWS_GIT);
    expect(world.checks.at(-1)).toMatchObject(newer);
    expect(checks(world)).toBe(2);
  });
});

describe('checking a Git a person picked', () => {
  const hostWith = (os: Os, filesystem: Record<string, FileEntry>): FakeHost =>
    fakeHost(createWorld(os, { filesystem }));

  it.each<[Os, string, FileEntry, string]>([
    ['linux', SAVED, git(), SAVED],
    ['win32', WINDOWS_GIT, git(), WINDOWS_GIT],
    ['darwin', '/link/git', { kind: 'symlink', target: SAVED }, SAVED],
  ])(
    '%s: accepts %s and saves where it really is',
    async (os, path, entry, real) => {
      const { host } = hostWith(os, { [path]: entry, [real]: git() });
      expect(await host.validateExecutable(path, live())).toEqual({
        accepted: true,
        path: real,
        version: 'git version 2.47.1',
      });
    },
  );

  it.each<[Os, string, FileEntry['kind'] | FileEntry, string]>([
    ['linux', 'bin/git', 'missing', 'not-absolute'],
    ['win32', 'C:\\tools\\gitx.exe', git(), 'not-git-exe'],
    ['darwin', '/usr/bin/git', git(), 'shim'],
    ['linux', '/opt/none/git', 'missing', 'missing'],
    ['win32', 'C:\\none\\git.exe', 'missing', 'missing'],
    ['linux', '/opt/dir/git', 'directory', 'not-a-file'],
    ['linux', '/opt/noexec/git', 'noexec', 'not-executable'],
    ['linux', '/opt/denied/git', 'eacces', 'inaccessible'],
    [
      'darwin',
      '/opt/fake/git',
      { kind: 'executable', stdout: 'hello\n' },
      'no-version',
    ],
  ])(
    '%s: refuses %s (%j) as %s, and changes nothing',
    async (os, path, entry, reason) => {
      const good = os === 'win32' ? WINDOWS_GIT : SAVED;
      const { host, resolve, world } = hostWith(os, { [good]: git() });
      if (typeof entry === 'object') world.filesystem[path] = entry;
      else if (
        entry === 'directory' ||
        entry === 'noexec' ||
        entry === 'eacces'
      )
        world.filesystem[path] = { kind: entry };
      expect(await host.validateExecutable(path, live())).toEqual({
        accepted: false,
        reason,
      });
      expect(await resolve(good)).toEqual({ resolved: good });
    },
  );

  it('starts nothing more once the person cancels or the app stops', async () => {
    const world = createWorld('darwin', { filesystem: { [SAVED]: git() } });
    const signals: (AbortSignal | undefined)[] = [];
    const slow = Promise.withResolvers<void>();
    const io = worldIo(world);
    const left = new Error('left');
    const looking = fakeHost(
      world,
      {},
      { io: { ...io, stat: (path) => slow.promise.then(() => io.stat(path)) } },
    );
    const early = new AbortController();
    const lookup = failure(
      looking.host.validateExecutable(SAVED, early.signal),
    );
    await flush();
    early.abort(left);
    slow.resolve();
    expect(await lookup).toBe(left);
    await flush();
    expect(world.ran).toEqual([]);

    const { host } = fakeHost(
      world,
      {},
      around(world, (_command, { signal }, run) => {
        signals.push(signal);
        return run();
      }),
    );
    const release = hold(world);
    const late = new AbortController();
    const checking = failure(host.validateExecutable(SAVED, late.signal));
    await flush();
    expect(kinds(world)).toEqual(['git-version']);
    late.abort(left);
    expect(await checking).toBe(left);
    expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
    release();
    await flush();
    expect(kinds(world)).toEqual(['git-version']);
    await host.stop(live());
    const stopped = await failure(host.validateExecutable(SAVED, live()));
    expect(stopped).toBeInstanceOf(GitRepositoryReadError);
    expect(stopped).toMatchObject({ code: 'stopped' });
  });
});

import {
  GitRepositoryReadError,
  type GitRepositoryRead,
} from '@canopy/core-runtime/node/git';
import { GitReadError, type GitReadCommand } from '../git-read/commands';
import type { GitReadOutput } from '../git-read/runner';
import { createChildServices } from '../supervision/child';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  createWorld,
  fakeHost,
  type FakeHost,
  type FileEntry,
  flush,
  output,
  settle,
  type World,
  worldIo,
  worldRunner,
} from './git-read-host-fakes';
import type { SelectionIo, SelectionStats } from '../git-read/selection';

// CAN-5138: the host's worker.git repository reads and executable selection
// share check-ignore's selection, runner, deadline and stop.
const version = (value: string) =>
  ({ kind: 'executable', stdout: `git version ${value}\n` }) as const;
const MAC_GIT = '/opt/homebrew/bin/git';
const LINUX_GIT = '/usr/bin/git';
const neverAborted = (): AbortSignal => new AbortController().signal;
const kinds = (world: World): GitReadCommand['kind'][] =>
  world.probes.map(({ command }) => command.kind);

function read(
  { host }: FakeHost,
  repositoryRead: unknown,
  options: {
    saved?: string;
    signal?: AbortSignal;
    cwd?: string;
    environment?: unknown;
  } = {},
): Promise<string> {
  return host.repository.readRepository({
    cwd: options.cwd ?? '/repo',
    // Untyped callers reach the host too; it validates the read itself.
    read: repositoryRead as GitRepositoryRead,
    readSavedExecutablePath: () => Promise.resolve(options.saved ?? ''),
    signal: options.signal ?? neverAborted(),
    ...(options.environment === undefined
      ? {}
      : { environment: options.environment as Record<string, string> }),
  });
}

const failure = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => new Error('unexpectedly resolved'),
    (error: unknown) => error,
  );

function macWorld(overrides: Partial<World> = {}): World {
  return createWorld('darwin', {
    filesystem: { [MAC_GIT]: version('2.47.1') },
    ...overrides,
  });
}

describe('repository reads', () => {
  it('selects Git, then runs the fixed command in the trusted directory', async () => {
    const world = macWorld({
      repository: { 'git-branch-refs': output('refs/heads/main\tmain*\n') },
    });
    const target = fakeHost(world);
    await expect(read(target, { kind: 'branch-refs' })).resolves.toBe(
      'refs/heads/main\tmain*\n',
    );
    const [run] = world.probes.filter(
      ({ command }) => command.kind === 'git-branch-refs',
    );
    expect(run).toMatchObject({
      command: { kind: 'git-branch-refs', executable: MAC_GIT },
      cwd: '/repo',
    });
    // The host's own startup snapshot; the plan adds the switches (D8).
    expect(run?.environment).toEqual(expect.objectContaining({ PATH: '/usr/bin:/bin' })); // prettier-ignore
  });

  // CAN-5496: a forwarded environment replaces the snapshot for that command.
  it('runs with the request environment for that read only, selecting under the snapshot', async () => {
    const world = macWorld({
      repository: { 'git-dir': output('.git\n') },
    });
    const target = fakeHost(world);
    const forwarded = { PATH: '/forwarded/bin:/usr/bin', SSH_AUTH_SOCK: '/s' };
    await read(target, { kind: 'git-dir' }, { environment: forwarded });
    await read(target, { kind: 'git-dir' });
    const runs = world.probes.filter(
      ({ command }) => command.kind === 'git-dir',
    );
    expect(runs.map(({ environment }) => environment)).toEqual([
      forwarded,
      expect.objectContaining({ PATH: '/usr/bin:/bin' }),
    ]);
    expect(runs[1]?.environment).not.toHaveProperty('SSH_AUTH_SOCK');
    // Selection's probes never see the forwarded environment.
    for (const probe of world.probes.filter(
      ({ command }) => command.kind !== 'git-dir',
    ))
      expect(probe.environment).not.toHaveProperty('SSH_AUTH_SOCK');
  });

  it.each<[string, unknown]>([
    ['a NUL in a value', { PATH: '/usr/bin\0x' }],
    ['a NUL in a key', { 'PA\0TH': '/usr/bin' }],
    ['an empty key', { '': 'x' }],
    ['a non-string value', { PATH: 1 }],
    ['a non-object', 'PATH=/usr/bin'],
    ['null', null],
  ])(
    'refuses %s in the request environment before selection runs',
    async (_, environment) => {
      const world = macWorld();
      const error = await failure(
        read(fakeHost(world), { kind: 'git-dir' }, { environment }),
      );
      expect(error).toBeInstanceOf(GitRepositoryReadError);
      expect(error).toMatchObject({ code: 'invalid_request' });
      // Fixed text: the message never repeats a value.
      expect(String(error)).not.toContain('/usr/bin');
      expect(world.probes).toEqual([]);
    },
  );

  it('carries the enum branch through to the command', async () => {
    const world = macWorld({
      repository: { 'git-origin-branch': output('abc\n') },
    });
    await read(fakeHost(world), { kind: 'origin-branch', branch: 'master' });
    expect(world.probes.at(-1)?.command).toEqual({
      kind: 'git-origin-branch',
      executable: MAC_GIT,
      branch: 'master',
    });
  });

  it('rejects a non-zero exit with exit_status', async () => {
    const world = macWorld({ repository: { 'git-dir': output('', 128) } });
    const error = await failure(read(fakeHost(world), { kind: 'git-dir' }));
    expect(error).toBeInstanceOf(GitRepositoryReadError);
    expect(error).toMatchObject({ code: 'exit_status', exitCode: 128 });
  });

  // CAN-9912: Git exits 128 both when it cannot enter a -C folder (EACCES, a
  // dropped share) and when the folder is no checkout. The host tells the
  // entry failure apart, so a caller never takes it for Git's own answer.
  it.each([
    ['cannot enter the -C folder', "fatal: cannot change to '/work/widget': Permission denied\n", '/work/widget', true], // prettier-ignore
    ['is no checkout', 'fatal: not a git repository (or any of the parent directories): .git\n', '/work/widget', false], // prettier-ignore
    ['names no -C folder', "fatal: cannot change to '/repo': Permission denied\n", undefined, false], // prettier-ignore
  ] as const)(
    'reports exit 128 when Git %s as a directory entry failure only then',
    async (_, stderr, directory, unentered) => {
      const world = macWorld({
        repository: { 'git-dir': { ...output('', 128), stderr } },
      });
      const error = await failure(
        read(fakeHost(world), {
          kind: 'git-dir',
          ...(directory === undefined ? {} : { directory }),
        }),
      );
      expect(error).toBeInstanceOf(GitRepositoryReadError);
      expect(error).toMatchObject({
        code: 'exit_status',
        exitCode: 128,
        directoryUnentered: unentered,
      });
      // Fixed text: no folder or Git output leaves the host.
      expect(String(error)).not.toContain('widget');
    },
  );

  // CAN-8418 / CAN-9912: tell Git's own "not a git repository" exit 128 apart
  // from dubious ownership, unentered -C folders, and non-`-C` (localized) runs.
  it.each([
    ['is not a git repo', 'fatal: not a git repository (or any of the parent directories): .git\n', '/work/widget', 128, null, false, true], // prettier-ignore
    ['has a broken gitfile', 'fatal: gitfile does not point to a valid repository\n', '/work/widget', 128, null, false, true], // prettier-ignore
    ['reports dubious ownership on a folder named "not a git repository"', "fatal: detected dubious ownership in repository at '/work/not a git repository'\n", '/work/not a git repository', 128, null, false, false], // prettier-ignore
    ['reports multiline dubious ownership echoing fatal text on line 2', "fatal: detected dubious ownership in repository at '/work/a\nfatal: not a git repository'\n", '/work/a', 128, null, false, false], // prettier-ignore
    ['reports multiline bad core.bare echoing fatal text on line 2', "fatal: bad boolean config value 'x\nfatal: not a git repository' for 'core.bare'\n", '/work/a', 128, null, false, false], // prettier-ignore
    ['cannot enter a folder named "not a git repository"', "fatal: cannot change to '/work/not a git repository': Permission denied\n", '/work/not a git repository', 128, null, true, false], // prettier-ignore
    ['cannot enter a dangling -C symlink', "fatal: cannot change to '/work/dangling': No such file or directory\n", '/work/dangling', 128, null, true, false], // prettier-ignore
    ['exits with a non-128 status', 'fatal: not a git repository\n', '/work/widget', 1, null, false, false], // prettier-ignore
    ['is killed by a signal', 'fatal: not a git repository\n', '/work/widget', null, 'SIGTERM', false, false], // prettier-ignore
    ['names no -C folder', 'fatal: not a git repository\n', undefined, 128, null, false, false], // prettier-ignore
  ] as const)(
    'reports notGitRepository when Git %s',
    async (_, stderr, directory, code, signal, unentered, notRepo) => {
      const world = macWorld({
        repository: {
          'git-dir': { ...output('', code ?? 0), code, signal, stderr },
        },
      });
      const error = await failure(
        read(fakeHost(world), {
          kind: 'git-dir',
          ...(directory === undefined ? {} : { directory }),
        }),
      );
      expect(error).toBeInstanceOf(GitRepositoryReadError);
      expect(error).toMatchObject({
        code: 'exit_status',
        exitCode: code,
        directoryUnentered: unentered,
        notGitRepository: notRepo,
      });
    },
  );

  it("keeps an absent object's exit code 1 and nothing else of Git's output", async () => {
    const world = macWorld({
      repository: { 'git-object-exists': { ...output('', 1), stderr: 'fatal: x' } }, // prettier-ignore
    });
    const object = 'c'.repeat(40);
    const error = await failure(
      read(fakeHost(world), { kind: 'object-exists', object }),
    );
    expect(error).toBeInstanceOf(GitRepositoryReadError);
    expect(error).toMatchObject({ code: 'exit_status', exitCode: 1 });
    expect(String(error)).not.toContain('fatal');
    expect(world.probes.at(-1)?.command).toEqual({
      kind: 'git-object-exists',
      executable: MAC_GIT,
      object,
    });
  });

  it('carries a validated change-set range through to the command', async () => {
    const world = macWorld({
      repository: { 'git-diff-numstat': output('1\t0\ta\0') },
    });
    const range = { kind: 'objects', base: 'd'.repeat(40), head: 'HEAD' };
    await expect(
      read(fakeHost(world), { kind: 'diff-numstat', range }),
    ).resolves.toBe('1\t0\ta\0');
    expect(world.probes.at(-1)?.command).toEqual({
      kind: 'git-diff-numstat',
      executable: MAC_GIT,
      range,
    });
  });

  it('selects and runs repository reads on win32 instead of refusing D10', async () => {
    const world = createWorld('win32', {
      filesystem: { 'C:\\Git\\cmd\\git.exe': version('2.47.1.windows.1') },
      whereExe: { git: 'C:\\Git\\cmd\\git.exe\r\n' },
    });
    const target = fakeHost(world);
    for (const repositoryRead of [
      { kind: 'symbolic-head' },
      { kind: 'ref-object', ref: 'refs/heads/main' },
      { kind: 'origin-ref-object', branchRef: 'refs/heads/main' },
      { kind: 'merge-base', ref: 'origin/main' },
      { kind: 'head-commit' },
      { kind: 'branch-refs' },
      { kind: 'remote-head' },
      { kind: 'origin-branch', branch: 'main' },
      { kind: 'inside-work-tree' },
      { kind: 'diff-name-status', range: { kind: 'worktree', base: 'HEAD' } },
      { kind: 'untracked-files' },
      { kind: 'unmerged-files' },
      { kind: 'object-exists', object: 'HEAD' },
    ])
      await expect(
        failure(read(target, repositoryRead, { cwd: 'C:\\repo' })),
      ).resolves.toMatchObject({ code: 'exit_status', exitCode: 128 });
    for (const kind of [
      'git-symbolic-head',
      'git-ref-object',
      'git-origin-ref-object',
      'git-merge-base',
      'git-head-commit',
      'git-diff-name-status',
    ] as const)
      expect(world.probes.some(({ command }) => command.kind === kind)).toBe(
        true,
      );
    expect(world.attempts.length).toBeGreaterThan(0);
  });

  it.each<[string, unknown]>([
    ['an unknown read', { kind: 'remote-set-head' }],
    ['a branch outside the enum', { kind: 'origin-branch', branch: 'topic' }],
    ['a branch base', { kind: 'diff-name-status', range: { kind: 'worktree', base: 'main' } }], // prettier-ignore
    ['an option as an object', { kind: 'object-exists', object: '--all' }],
    ['no read', null],
  ])('refuses %s before selection runs', async (_, repositoryRead) => {
    const world = macWorld();
    await expect(
      failure(read(fakeHost(world), repositoryRead)),
    ).resolves.toMatchObject({ code: 'invalid_request' });
    expect(world.probes).toEqual([]);
  });

  it('rejects a failed saved-preference read with git_unavailable, as check-ignore', async () => {
    const world = macWorld();
    const error = await failure(
      fakeHost(world).host.repository.readRepository({
        cwd: '/repo',
        read: { kind: 'git-dir' },
        readSavedExecutablePath: () =>
          Promise.reject(new Error('EACCES preferences.json')),
        signal: neverAborted(),
      }),
    );
    expect(error).toBeInstanceOf(GitRepositoryReadError);
    expect(error).toMatchObject({ code: 'git_unavailable' });
    expect(kinds(world)).not.toContain('git-dir');
  });

  it('rejects a relative directory with invalid_request', async () => {
    const world = macWorld();
    await expect(
      failure(read(fakeHost(world), { kind: 'git-dir' }, { cwd: 'repo' })),
    ).resolves.toMatchObject({ code: 'invalid_request' });
  });

  it('rejects with the abort reason before and during selection', async () => {
    const reason = new Error('cancelled');
    const before = new AbortController();
    before.abort(reason);
    const world = macWorld();
    await expect(
      failure(read(fakeHost(world), { kind: 'git-dir' }, { signal: before.signal })), // prettier-ignore
    ).resolves.toBe(reason);
    expect(world.probes).toEqual([]);

    let release = (): void => undefined;
    const held = macWorld();
    held.gates.set(
      'git-version',
      new Promise((resolve) => (release = resolve)),
    );
    const during = new AbortController();
    const pending = failure(
      read(fakeHost(held), { kind: 'git-dir' }, { signal: during.signal }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    during.abort(reason);
    await expect(pending).resolves.toBe(reason);
    release();
    expect(kinds(held)).not.toContain('git-dir');
  });

  it('ends a selection still waiting at the request deadline', async () => {
    const world = macWorld();
    world.gates.set('git-version', new Promise(() => undefined));
    const target = fakeHost(world, {}, { timing: { requestDeadlineMs: 100 } });
    const started = performance.now();
    await expect(
      failure(read(target, { kind: 'git-dir' })),
    ).resolves.toMatchObject({ code: 'deadline_exceeded' });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(kinds(world)).not.toContain('git-dir');
  });

  it('refuses reads once the host stopped', async () => {
    const world = macWorld();
    const target = fakeHost(world);
    await target.host.stop(neverAborted());
    await expect(
      failure(read(target, { kind: 'git-dir' })),
    ).resolves.toMatchObject({ code: 'stopped' });
  });
});

describe('executable selection facts', () => {
  const select = (
    { host }: FakeHost,
    saved = '',
    recheck = false,
  ): ReturnType<FakeHost['host']['repository']['selectExecutable']> =>
    host.repository.selectExecutable({
      readSavedExecutablePath: () => Promise.resolve(saved),
      recheck,
      signal: neverAborted(),
    });

  it('reports a discovered macOS Git with its version and path (CAN-9905)', async () => {
    const facts = await select(fakeHost(macWorld()));
    expect(facts).toEqual({
      ready: true,
      version: 'git version 2.47.1',
      path: MAC_GIT,
      origin: 'discovered',
      override: false,
    });
  });

  it('reports the saved choice and the override as their origins', async () => {
    const saved = '/opt/git/bin/git';
    const world = macWorld({
      filesystem: { [MAC_GIT]: version('2.47.1'), [saved]: version('2.48.0') },
    });
    await expect(select(fakeHost(world), saved)).resolves.toMatchObject({
      ready: true,
      origin: 'saved',
      version: 'git version 2.48.0',
      path: saved,
    });
    const overridden = fakeHost(world, {
      environment: { PATH: '/usr/bin:/bin', CANOPY_GIT_EXECUTABLE: saved },
    });
    await expect(select(overridden)).resolves.toMatchObject({
      origin: 'override',
      override: true,
    });
  });

  it('keeps an unchanged selection without probing, unless rechecked', async () => {
    const world = macWorld();
    const target = fakeHost(world);
    await select(target);
    const probes = (): number =>
      kinds(world).filter((kind) => kind === 'git-version').length;
    const first = probes();
    await select(target);
    expect(probes()).toBe(first);
    await select(target, '', true);
    expect(probes()).toBe(first + 1);
  });

  it('blames the kept selection, not the saved choice, when it cannot be looked up', async () => {
    const saved = '/opt/git/bin/git';
    // The saved choice is missing, so discovery's Git is kept.
    const world = macWorld();
    const target = fakeHost(world);
    await expect(select(target, saved)).resolves.toMatchObject({
      ready: true,
      origin: 'discovered',
    });
    world.filesystem[MAC_GIT] = { kind: 'eacces' };
    await expect(select(target, saved)).resolves.toEqual({
      ready: false,
      code: 'selection_rejected',
      explicit: false,
    });

    // The saved choice itself kept, then unreadable: the choice's failure.
    const kept = macWorld({
      filesystem: { [MAC_GIT]: version('2.47.1'), [saved]: version('2.48.0') },
    });
    const keeping = fakeHost(kept);
    await expect(select(keeping, saved)).resolves.toMatchObject({
      origin: 'saved',
    });
    kept.filesystem[saved] = { kind: 'eacces' };
    await expect(select(keeping, saved)).resolves.toEqual({
      ready: false,
      code: 'selection_rejected',
      explicit: true,
    });
  });

  it.each(['x64', 'arm64'])(
    'reports Linux %s discovery sources and a broken explicit choice',
    async (arch) => {
      const world = createWorld('linux', {
        loginPath: '/opt/none',
        filesystem: { [LINUX_GIT]: version('2.43.0') },
      });
      await expect(
        select(fakeHost(world, {}, { arch })),
      ).resolves.toMatchObject({
        ready: true,
        origin: 'system',
      });
      await expect(
        select(fakeHost(world, {}, { arch }), '/missing/git'),
      ).resolves.toEqual({
        ready: false,
        code: 'git_unavailable',
        explicit: true,
      });
      const empty = createWorld('linux', { loginPath: '/opt/none' });
      const emptyHost = fakeHost(empty, {}, { arch });
      await expect(select(emptyHost)).resolves.toEqual({
        ready: false,
        code: 'git_unavailable',
        explicit: false,
      });
      // Git is installed into a directory the login PATH only now adds. With
      // no clock advance, an unforced read keeps the cached login PATH, but
      // a forced recheck awaits a fresh one before discovery (desktop's
      // prewarmLoginShellPath({ force: true })).
      empty.loginPath = '/home/me/.local/bin:/opt/none';
      empty.filesystem['/home/me/.local/bin/git'] = version('2.48.0');
      const refreshes = (): number =>
        kinds(empty).filter((kind) => kind === 'linux-login-shell-path').length;
      const before = refreshes();
      await expect(select(emptyHost)).resolves.toMatchObject({
        ready: false,
        code: 'git_unavailable',
      });
      expect(refreshes()).toBe(before);
      await expect(select(emptyHost, '', true)).resolves.toMatchObject({
        ready: true,
        path: '/home/me/.local/bin/git',
        version: 'git version 2.48.0',
      });
      expect(refreshes()).toBe(before + 1);
    },
  );

  it.each(['darwin', 'linux'] as const)(
    '%s: a forced recheck revalidates a repaired explicit Git at once (CAN-9905)',
    async (os) => {
      const saved = '/opt/git/bin/git';
      // The saved file keeps its stat identity while it times out, then works.
      const world = createWorld(os, {
        loginPath: '/opt/none',
        filesystem: { [saved]: { ...version('2.48.0'), transient: 'timeout' } },
      });
      const target = fakeHost(world);
      const runs = (): number =>
        world.ran.filter((ran) => ran === saved).length;
      // macOS falls back to discovery, which finds nothing here.
      const blocked = { ready: false, explicit: os === 'linux' };
      await expect(select(target, saved)).resolves.toMatchObject(blocked);
      const failed = runs();
      world.filesystem[saved] = version('2.48.0');
      // No clock advance: an unforced check keeps the remembered rejection.
      await expect(select(target, saved)).resolves.toMatchObject(blocked);
      expect(runs()).toBe(failed);
      // A forced recheck validates the repaired Git anew.
      expect(target.clock.now).toBe(0);
      await expect(select(target, saved, true)).resolves.toMatchObject({
        ready: true,
        origin: 'saved',
        path: saved,
        version: 'git version 2.48.0',
      });
      expect(runs()).toBeGreaterThan(failed);
    },
  );

  it('reports an unvalidated Git where Git is not required', async () => {
    const world = createWorld('linux');
    await expect(
      select(fakeHost(world, {}, { arch: 's390x' })),
    ).resolves.toEqual({
      ready: true,
      version: null,
      path: null,
      origin: 'unvalidated',
      override: false,
    });
    expect(world.probes).toEqual([]);
  });

  it('reports Windows precedence, winget and existing unusable candidates without changing preferences', async () => {
    const saved = 'C:\\Saved Git\\git.exe';
    const override = 'C:\\Override Git\\git.exe';
    const discovered = 'C:\\Discovered Git\\git.exe';
    const world = createWorld('win32', {
      whereExe: {
        git: `${discovered}\r\n${discovered.toUpperCase()}\r\n`,
        winget: 'C:\\winget.exe\r\n',
      },
      filesystem: {
        [saved]: version('2.48.0.windows.1'),
        [override]: version('2.49.0.windows.1'),
        [discovered]: version('2.50.0.windows.1'),
      },
    });
    const localAppData = 'C:\\Users\\Test User\\AppData\\Local';
    const windowsApps = `${localAppData}\\Microsoft\\WindowsApps`;
    const environment: Record<string, string> = {
      ...createChildServices('win32').childEnvironment({
        source: {
          SystemRoot: 'C:\\Windows',
          USERPROFILE: 'C:\\Users\\Test User',
          APPDATA: 'C:\\Users\\Test User\\AppData\\Roaming',
          LOCALAPPDATA: localAppData,
          Path: `${windowsApps};C:\\User Git`,
        },
      }),
      canopy_git_executable: override,
    };
    expect(environment.PATH).not.toContain(windowsApps);
    const target = fakeHost(
      world,
      { environment },
      {
        createRunner: (options) => {
          const runner = worldRunner(world)(options);
          return {
            ...runner,
            async run(command, request): Promise<GitReadOutput> {
              const result = await runner.run(command, request);
              if (
                command.kind === 'where-winget' &&
                !request.environment.PATH?.split(';').includes(windowsApps)
              )
                return output('', 1);
              return result;
            },
          };
        },
      },
    );
    await expect(select(target, saved)).resolves.toMatchObject({
      origin: 'saved',
      wingetAvailable: true,
    });
    delete world.filesystem[saved];
    await expect(select(target, saved)).resolves.toMatchObject({
      origin: 'override',
      wingetAvailable: true,
    });
    world.filesystem[override] = { kind: 'directory' };
    await expect(select(target, saved, true)).resolves.toMatchObject({
      origin: 'discovered',
    });
    world.filesystem[discovered] = {
      kind: 'executable',
      stdout: 'usage: not-git\n',
    };
    await expect(select(target, saved, true)).resolves.toEqual({
      ready: false,
      code: 'selection_rejected',
      explicit: false,
      wingetAvailable: true,
    });
    delete world.filesystem[override];
    delete world.filesystem[discovered];
    delete world.whereExe.winget;
    await expect(select(target, saved)).resolves.toEqual({
      ready: false,
      code: 'git_unavailable',
      explicit: false,
      wingetAvailable: false,
    });
    expect(
      world.ran.filter((candidate) => candidate === discovered.toUpperCase()),
    ).toEqual([]);
    for (const { command, environment: observed } of world.probes)
      if (command.kind !== 'where-winget')
        expect(observed).toEqual(environment);
  });

  it.each(['relative/git.exe', 'C:\\Git\\not-git.exe'])(
    'reports invalid Windows explicit candidate %s as unusable, not absent',
    async (saved) => {
      await expect(
        select(fakeHost(createWorld('win32')), saved, true),
      ).resolves.toMatchObject({
        ready: false,
        code: 'selection_rejected',
        explicit: false,
        wingetAvailable: false,
      });
    },
  );

  it('reports Windows stat failures as missing during detection, not selected-unusable', async () => {
    const saved = 'C:\\Saved Git\\git.exe';
    const world = createWorld('win32', {
      filesystem: { [saved]: version('2.48.0') },
    });
    const target = fakeHost(world);
    await expect(select(target, saved)).resolves.toMatchObject({ ready: true });
    world.filesystem[saved] = { kind: 'eacces' };
    await expect(select(target, saved)).resolves.toEqual({
      ready: false,
      code: 'git_unavailable',
      explicit: false,
      wingetAvailable: false,
    });
  });

  it('reports a Windows candidate removed after successful stat as unusable', async () => {
    const saved = 'C:\\Saved Git\\git.exe';
    const world = createWorld('win32', {
      filesystem: { [saved]: version('2.48.0.windows.1') },
    });
    let release = (): void => undefined;
    let reached = (): void => undefined;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const spawning = new Promise<void>((done) => {
      reached = done;
    });
    const target = fakeHost(
      world,
      {},
      {
        createRunner: (options) => {
          const runner = worldRunner(world)(options);
          return {
            ...runner,
            run: async (command, request): Promise<GitReadOutput> => {
              if (command.kind === 'git-version') {
                reached();
                await held;
              }
              return runner.run(command, request);
            },
          };
        },
      },
    );
    const pending = select(target, saved, true);
    await spawning;
    delete world.filesystem[saved];
    release();
    await expect(pending).resolves.toMatchObject({
      ready: false,
      code: 'selection_rejected',
      explicit: false,
    });
  });

  it('revalidates Windows facts without a rejection TTL and does not join a forced recheck', async () => {
    const saved = 'C:\\Saved Git\\git.exe';
    const world = createWorld('win32', {
      filesystem: { [saved]: version('2.48.0.windows.1') },
    });
    const target = fakeHost(world);
    const facts = (): ReturnType<typeof select> => select(target, saved);
    await facts();
    const first = world.ran.length;
    await facts();
    expect(world.ran.length).toBe(first + 1);
    world.filesystem[saved] = {
      kind: 'executable',
      stdout: 'git version 2.48.0.windows.1\n',
      transient: 'timeout',
    };
    await expect(select(target, saved, true)).resolves.toMatchObject({
      ready: false,
      code: 'selection_rejected',
    });
    world.filesystem[saved] = version('2.48.0.windows.1');
    await expect(select(target, saved, true)).resolves.toMatchObject({
      ready: true,
    });

    let release = (): void => undefined;
    let firstStarted = (): void => undefined;
    let secondStarted = (): void => undefined;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const firstProbe = new Promise<void>((done) => {
      firstStarted = done;
    });
    const secondProbe = new Promise<void>((done) => {
      secondStarted = done;
    });
    let probes = 0;
    const concurrent = fakeHost(
      world,
      {},
      {
        createRunner: (options) => {
          const runner = worldRunner(world)(options);
          return {
            ...runner,
            run: async (command, request): Promise<GitReadOutput> => {
              if (command.kind === 'git-version') {
                probes += 1;
                if (probes === 1) firstStarted();
                if (probes === 2) secondStarted();
                await held;
              }
              return runner.run(command, request);
            },
          };
        },
      },
    );
    const pending = select(concurrent, saved);
    await firstProbe;
    const joined = select(concurrent, saved);
    const forced = select(concurrent, saved, true);
    await secondProbe;
    release();
    await expect(pending).resolves.toMatchObject({ ready: true });
    await expect(joined).resolves.toMatchObject({ ready: true });
    await expect(forced).resolves.toMatchObject({ ready: true });
    expect(probes).toBe(2);
  });

  it('keeps the newer forced Windows detection after the older finishes last', async () => {
    const saved = 'C:\\Saved Git\\git.exe';
    const world = createWorld('win32', {
      filesystem: { [saved]: version('2.48.0.windows.1') },
    });
    let release = (): void => {};
    let started = (): void => {};
    const held = new Promise<void>((done) => {
      release = done;
    });
    const reached = new Promise<void>((done) => {
      started = done;
    });
    let versions = 0;
    const target = fakeHost(
      world,
      {},
      {
        createRunner: (options) => {
          const runner = worldRunner(world)(options);
          return {
            ...runner,
            run: async (command, request): Promise<GitReadOutput> => {
              if (command.kind !== 'git-version')
                return runner.run(command, request);
              versions += 1;
              if (versions === 1) {
                started();
                await held;
                return output('git version 2.40.0.windows.1');
              }
              return output('git version 2.50.0.windows.1');
            },
          };
        },
      },
    );
    const facts = (): ReturnType<typeof select> =>
      target.host.repository.selectExecutable({
        readSavedExecutablePath: () => Promise.resolve(saved),
        signal: neverAborted(),
        recheck: true,
      });
    const older = facts();
    await reached;
    await expect(facts()).resolves.toMatchObject({
      version: 'git version 2.50.0.windows.1',
    });
    release();
    await expect(older).resolves.toMatchObject({
      version: 'git version 2.40.0.windows.1',
    });
    await target.resolve(saved);
    expect(world.checks.at(-1)?.version).toBe('git version 2.50.0.windows.1');
    expect(versions).toBe(2);
  });

  it('reports a stopped host as a failure, writing nothing', async () => {
    const target = fakeHost(macWorld());
    await target.host.stop(neverAborted());
    await expect(select(target)).resolves.toEqual({
      ready: false,
      code: 'stopped',
      explicit: false,
    });
  });
});

// CAN-9912: a read that ran out of time keeps that provenance when its
// cleanup could not be confirmed, so callers can refuse it as out of time.
describe('expiry behind unconfirmed cleanup (CAN-9912)', () => {
  it.each([
    ['a command cap', 'timeout'],
    ['the request deadline', 'deadline_exceeded'],
    ['no expiry', undefined],
  ] as const)(
    'reports cleanup_unconfirmed with %s',
    async (_label, expired) => {
      const world = macWorld();
      const thrown = new GitReadError('cleanup_unconfirmed', {
        failure: new Error('lost proof'),
        ...(expired ? { expired } : {}),
      });
      const target = fakeHost(
        world,
        {},
        {
          createRunner: (options) => {
            const runner = worldRunner(world)(options);
            return {
              ...runner,
              run: (command, request): Promise<GitReadOutput> =>
                command.kind === 'git-dir'
                  ? Promise.reject(thrown)
                  : runner.run(command, request),
            };
          },
        },
      );
      const error = await failure(read(target, { kind: 'git-dir' }));
      expect(error).toBeInstanceOf(GitRepositoryReadError);
      expect(error).toMatchObject({ code: 'cleanup_unconfirmed', expired });
    },
  );
});

/*
 * CAN-9912: Settings' Browse validates the chosen file on the daemon with the
 * read host's own selection rules (`GitReadHost.validateExecutable`), and
 * reports why it refused one. It keeps nothing: the saved preference and
 * every later selection are unchanged.
 */

const BROWSED_VERSION = 'git version 2.47.1\n';
const git = (stdout = BROWSED_VERSION): FileEntry => ({
  kind: 'executable',
  stdout,
});

function browseHostFor(
  os: PlatformOperatingSystem,
  filesystem: Record<string, FileEntry>,
): ReturnType<typeof fakeHost> {
  return fakeHost(createWorld(os, { filesystem }));
}

const liveSignal = (): AbortSignal => new AbortController().signal;

describe('GitReadHost.validateExecutable (CAN-9912)', () => {
  it.each<[PlatformOperatingSystem, string]>([
    ['linux', '/opt/git/bin/git'],
    ['darwin', '/opt/git/bin/git'],
    ['win32', 'C:\\Program Files\\Git\\cmd\\git.exe'],
  ])('accepts a working Git on %s with its version', async (os, path) => {
    const { host, world } = browseHostFor(os, { [path]: git() });
    await expect(host.validateExecutable(path, liveSignal())).resolves.toEqual({
      accepted: true,
      path,
      version: 'git version 2.47.1',
    });
    expect(world.ran).toContain(path);
  });

  it('saves the real path on macOS, as desktop validation did', async () => {
    const { host } = browseHostFor('darwin', {
      '/usr/local/bin/git': { kind: 'symlink', target: '/opt/git/bin/git' },
      '/opt/git/bin/git': git(),
    });
    await expect(
      host.validateExecutable('/usr/local/bin/git', liveSignal()),
    ).resolves.toMatchObject({ accepted: true, path: '/opt/git/bin/git' });
  });

  it.each<[PlatformOperatingSystem, string, Record<string, FileEntry>, string]>(
    [
      ['linux', 'bin/git', {}, 'not-absolute'],
      [
        'win32',
        'C:\\tools\\gitx.exe',
        { 'C:\\tools\\gitx.exe': git() },
        'not-git-exe',
      ],
      ['darwin', '/usr/bin/git', { '/usr/bin/git': git() }, 'shim'],
      ['linux', '/opt/none/git', {}, 'missing'],
      ['win32', 'C:\\none\\git.exe', {}, 'missing'],
      [
        'linux',
        '/opt/dir/git',
        { '/opt/dir/git': { kind: 'directory' } },
        'not-a-file',
      ],
      [
        'linux',
        '/opt/noexec/git',
        { '/opt/noexec/git': { kind: 'noexec' } },
        'not-executable',
      ],
      [
        'linux',
        '/opt/denied/git',
        { '/opt/denied/git': { kind: 'eacces' } },
        'inaccessible',
      ],
      [
        'darwin',
        '/opt/fake/git',
        { '/opt/fake/git': git('hello\n') },
        'no-version',
      ],
    ],
  )(
    'refuses on %s %s (files %j) as %s',
    async (os, candidate, filesystem, reason) => {
      const { host } = browseHostFor(os, filesystem);
      await expect(
        host.validateExecutable(candidate, liveSignal()),
      ).resolves.toEqual({ accepted: false, reason });
    },
  );

  it('keeps nothing: a refusal does not change what selection picks next', async () => {
    const { host, resolve } = browseHostFor('linux', {
      '/opt/good/git': git(),
      '/opt/fake/git': git('hello\n'),
    });
    await expect(
      host.validateExecutable('/opt/fake/git', liveSignal()),
    ).resolves.toMatchObject({ accepted: false });
    await expect(resolve('/opt/good/git')).resolves.toEqual({
      resolved: '/opt/good/git',
    });
  });

  it('rejects, typed, once the host has stopped or the caller aborted', async () => {
    const { host } = browseHostFor('linux', { '/opt/good/git': git() });
    const aborted = new AbortController();
    aborted.abort(new Error('caller left'));
    await expect(
      host.validateExecutable('/opt/good/git', aborted.signal),
    ).rejects.toThrow('caller left');
    await host.stop(liveSignal());
    await expect(
      host.validateExecutable('/opt/good/git', liveSignal()),
    ).rejects.toMatchObject({ code: 'stopped' });
    await expect(
      host.validateExecutable('/opt/good/git', liveSignal()),
    ).rejects.toBeInstanceOf(GitRepositoryReadError);
  });
});

/*
 * CAN-9912 review Run 1: a caller that leaves mid-validation stops the work,
 * not just the wait. No probe starts after the abort, an in-flight probe's
 * own signal aborts, so the runner kills it and removes its scratch.
 */
describe('GitReadHost.validateExecutable cancellation (CAN-9912)', () => {
  const errorMessage = (outcome: unknown): unknown =>
    Reflect.get(Object(Reflect.get(Object(outcome), 'error')), 'message');
  /** A host whose probes record their request signal. */
  function recordingHost(
    os: PlatformOperatingSystem,
    filesystem: Record<string, FileEntry>,
    io?: (world: World) => Partial<SelectionIo>,
  ): FakeHost & { readonly signals: Map<string, AbortSignal> } {
    const world = createWorld(os, { filesystem });
    const signals = new Map<string, AbortSignal>();
    const base = worldIo(world);
    const target = fakeHost(
      world,
      {},
      {
        io: { ...base, ...io?.(world) },
        createRunner: (options) => {
          const runner = worldRunner(world)(options);
          return {
            ...runner,
            run(command, request): Promise<GitReadOutput> {
              if (request.signal) signals.set(command.kind, request.signal);
              return runner.run(command, request);
            },
          };
        },
      },
    );
    return { ...target, signals };
  }

  it('starts no version probe once the caller aborts during the file lookup', async () => {
    let releaseStat = (): void => undefined;
    const statHeld = new Promise<void>((resolve) => {
      releaseStat = resolve;
    });
    const { host, world } = recordingHost(
      'linux',
      { '/opt/git/bin/git': git() },
      (w) => ({
        stat: async (target): Promise<SelectionStats> => {
          await statHeld;
          return worldIo(w).stat(target);
        },
      }),
    );
    const caller = new AbortController();
    const validating = settle(
      host.validateExecutable('/opt/git/bin/git', caller.signal),
    );
    await flush();
    caller.abort(new Error('caller left'));
    releaseStat();
    expect(errorMessage(await validating)).toBe('caller left');
    await flush();
    expect(kinds(world)).not.toContain('git-version');
    expect(world.ran).toEqual([]);
  });

  it('aborts the running version probe and starts no macOS smoke probe after the caller leaves', async () => {
    let releaseVersion = (): void => undefined;
    const { host, world, signals } = recordingHost('darwin', {
      '/opt/git/bin/git': git(),
    });
    world.gates.set(
      'git-version',
      new Promise<void>((resolve) => {
        releaseVersion = resolve;
      }),
    );
    const caller = new AbortController();
    const validating = settle(
      host.validateExecutable('/opt/git/bin/git', caller.signal),
    );
    await flush();
    expect(kinds(world)).toContain('git-version');
    caller.abort(new Error('caller left'));
    expect(errorMessage(await validating)).toBe('caller left');
    expect(signals.get('git-version')?.aborted).toBe(true);
    releaseVersion();
    await flush();
    expect(kinds(world)).not.toContain('git-bare-init-smoke');
  });
});

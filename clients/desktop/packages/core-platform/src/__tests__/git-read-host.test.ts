import { createChildServices } from '../supervision/child';
import { createWindowsClosureWitness } from '../supervision/windows-closure';
import {
  GitIgnoreHostError,
  type GitIgnoreHostFailureCode,
} from '@canopy/core-runtime/node/filesystem/read-only-directory-inputs';
import { GitReadError } from '../git-read/commands';
import {
  createGitReadHost,
  createGitReadHostWith,
  type GitReadHost,
  type GitReadHostCleanupReport,
} from '../git-read/host';
import type { GitReadRunner, GitReadRunnerOptions } from '../git-read/runner';
import {
  createWorld,
  errno,
  fakeHost,
  type FakeHost,
  type FileEntry,
  flush,
  LOGIN_SHELL,
  settle,
  snapshotFor,
  type World,
  worldIo,
  worldRunner,
} from './git-read-host-fakes';

const TTL = 5 * 60_000;
const version = (value: string): FileEntry => ({
  kind: 'executable',
  stdout: `git version ${value}\n`,
});
const NOT_GIT: FileEntry = { kind: 'executable', stdout: 'not git\n' };
const never = (): AbortSignal => new AbortController().signal;
const refused = (failure: string): object => ({ resolved: null, failure });
const probed = (world: World, target: string): number =>
  world.probes.filter(
    ({ command }) => 'executable' in command && command.executable === target,
  ).length;
const logins = (world: World): number =>
  world.probes.filter(({ command }) =>
    command.kind.endsWith('login-shell-path'),
  ).length;
const used = (host: GitReadHost): [string, string | null][] =>
  host.selections().selections.map((git) => [git.executable, git.version]);

function gate(): { readonly wait: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open: () => open() };
}
function hold(world: World, target: string): () => void {
  const held = gate();
  world.gates.set(target, held.wait);
  return held.open;
}
const check = (host: GitReadHost, overrides: object = {}): Promise<unknown> =>
  settle(
    Promise.resolve<unknown>(
      Reflect.apply(host.port.checkIgnoredPaths, undefined, [
        {
          root: '/repo',
          relativePaths: ['x'],
          readSavedExecutablePath: () => Promise.resolve(''),
          signal: never(),
          ...overrides,
        },
      ]),
    ),
  );
const reading = (
  read: (signal: AbortSignal) => Promise<unknown>,
): { readSavedExecutablePath: (signal: AbortSignal) => Promise<unknown> } => ({
  readSavedExecutablePath: read,
});
function scripted(
  outcome: () => Promise<Set<string>>,
  idle: 'idle' | 'pending' = 'idle',
): (options: GitReadRunnerOptions) => GitReadRunner {
  const unused = (): Promise<never> => Promise.reject(new Error('unused'));
  return () => ({
    run: unused,
    checkIgnoredPathsWith: unused,
    checkIgnoredPathsSelected: outcome,
    listIgnoredPathsSelected: unused,
    whenIdle: () => Promise.resolve(idle),
  });
}

it.each<[string, object, GitIgnoreHostFailureCode]>([
  ['an unsupported system', { os: 'aix' }, 'invalid_request'],
  ['no environment', { environment: null }, 'environment_invalid'],
  ['a bad variable', { environment: { PATH: 1 } }, 'environment_invalid'],
  ['a relative directory', { probeDirectory: 'x' }, 'invalid_request'],
])('starts with %s but refuses to run Git', async (_case, bad, code) => {
  const options = {
    os: 'linux' as const,
    environment: {},
    probeDirectory: '/data',
  };
  const host = createGitReadHostWith(Object.assign(options, bad), {
    createRunner: () => {
      throw new Error('ran');
    },
  });
  expect(await check(host)).toEqual({ error: new GitIgnoreHostError(code) });
  expect(() => host.prewarm()).not.toThrow();
  expect(host.lastFailure()).toBe(code);
  await expect(host.stop(never())).resolves.toEqual({ state: 'stopped' });
});

it('refuses malformed requests and never shows a preferences error', async () => {
  const { host, world } = fakeHost(createWorld('linux'));
  const invalid = { error: new GitIgnoreHostError('invalid_request') };
  for (const bad of [
    { signal: undefined },
    { relativePaths: 'x' },
    { readSavedExecutablePath: undefined },
    { root: 1 },
    reading(() => Promise.resolve(1)),
  ])
    expect(await check(host, bad)).toEqual(invalid);
  const unread = reading(() => Promise.reject(new Error('/secret')));
  expect(await check(host, unread)).toEqual({
    error: new GitIgnoreHostError('git_unavailable'),
  });
  expect(await check(host, { ...unread, relativePaths: [] })).toEqual({
    value: new Set(),
  });
  const reason = new Error('gone');
  expect(
    await check(host, { ...unread, signal: AbortSignal.abort(reason) }),
  ).toEqual({ error: reason });
  expect(world.probes).toEqual([]);
});

it.each<[unknown, GitIgnoreHostFailureCode]>([
  [new GitReadError('command_not_found'), 'git_unavailable'],
  [errno('ENOENT', 'spawn /git'), 'git_unavailable'],
  [errno('EPIPE', 'write'), 'exit_status'],
  [new GitReadError('timeout'), 'timeout'],
  [new GitIgnoreHostError('selection_rejected'), 'selection_rejected'],
])('reports %s as %s, unless the caller has left', async (failure, code) => {
  const leaving = new AbortController();
  const createRunner = scripted(() =>
    Promise.resolve().then(() => {
      throw failure;
    }),
  );
  const { host } = fakeHost(createWorld('linux'), {}, { createRunner });
  expect(await check(host)).toEqual({ error: new GitIgnoreHostError(code) });
  expect(host.lastFailure()).toBe(code);
  const pending = check(host, { signal: leaving.signal });
  leaving.abort('left');
  expect(await pending).toEqual({ error: 'left' });
});

it.each(['abort', 'stop'] as const)(
  'ends a request at once on %s, even while preferences are still being read',
  async (ending) => {
    const os = process.platform === 'win32' ? 'win32' : 'linux';
    const { host } = fakeHost(createWorld(os), {}, { createRunner: undefined });
    const controller = new AbortController();
    const seen: AbortSignal[] = [];
    const pending = check(host, {
      root: os === 'win32' ? 'C:\\repo' : '/repo',
      signal: controller.signal,
      ...reading((signal) => {
        seen.push(signal);
        return new Promise(() => undefined);
      }),
    });
    await flush();
    if (ending === 'abort') controller.abort('left');
    else void host.stop(never());
    expect(await pending).toEqual({
      error: ending === 'abort' ? 'left' : new GitIgnoreHostError('stopped'),
    });
    expect(seen.map((signal) => signal.aborted)).toEqual([true]);
  },
);

it('follows a changed setting during one long listing', async () => {
  const world = createWorld('linux', {
    filesystem: { '/a/git': version('2.45.0'), '/b/git': version('2.46.0') },
  });
  const saved = ['/a/git', '/b/git', '/b/git'];
  await check(fakeHost(world).host, {
    relativePaths: Array.from({ length: 10_001 }, (_, i) => `p${i}`),
    ...reading(() => Promise.resolve(saved[world.checks.length])),
  });
  expect(world.checks.map(({ executable }) => executable)).toEqual(saved);
});

it('keeps using a validated Git, finds another when it is removed, and recovers', async () => {
  const world = createWorld('linux', { loginPath: '/a/bin:/usr/bin' });
  const { host, resolve } = fakeHost(world);
  await expect(resolve('')).resolves.toEqual(refused('git_unavailable'));
  expect(host.lastFailure()).toBe('git_unavailable');
  world.filesystem['/a/bin/git'] = version('2.47.1');
  await expect(resolve('')).resolves.toEqual({ resolved: '/a/bin/git' });
  expect(host.lastFailure()).toBeNull();
  await expect(resolve('')).resolves.toEqual({ resolved: '/a/bin/git' });
  expect(probed(world, '/a/bin/git')).toBe(1);
  world.filesystem['/usr/bin/git'] = version('2.43.0');
  delete world.filesystem['/a/bin/git'];
  await expect(resolve('')).resolves.toEqual({ resolved: '/usr/bin/git' });
});

it.each([
  ['linux', '/opt/git', '/usr/bin/git'],
  ['win32', 'C:\\Git\\cmd\\git.exe', 'C:\\Found\\git.exe'],
] as const)(
  '%s: says a chosen Git became inaccessible instead of switching to another',
  async (os, chosen, other) => {
    for (const by of ['saved', 'override']) {
      const world = createWorld(os, {
        filesystem: { [chosen]: version('2.48.0'), [other]: version('2.49.0') },
        whereExe: { git: `${other}\r\n` },
      });
      const CANOPY_GIT_EXECUTABLE = by === 'override' ? chosen : undefined;
      const { resolve } = fakeHost(world, {
        environment: snapshotFor(os, { CANOPY_GIT_EXECUTABLE }),
      });
      const saved = by === 'saved' ? chosen : '';
      await expect(resolve(saved)).resolves.toEqual({ resolved: chosen });
      world.filesystem[chosen] = { kind: 'eacces' };
      await expect(resolve(saved)).resolves.toEqual(
        refused('selection_rejected'),
      );
      expect(world.chosen).toEqual([chosen]);
    }
  },
);

describe('the record of which Git ran', () => {
  it('lists each Git with its version, or none once its file changed', async () => {
    const saved = 'C:\\Git\\cmd\\git.exe';
    const found = 'C:\\Found\\cmd\\git.exe';
    const world = createWorld('win32', {
      filesystem: {
        [saved]: version('2.43.0.windows.1'),
        [found]: version('2.47.1.windows.2'),
      },
      whereExe: { git: `${found}\r\n` },
    });
    const { host, resolve } = fakeHost(world);
    for (const choice of [saved, '', '']) await resolve(choice);
    const before = host.selections();
    world.filesystem[found] = version('2.57.0.windows.1');
    await resolve('');
    expect(before.selections).toHaveLength(2);
    expect(used(host)).toEqual([
      [saved, 'git version 2.43.0.windows.1'],
      [found, 'git version 2.47.1.windows.2'],
      [found, null],
    ]);
  });

  it('stays small and says when it left something out', async () => {
    const paths = ['/0/git', '/1/git', '/2/git', '/3/git', '/4/git'];
    const long = `/${'x'.repeat(4096)}/git`;
    const world = createWorld('linux', {
      filesystem: Object.fromEntries(
        [long, ...paths].map((path) => [path, version('2.47.1')]),
      ),
    });
    world.filesystem['/v/git'] = version(`2.47.1.${'9'.repeat(256)}`);
    for (const extra of [long, '/v/git', '/4/git']) {
      const { host, resolve } = fakeHost(world);
      for (const path of paths.slice(0, 4)) await resolve(path);
      expect(host.selections().overflow).toBe(false);
      await resolve(extra);
      expect(host.selections().overflow).toBe(true);
      expect(used(host).map(([path]) => path)).toEqual(paths.slice(0, 4));
    }
  });

  it('leaves out a Git that never ran', async () => {
    const world = createWorld('linux', {
      filesystem: { '/a/git': version('2.45.0') },
    });
    const { host, resolve } = fakeHost(world);
    for (const stage of ['/a/git', 'git-check-ignore']) {
      const open = hold(world, stage);
      const leaving = new AbortController();
      const pending = check(host, {
        signal: leaving.signal,
        ...reading(() => Promise.resolve('/a/git')),
      });
      await flush(20);
      leaving.abort('left');
      open();
      expect(await pending).toEqual({ error: 'left' });
      await flush();
    }
    world.unspawnable.add('/a/git');
    await expect(resolve('/a/git')).resolves.toEqual(
      refused('git_unavailable'),
    );
    expect(host.selections()).toEqual({ selections: [], overflow: false });
  });
});

describe('the login PATH', () => {
  it('macOS starts on the launch PATH and picks up the login PATH, renewed every five minutes', async () => {
    const world = createWorld('darwin', {
      loginPath: '/login/bin',
      filesystem: {
        '/login/bin/git': version('2.50.0'),
        '/snap/bin/git': version('2.49.0'),
      },
    });
    const { clock, host, resolve } = fakeHost(world, {
      environment: snapshotFor('darwin', { PATH: '/snap/bin' }),
    });
    await expect(resolve('')).resolves.toEqual({ resolved: '/snap/bin/git' });
    await flush();
    delete world.filesystem['/snap/bin/git'];
    await expect(resolve('')).resolves.toEqual({ resolved: '/login/bin/git' });
    host.prewarm();
    expect(logins(world)).toBe(1);
    clock.now += TTL;
    host.prewarm();
    expect(logins(world)).toBe(2);
  });

  it.each(['x64', 'arm64'])(
    'Linux %s waits for it, from SHELL, then the account, then bash',
    async (arch) => {
      const world = createWorld('linux', {
        loginPath: '/login/bin',
        filesystem: { '/login/bin/git': version('2.47.0') },
      });
      const open = hold(world, 'linux-login-shell-path');
      const pending = fakeHost(world, {}, { arch }).resolve('');
      await flush();
      expect(world.ran).toEqual([]);
      open();
      await expect(pending).resolves.toEqual({ resolved: '/login/bin/git' });
      const fish = '/usr/bin/fish';
      for (const [SHELL, uid, expected] of [
        [` ${LOGIN_SHELL} `, 501, LOGIN_SHELL],
        [undefined, 501, fish],
        [undefined, 502, '/bin/bash'],
        ['/missing/sh', 501, '/bin/bash'],
      ] as const) {
        const other = createWorld('linux', {
          getent: `me:x:${uid}:20::/home/me:${fish}\n`,
          filesystem: { [fish]: version('0'), '/bin/bash': version('0') },
        });
        const environment = snapshotFor('linux', { SHELL });
        fakeHost(other, { environment }, { arch }).host.prewarm();
        await flush();
        expect(
          other.probes.flatMap(({ command }) =>
            command.kind === 'linux-login-shell-path' ? [command.shell] : [],
          ),
        ).toEqual([expected]);
      }
    },
  );

  it('is not read where Git is not searched for', async () => {
    for (const [os, arch] of [
      ['linux', 'ppc64'],
      ['win32', 'x64'],
    ] as const) {
      const { host, world } = fakeHost(createWorld(os), {}, { arch });
      host.prewarm();
      await flush();
      expect(world.probes).toEqual([]);
    }
  });
});

describe('choosing Git while requests overlap', () => {
  it.each([
    ['linux', '/s1/git', '/s2/git', 'git_unavailable'],
    ['darwin', '/s1/git', '/s2/git', 'git_unavailable'],
    ['win32', 'C:\\1\\git.exe', 'C:\\2\\git.exe', 'selection_rejected'],
  ] as const)(
    '%s: checks a Git once for everyone, and a slow check of a dropped choice changes nothing',
    async (os, kept, dropped, failure) => {
      const world = createWorld(os, {
        filesystem: { [kept]: version('2.45.0'), [dropped]: NOT_GIT },
      });
      const open = hold(world, dropped);
      const { resolve } = fakeHost(world);
      const slow = [resolve(dropped), resolve(dropped)];
      await flush();
      expect(probed(world, dropped)).toBe(1);
      await expect(resolve(kept)).resolves.toEqual({ resolved: kept });
      const runs = probed(world, kept);
      open();
      for (const each of slow)
        await expect(each).resolves.toEqual(refused(failure));
      await expect(resolve(kept)).resolves.toEqual({ resolved: kept });
      expect(probed(world, kept)).toBe(runs);
      await resolve(dropped);
      expect(probed(world, dropped)).toBe(2);
    },
  );

  it('keeps the choice of the newest request when the previous one is rejoined', async () => {
    const world = createWorld('linux', {
      filesystem: { '/a/git': version('2.45.0'), '/b/git': version('2.46.0') },
    });
    const open = [hold(world, '/a/git'), hold(world, '/b/git')];
    const { resolve } = fakeHost(world);
    const pending = [];
    for (const choice of ['/a/git', '/b/git', '/a/git']) {
      pending.push(resolve(choice));
      await flush();
    }
    open.reverse().forEach((each) => each());
    await Promise.all(pending);
    await expect(resolve('/a/git')).resolves.toEqual({ resolved: '/a/git' });
    expect(probed(world, '/a/git')).toBe(1);
    await resolve('/b/git');
    expect(probed(world, '/b/git')).toBe(2);
  });

  it.each(['before', 'during', 'broken'])(
    'Linux forgets the Git it found once a person picks one (%s its check)',
    async (when) => {
      const world = createWorld('linux', {
        loginPath: '/login/bin',
        filesystem: {
          '/login/bin/git': version('2.43.0'),
          '/opt/git': version('2.45.0'),
        },
      });
      const { clock, resolve } = fakeHost(world);
      const open = when === 'during' ? hold(world, '/login/bin/git') : null;
      const found = resolve('');
      await flush();
      if (when !== 'during') await found;
      if (when === 'broken') {
        world.filesystem['/login/bin/git'] = NOT_GIT;
        world.loginPath = '/empty';
        delete world.filesystem['/login/bin/git'];
        await expect(resolve('')).resolves.toEqual(refused('git_unavailable'));
        world.filesystem['/login/bin/git'] = version('2.43.0');
      } else
        await expect(resolve('/opt/git')).resolves.toEqual({
          resolved: '/opt/git',
        });
      open?.();
      await expect(found).resolves.toEqual({ resolved: '/login/bin/git' });
      world.loginPath = '/home/me/bin:/login/bin';
      world.filesystem['/home/me/bin/git'] = version('2.47.0');
      clock.now += TTL;
      await expect(resolve('')).resolves.toEqual({
        resolved: '/home/me/bin/git',
      });
    },
  );

  it('lets a request time out while the search for Git finishes for the next one', async () => {
    const world = createWorld('darwin', {
      filesystem: {
        '/usr/bin/git': { kind: 'shim' },
        '/usr/local/bin/git': version('2.50.1'),
      },
    });
    const open = hold(world, 'xcode-select-print-path');
    const { host, resolve } = fakeHost(
      world,
      {},
      { timing: { requestDeadlineMs: 50 } },
    );
    await expect(resolve('')).resolves.toEqual(refused('deadline_exceeded'));
    expect(host.lastFailure()).toBe('deadline_exceeded');
    open();
    await flush(20);
    const { length } = world.probes;
    await expect(resolve('')).resolves.toEqual({
      resolved: '/usr/local/bin/git',
    });
    expect(world.probes).toHaveLength(length);
  });

  it.each(['version', 'file', 'login shell'])(
    'gives up on a stuck %s check, blames nothing, and tries again next time',
    async (stuck) => {
      const target = stuck === 'login shell' ? '/usr/bin/git' : '/opt/git';
      const saved = stuck === 'login shell' ? '' : target;
      const world = createWorld('linux', {
        filesystem: { [target]: version('2.45.0') },
      });
      const held = gate();
      const io = worldIo(world);
      if (stuck === 'version') world.gates.set(target, held.wait);
      if (stuck === 'login shell')
        world.gates.set('linux-login-shell-path', held.wait);
      let holding = stuck === 'file';
      const { resolve } = fakeHost(
        world,
        {},
        {
          timing: { requestDeadlineMs: 10_000, detectionDeadlineMs: 30 },
          io: {
            ...io,
            access: async (path) => {
              if (holding) await held.wait;
              return io.access(path);
            },
          },
        },
      );
      await expect(resolve(saved)).resolves.toEqual(
        refused('deadline_exceeded'),
      );
      holding = false;
      world.gates.clear();
      held.open();
      await flush(20);
      await expect(resolve(saved)).resolves.toEqual({ resolved: target });
    },
  );
});

it('skips a Git that prints its version but fails', async () => {
  const world = createWorld('darwin', {
    filesystem: {
      '/broken/git': version('2.50.0'),
      '/usr/local/bin/git': version('2.46.0'),
    },
  });
  const createRunner = (options: GitReadRunnerOptions): GitReadRunner => {
    const runner = worldRunner(world)(options);
    return {
      ...runner,
      run: async (command, request) => {
        const result = await runner.run(command, request);
        return 'executable' in command && command.executable === '/broken/git'
          ? { ...result, code: 1 }
          : result;
      },
    };
  };
  await expect(
    fakeHost(world, {}, { createRunner }).resolve('/broken/git'),
  ).resolves.toEqual({ resolved: '/usr/local/bin/git' });
});

it.each([
  ['linux', '/s1/git', '/usr/bin/git', undefined],
  ['darwin', '/s1/git', '/usr/local/bin/git', '/custom/git'],
  ['win32', 'C:\\s1\\git.exe', 'C:\\found\\git.exe', 'C:\\custom\\git.exe'],
] as const)(
  '%s: retries a rejected Git when its file changes, when the fallback goes, or after five minutes',
  async (os, saved, found, override) => {
    const start = async (): Promise<FakeHost> => {
      const world = createWorld(os, {
        filesystem: { [saved]: NOT_GIT, [found]: version('2.46.0') },
        whereExe: { git: `${found}\r\n` },
      });
      if (override) world.filesystem[override] = NOT_GIT;
      const environment = snapshotFor(os, { CANOPY_GIT_EXECUTABLE: override });
      const fake = fakeHost(world, { environment });
      const first = override ? { resolved: found } : refused('git_unavailable');
      await expect(fake.resolve(saved)).resolves.toEqual(first);
      if (override) world.filesystem[override] = version('2.45.0');
      fake.clock.now += TTL - 1;
      await expect(fake.resolve(saved)).resolves.toEqual(first);
      expect(probed(world, saved)).toBe(1);
      return fake;
    };
    const waited = await start();
    waited.clock.now += 1;
    const next = override ? { resolved: override } : refused('git_unavailable');
    await expect(waited.resolve(saved)).resolves.toEqual(next);
    expect(probed(waited.world, saved)).toBe(2);
    const repaired = await start();
    repaired.world.filesystem[saved] = version('2.50.0');
    await expect(repaired.resolve(saved)).resolves.toEqual({ resolved: saved });
    const gone = await start();
    delete gone.world.filesystem[found];
    await expect(gone.resolve(saved)).resolves.toEqual(next);
  },
);

describe('stopping', () => {
  it('ends open requests, waits for the search, and accepts nothing after', async () => {
    const world = createWorld('linux', {
      filesystem: { '/usr/bin/git': version('2.43.0') },
    });
    const open = hold(world, '/usr/bin/git');
    const { host, resolve } = fakeHost(world);
    await expect(
      Promise.resolve<unknown>(Reflect.apply(host.stop, undefined, [{}])),
    ).rejects.toEqual(new GitIgnoreHostError('invalid_request'));
    const pending = resolve('');
    await flush();
    const stopping = host.stop(never());
    await expect(pending).resolves.toEqual(refused('stopped'));
    open();
    await expect(stopping).resolves.toEqual({ state: 'stopped' });
    const { length } = world.probes;
    host.prewarm();
    await expect(resolve('')).resolves.toEqual(refused('stopped'));
    await expect(host.stop(never())).rejects.toEqual(
      new GitIgnoreHostError('stopped'),
    );
    expect(world.probes).toHaveLength(length);
  });

  it('admits when a Git process may still be running', async () => {
    const world = createWorld('linux', {
      filesystem: { '/usr/bin/git': version('2.43.0') },
    });
    const open = hold(world, '/usr/bin/git');
    const searching = fakeHost(world);
    void searching.resolve('');
    const createRunner = scripted(() => Promise.resolve(new Set()), 'pending');
    const running = fakeHost(createWorld('linux'), {}, { createRunner });
    await check(running.host);
    await flush();
    for (const { host } of [searching, running])
      await expect(host.stop(AbortSignal.abort())).resolves.toEqual({
        state: 'cleanup_unconfirmed',
      });
    open();
  });

  it.each(['stat', 'access'] as const)(
    'does not wait for a stuck file lookup (%s) or start Git after it',
    async (step) => {
      const world = createWorld('linux', {
        filesystem: { '/opt/git': version('2.45.0') },
      });
      const held = gate();
      const io = worldIo(world);
      const stuck = {
        ...io,
        [step]: async (path: string): Promise<unknown> => {
          await held.wait;
          return io[step](path);
        },
      };
      const { host, resolve } = fakeHost(world, {}, { io: stuck });
      const pending = resolve('/opt/git');
      await flush();
      await expect(host.stop(never())).resolves.toEqual({ state: 'stopped' });
      await expect(pending).resolves.toEqual(refused('stopped'));
      held.open();
      await flush(20);
      expect(world.probes).toEqual([]);
    },
  );

  it('reports failed cleanup, even to a listener that throws', async () => {
    const reports: GitReadHostCleanupReport[] = [];
    const { host, captured } = fakeHost(createWorld('darwin'), {
      onCleanupReport: (report) => {
        reports.push(report);
        throw new Error('listener');
      },
    });
    await check(host);
    captured.options?.onKillCleanup?.('failed');
    captured.options?.onScratchCleanupFailure?.(errno('EBUSY'));
    captured.options?.onScratchCleanupFailure?.(
      new GitReadError('cleanup_unconfirmed'),
    );
    expect(reports).toEqual([
      { kind: 'kill', outcome: 'failed' },
      { kind: 'scratch_removal', outcome: 'failed' },
      { kind: 'scratch_removal', outcome: 'cleanup_unconfirmed' },
    ]);
  });
});

it('gives macOS checks the account name and shell, and a usable scratch folder', async () => {
  const checksWith = async (
    environment: Record<string, string | undefined>,
    userInfo: () => { username: string; shell: string },
  ): Promise<object> => {
    const world = createWorld('darwin', {
      filesystem: { '/opt/git': version('2.51.0') },
    });
    const { resolve } = fakeHost(
      world,
      { environment: snapshotFor('darwin', environment) },
      { userInfo },
    );
    await resolve('/opt/git');
    const [smoke] = world.probes.flatMap(({ command, environment: env }) =>
      command.kind === 'git-bare-init-smoke' ? [{ command, env }] : [],
    );
    const { SHELL, USER, LOGNAME } = smoke?.env ?? {};
    return [SHELL, USER, LOGNAME, smoke?.command.temporaryRoot];
  };
  const me = (shell: string) => (): { username: string; shell: string } => ({
    username: 'me',
    shell,
  });
  const unset = { SHELL: undefined, USER: 'stale' };
  expect(await checksWith({ ...unset, TMPDIR: '/var/t' }, me('/fish'))).toEqual(
    ['/fish', 'me', 'me', '/var/t'],
  );
  expect(
    await checksWith({ SHELL: '/bin/bash', TMPDIR: 'x' }, me('/fish')),
  ).toEqual(['/bin/bash', 'me', 'me', '/tmp']);
  expect(await checksWith(unset, me('fish'))).toMatchObject([
    '/bin/zsh',
    'me',
    'me',
    '/tmp',
  ]);
  expect(
    await checksWith({ SHELL: undefined }, () => {
      throw new Error('no account');
    }),
  ).toEqual(['/bin/zsh', undefined, undefined, '/tmp']);
});

it('checks Git in the data folder, never in the repository, and saves nothing', async () => {
  for (const [os, repo, data] of [
    ['darwin', '/repo', '/canopy-data'],
    ['linux', '/repo', '/canopy-data'],
    ['win32', 'C:\\repo', 'C:\\canopy-data'],
  ] as const) {
    const world = createWorld(os, {
      whereExe: { git: 'C:\\Git\\cmd\\git.exe\r\n' },
      filesystem: {
        '/usr/local/bin/git': version('2.50.1'),
        '/usr/bin/git': version('2.43.0'),
        'C:\\Git\\cmd\\git.exe': version('2.51.0'),
      },
    });
    const environment = snapshotFor(os);
    await fakeHost(world, { environment }).resolve('');
    expect(new Set(world.probes.map(({ cwd }) => cwd))).toEqual(
      new Set([data]),
    );
    expect(world.checks.map(({ cwd }) => cwd)).toEqual([repo]);
    expect(environment).toEqual(snapshotFor(os));
  }
});

describe('the CANOPY_GIT_EXECUTABLE override', () => {
  it.each([
    'git.exe',
    '.\\git.exe',
    'C:git.exe',
    '\\git.exe',
    '\\\\?\\C:\\git.exe',
    '\\\\.\\C:\\git.exe',
    '//?/C:/git.exe',
    '  C:git.exe  ',
    'git;other',
    ' ',
  ])('Windows never runs %j', async (override) => {
    const found = 'C:\\Program Files\\Git\\cmd\\git.exe';
    const environment = createChildServices('win32').childEnvironment({
      source: snapshotFor('win32', {
        APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
        ProgramFiles: 'C:\\Program Files',
        canopy_git_executable: override,
      }),
    });
    const code = override.trim() ? 'selection_rejected' : 'git_unavailable';
    for (const installed of [true, false]) {
      const world = createWorld('win32', {
        filesystem: {
          [override.trim()]: version('2.99.0'),
          ...(installed && { [found]: version('2.50.0') }),
        },
      });
      const { host } = fakeHost(world, { environment });
      const saved = (): Promise<string> => Promise.resolve('');
      await expect(
        host.repository.selectExecutable({
          ...{ signal: never(), recheck: false },
          readSavedExecutablePath: saved,
        }),
      ).resolves.toMatchObject(
        installed
          ? { origin: 'discovered', override: Boolean(override.trim()) }
          : { code, explicit: false, wingetAvailable: false },
      );
      const write = host.selectWriteExecutable(saved, never());
      if (installed) await expect(write).resolves.toBe(found);
      else await expect(write).rejects.toMatchObject({ code });
      for (const seen of [world.attempts, world.ran])
        expect(seen).not.toContain(override.trim());
    }
  });

  it('Windows never looks up a relative path', async () => {
    const found = 'C:\\Tools\\git.exe';
    const world = createWorld('win32', {
      whereExe: { git: `relative\\git.exe\r\n${found}\r\n` },
      filesystem: {
        'git.exe': version('2.51.0'),
        'relative\\git.exe': version('2.51.0'),
        [found]: version('2.50.0'),
      },
    });
    await expect(fakeHost(world).resolve('git.exe')).resolves.toEqual({
      resolved: found,
    });
    expect(world.attempts).toEqual([found]);
  });

  it.each(['darwin', 'linux'] as const)(
    '%s: reaches the daemon and is used for reads and writes, unless unsafe',
    async (os) => {
      const launched = (value: string): Record<string, string> =>
        createChildServices(os).childEnvironment({
          source: snapshotFor(os, { CANOPY_GIT_EXECUTABLE: value }),
        });
      for (const unsafe of ['git-shim.sh', '/e2e/git\nshim'])
        expect(launched(unsafe)).not.toHaveProperty('CANOPY_GIT_EXECUTABLE');
      const shim = '/home/tester/git-shim.sh';
      const world = createWorld(os, {
        filesystem: { [shim]: version('2.50.0'), '/usr/bin/git': NOT_GIT },
      });
      const { host, resolve } = fakeHost(world, {
        environment: launched(shim),
      });
      await expect(resolve('')).resolves.toEqual({ resolved: shim });
      await expect(
        host.selectWriteExecutable(() => Promise.resolve(''), never()),
      ).resolves.toBe(shim);
      expect(world.ran).not.toContain('/usr/bin/git');
    },
  );

  it('Linux never replaces it with another Git', async () => {
    const world = createWorld('linux', {
      filesystem: { '/usr/bin/git': version('2.43.0') },
    });
    const environment = snapshotFor('linux', {
      CANOPY_GIT_EXECUTABLE: '/a/git',
    });
    await expect(fakeHost(world, { environment }).resolve('')).resolves.toEqual(
      refused('git_unavailable'),
    );
  });

  it('is all that an unsupported Linux architecture uses, or plain git', async () => {
    for (const [CANOPY_GIT_EXECUTABLE, resolved] of [
      [undefined, 'git'],
      [' /env/git ', '/env/git'],
    ] as const) {
      const world = createWorld('linux');
      const { host, resolve } = fakeHost(
        world,
        { environment: snapshotFor('linux', { CANOPY_GIT_EXECUTABLE }) },
        { arch: 'ppc64' },
      );
      await expect(resolve('/saved/git')).resolves.toEqual({ resolved });
      expect(used(host)).toEqual([[resolved, null]]);
      expect([...world.probes, ...world.attempts]).toEqual([]);
    }
  });
});

it('Windows cleanup is proven only for hosts opened and stopped in the same run', async () => {
  const open = (): GitReadHost =>
    createGitReadHost({
      os: 'win32',
      environment: {},
      probeDirectory: 'C:\\data',
    });
  const proven = async (
    run: () => Promise<unknown>,
    after?: () => Promise<unknown>,
  ): Promise<boolean> => {
    const witness = createWindowsClosureWitness();
    await witness.run(run);
    await after?.();
    return witness.accepts(witness.finalize());
  };
  const stop = (host: GitReadHost): Promise<unknown> => host.stop(never());
  expect(await proven(() => stop(open()))).toBe(true);
  expect(await proven(() => Promise.resolve(open()))).toBe(false);
  const earlier = open();
  expect(await proven(() => stop(earlier).then(() => stop(open())))).toBe(
    false,
  );
  let crossing = open();
  expect(
    await proven(
      () => Promise.resolve((crossing = open())),
      async () => {
        expect(await proven(() => stop(crossing))).toBe(false);
      },
    ),
  ).toBe(false);
  let outside = open();
  expect(
    await proven(
      () => Promise.resolve((outside = open())),
      () => stop(outside),
    ),
  ).toBe(false);
});

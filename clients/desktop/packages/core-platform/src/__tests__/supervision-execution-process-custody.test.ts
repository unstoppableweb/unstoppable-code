import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type * as Runtime from '@canopy/core-runtime';
import {
  createExecutionProcessServices,
  type ExecutionProcessOperations,
} from '../supervision/execution-process';
import { NODE_SUPERVISION } from '../supervision/shared';

class FakeChild extends EventEmitter {
  readonly pid = 4000;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, signal);
  }
}

type Kill = (signal: string | number) => void;
const err = (code: string): Error => Object.assign(new Error(code), { code });
const typed = (code: string): unknown =>
  expect.objectContaining({ name: 'ExecutionProcessError', code });
const tick = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));
const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
const text = async (
  output: Runtime.PlatformExecutionOutput | null,
): Promise<string> => Buffer.from((await output?.read()) ?? []).toString();
const settled = async (work: Promise<unknown>): Promise<boolean> => {
  let done = false;
  void work.then(() => (done = true));
  await tick();
  return done;
};
const TIMING = { graceMs: 50, cleanupMs: 50, pollMs: 1, survivorPollMs: 5 };

const opened: Runtime.PlatformExecutionProcessServices[] = [];
let hostListeners: unknown[] = [];
beforeEach(() => {
  hostListeners = process.listeners('exit');
});
afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((s) => s.shutdown()));
  for (const listener of process.listeners('exit'))
    if (!hostListeners.includes(listener))
      process.removeListener('exit', listener);
  jest.restoreAllMocks();
});
const runHostExit = (): void => {
  for (const listener of process.listeners('exit'))
    if (!hostListeners.includes(listener)) listener(0);
};

function posix(
  options: { kill?: Kill; timing?: Partial<ExecutionProcessOperations> } = {},
): {
  services: Runtime.PlatformExecutionProcessServices;
  start: (
    request?: Partial<Runtime.PlatformExecutionRequest>,
  ) => Promise<Runtime.PlatformExecutionProcess>;
  root: FakeChild;
  spawn: jest.Mock;
  signals: (string | number)[];
} {
  const root = new FakeChild();
  const signals: (string | number)[] = [];
  let gone = false;
  const kill: Kill =
    options.kill ??
    ((signal): void => {
      if (signal === 'SIGKILL') gone = true;
      if (gone && signal === 0) throw err('ESRCH');
    });
  const spawn: jest.Mock = jest.fn(() => {
    setImmediate(() => root.emit('spawn'));
    return root;
  });
  const services = createExecutionProcessServices(
    { os: 'linux', nativePath: undefined },
    {
      spawn,
      supervision: {
        ...NODE_SUPERVISION,
        kill: (pid, signal): void => {
          expect(pid).toBe(-root.pid);
          signals.push(signal);
          kill(signal);
        },
      },
      ...TIMING,
      ...options.timing,
    },
  );
  const start = (
    request: Partial<Runtime.PlatformExecutionRequest> = {},
  ): Promise<Runtime.PlatformExecutionProcess> =>
    services.start({
      executable: '/usr/bin/tool',
      args: ['--flag'],
      cwd: '/work',
      environment: { PATH: '/usr/bin:/bin' },
      ...request,
    });
  opened.push(services);
  return { services, start, root, spawn, signals };
}

describe('a POSIX process group', () => {
  it('starts detached with only the requested environment, and is asked before it is killed', async () => {
    const h = posix();
    const child = await h.start({ stdin: 'pipe' });
    expect(h.spawn).toHaveBeenCalledWith('/usr/bin/tool', ['--flag'], {
      detached: true,
      windowsHide: false,
      cwd: '/work',
      env: { PATH: '/usr/bin:/bin' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    await child.terminate();
    expect(h.signals.filter(Boolean)).toEqual(['SIGTERM', 'SIGKILL']);
    expect([h.signals[0], h.signals.at(-1)]).toEqual([0, 0]);
    const count = h.signals.length;
    await child.terminate({ mode: 'force' });
    expect(h.signals).toHaveLength(count);
  });

  it('gives a late KILL its whole cleanup window', async () => {
    let lag = 0;
    const now = performance.now.bind(performance);
    jest.spyOn(performance, 'now').mockImplementation(() => now() + lag);
    let probes = -1;
    const h = posix({
      timing: { cleanupMs: 10_000 },
      kill: (signal) => {
        if (signal === 'SIGTERM') lag += 60_000;
        if (signal === 'SIGKILL') probes = Math.max(probes, 0);
        if (signal === 0 && probes >= 0 && ++probes > 1) throw err('ESRCH');
      },
    });
    await expect((await h.start()).terminate()).resolves.toBeUndefined();
  });

  it('never claims a group it may not signal was cleaned up', async () => {
    const h = posix({
      kill: () => {
        throw err('EPERM');
      },
    });
    const child = await h.start();
    await expect(child.terminate({ mode: 'force' })).rejects.toEqual(
      typed('unavailable'),
    );
    expect(h.signals.at(-1)).toBe(0);
    await expect(child.outcome).resolves.toEqual({
      kind: 'lost',
      code: null,
      signal: null,
      output: 'discarded',
    });
  });

  it.each(['empty at exit', 'emptied later'])(
    'is never signalled again once %s',
    async (when) => {
      let members = when === 'emptied later';
      const h = posix({
        kill: (signal) => {
          if (signal === 0 && !members) throw err('ESRCH');
        },
      });
      const child = await h.start();
      h.root.exit(0);
      await expect(child.outcome).resolves.toMatchObject({ kind: 'exited' });
      members = false;
      await wait(30);
      const count = h.signals.length;
      await child.terminate();
      await h.services.shutdown();
      runHostExit();
      expect(h.signals).toEqual(Array.from({ length: count }, () => 0));
    },
  );

  it('is not signalled after its exited root can no longer vouch for it', async () => {
    const h = posix({ timing: { survivorPollMs: 60_000, reservationMs: 20 } });
    const child = await h.start();
    h.root.exit(0);
    await child.outcome;
    await wait(50);
    await expect(child.terminate({ mode: 'force' })).rejects.toEqual(
      typed('unavailable'),
    );
    await expect(h.services.shutdown()).rejects.toEqual(typed('unavailable'));
    runHostExit();
    expect(h.signals).toEqual([0]);
  });

  it('is killed by a shutdown that overtook its start, and when the host exits', async () => {
    const overtaken = posix();
    const starting = overtaken.start();
    await overtaken.services.shutdown();
    expect(overtaken.signals).toContain('SIGKILL');
    overtaken.root.exit(null, 'SIGKILL');
    await expect((await starting).outcome).resolves.toMatchObject({
      kind: 'cancelled',
    });
    const h = posix();
    await h.start();
    runHostExit();
    expect(h.signals).toEqual([0, 'SIGKILL']);
  });
});

describe('a Windows job', () => {
  type Native = Record<string, jest.Mock<unknown, unknown[]> | undefined>;
  interface WindowsHost extends Pick<
    ReturnType<typeof posix>,
    'services' | 'start'
  > {
    native: Native;
    state: { root: string; released: boolean; members: boolean };
    streams: Map<string, PassThrough>;
    connect: jest.Mock<Promise<PassThrough>, [string, boolean]>;
    open: () => void;
    exit(code: number): void;
  }
  const PIPES = { stdin: 'in', stdout: 'out', stderr: 'err' };
  const fail = (code: string): jest.Mock<never, []> =>
    jest.fn((): never => {
      throw err(code);
    });
  const REQUEST: Runtime.PlatformExecutionRequest = {
    executable: 'C:\\tools\\tool.exe',
    args: [],
    cwd: 'C:\\work',
    environment: { SystemRoot: 'C:\\Windows' },
  };

  function windows(
    overrides: Native = {},
    options: { hold?: boolean; refuse?: string; connect?: false } = {},
  ): WindowsHost {
    const signal: { signal: number | null } = { signal: null };
    const state = {
      root: 'running',
      code: 0,
      ...signal,
      members: true,
      released: false,
    };
    const live = (): void => {
      if (state.released) throw err('ERR_OWNED_CHILD_HANDLE');
    };
    const native: Native = {
      spawn: jest.fn(),
      launch: jest.fn((...args: unknown[]) => ({
        handle: {},
        pid: 4000,
        ...PIPES,
        stdin: args[5] ? PIPES.stdin : null,
      })),
      resume: jest.fn(() => true),
      observe: jest.fn(() => {
        live();
        const { root, code, signal } = state;
        return root === 'exited'
          ? { state: root, code: signal ? null : code, signal }
          : { state: root };
      }),
      stopGroup: jest.fn(() => {
        live();
        Object.assign(state, { root: 'exited', signal: 9, members: false });
        return true;
      }),
      members: jest.fn(() => (state.members ? 1 : 0)),
      release: jest.fn(() => {
        live();
        state.released = state.root === 'exited' && !state.members;
        return state.released;
      }),
      commit: jest.fn(),
      rollbackSync: jest.fn(() => true),
      rollbackUndelivered: jest.fn(() => true),
      ...overrides,
    };
    jest.spyOn(process, 'dlopen').mockImplementation((module) => {
      Object.assign(module, { exports: native });
    });
    const streams = new Map<string, PassThrough>();
    const waiting: (() => void)[] = [];
    const connect = jest.fn<Promise<PassThrough>, [string, boolean]>(
      (pipe) =>
        new Promise<PassThrough>((resolve, reject) => {
          const settle = (): void => {
            if (pipe === options.refuse) return reject(err('ENOENT'));
            streams.set(pipe, new PassThrough());
            resolve(streams.get(pipe) ?? new PassThrough());
          };
          if (options.hold) waiting.push(settle);
          else settle();
        }),
    );
    const files = ['tool.exe', 'run.cmd', 'run.bat.', 'run.cmd '];
    const services = createExecutionProcessServices(
      { os: 'win32', nativePath: 'C:\\addon\\core-owned-child.node' },
      {
        ...TIMING,
        ...(options.connect !== false && { connect }),
        isFile: (file) => files.includes(file.replace('C:\\tools\\', '')),
      },
    );
    opened.push(services);
    return {
      native,
      state,
      services,
      streams,
      connect,
      open: (): void => waiting.splice(0).forEach((settle) => settle()),
      start: (
        request: Partial<Runtime.PlatformExecutionRequest> = {},
      ): Promise<Runtime.PlatformExecutionProcess> =>
        services.start({ ...REQUEST, ...request }),
      exit(code: number): void {
        Object.assign(state, { root: 'exited', code });
        streams.forEach((stream) => stream.end());
      },
    };
  }

  it('is created suspended with only the requested environment, and runs once its pipes are ours', async () => {
    const h = windows({}, { hold: true });
    const starting = h.start({ args: ['--flag', 'a b'], stdin: 'pipe' });
    expect(h.native.launch).toHaveBeenCalledWith(
      'C:\\tools\\tool.exe',
      ['C:\\tools\\tool.exe', '--flag', 'a b'],
      [
        'SystemRoot=C:\\Windows',
        'HOMEDRIVE=',
        'HOMEPATH=',
        'LOGONSERVER=',
        'PATH=',
        'SYSTEMDRIVE=',
        'TEMP=',
        'USERDOMAIN=',
        'USERNAME=',
        'USERPROFILE=',
        'WINDIR=',
      ],
      'C:\\work',
      expect.stringMatching(/^[0-9a-f]{32}$/),
      true,
    );
    await tick();
    expect(new Map(h.connect.mock.calls)).toEqual(
      new Map([
        ['in', true],
        ['out', false],
        ['err', false],
      ]),
    );
    expect(h.native.resume).not.toHaveBeenCalled();
    h.open();
    const child = await starting;
    expect(h.native.resume).toHaveBeenCalledTimes(1);
    await child.stdin?.write(Buffer.from('typed'));
    expect(String(h.streams.get('in')?.read())).toBe('typed');
    h.streams.get('out')?.write('printed');
    h.streams.get('err')?.write('warned');
    expect(await text(child.stdout)).toBe('printed');
    expect(await text(child.stderr)).toBe('warned');
    h.exit(3);
    await expect(child.outcome).resolves.toEqual({
      kind: 'exited',
      code: 3,
      signal: null,
      output: 'complete',
    });
  });

  it.each<[string, Partial<Runtime.PlatformExecutionRequest>, string]>([
    ['a batch file', { executable: 'C:\\tools\\run.cmd' }, ''],
    ['a disguised batch file', { executable: 'C:\\tools\\run.bat.' }, ''],
    ['a padded batch file', { executable: 'C:\\tools\\run.cmd ' }, ''],
    ['a missing file', { executable: 'C:\\tools\\missing.exe' }, ''],
    ['a POSIX path', { executable: '/bin/tool' }, 'invalid_argument'],
    [
      'variables that differ only by case',
      { environment: { Path: 'C:\\a', PATH: 'C:\\b' } },
      'invalid_argument',
    ],
    [
      'a variable name with =',
      { environment: { '=C:': 'C:\\' } },
      'invalid_argument',
    ],
  ])('is not created for %s', async (...[, request, code]) => {
    const h = windows();
    await expect(h.start(request)).rejects.toEqual(
      typed(code || 'failed_precondition'),
    );
    expect(h.native.launch).not.toHaveBeenCalled();
  });

  it('runs the .exe behind a bare name, and nothing without its addon', async () => {
    const h = windows();
    await h.start({ executable: 'C:\\tools\\tool' });
    expect(h.native.launch?.mock.calls[0]?.slice(0, 2)).toEqual([
      'C:\\tools\\tool.exe',
      ['C:\\tools\\tool'],
    ]);
    await expect(windows({ launch: undefined }).start()).rejects.toEqual(
      typed('capability_unavailable'),
    );
    const bare = createExecutionProcessServices({
      os: 'win32',
      nativePath: undefined,
    });
    await expect(bare.start(REQUEST)).rejects.toEqual(
      typed('capability_unavailable'),
    );
  });

  it('shares one stop between terminate and shutdown', async () => {
    const h = windows();
    const child = await h.start();
    const stopping = child.terminate();
    await expect(h.services.shutdown()).resolves.toBeUndefined();
    await expect(stopping).resolves.toBeUndefined();
    expect(h.state.released).toBe(true);
    await expect(child.outcome).resolves.toEqual({
      kind: 'cancelled',
      code: null,
      signal: 'SIGKILL',
      output: 'discarded',
    });
  });

  it('reports a crash, and a root it can no longer see', async () => {
    const crashed = windows();
    const child = await crashed.start();
    crashed.exit(0xc0000005);
    await expect(child.outcome).resolves.toMatchObject({
      kind: 'crashed',
      code: 0xc0000005,
    });
    const lost = windows();
    const unseen = await lost.start();
    lost.state.root = 'lost';
    await expect(unseen.outcome).resolves.toMatchObject({
      kind: 'lost',
      output: 'discarded',
    });
  });

  it('keeps an exited root until its last member is gone', async () => {
    const h = windows();
    const child = await h.start();
    h.exit(0);
    await child.outcome;
    runHostExit();
    expect(h.native.rollbackSync).toHaveBeenCalledTimes(1);
    h.state.members = false;
    await wait(30);
    runHostExit();
    expect(h.native.rollbackSync).toHaveBeenCalledTimes(1);
    expect(h.native.stopGroup).not.toHaveBeenCalled();
  });

  it.each<[string, Native, { refuse?: string }]>([
    [
      'another process took its pipe',
      { resume: fail('ERR_OWNED_CHILD_SPAWN') },
      {},
    ],
    ['a pipe could not be connected', {}, { refuse: PIPES.stderr }],
  ])('is ended without running when %s', async (...[, native, options]) => {
    const h = windows(native, options);
    await expect(h.start()).rejects.toEqual(typed('failed_precondition'));
    expect(h.native.stopGroup).toHaveBeenCalled();
    expect(h.streams.get('out')?.destroyed).toBe(true);
    if (options.refuse) expect(h.native.resume).not.toHaveBeenCalled();
  });

  it('is ended without running when a shutdown overtook its start', async () => {
    const h = windows({}, { hold: true });
    const starting = h.start();
    await h.services.shutdown();
    expect(h.native.stopGroup).toHaveBeenCalled();
    h.open();
    await expect(starting).rejects.toEqual(typed('failed_precondition'));
    expect(h.native.resume).not.toHaveBeenCalled();
  });

  it('reports a child it could not end, and lets shutdown try again', async () => {
    const h = windows({}, { refuse: PIPES.stderr });
    h.native.stopGroup?.mockImplementationOnce(fail('ERR_OWNED_CHILD_LOST'));
    await expect(h.start()).rejects.toEqual(typed('unavailable'));
    expect(h.state.released).toBe(false);
    await expect(h.services.shutdown()).resolves.toBeUndefined();
    expect(h.state.released).toBe(true);
  });

  it('never confirms shutdown after a launch whose clean-up failed, yet stops the rest', async () => {
    const h = windows();
    const child = await h.start();
    h.native.launch?.mockImplementation(fail('ERR_OWNED_CHILD_CLEANUP'));
    await expect(h.start()).rejects.toEqual(typed('unavailable'));
    for (let attempt = 0; attempt < 2; attempt += 1)
      await expect(h.services.shutdown()).rejects.toEqual(typed('unavailable'));
    await expect(child.outcome).resolves.toMatchObject({ kind: 'cancelled' });
    runHostExit();
    expect(h.native.rollbackUndelivered).toHaveBeenCalledTimes(1);

    const clean = windows({ launch: fail('ERR_OWNED_CHILD_SPAWN') });
    await expect(clean.start()).rejects.toEqual(typed('failed_precondition'));
    await expect(clean.services.shutdown()).resolves.toBeUndefined();
  });

  (process.platform === 'win32' ? it.skip : it)(
    'keeps stdin writable when the other end of its pipe says nothing',
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'pipes-'));
      const servers: Server[] = [];
      const sockets: Socket[] = [];
      let received = '';
      const listen = (name: string): Promise<string> =>
        new Promise((resolve) => {
          const file = path.join(dir, name);
          const server = createServer({ allowHalfOpen: true }, (socket) => {
            sockets.push(socket);
            if (name !== 'in') return;
            socket.on('data', (chunk: Buffer) => (received += String(chunk)));
            socket.end();
          });
          servers.push(server.listen(file, () => resolve(file)));
        });
      const [stdin, stdout, stderr] = await Promise.all(
        ['in', 'out', 'err'].map(listen),
      );
      try {
        const launch = jest.fn(() => ({
          handle: {},
          pid: 4000,
          stdin,
          stdout,
          stderr,
        }));
        const h = windows({ launch }, { connect: false });
        const child = await h.start({ stdin: 'pipe' });
        await wait(50);
        await child.stdin?.write(Buffer.from('typed'));
        await child.stdin?.end();
        await wait(50);
        expect(received).toBe('typed');
        await child.terminate();
      } finally {
        sockets.forEach((socket) => socket.destroy());
        servers.forEach((server) => server.close());
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('output of an owned process', () => {
  it('is handed over only as fast as it is acknowledged', async () => {
    const { start, root } = posix();
    const child = await start({ outputWindowBytes: 4 });
    root.stdout.write('abcdefgh');
    expect(await text(child.stdout)).toBe('abcd');
    const more = child.stdout.read();
    expect(await settled(more)).toBe(false);
    child.stdout.acknowledge(2);
    expect(Buffer.from((await more) ?? []).toString()).toBe('ef');
    child.stdout.acknowledge(100);
    expect(await text(child.stdout)).toBe('gh');
  });

  it('is delivered before the outcome, whether or not it was acknowledged', async () => {
    const onRootTreeEmpty = jest.fn(() => {
      throw new Error('observer');
    });
    const { start, root } = posix({ timing: { onRootTreeEmpty } });
    const child = await start({ outputWindowBytes: 4 });
    root.stdout.write('ab');
    root.exit(5);
    expect(await settled(child.outcome)).toBe(false);
    const exited = { kind: 'exited', code: 5, signal: null };
    expect(onRootTreeEmpty.mock.calls).toEqual([[false, exited]]);
    const order: unknown[] = [];
    void child.outcome.then((outcome) => order.push(outcome));
    order.push(await text(child.stdout));
    await child.outcome;
    expect(order).toEqual(['ab', { ...exited, output: 'complete' }]);
    await expect(child.stdout.read()).resolves.toBeNull();
  });

  it('ends when its pipe fails, and does not count unwanted stderr as lost', async () => {
    const { start, root } = posix();
    const child = await start({ stderr: 'discard' });
    root.stderr.write('noise');
    root.stdout.destroy(new Error('pipe failed'));
    root.exit(0);
    await expect(child.outcome).resolves.toMatchObject({
      kind: 'exited',
      code: 0,
      output: 'complete',
    });
    await expect(child.stdout.read()).resolves.toBeNull();
  });

  it('left unread is discarded by shutdown without signalling an empty group', async () => {
    const h = posix({
      kill: (signal) => {
        if (signal === 0) throw err('ESRCH');
      },
    });
    const child = await h.start({ outputWindowBytes: 4 });
    h.root.stdout.write('abcdefgh');
    await child.stdout.read();
    h.root.exit(0);
    expect(await settled(child.outcome)).toBe(false);
    await h.services.shutdown();
    await expect(child.outcome).resolves.toEqual({
      kind: 'exited',
      code: 0,
      signal: null,
      output: 'discarded',
    });
    expect(h.signals).toEqual([0]);
  });

  it('has one reader at a time, who may stop waiting', async () => {
    const { start, root } = posix();
    const { stdout } = await start();
    const controller = new AbortController();
    const reason = new Error('stop waiting');
    const read = stdout.read({ signal: controller.signal });
    await expect(stdout.read()).rejects.toEqual(typed('failed_precondition'));
    controller.abort(reason);
    await expect(read).rejects.toBe(reason);
    root.stdout.write('x');
    expect(await text(stdout)).toBe('x');
    for (const bytes of [-1, 1.5, Number.NaN])
      await expect(
        Promise.resolve(bytes).then((n) => stdout.acknowledge(n)),
      ).rejects.toEqual(typed('invalid_argument'));
    const last = stdout.read();
    stdout.discard();
    await expect(last).resolves.toBeNull();
  });
});

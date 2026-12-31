import { createHook, executionAsyncId } from 'node:async_hooks';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitReadCommand } from '../git-read/commands';
import {
  createGitReadRunner,
  supervisionFor,
  type GitReadRequest,
  type GitReadRunner,
  type GitReadRunnerOptions,
  type ScratchOperations,
} from '../git-read/runner';
import { killProcessTree } from '../supervision/kill-tree';
import type { SupervisionOperations } from '../supervision/shared';
import { createWindowsClosureWitness } from '../supervision/windows-closure';

const HOST =
  process.platform === 'darwin' || process.platform === 'linux'
    ? process.platform
    : undefined;
const posix = HOST ? describe : describe.skip;
const MiB = 1024 * 1024;
const GROUP = 'sleep 30 & sleep 30 & : > "$PIDFILE.ready"; wait';
const PATIENT = { drainMs: 100, cleanupReserveMs: 3000, escalateMs: 2000 };
const WINDOWS_ENV = {
  SystemRoot: 'C:\\Windows',
  PATH: 'C:\\Windows\\System32',
};
const AUDITED = 'git version 2.47.1.windows.2';
const deadlineExceeded = { error: { code: 'deadline_exceeded' } };

let dir = '';
let serial = 0;
const roots = new Set<number>();
const turns = new Map<number, string>();
const hook = createHook({
  init: (id, type) => void turns.set(id, type),
  destroy: (id) => void turns.delete(id),
});

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
const settle = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
async function until(condition: () => boolean): Promise<void> {
  const end = performance.now() + 10_000;
  while (!condition()) {
    if (performance.now() > end) throw new Error('Not met in time');
    await delay(10);
  }
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Reflect.get(Object(error), 'code') === 'EPERM';
  }
};
const gone = (pid: number): Promise<void> => until(() => !alive(pid));
const idle = (r: GitReadRunner, ms = 3000): Promise<string> =>
  r.whenIdle(ms ? AbortSignal.timeout(ms) : AbortSignal.abort());

const rejecting = (reason: string): jest.Mock<Promise<string>, []> =>
  jest.fn<Promise<string>, []>().mockRejectedValue(reason);

interface Fake {
  readonly file: string;
  readonly pidfile: string;
  ran(): boolean;
  root(ready?: string): Promise<number>;
}
function fake(body: string, name = 'git'): Fake {
  const bin = join(dir, `fake-${(serial += 1)}`);
  mkdirSync(bin);
  const file = join(bin, name);
  const pidfile = join(bin, 'pid');
  writeFileSync(file, `#!/bin/sh\necho $$ > "$PIDFILE"\n${body}\n`);
  chmodSync(file, 0o755);
  const ran = (): boolean =>
    existsSync(pidfile) && readFileSync(pidfile, 'utf8') !== '';
  return {
    file,
    pidfile,
    ran,
    root: async (ready = '') => {
      await until(() => ran() && existsSync(`${pidfile}${ready}`));
      const pid = Number(readFileSync(pidfile, 'utf8'));
      roots.add(pid);
      return pid;
    },
  };
}

const runner = (options: Partial<GitReadRunnerOptions> = {}): GitReadRunner =>
  createGitReadRunner({
    os: HOST ?? 'linux',
    timing: { drainMs: 100, cleanupReserveMs: 500, escalateMs: 200 },
    ...options,
  });
const request = (
  pidfile = '',
  overrides: Partial<GitReadRequest> = {},
): GitReadRequest => ({
  cwd: dir,
  environment: {
    PATH: '/usr/bin:/bin',
    LANG: 'C',
    HOME: dir,
    PIDFILE: pidfile,
  },
  deadlineAt: performance.now() + 10_000,
  ...overrides,
});
const version = (executable: string): GitReadCommand => ({
  kind: 'git-version',
  executable,
});
const ignore = (
  executable: string,
  input = new Uint8Array(0),
): GitReadCommand => ({ kind: 'git-check-ignore', executable, input });

interface Kill {
  readonly pid: number;
  readonly signal: string | number;
  readonly safe: boolean;
}
function recording(
  kills: Kill[],
  forward = true,
): SupervisionOperations['kill'] {
  return (pid, signal) => {
    const turn = turns.get(executionAsyncId()) ?? '';
    const safe =
      ['Timeout', 'Immediate'].includes(turn) && alive(Math.abs(pid));
    kills.push({ pid, signal, safe });
    if (forward) process.kill(pid, signal);
  };
}

beforeAll(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'git-read-runner-'));
  hook.enable();
});
afterEach(() => {
  for (const pid of roots)
    for (const target of [-pid, pid])
      try {
        process.kill(target, 'SIGKILL');
      } catch (error) {
        expect(error).toHaveProperty(
          'code',
          expect.stringMatching(/^(ESRCH|EPERM)$/),
        );
      }
  roots.clear();
});
afterAll(() => {
  hook.disable();
  rmSync(dir, { recursive: true, force: true });
});

posix('running Git', () => {
  it('passes exact input, only the supplied environment and folder, and returns what it printed', async () => {
    process.env.GIT_READ_AMBIENT = 'leaked';
    const input = Uint8Array.from({ length: 70_000 }, (_, i) => i % 256);
    const git = fake(
      'cat > "$PIDFILE.in"; pwd -P; printf "%s" "${GIT_READ_AMBIENT-unset}"; printf err >&2; exit 3',
    );
    try {
      await expect(
        runner().run(ignore(git.file, input), request(git.pidfile)),
      ).resolves.toEqual({
        code: 3,
        signal: null,
        stdout: `${dir}\nunset`,
        stderr: 'err',
        pipes: 'closed',
      });
    } finally {
      delete process.env.GIT_READ_AMBIENT;
    }
    expect(readFileSync(`${git.pidfile}.in`).equals(input)).toBe(true);
  });

  it('fails when Git stops reading its input, and ends the group', async () => {
    const git = fake('sleep 30 </dev/null & exec 0<&-; wait');
    const outcome = await settle(
      runner({ timing: PATIENT }).run(
        ignore(git.file, new Uint8Array(4 * MiB)),
        request(git.pidfile),
      ),
    );
    expect(outcome).toMatchObject({ error: { code: 'EPIPE' } });
    await gone(-(await git.root()));
  });

  it.each([
    [
      '1 MiB on each stream',
      `head -c ${MiB} /dev/zero | tr '\\0' a; head -c ${MiB} /dev/zero | tr '\\0' b >&2`,
      undefined,
    ],
    ['a byte more on stdout', `head -c ${MiB + 1} /dev/zero`, 'stdout'],
    ['a byte more on stderr', `head -c ${MiB + 1} /dev/zero >&2`, 'stderr'],
    [
      'bad UTF-8 that decodes to more',
      "head -c 400000 /dev/zero | tr '\\0' '\\377'",
      'stdout',
    ],
    ['endless output', 'yes & wait', 'stdout'],
  ])('limits output: %s', async (_name, body, stream) => {
    const git = fake(body);
    const outcome = await settle(
      runner().run(version(git.file), request(git.pidfile)),
    );
    expect(outcome).toMatchObject(
      stream
        ? { error: { code: 'output_limit', stream } }
        : { value: { code: 0, pipes: 'closed' } },
    );
    await gone(-(await git.root()));
  });

  it('collects output that follows the exit, but does not wait for or kill what Git left running', async () => {
    const late = fake('(sleep 0.2; echo late) & echo early');
    await expect(
      runner({ timing: { drainMs: 3000 } }).run(
        version(late.file),
        request(late.pidfile),
      ),
    ).resolves.toMatchObject({ stdout: 'early\nlate\n', pipes: 'closed' });
    const kills: Kill[] = [];
    const operations = { kill: recording(kills) };
    const left = fake('sleep 30 & echo done');
    await expect(
      runner({ operations }).run(version(left.file), request(left.pidfile)),
    ).resolves.toMatchObject({
      code: 0,
      stdout: 'done\n',
      pipes: 'abandoned',
    });
    expect(alive(-(await left.root()))).toBe(true);
    const cancelled = fake('sleep 30 & echo done');
    const controller = new AbortController();
    const work = settle(
      runner({ operations, timing: { drainMs: 5000 } }).run(
        version(cancelled.file),
        request(cancelled.pidfile, { signal: controller.signal }),
      ),
    );
    const pid = await cancelled.root();
    await delay(300);
    controller.abort('left');
    expect(await work).toEqual({ error: 'left' });
    expect(alive(-pid)).toBe(true);
    expect(kills).toEqual([]);
  });

  it.each<[string, string, GitReadRequest['environment'] | undefined, object]>([
    ['a missing program', '/missing/git', undefined, { code: 'ENOENT' }],
    [
      'no Git on PATH',
      'git',
      { PATH: '/missing' },
      { code: 'command_not_found' },
    ],
    ['no PATH', 'git', { LANG: 'C' }, { code: 'invalid_request' }],
  ])('says so for %s', async (_name, file, environment, error) => {
    const r = runner();
    const req = request('', environment && { environment });
    expect(await settle(r.run(version(file), req))).toMatchObject({ error });
    expect(await idle(r)).toBe('idle');
  });

  it.each<[string, Partial<GitReadRequest>]>([
    ['a relative folder', { cwd: 'relative' }],
    ['no deadline', { deadlineAt: Number.POSITIVE_INFINITY }],
    ['NUL in the environment', { environment: { A: 'x\0y' } }],
  ])('refuses %s without starting Git', async (_name, overrides) => {
    const git = fake('');
    const req = request(git.pidfile, overrides);
    expect(await settle(runner().run(version(git.file), req))).toMatchObject({
      error: { code: 'invalid_request' },
    });
    expect(git.ran()).toBe(false);
  });

  it('finds Git only on the absolute folders of the supplied PATH', async () => {
    const planted = fake('echo planted');
    const real = fake('echo "$0"');
    const output = await runner().run(
      version('git'),
      request(real.pidfile, {
        cwd: join(planted.file, '..'),
        environment: {
          PATH: `:.:${join(real.file, '..')}`,
          PIDFILE: real.pidfile,
        },
      }),
    );
    expect(output.stdout).toBe(`${real.file}\n`);
  });

  it('stops looking for Git on cancel and at the deadline', async () => {
    const r = runner({ isExecutable: () => never() });
    const controller = new AbortController();
    const work = settle(
      r.run(version('git'), request('', { signal: controller.signal })),
    );
    expect(await idle(r, 100)).toBe('pending');
    controller.abort('stop');
    expect(await work).toEqual({ error: 'stop' });
    expect(await idle(r, 0)).toBe('idle');
    const deadlineAt = performance.now() + 700;
    const late = settle(r.run(version('git'), request('', { deadlineAt })));
    expect(await late).toMatchObject(deadlineExceeded);
    expect(performance.now()).toBeLessThan(deadlineAt);
  });
});

posix('stopping Git', () => {
  it.each(['request', 'host', 'deadline'] as const)(
    'ends the whole process group on %s, once, before the pid can be reused',
    async (source) => {
      const kills: Kill[] = [];
      const git = fake(GROUP);
      const controller = new AbortController();
      const { signal } = controller;
      const r = runner({
        operations: { kill: recording(kills) },
        timing: { ...PATIENT, escalateMs: 2500 },
        ...(source === 'host' && { hostSignal: signal }),
      });
      const deadlineAt =
        performance.now() + (source === 'deadline' ? 4000 : 10_000);
      const work = settle(
        r.run(
          ignore(git.file),
          request(git.pidfile, {
            deadlineAt,
            ...(source === 'request' && { signal }),
          }),
        ),
      );
      const pid = await git.root('.ready');
      expect(await idle(r, 0)).toBe('pending');
      const reason = new Error('stop');
      if (source !== 'deadline') controller.abort(reason);
      const outcome = await work;
      if (source === 'deadline')
        expect(outcome).toMatchObject(deadlineExceeded);
      else expect(outcome).toEqual({ error: reason });
      expect(performance.now()).toBeLessThan(deadlineAt);
      expect(kills).toEqual([{ pid: -pid, signal: 'SIGTERM', safe: true }]);
      await gone(-pid);
      expect(await idle(r)).toBe('idle');
    },
  );

  it('forces a Git that ignores a polite stop, and a version check on Linux at once', async () => {
    for (const [command, body, signals] of [
      [
        ignore,
        'trap \'\' TERM; : > "$PIDFILE.ready"; sleep 30 & wait',
        ['SIGTERM', 'SIGKILL'],
      ],
      [version, GROUP, [HOST === 'linux' ? 'SIGKILL' : 'SIGTERM']],
    ] as const) {
      const kills: Kill[] = [];
      const git = fake(body);
      const controller = new AbortController();
      const work = settle(
        runner({
          operations: { kill: recording(kills) },
          timing: { drainMs: 100, cleanupReserveMs: 3000, escalateMs: 700 },
        }).run(
          command(git.file),
          request(git.pidfile, { signal: controller.signal }),
        ),
      );
      const pid = await git.root('.ready');
      controller.abort('stop');
      expect(await work).toEqual({ error: 'stop' });
      expect(kills).toEqual(
        signals.map((signal) => ({ pid: -pid, signal, safe: true })),
      );
      await gone(-pid);
    }
  });

  it('admits when Git may still be running, keeping the first reason, until it has ended', async () => {
    const kills: Kill[] = [];
    const operations = { kill: recording(kills, false) };
    const git = fake('sleep 30');
    const r = runner({ operations });
    const deadlineAt = performance.now() + 1200;
    expect(
      await settle(
        r.run(ignore(git.file), request(git.pidfile, { deadlineAt })),
      ),
    ).toMatchObject({
      error: {
        code: 'cleanup_unconfirmed',
        failure: { code: 'deadline_exceeded' },
        expired: 'deadline_exceeded',
      },
    });
    expect(performance.now()).toBeLessThan(deadlineAt + 100);
    expect(await idle(r, 200)).toBe('pending');
    process.kill(await git.root(), 'SIGKILL');
    expect(await idle(r)).toBe('idle');
    const loud = fake('yes & wait');
    const controller = new AbortController();
    kills.length = 0;
    const work = settle(
      r.run(
        version(loud.file),
        request(loud.pidfile, { signal: controller.signal }),
      ),
    );
    await until(() => kills.length > 0);
    await loud.root();
    controller.abort('later');
    expect(await work).toMatchObject({
      error: { code: 'cleanup_unconfirmed', failure: { code: 'output_limit' } },
    });
  });

  it('starts nothing once cancelled or without time to stop it again', async () => {
    const git = fake('');
    const signal = AbortSignal.abort('gone');
    const start = (
      options: Partial<GitReadRunnerOptions>,
      overrides: Partial<GitReadRequest>,
    ): Promise<unknown> =>
      settle(
        runner(options).run(version(git.file), request(git.pidfile, overrides)),
      );
    expect(await start({}, { signal })).toEqual({ error: 'gone' });
    expect(await start({ hostSignal: signal }, {})).toEqual({ error: 'gone' });
    expect(
      await start({}, { deadlineAt: performance.now() + 400 }),
    ).toMatchObject(deadlineExceeded);
    expect(git.ran()).toBe(false);
  });
});

(HOST === 'darwin' ? describe : describe.skip)(
  'the scratch folder of the macOS check',
  () => {
    const smoke = (
      r: GitReadRunner,
      git: Fake,
      overrides: Partial<GitReadRequest> = {},
    ): Promise<unknown> =>
      settle(
        r.run(
          {
            kind: 'git-bare-init-smoke',
            executable: git.file,
            temporaryRoot: dir,
          },
          request(git.pidfile, overrides),
        ),
      );
    const create = (): Promise<string> =>
      Promise.resolve(mkdtempSync(join(dir, 'scratch-')));

    it('is removed after a success and after a failure', async () => {
      for (const [body, expected] of [
        ['', { value: { code: 0 } }],
        ['yes', { error: { code: 'output_limit' } }],
      ] as const) {
        const git = fake(`test -d "$5" && echo "$5" > "$PIDFILE.dir"; ${body}`);
        expect(await smoke(runner(), git)).toMatchObject(expected);
        const used = readFileSync(`${git.pidfile}.dir`, 'utf8').trim();
        expect(used).toMatch(new RegExp(`^${dir}/git-validation-`));
        expect(existsSync(used)).toBe(false);
      }
    });

    it.each<[string, () => Partial<GitReadRequest>, object]>([
      [
        'was cancelled',
        (): { signal: AbortSignal } => ({ signal: AbortSignal.timeout(100) }),
        { error: { code: 23 } },
      ],
      [
        'ran out of time',
        (): { deadlineAt: number } => ({ deadlineAt: performance.now() + 900 }),
        deadlineExceeded,
      ],
    ])(
      'is still removed when it appears after the check %s',
      async (_name, overrides, expected) => {
        let appear: (directory: string) => void = () => undefined;
        let removed = (): void => undefined;
        const removing: string[] = [];
        const scratch: ScratchOperations = {
          create: () => new Promise((resolve) => (appear = resolve)),
          remove: (directory) => {
            removing.push(directory);
            return new Promise((resolve) => (removed = resolve));
          },
        };
        const git = fake('');
        const r = runner({ scratch });
        expect(await smoke(r, git, overrides())).toMatchObject(expected);
        expect(git.ran()).toBe(false);
        expect(await idle(r, 50)).toBe('pending');
        appear('/late');
        await until(() => removing.length > 0);
        expect(removing).toEqual(['/late']);
        expect(await idle(r, 50)).toBe('pending');
        removed();
        expect(await idle(r)).toBe('idle');
      },
    );

    it('keeps the result and reports a folder that could not be removed', async () => {
      const failure = new Error('busy');
      const reported: unknown[] = [];
      const check = (
        remove: ScratchOperations['remove'],
        body: string,
        overrides: Partial<GitReadRequest> = {},
      ): Promise<unknown> =>
        smoke(
          runner({
            scratch: { create, remove },
            onScratchCleanupFailure: (error) => {
              reported.push(error);
              throw error;
            },
          }),
          fake(body),
          overrides,
        );
      const fails = (): Promise<void> => Promise.reject(failure);
      const ok = { value: { code: 0, stdout: 'ok\n' } };
      expect(await check(fails, 'echo ok')).toMatchObject(ok);
      expect(await check(fails, 'yes')).toMatchObject({
        error: { code: 'output_limit' },
      });
      const deadlineAt = performance.now() + 1500;
      expect(await check(never, 'echo ok', { deadlineAt })).toMatchObject(ok);
      expect(performance.now()).toBeLessThan(deadlineAt + 100);
      expect(reported).toMatchObject([
        failure,
        failure,
        { code: 'cleanup_unconfirmed' },
      ]);
    });

    it('reports a cancel during removal, and a folder that could not be made', async () => {
      const controller = new AbortController();
      const remove = (): Promise<void> => {
        controller.abort('stop');
        return Promise.resolve();
      };
      const { signal } = controller;
      expect(
        await smoke(runner({ scratch: { create, remove } }), fake(''), {
          signal,
        }),
      ).toEqual({ error: 'stop' });
      const full = rejecting('no space');
      const git = fake('');
      expect(await smoke(runner({ scratch: { create: full } }), git)).toEqual({
        error: 'no space',
      });
      expect(git.ran()).toBe(false);
    });
  },
);

describe('Windows', () => {
  it.each<[string, Record<string, string>, string | undefined]>([
    [
      'the variant the child sees',
      { SystemRoot: 'C:\\Host', SYSTEMROOT: 'D:\\Child' },
      'D:\\Child',
    ],
    ['any case', { systemroot: 'E:\\Win' }, 'E:\\Win'],
    ['never the environment of the app', { PATH: 'C:\\Git' }, undefined],
    [
      'nothing when the child sees it empty',
      { systemroot: 'C:\\Windows', SystemRoot: '' },
      undefined,
    ],
  ])('runs taskkill from SystemRoot: %s', async (_name, environment, root) => {
    const ambient = process.env.SystemRoot;
    process.env.SystemRoot = 'Z:\\Ambient';
    const files: string[] = [];
    const operations = supervisionFor(environment, {
      run: (file) => Promise.resolve(String(files.push(file))),
      selfPid: 1,
    });
    const work = settle(
      killProcessTree('win32', { pid: 4242, mode: 'force' }, operations),
    );
    if (ambient === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = ambient;
    if (!root) expect(await work).toHaveProperty('error');
    expect(files).toEqual(root ? [`${root}\\System32\\taskkill.exe`] : []);
  });

  const rooted = (file: string): string => (HOST ? `/${file}` : file);
  const windowsRequest = (
    pidfile = '',
    overrides: Partial<GitReadRequest> = {},
  ): GitReadRequest =>
    request(pidfile, {
      cwd: rooted(dir),
      environment: { ...WINDOWS_ENV, PIDFILE: pidfile },
      ...overrides,
    });

  posix('stopping Git (POSIX roots, injected taskkill)', () => {
    async function aborted(
      taskkill: (root: number) => Promise<string>,
      throws = false,
    ): Promise<{
      r: GitReadRunner;
      root: number;
      reports: string[];
      outcome: unknown;
    }> {
      const git = fake('exec /bin/sleep 30');
      const reports: string[] = [];
      const controller = new AbortController();
      let root = 0;
      const r = createGitReadRunner({
        os: 'win32',
        operations: { run: () => taskkill(root) },
        timing: { drainMs: 50, cleanupReserveMs: 400 },
        onKillCleanup: (outcome) => {
          reports.push(outcome);
          if (throws) throw new Error('reporter');
        },
      });
      const { signal } = controller;
      const work = settle(
        r.run(
          ignore(rooted(git.file)),
          windowsRequest(git.pidfile, { signal }),
        ),
      );
      root = await git.root();
      controller.abort('stop');
      return { r, root, reports, outcome: await work };
    }

    it('is quiet when taskkill works in time', async () => {
      const done = await aborted((root) => {
        process.kill(root, 'SIGKILL');
        return Promise.resolve('');
      });
      expect(done).toMatchObject({ reports: [], outcome: { error: 'stop' } });
      expect(await idle(done.r, 0)).toBe('idle');
    });

    it.each([
      ['works', ['cleanup_unconfirmed']],
      ['fails', ['cleanup_unconfirmed', 'failed']],
    ])(
      'reports a taskkill that is still running, then %s',
      async (late, reports) => {
        let end = (): void => undefined;
        const s = await aborted(
          () =>
            new Promise((resolve) => {
              end = (): void =>
                resolve(late === 'fails' ? rejecting(late)() : '');
            }),
          true,
        );
        expect(s.outcome).toMatchObject({
          error: { code: 'cleanup_unconfirmed', failure: 'stop' },
        });
        expect(s.reports).toEqual(['cleanup_unconfirmed']);
        end();
        expect(await idle(s.r, 100)).toBe('pending');
        process.kill(s.root, 'SIGKILL');
        expect(await idle(s.r)).toBe('idle');
        expect(s.reports).toEqual(reports);
      },
    );

    it('gives a taskkill that failed in time as the reason', async () => {
      const s = await aborted(rejecting('denied'));
      expect(s).toMatchObject({
        reports: [],
        outcome: { error: { code: 'cleanup_unconfirmed', failure: 'denied' } },
      });
    });
  });

  async function vouched(
    work: (r: GitReadRunner) => Promise<unknown>,
    options: Partial<GitReadRunnerOptions> = {},
    early = false,
  ): Promise<boolean> {
    const witness = createWindowsClosureWitness();
    const create = (): GitReadRunner =>
      createGitReadRunner({
        os: 'win32',
        timing: { drainMs: 10, cleanupReserveMs: 100 },
        operations: {
          run: (_file, args) => {
            process.kill(Number(args[1]), 'SIGKILL');
            return Promise.resolve('');
          },
        },
        ...options,
      });
    const before = early ? create() : undefined;
    await witness.run(async () => {
      const r = before ?? create();
      await work(r);
      await expect(
        r.run(version(rooted(process.execPath)), windowsRequest()),
      ).resolves.toMatchObject({ code: 0 });
      expect(await idle(r)).toBe('idle');
    });
    const report = witness.finalize();
    expect(report).toMatchObject({ pending: 0 });
    return witness.accepts(report);
  }

  it('never vouches for a run in which Git could not start', async () => {
    const missing = version(rooted(join(dir, 'missing.exe')));
    const node = version(rooted(process.execPath));
    for (const [command, cwd] of [
      [missing, dir],
      [node, process.execPath],
    ] as const)
      expect(
        await vouched(async (r) => {
          const request = windowsRequest('', { cwd: rooted(cwd) });
          await expect(r.run(command, request)).rejects.toThrow();
          expect(await r.whenIdle(AbortSignal.abort())).toBe('idle');
        }),
      ).toBe(false);
    expect(await vouched(() => Promise.resolve())).toBe(true);
  });

  posix('vouching for a run (POSIX roots)', () => {
    it.each<[string, string, number, boolean]>([
      ['ended by itself', 'exit 0', 0, true],
      ['left something running', '/bin/sleep 2 & exit 0', 0, false],
      ['was cancelled', 'exec /bin/sleep 30', 200, false],
      ['ran out of time', 'exec /bin/sleep 30', 0, false],
      ['belongs to an earlier start', 'exit 0', 0, false],
    ])('a Git that %s', async (name, body, abortMs, accepted) => {
      const git = fake(body);
      const work = (r: GitReadRunner): Promise<unknown> =>
        settle(
          r.run(
            version(rooted(git.file)),
            windowsRequest(git.pidfile, {
              deadlineAt: performance.now() + 1500,
              ...(abortMs && { signal: AbortSignal.timeout(abortMs) }),
            }),
          ),
        );
      expect(await vouched(work, {}, name.includes('earlier'))).toBe(accepted);
    });

    it.each<
      [string, string | undefined, string | undefined, string[], boolean]
    >([
      ['is audited and unchanged', AUDITED, 'same', ['same', 'same'], true],
      [
        'is an unaudited version',
        'git version 2.35.1.windows.1',
        'same',
        ['same', 'same'],
        false,
      ],
      ['has no known version', undefined, 'same', ['same', 'same'], false],
      ['has no known image', AUDITED, undefined, ['same', 'same'], false],
      ['was replaced before', AUDITED, 'same', ['new', 'new'], false],
      ['was replaced meanwhile', AUDITED, 'same', ['same', 'new'], false],
    ])(
      'an ignored-files check whose Git %s',
      async (_name, gitVersion, identity, images, accepted) => {
        const argv =
          gitVersion === AUDITED
            ? '-c core.fsmonitor=false check-ignore'
            : 'check-ignore -z --stdin';
        const git = fake(
          `[ "$1 $2 $3" = "${argv}" ] || exit 9; /bin/cat >/dev/null; exit 1`,
          'git.exe',
        );
        const executable = rooted(git.file);
        const work = (r: GitReadRunner): Promise<unknown> =>
          expect(
            r.checkIgnoredPathsSelected({
              ...windowsRequest(git.pidfile),
              paths: ['a.log'],
              signal: new AbortController().signal,
              executableForChunk: () =>
                Promise.resolve({
                  executable,
                  version: gitVersion,
                  ...(identity && { identity }),
                }),
            }),
          ).resolves.toEqual(new Set());
        const looks = [...images];
        const imageIdentity = (): string | undefined => looks.shift();
        expect(await vouched(work, { imageIdentity })).toBe(accepted);
      },
    );
  });
});

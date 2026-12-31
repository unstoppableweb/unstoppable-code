import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import inventory from '../../../../scripts/lib/windows-pipe-inventory.json';
import {
  runCanopyTransportConformance,
  runCanopyLeaseConformance,
  runCanopyChannelConformance,
} from '@canopy/core-transport';
import { pipeConformanceRegistration } from './fixtures/pipe-conformance-registration';
import {
  FixtureCleanup,
  releaseAll,
  requireCompletedPhases,
} from './fixtures/pipe-test-cleanup';
import { createPublishedDaemonCleanup } from './fixtures/published-daemon-cleanup';
import { ownProber } from './fixtures/prober-completion';

const done = (): jest.Mock<Promise<void>, []> =>
  jest.fn(() => Promise.resolve());

describe('native test resource teardown', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    const left = jest.getTimerCount();
    jest.useRealTimers();
    expect(left).toBe(0);
  });

  const within = async <T>(work: Promise<T>, ms = 10): Promise<T> => {
    await jest.advanceTimersByTimeAsync(ms);
    return work;
  };
  const redact = (value: string): string => value.replaceAll('secret', '***');
  const prober = (
    kill = (): boolean => true,
  ): EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: jest.Mock<boolean, []>;
  } =>
    Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: jest.fn(kill),
    });

  it.each<[string, () => boolean, string]>([
    ['is slow', (): boolean => true, ''],
    ['reports false', (): boolean => false, 'termination failed'],
    [
      'throws',
      (): never => {
        throw new Error('secret kill failure');
      },
      '*** kill failure',
    ],
  ])(
    'keeps files until the prober closes when its kill %s',
    async (...[, kill, message]) => {
      const scope = new FixtureCleanup();
      const remove = done();
      const child = prober(kill);
      const owned = ownProber(scope, child, 1_000, redact, [scope.own(remove)]);
      expect(await within(scope.close(10))).toBe(2);
      expect(await within(scope.close(10))).toBe(2);
      expect([remove.mock.calls.length, owned.exited()]).toEqual([0, false]);
      child.stdout.write('late secret');
      child.emit('close', 0);
      const report = await owned.done;
      expect(report).toMatchObject({ code: null, stdout: 'late ***' });
      expect(report.stderr).toContain(message);
      expect(await scope.close()).toBe(2);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(child.kill).toHaveBeenCalledTimes(1);
    },
  );

  it.each([true, false])(
    'reports a prober that ended on its own (failed: %s)',
    async (failed) => {
      const scope = new FixtureCleanup();
      const child = prober();
      const owned = ownProber(scope, child, 1_000, redact);
      if (failed) child.emit('error', new Error('secret failure'));
      child.stdout.write('secret output');
      child.stderr.write('diagnostic ');
      child.emit('close', 0);
      expect(await owned.done).toEqual({
        code: failed ? null : 0,
        stdout: '*** output',
        stderr: failed ? 'diagnostic *** failure' : 'diagnostic',
      });
      expect(await scope.close()).toBe(failed ? 1 : 0);
      expect(child.kill).not.toHaveBeenCalled();
    },
  );

  it('kills a prober past its deadline, or one whose files are already going', async () => {
    const scope = new FixtureCleanup();
    const files = scope.own(done());
    await files.release();
    const [slow, late] = [prober(), prober()];
    ownProber(scope, slow, 10, redact);
    expect(() => ownProber(scope, late, 1_000, redact, [files])).toThrow(
      'already started',
    );
    await jest.advanceTimersByTimeAsync(10);
    for (const child of [slow, late]) {
      expect(child.kill).toHaveBeenCalledTimes(1);
      child.emit('close', 0);
    }
    expect(await scope.close()).toBe(2);
  });

  it.each([true, false])(
    'fails a daemon teardown that leaves its descriptor (removed: %s)',
    async (removed) => {
      jest.useRealTimers();
      const parent = new FixtureCleanup();
      const { value: root, release: files } = await parent.acquire(
        () => mkdtemp(join(tmpdir(), 'pipe-evidence-')),
        (dir) => rm(dir, { recursive: true, force: true }),
      );
      const daemon = createPublishedDaemonCleanup(parent, files, root);
      const descriptor = join(root, 'runtime', 'core.json');
      await mkdir(join(root, 'runtime'));
      await writeFile(descriptor, 'published');
      daemon.scope.own(() => (removed ? rm(descriptor) : Promise.resolve()));
      const closed = expect(daemon.close());
      if (removed) await closed.resolves.toBeUndefined();
      else await closed.rejects.toThrow('Received promise resolved');
      expect(await parent.close()).toBe(0);
      await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
      jest.useFakeTimers();
    },
  );

  it('unwinds a failed constructor with its own error and leaves siblings usable', async () => {
    const parent = new FixtureCleanup();
    const files = parent.own(done());
    const child = parent.fork([files]);
    const dispose = done();
    const error = new Error('bad auth');
    await expect(
      child.initialize(async () => {
        child.own(dispose);
        await child.acquire(() => Promise.resolve('listener'), dispose);
        return child.initialize(() => Promise.reject(error));
      }),
    ).rejects.toBe(error);
    expect(dispose.mock.calls).toEqual([[], ['listener']]);
    await expect(
      parent.fork([files]).initialize(() => Promise.resolve('ready')),
    ).resolves.toBe('ready');
    expect(await parent.close()).toBe(0);
  });

  it.each<[string, (scope: FixtureCleanup, ready: Promise<void>) => unknown]>([
    [
      'acquisition',
      (scope, ready): Promise<unknown> =>
        scope.acquire(
          () => ready,
          () => Promise.resolve(),
        ),
    ],
    [
      'constructor',
      (scope, ready): Promise<void> =>
        scope.initialize(async () => {
          await ready;
          scope.own(() => Promise.resolve());
        }),
    ],
  ])(
    'keeps files until a late %s has finished, and refuses its result',
    async (...[, start]) => {
      const parent = new FixtureCleanup();
      const remove = done();
      const child = parent.fork([parent.own(remove)]);
      const ready = Promise.withResolvers<void>();
      const refused = expect(start(child, ready.promise)).rejects.toThrow(
        'Fixture closed during',
      );
      expect(await within(parent.close(10))).toBe(2);
      expect(remove).not.toHaveBeenCalled();
      ready.resolve();
      await refused;
      expect(await parent.close()).toBe(2);
      expect(remove).toHaveBeenCalledTimes(1);
    },
  );

  it('accepts nothing new once closing, or once the files it needs are going', async () => {
    const scope = new FixtureCleanup();
    const files = scope.own(done());
    await files.release();
    const create = done();
    await expect(scope.acquire(create, done(), [files])).rejects.toThrow(
      'already started',
    );
    expect(() => scope.fork([files])).toThrow('already started');
    expect(await scope.close()).toBe(0);
    await expect(scope.acquire(create, done())).rejects.toThrow('closing');
    await expect(scope.initialize(create)).rejects.toThrow('closing');
    expect(() => scope.fork()).toThrow('closing');
    expect(create).not.toHaveBeenCalled();
  });

  it('retries a failed release, holds what depends on it and stays failed', async () => {
    const scope = new FixtureCleanup();
    const dispose = done().mockRejectedValueOnce(new Error('busy'));
    const [remove, independent] = [done(), done()];
    scope.own(remove).dependsOn(scope.own(dispose));
    scope.own(independent);
    expect(await scope.close()).toBe(2);
    expect(remove).not.toHaveBeenCalled();
    expect(independent).toHaveBeenCalledTimes(1);
    expect(await scope.close()).toBe(2);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it.each([0, 2])(
    'turns a finished report into a failure when something at depth %i arrives late',
    async (depth) => {
      const parent = new FixtureCleanup();
      const report = jest.fn();
      const child = depth ? parent.fork().fork() : parent;
      expect(await parent.close(0, report)).toBe(0);
      await child.own(done()).release();
      expect(report.mock.calls).toEqual([[0], [1]]);
      expect(await parent.close()).toBe(1);
    },
  );

  it('releases callbacks last first under one budget, and retries only what failed', async () => {
    const calls: string[] = [];
    const pending = Promise.withResolvers<void>();
    const run =
      (name: string, work: () => Promise<void>) => (): Promise<void> => {
        calls.push(name);
        return work();
      };
    let attempts = 0;
    const actions = [
      run('first', () => Promise.resolve()),
      run('throws once', () => {
        if (++attempts === 1) throw new Error('transient');
        return Promise.resolve();
      }),
      ...Array.from({ length: 20 }, () => run('stuck', () => pending.promise)),
      run('last', () => Promise.resolve()),
    ];
    expect(await within(releaseAll(actions, 100), 101)).toBe(21);
    pending.resolve();
    expect(await releaseAll(actions, 100)).toBe(0);
    expect(actions).toEqual([]);
    expect(calls.filter((name) => name !== 'stuck')).toEqual([
      'last',
      'throws once',
      'first',
      'throws once',
    ]);
    expect(calls).toHaveLength(24);
  });

  it('refuses a shutdown report with an unfinished phase', async () => {
    const report = (...statuses: string[]): Promise<void> =>
      requireCompletedPhases(
        Promise.resolve({
          phases: statuses.map((status, index) => ({ id: index + 1, status })),
        }),
      );
    await expect(report('completed')).resolves.toBeUndefined();
    await expect(report('completed', 'failed', 'timed_out')).rejects.toThrow(
      'phase 2 failed, phase 3 timed_out',
    );
  });
});

describe('secured-pipe kit registration', () => {
  type Registration = ReturnType<typeof pipeConformanceRegistration>;
  const transport = 'Canopy transport conformance: secured-pipe';
  const required = inventory.cases.filter((entry) => entry.layer !== 'native');
  const declared = [
    ...required.map((entry) => ({ ...entry, kind: 'case' })),
    ...inventory.exclusions.map((entry) => ({
      ...entry,
      ancestorTitles: [transport],
    })),
  ];
  const unavailable = (): Promise<never> =>
    Promise.reject(new Error('Registration must not execute a target'));

  function registrar(): { registration: Registration; emitted: unknown[] } {
    const emitted: unknown[] = [];
    let suite = '';
    const registration = pipeConformanceRegistration(
      (title, body) => {
        suite = title;
        body();
      },
      (title, body) => emitted.push([suite, title, body]),
    );
    return { registration, emitted };
  }
  const declare = (
    registration: Registration,
    { ancestorTitles, title, kind }: (typeof declared)[number],
  ): void =>
    registration.describe(ancestorTitles[0], () =>
      kind === 'todo'
        ? registration.todo(title)
        : registration.it(title, unavailable),
    );

  it('registers exactly the reviewed cases of the three kits, once all are declared', () => {
    const { registration, emitted } = registrar();
    const bodies = new Map<string, unknown>();
    const kit = {
      name: 'secured-pipe',
      ...registration,
      it(title: string, body: () => Promise<void>): void {
        bodies.set(title, body);
        registration.it(title, body);
      },
    };
    const target = { name: 'control plane', start: unavailable };
    runCanopyTransportConformance({ ...kit, createPair: unavailable });
    runCanopyLeaseConformance({ ...kit, target });
    runCanopyChannelConformance({
      ...kit,
      target: { ...target, echoKind: 'echo', holdKind: 'hold' },
    });
    expect(emitted).toEqual([]);
    registration.complete();
    expect(emitted).toEqual(
      required.map(({ ancestorTitles, title }) => [
        ancestorTitles[0],
        title,
        bodies.get(title),
      ]),
    );
    expect(() => registration.describe('late', () => undefined)).toThrow(
      'completed',
    );
    expect(() => registration.complete()).toThrow('completed');
  });

  it('registers nothing when any one declaration is missing or repeated', () => {
    for (const entry of declared) {
      const missing = registrar();
      const repeated = registrar();
      for (const other of declared) {
        if (other !== entry) declare(missing.registration, other);
        declare(repeated.registration, other);
      }
      expect(() => missing.registration.complete()).toThrow('Incomplete');
      expect(() => declare(repeated.registration, entry)).toThrow('Duplicate');
      expect(() => repeated.registration.complete()).toThrow('Duplicate');
      expect([missing.emitted, repeated.emitted]).toEqual([[], []]);
    }
  });

  it('registers nothing after an unreviewed declaration', () => {
    const [first] = required;
    const native = inventory.cases.find((entry) => entry.layer === 'native');
    for (const path of [
      ['unrelated', first.title],
      [transport, 'new unreviewed case'],
      [native?.ancestorTitles[0] ?? '', native?.title ?? ''],
      ['unrelated parent', first.ancestorTitles[0], first.title],
    ]) {
      const { registration, emitted } = registrar();
      for (const entry of declared) declare(registration, entry);
      const enter = ([title, ...rest]: string[]): void =>
        rest.length
          ? registration.describe(title, () => enter(rest))
          : registration.it(title, unavailable);
      expect(() => enter(path)).toThrow('Unknown');
      expect(() => registration.complete()).toThrow('Unknown');
      expect(emitted).toEqual([]);
    }
  });
});

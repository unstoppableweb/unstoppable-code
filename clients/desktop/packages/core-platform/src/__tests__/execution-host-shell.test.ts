import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { buildSync } from 'esbuild';
import type {
  PlatformExecutionProcessServices,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { createExecutionProcessServices } from '../index';
import {
  encodeExecutionHostFrame,
  ExecutionHostFrameReader,
} from '../execution-host/channel';
import {
  createOwnedProcessHostPort,
  type OwnedExecutionHostPort,
} from '../execution-host/owned-process-host';
import {
  EXECUTION_HOST_LIMIT_EXIT_CODES,
  executionHostLimitFromExitCode,
  type ExecutionHostBudget,
  type ExecutionHostProcess,
} from '../execution-host/port';
import {
  parsePsProcessGroupTable,
  ProvenProcessGroups,
  readProcessGroupTable,
  type ProcessGroupTable,
} from '../execution-host/process-group';
import {
  EXECUTION_HOST_MAX_OWNED_GROUPS,
  EXECUTION_HOST_SHELL_USAGE_EXIT_CODE,
  executionHostHeapLimits,
  executionHostHeapSampleDelayMs,
  executionHostShellArgs,
  parseExecutionHostShellArgs,
} from '../execution-host/shell';

// Budgeted hosts under plain Node: the shell runner stands in for a
// shell-capable executable such as the core daemon, and runs the production
// shell around the port suite's host fixture.

const os = ((): PlatformOperatingSystem => {
  const platform: string = process.platform;
  if (platform === 'darwin' || platform === 'linux' || platform === 'win32')
    return platform;
  throw new Error(`unsupported test host ${platform}`);
})();
const ROOT = path.resolve(__dirname, '../../../..');
const addon = process.env.CANOPY_OWNED_CHILD_ADDON
  ? path.resolve(ROOT, process.env.CANOPY_OWNED_CHILD_ADDON)
  : undefined;
const available = os !== 'win32' || (addon !== undefined && existsSync(addon));
const ENTRY = 'channel-host.js';
const SHELL = 'shell.js';
const BUDGET: ExecutionHostBudget = { heapMb: 64, rssMb: 2048 };

jest.setTimeout(60_000);

let dir = '';
let services: PlatformExecutionProcessServices;
let port: OwnedExecutionHostPort;
let diagnostics: string[];

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

function record(host: ExecutionHostProcess): {
  messages: unknown[];
  exit: Promise<number>;
  next: (type: string) => Promise<unknown>;
} {
  const messages: unknown[] = [];
  const waiters: { type: string; resolve: (message: unknown) => void }[] = [];
  host.on('message', (message) => {
    messages.push(message);
    for (const waiter of waiters.splice(0))
      if (field(message, 'type') === waiter.type) waiter.resolve(message);
      else waiters.push(waiter);
  });
  return {
    messages,
    exit: new Promise((resolve) => host.on('exit', resolve)),
    next: (type) =>
      new Promise((resolve) => {
        const seen = messages.find(
          (message) => field(message, 'type') === type,
        );
        if (seen !== undefined) resolve(seen);
        else waiters.push({ type, resolve });
      }),
  };
}

function launch(budget: ExecutionHostBudget = BUDGET): ExecutionHostProcess {
  return port.launch({ entry: ENTRY, serviceName: 'test-host', budget });
}

beforeAll(() => {
  dir = realpathSync.native(
    mkdtempSync(path.join(realpathSync.native(tmpdir()), 'execution-shell-')),
  );
  for (const [source, outfile] of [
    ['execution-host-channel-host.ts', ENTRY],
    ['execution-host-shell.ts', SHELL],
  ] as const)
    buildSync({
      entryPoints: [path.join(__dirname, 'fixtures', source)],
      outfile: path.join(dir, outfile),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      logLevel: 'silent',
    });
});

beforeEach(() => {
  diagnostics = [];
  services = createExecutionProcessServices({ os, nativePath: addon });
  port = createOwnedProcessHostPort({
    services,
    shell: { executable: process.execPath, args: [path.join(dir, SHELL)] },
    cwd: dir,
    environment: () => process.env,
    diagnostics: (stream, bytes) =>
      diagnostics.push(`${stream}:${Buffer.from(bytes).toString('utf8')}`),
  });
});

afterEach(async () => {
  if (available) await services.shutdown();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('execution host shell arguments', () => {
  it('round-trips a request and refuses malformed ones', () => {
    const args = executionHostShellArgs({ entry: ENTRY, budget: BUDGET });
    expect(parseExecutionHostShellArgs(args)).toEqual({
      entry: ENTRY,
      budget: BUDGET,
    });
    expect(parseExecutionHostShellArgs(['--version'])).toBeUndefined();
    expect(() => parseExecutionHostShellArgs([...args, '--extra'])).toThrow();
    expect(() =>
      executionHostShellArgs({ entry: path.join(dir, ENTRY), budget: BUDGET }),
    ).toThrow();
    expect(() =>
      parseExecutionHostShellArgs([
        `--canopy-execution-host=${path.join(dir, ENTRY)}`,
        ...args.slice(1),
      ]),
    ).toThrow();
    expect(() =>
      executionHostShellArgs({ entry: ENTRY, budget: { heapMb: 0, rssMb: 1 } }),
    ).toThrow();
  });

  it('stops the entry well before V8 reaches its own heap cap', () => {
    // At its cap V8 gives a worker only this much grace before a fast
    // allocator aborts the whole process instead of exiting at the limit.
    const workerHeapGraceBytes = 16 * 1024 * 1024;
    for (const heapMb of [64, 512, 2048, 6144, 10240]) {
      const limits = executionHostHeapLimits({ heapMb, rssMb: heapMb });
      expect(limits.stopBytes).toBeGreaterThan(heapMb * 1024 * 1024);
      expect(
        limits.v8CapMb * 1024 * 1024 - limits.stopBytes,
      ).toBeGreaterThanOrEqual(4 * workerHeapGraceBytes);
    }
  });

  it('samples the heap sooner as it nears the stop', () => {
    const MiB = 1024 * 1024;
    const { stopBytes } = executionHostHeapLimits(BUDGET);
    const delay = (
      usedBytes: number,
      growthBytesPerMs = 0,
      stop = stopBytes,
    ): number =>
      executionHostHeapSampleDelayMs({
        usedBytes,
        growthBytesPerMs,
        stopBytes: stop,
        intervalMs: 100,
      });
    // Far from the stop the interval caps the wait; close to it, the floor.
    expect(delay(0, 0, 1024 * MiB)).toBe(100);
    expect(delay(stopBytes - MiB)).toBe(10);
    // Slow or shrinking growth still plans for about 1 GiB/s: twice before
    // a 64 MiB gap closes at that rate.
    expect(delay(stopBytes - 64 * MiB, -MiB)).toBe(32);
    // Faster observed growth samples sooner.
    expect(delay(stopBytes - 64 * MiB, 4 * MiB)).toBe(10);
    expect(delay(stopBytes - 64 * MiB, 2 * MiB)).toBe(16);
  });

  it('refuses a budget on a port without a shell, and an unbudgeted host without Node', () => {
    const unbudgeted = createOwnedProcessHostPort({
      services,
      nodeExecutable: process.execPath,
      entryDirectory: dir,
      cwd: dir,
      environment: () => process.env,
    });
    expect(() =>
      unbudgeted.launch({ entry: ENTRY, serviceName: 'x', budget: BUDGET }),
    ).toThrow('cannot enforce a budget');
    expect(() => port.launch({ entry: ENTRY, serviceName: 'x' })).toThrow(
      'only budgeted hosts',
    );
  });
});

(available ? describe : describe.skip)('budgeted execution hosts', () => {
  it('serves the channel and exits with the entry code after its last message', async () => {
    const host = launch();
    const seen = record(host);
    host.postMessage({ type: 'burst', count: 64, size: 64 * 1024 });
    expect(await seen.exit).toBe(0);
    expect(seen.messages).toHaveLength(65);
    expect(field(seen.messages[64], 'type')).toBe('done');
    expect(diagnostics.join('')).toContain('not a frame');
    expect(diagnostics.join('')).toMatch(
      /The execution host peaked at \d+ MiB of heap and \d+ MiB resident\./,
    );
  });

  it('runs only the entries the shell serves', async () => {
    const host = port.launch({
      entry: 'shell.js',
      serviceName: 'test-host',
      budget: BUDGET,
    });
    const seen = record(host);
    expect(await seen.exit).toBe(EXECUTION_HOST_SHELL_USAGE_EXIT_CODE);
    expect(seen.messages).toEqual([]);
    expect(diagnostics.join('')).toContain('Malformed execution host request.');
  });

  it('runs the entry under a V8 heap cap above the sampled heap limit', async () => {
    const host = launch();
    const seen = record(host);
    host.postMessage({ type: 'heap-limit' });
    const capMb = Number(
      field(await seen.next('heap-limit'), 'oldGenerationMb'),
    );
    host.postMessage({ type: 'exit', code: 0 });
    expect(await seen.exit).toBe(0);
    // Room past the sampled stop, beyond Node's 16 MiB worker grace.
    expect(capMb * 1024 * 1024).toBeGreaterThan(
      executionHostHeapLimits(BUDGET).stopBytes + 2 * 16 * 1024 * 1024,
    );
  });

  it('stops an entry at its heap limit while the entry blocks its thread', async () => {
    const host = launch();
    const seen = record(host);
    host.postMessage({ type: 'exhaust', memory: 'heap' });
    const code = await seen.exit;
    // The output first: a failure then prints all host output, including V8's
    // reason when the process aborted instead.
    const output = diagnostics.join('');
    expect(output).toContain('heap limit of 64 MiB');
    expect(output).not.toContain('<--- Last few GCs --->');
    expect(code).toBe(EXECUTION_HOST_LIMIT_EXIT_CODES.heap);
  });

  it('samples a fast allocator before it can reach V8 cap between ticks', async () => {
    // A tick longer than the time the entry needs to fill the whole cap: a
    // sampler that waits a fixed tick leaves the stop to V8's backstop, whose
    // isolate teardown can abort the process with its writers open.
    const slowTicks = createOwnedProcessHostPort({
      services,
      shell: { executable: process.execPath, args: [path.join(dir, SHELL)] },
      cwd: dir,
      environment: () => ({
        ...process.env,
        EXECUTION_HOST_SHELL_TEST_SAMPLE_INTERVAL_MS: '10000',
      }),
      diagnostics: (stream, bytes) =>
        diagnostics.push(`${stream}:${Buffer.from(bytes).toString('utf8')}`),
    });
    const host = slowTicks.launch({
      entry: ENTRY,
      serviceName: 'test-host',
      budget: BUDGET,
    });
    const seen = record(host);
    host.postMessage({ type: 'exhaust', memory: 'heap' });
    const code = await seen.exit;
    const output = diagnostics.join('');
    expect(output).toContain('heap limit of 64 MiB');
    expect(output).not.toContain('<--- Last few GCs --->');
    // The sampled stop saw the heap past it; V8's backstop leaves no sample.
    const peakMb = Number(/peaked at (\d+) MiB of heap/.exec(output)?.[1]);
    expect(peakMb * 1024 * 1024).toBeGreaterThan(
      executionHostHeapLimits(BUDGET).stopBytes,
    );
    expect(code).toBe(EXECUTION_HOST_LIMIT_EXIT_CODES.heap);
  });

  it('keeps the heap limit when the launcher environment sets Node heap options', async () => {
    const withOptions = createOwnedProcessHostPort({
      services,
      shell: { executable: process.execPath, args: [path.join(dir, SHELL)] },
      cwd: dir,
      environment: () => ({
        ...process.env,
        NODE_OPTIONS: '--max-old-space-size=4096',
      }),
    });
    const host = withOptions.launch({
      entry: ENTRY,
      serviceName: 'test-host',
      budget: BUDGET,
    });
    const seen = record(host);
    host.postMessage({ type: 'exhaust', memory: 'heap' });
    expect(executionHostLimitFromExitCode(await seen.exit)).toBe('heap');
  });

  it('holds the heap limit when a process-wide option lifts the thread cap', async () => {
    const child = spawn(
      process.execPath,
      [
        path.join(dir, SHELL),
        ...executionHostShellArgs({ entry: ENTRY, budget: BUDGET }),
      ],
      {
        env: {
          ...process.env,
          CANOPY_EXECUTION_HOST_CHANNEL: 'stdio',
          NODE_OPTIONS: '--max-old-space-size=4096',
        },
        stdio: ['pipe', 'ignore', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.stdin.write(
      encodeExecutionHostFrame({ type: 'exhaust', memory: 'heap' }),
    );
    const code = await new Promise<number | null>((resolve) =>
      child.on('exit', resolve),
    );
    expect(code).toBe(EXECUTION_HOST_LIMIT_EXIT_CODES.heap);
    expect(stderr).toContain('heap limit of 64 MiB');
  });

  it('lets an entry unwind and exit with its code once its launcher is gone', async () => {
    const child = spawn(
      process.execPath,
      [
        path.join(dir, SHELL),
        ...executionHostShellArgs({ entry: ENTRY, budget: BUDGET }),
      ],
      {
        env: { ...process.env, CANOPY_EXECUTION_HOST_CHANNEL: 'stdio' },
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    const exited = new Promise<number | null>((resolve) =>
      child.on('exit', resolve),
    );
    const armed = new Promise<void>((resolve) => {
      const reader = new ExecutionHostFrameReader(
        (message) => {
          if (field(message, 'type') === 'orphan') resolve();
        },
        () => undefined,
      );
      child.stdout.on('data', (chunk: Buffer) => reader.push(chunk));
    });
    child.stdin.write(encodeExecutionHostFrame({ type: 'orphan', code: 7 }));
    await armed;
    // The launcher dies: nothing reads the shell's output or writes its input.
    child.stdout.destroy();
    child.stdin.end();
    expect(await exited).toBe(7);
  });

  it('stops an entry at its resident memory limit', async () => {
    const host = launch({ heapMb: 512, rssMb: 256 });
    const seen = record(host);
    host.postMessage({ type: 'exhaust', memory: 'resident' });
    expect(await seen.exit).toBe(EXECUTION_HOST_LIMIT_EXIT_CODES.rss);
    expect(diagnostics.join('')).toContain('resident memory limit of 256 MiB');
  });

  // A win32 cancel ends the whole job at once, so only the limits unwind there.
  it.each([
    ['the heap limit', 'heap'],
    ['the resident memory limit', 'resident'],
    ...(os === 'win32'
      ? []
      : [
          ['a cancel', 'kill'],
          ['a port shutdown', 'shutdown'],
        ]),
  ])('closes the entry SQLite writer at %s', async (_name, how) => {
    const database = path.join(dir, `writer-${how}.db`);
    // Each case leaves room under the limit it does not exercise.
    const host = launch(
      how === 'resident'
        ? { heapMb: 512, rssMb: 256 }
        : { heapMb: 64, rssMb: 2048 },
    );
    const seen = record(host);
    host.postMessage({ type: 'writer', path: database });
    await seen.next('writer');
    expect(existsSync(`${database}-wal`)).toBe(true);
    if (how === 'kill') expect(host.kill()).toBe(true);
    else if (how === 'shutdown') await port.shutdown();
    else host.postMessage({ type: 'exhaust', memory: how });
    const code = await seen.exit;
    if (how === 'kill' || how === 'shutdown') expect(code).toBe(143);
    else
      expect(executionHostLimitFromExitCode(code)).toBe(
        how === 'heap' ? 'heap' : 'rss',
      );
    // Closing the last connection checkpoints and removes the WAL; a process
    // that died holding the writer leaves it behind.
    expect(existsSync(`${database}-wal`)).toBe(false);
  });
});

// CAN-9909: a host only signals a detached process group it can still prove
// is the one it started; an emptied group's ID may come back as another's.
describe('execution host owned process groups', () => {
  const table = (
    groups: Record<number, Record<number, string>>,
  ): ProcessGroupTable =>
    new Map(
      Object.entries(groups).map(([pgid, members]) => [
        Number(pgid),
        new Map(Object.entries(members).map(([pid, s]) => [Number(pid), s])),
      ]),
    );
  const groups = (
    reads: Array<ProcessGroupTable | null>,
    max = EXECUTION_HOST_MAX_OWNED_GROUPS,
  ): {
    owned: ProvenProcessGroups;
    kills: Array<[number, NodeJS.Signals]>;
    logs: string[];
    kill: (signal: NodeJS.Signals) => Promise<number[]>;
  } => {
    const kills: Array<[number, NodeJS.Signals]> = [];
    const logs: string[] = [];
    const owned = new ProvenProcessGroups({
      max,
      log: (message): void => {
        logs.push(message);
      },
      read: (): Promise<ProcessGroupTable | null> => {
        if (reads.length === 0) throw new Error('unexpected read');
        return Promise.resolve(reads.shift() ?? null);
      },
      kill: (pid, signal): void => {
        kills.push([pid, signal]);
      },
    });
    const kill = async (signal: NodeJS.Signals): Promise<number[]> =>
      owned.signal(signal, (await owned.refresh()).proven);
    return { owned, kills, logs, kill };
  };

  it('never signals a group whose ID came back as another group', async () => {
    const { owned, kills, logs, kill } = groups([
      table({ 500: { 500: 't1', 501: 't2' } }),
      // Drained between reads; PID 500 now leads an unrelated group.
      table({ 500: { 500: 't9', 777: 't9' } }),
    ]);
    expect(owned.declare(500)).toBe(true);
    expect((await owned.refresh()).proven).toEqual([500]);
    expect(await kill('SIGKILL')).toEqual([]);
    expect(kills).toEqual([]);
    expect(owned.has(500)).toBe(false);
    expect(logs.join('\n')).toContain("can't be proven");
  });

  it('keeps proving a group through members that outlive its leader, and kills only then', async () => {
    const { owned, kills, logs, kill } = groups([
      table({ 500: { 500: 't1' }, 9: { 9: 't0' } }),
      // Leader alive, child joined: the child is recorded.
      table({ 500: { 500: 't1', 501: 't2' } }),
      // Leader exited; the recorded child proves the group; a grandchild joins.
      table({ 500: { 501: 't2', 502: 't3' } }),
      table({ 500: { 502: 't3' } }),
    ]);
    owned.declare(500);
    expect((await owned.refresh()).proven).toEqual([500]);
    expect((await owned.refresh()).proven).toEqual([500]);
    expect((await owned.refresh()).proven).toEqual([500]);
    expect(await kill('SIGKILL')).toEqual([500]);
    expect(kills).toEqual([[-500, 'SIGKILL']]);
    expect(logs).toEqual([]);
  });

  it('proves a declared group only while its unreaped leader still leads it', async () => {
    let reaped = false;
    const { owned, kills, logs, kill } = groups([
      table({ 500: { 500: 't1' } }),
      table({ 600: { 600: 'u1' } }),
      // Group 700's ID is led by a process that is not its leader.
      table({ 700: { 701: 'v1' } }),
    ]);
    owned.declare(500, () => !reaped);
    reaped = true;
    expect(await kill('SIGKILL')).toEqual([]);
    owned.declare(600);
    expect(await kill('SIGTERM')).toEqual([600]);
    owned.release(600);
    owned.declare(700);
    expect(await kill('SIGKILL')).toEqual([]);
    expect(kills).toEqual([[-600, 'SIGTERM']]);
    expect(logs).toHaveLength(2);
  });

  it('never judges a group declared after its read started', async () => {
    let answer: (value: ProcessGroupTable) => void = () => undefined;
    let started = false;
    const logs: string[] = [];
    const owned = new ProvenProcessGroups({
      max: 4,
      log: (message): void => {
        logs.push(message);
      },
      read: (): Promise<ProcessGroupTable> => {
        started = true;
        return new Promise((done) => (answer = done));
      },
      kill: (): void => undefined,
    });
    const pending = owned.refresh();
    // Reads are queued: wait until this one has started.
    for (let tick = 0; tick < 10 && !started; tick += 1)
      await Promise.resolve();
    expect(started).toBe(true);
    owned.declare(500);
    answer(table({ 9: { 9: 't0' } }));
    expect(await pending).toEqual({ proven: [], gone: [] });
    expect(owned.has(500)).toBe(true);
    expect(logs).toEqual([]);
  });

  it('runs reads one at a time, so an older read never overwrites a newer one', async () => {
    const answers: Array<(value: ProcessGroupTable) => void> = [];
    const owned = new ProvenProcessGroups({
      max: 4,
      log: (): void => undefined,
      read: (): Promise<ProcessGroupTable> =>
        new Promise((done) => answers.push(done)),
      kill: (): void => undefined,
    });
    owned.adopt(500, [[500, 't1']]);
    const older = owned.refresh();
    for (let tick = 0; tick < 10 && answers.length < 1; tick += 1)
      await Promise.resolve();
    const newer = owned.refresh();
    await Promise.resolve();
    // The second read has not started while the first is running.
    expect(answers).toHaveLength(1);
    answers[0]?.(table({ 500: { 500: 't1' } }));
    await older;
    for (let tick = 0; tick < 5 && answers.length < 2; tick += 1)
      await Promise.resolve();
    expect(answers).toHaveLength(2);
    answers[1]?.(table({ 500: { 500: 't1', 501: 't2' } }));
    await newer;
    expect(owned.members(500)).toEqual([
      [500, 't1'],
      [501, 't2'],
    ]);
  });

  it('releases a drained group without signalling it', async () => {
    const { owned, kills } = groups([
      table({ 500: { 500: 't1' } }),
      table({ 9: { 9: 't0' } }),
    ]);
    owned.declare(500);
    await owned.refresh();
    expect(await owned.refresh()).toEqual({ proven: [], gone: [500] });
    expect(owned.signal('SIGTERM', [500])).toEqual([]);
    expect(kills).toEqual([]);
  });

  it('signals nothing when the process table is unreadable, and says so', async () => {
    const { owned, kills, logs, kill } = groups([null]);
    owned.declare(500);
    expect(await kill('SIGKILL')).toEqual([]);
    expect(kills).toEqual([]);
    expect(owned.has(500)).toBe(true);
    expect(logs.join('\n')).toContain('Could not read the process table');
  });

  it('refuses and logs a declaration past the group cap', () => {
    const { owned, logs } = groups([], 2);
    expect(owned.declare(1)).toBe(true);
    expect(owned.adopt(2, [[2, 'b']])).toBe(true);
    expect(owned.declare(3)).toBe(false);
    expect(owned.adopt(4, [[4, 'd']])).toBe(false);
    // An owned group's refresh is not a new group.
    expect(owned.adopt(2, [[2, 'c']])).toBe(true);
    expect(owned.pgids()).toEqual([1, 2]);
    expect(logs.filter((line) => line.includes('its limit'))).toHaveLength(2);
    expect(EXECUTION_HOST_MAX_OWNED_GROUPS).toBe(64);
  });

  it('reads groups and start times from ps, leaving zombies out', () => {
    const read = parsePsProcessGroupTable(
      [
        '  500   500 Ss   Thu Dec 11 21:00:00 2026',
        '  501   500 S+   Thu Dec 11 21:00:01 2026',
        '  502   500 Z    Thu Dec 11 21:00:02 2026',
        'garbage',
      ].join('\n'),
    );
    expect([...(read.get(500) ?? [])]).toEqual([
      [500, 'Thu Dec 11 21:00:00 2026'],
      [501, 'Thu Dec 11 21:00:01 2026'],
    ]);
  });

  (os === 'win32' ? it.skip : it)(
    "reads this process's own group from the host's process table",
    async () => {
      const read = await readProcessGroupTable();
      expect(read).not.toBeNull();
      const mine = [...(read?.values() ?? [])].find((members) =>
        members.has(process.pid),
      );
      expect(mine?.get(process.pid)).toMatch(/\S/);
    },
  );
});

// CAN-9909 Ruling 22:57: one owner tears the groups down, freezing them
// before anything else signals a member; every read is bounded, tolerates
// unreadable entries, and a failed read never borrows an earlier proof.
describe('execution host owned process group teardown', () => {
  const table = (
    groups: Record<number, Record<number, string>>,
  ): ProcessGroupTable =>
    new Map(
      Object.entries(groups).map(([pgid, members]) => [
        Number(pgid),
        new Map(Object.entries(members).map(([pid, s]) => [Number(pid), s])),
      ]),
    );
  const harness = (
    reads: Array<ProcessGroupTable | null | 'hang'>,
  ): {
    owned: ProvenProcessGroups;
    events: string[];
    logs: string[];
  } => {
    const events: string[] = [];
    const logs: string[] = [];
    const owned = new ProvenProcessGroups({
      max: 8,
      log: (message): void => {
        logs.push(message);
      },
      read: (): Promise<ProcessGroupTable | null> => {
        events.push('read');
        const next = reads.shift();
        if (next === undefined) throw new Error('unexpected read');
        return next === 'hang'
          ? new Promise(() => undefined)
          : Promise.resolve(next);
      },
      kill: (pid, signal): void => {
        events.push(`${signal} ${pid}`);
      },
    });
    return { owned, events, logs };
  };

  it('freezes every proven group before the owner stops, then kills on a second read and continues only after the kill', async () => {
    const { owned, events } = harness([
      table({ 500: { 500: 't1', 501: 't2' }, 600: { 600: 'u1' } }),
      // While frozen the leader of 500 was killed by the owner's own stop;
      // its child, recorded by the freeze read, still proves the group.
      table({ 500: { 501: 't2' }, 600: { 600: 'u1' } }),
    ]);
    owned.adopt(500, [[500, 't1']]);
    owned.adopt(600, [[600, 'u1']]);
    const result = await owned.freezeAndKill(async () => {
      events.push('owner stop');
      await Promise.resolve();
    });
    // Negative control for the order: SIGSTOP reaches both groups before the
    // owner's stop (where the runtime's SIGTERM is sent), and SIGCONT only
    // follows SIGKILL.
    expect(events).toEqual([
      'read',
      'SIGSTOP -500',
      'SIGSTOP -600',
      'owner stop',
      'read',
      'SIGKILL -500',
      'SIGKILL -600',
      'SIGCONT -500',
      'SIGCONT -600',
    ]);
    expect(result).toEqual({ frozen: [500, 600], killed: [500, 600] });
  });

  it('never reuses the SIGSTOP proof when the second read fails or runs past its bound', async () => {
    for (const second of [null, 'hang'] as const) {
      const { owned, events, logs } = harness([
        table({ 500: { 500: 't1' } }),
        second,
      ]);
      owned.adopt(500, [[500, 't1']]);
      const started = performance.now();
      expect(await owned.freezeAndKill(() => Promise.resolve(), 50)).toEqual({
        frozen: [500],
        killed: [],
      });
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(events).toEqual(['read', 'SIGSTOP -500', 'read']);
      if (second === null)
        expect(logs.join('\n')).toContain('Could not read the process table');
    }
  });

  it('bounds every read, queueing included, and proves nothing on a read past it', async () => {
    const { owned, events } = harness(['hang']);
    owned.adopt(500, [[500, 't1']]);
    const started = performance.now();
    expect(await owned.refresh(30)).toEqual({ proven: [], gone: [] });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(owned.signal('SIGKILL', [])).toEqual([]);
    expect(events).toEqual(['read']);
  });

  it('shares one queued read between callers instead of queueing one per call', async () => {
    const answers: Array<(value: ProcessGroupTable) => void> = [];
    const owned = new ProvenProcessGroups({
      max: 4,
      log: (): void => undefined,
      read: (): Promise<ProcessGroupTable> =>
        new Promise((done) => answers.push(done)),
      kill: (): void => undefined,
    });
    owned.adopt(500, [[500, 't1']]);
    const first = owned.refresh();
    for (let tick = 0; tick < 10 && answers.length < 1; tick += 1)
      await Promise.resolve();
    // Three callers while the first read runs: one more read, not three.
    const queued = [owned.refresh(), owned.refresh(), owned.refresh()];
    answers[0]?.(table({ 500: { 500: 't1' } }));
    await first;
    for (let tick = 0; tick < 10 && answers.length < 2; tick += 1)
      await Promise.resolve();
    answers[1]?.(table({ 500: { 500: 't1' } }));
    for (const result of await Promise.all(queued))
      expect(result.proven).toEqual([500]);
    expect(answers).toHaveLength(2);
  });

  it('stops proving a bare declaration by its leader alone once a read fails, until members are reported', async () => {
    const { owned, events } = harness([
      null,
      table({ 500: { 500: 'reused' } }),
      table({ 500: { 500: 't1' } }),
    ]);
    // A shell's bare declaration: no way to tell the leader was reaped.
    owned.declare(500);
    expect((await owned.refresh()).proven).toEqual([]);
    expect((await owned.refresh()).proven).toEqual([]);
    expect(owned.has(500)).toBe(false);
    // The entry's report of the members it proved restores the proof.
    owned.adopt(500, [[500, 't1']]);
    expect((await owned.refresh()).proven).toEqual([500]);
    expect(events.filter((event) => event.startsWith('SIG'))).toEqual([]);
  });

  it('gives a new leader under a reused ID a fresh group, never the old record', async () => {
    const { owned } = harness([table({ 500: { 500: 'new' } })]);
    owned.adopt(500, [
      [500, 'old'],
      [501, 'old-child'],
    ]);
    // The old group emptied and its ID went to a new leader this host spawned.
    expect(owned.declare(500, () => true)).toBe(true);
    expect(owned.members(500)).toEqual([]);
    expect((await owned.refresh()).proven).toEqual([500]);
    expect(owned.members(500)).toEqual([[500, 'new']]);
  });

  (os === 'linux' ? it : it.skip)(
    'skips a /proc entry it cannot read instead of voiding the whole read',
    async () => {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('node:fs/promises', () => ({
          readdir: (): Promise<string[]> =>
            Promise.resolve(['500', '501', '502', 'self']),
          readFile: (file: string): Promise<string> => {
            if (file === '/proc/501/stat')
              return Promise.reject(
                Object.assign(new Error('denied'), { code: 'EACCES' }),
              );
            const pid = Number(file.split('/')[2]);
            return Promise.resolve(
              `${pid} (node) S 1 500 500 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${1000 + pid} 0 0`,
            );
          },
        }));
        const isolated = await import('../execution-host/process-group');
        const read = await isolated.readProcessGroupTable('linux');
        expect(read).not.toBeNull();
        expect([...(read?.get(500) ?? [])].map(([pid]) => pid)).toEqual([
          500, 502,
        ]);
      });
      jest.dontMock('node:fs/promises');
    },
  );
});

// CAN-9909 #13205 run 5: a read that finishes after its caller's bound
// changes no ownership, so a reused leader PID never proves a bare group.
describe('execution host owned process group reads past their caller bound', () => {
  const leader = (start: string): ProcessGroupTable =>
    new Map([[500, new Map([[500, start]])]]);
  const delayed = (
    later: readonly ProcessGroupTable[] = [],
  ): {
    owned: ProvenProcessGroups;
    answer: (table: ProcessGroupTable) => void;
    kills: string[];
    clock: { ms: number; next?: number; onLog?: () => void };
  } => {
    // `next`, once set, is where the clock jumps right after its next read.
    const clock: { ms: number; next?: number; onLog?: () => void } = {
      ms: 0,
    };
    const answers: Array<(table: ProcessGroupTable) => void> = [];
    const kills: string[] = [];
    const reads = [
      (): Promise<ProcessGroupTable> =>
        new Promise((done) => answers.push(done)),
      (): Promise<ProcessGroupTable> => Promise.resolve(leader('reused')),
      ...later.map(
        (table) => (): Promise<ProcessGroupTable> => Promise.resolve(table),
      ),
    ];
    const owned = new ProvenProcessGroups({
      max: 4,
      // A synchronous log write can stall the caller (clock.onLog).
      log: (): void => clock.onLog?.(),
      read: (): Promise<ProcessGroupTable> => {
        const next = reads.shift();
        if (!next) throw new Error('unexpected read');
        return next();
      },
      kill: (pid, signal): void => {
        kills.push(`${signal} ${pid}`);
      },
      now: (): number => {
        const ms = clock.ms;
        if (clock.next !== undefined) {
          clock.ms = clock.next;
          clock.next = undefined;
        }
        return ms;
      },
    });
    return {
      owned,
      kills,
      clock,
      answer: (table): void => {
        answers[0]?.(table);
      },
    };
  };
  const settle = async (): Promise<void> => {
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
  };

  it('never records a reused leader PID seen by a read that resolved after the caller gave up', async () => {
    const { owned, answer, kills, clock } = delayed();
    // A shell's bare declaration: no way to tell the leader was reaped.
    owned.declare(500);
    const pending = owned.refresh(20);
    // The caller's bound passes on the monotonic clock, so its timer expires
    // it (the read's own 300 ms bound has not run out).
    clock.ms = 21;
    expect(await pending).toEqual({ proven: [], gone: [] });
    // The leader died and its PID came back leading another group, which
    // the read that outlived its caller's bound sees.
    answer(leader('reused'));
    await settle();
    expect(owned.members(500)).toEqual([]);
    // A later read inside its bound still finds that foreign group: unproven.
    expect((await owned.refresh()).proven).toEqual([]);
    expect(owned.has(500)).toBe(false);
    expect(owned.signal('SIGKILL', [500])).toEqual([]);
    expect(kills).toEqual([]);
  });

  it('never records a reused leader PID seen by a read that resolved after the deadline but before the late timer fired', async () => {
    const { owned, answer, kills, clock } = delayed();
    owned.declare(500);
    // The bound's timer is held (it fires late); only the clock moves on.
    const pending = owned.refresh(60_000);
    await settle();
    clock.ms = 60_001;
    answer(leader('reused'));
    expect(await pending).toEqual({ proven: [], gone: [] });
    expect(owned.members(500)).toEqual([]);
    expect((await owned.refresh()).proven).toEqual([]);
    expect(owned.has(500)).toBe(false);
    expect(kills).toEqual([]);
  });

  it('never lets a caller that joins a queued read revive a declaration an expired caller left behind', async () => {
    const { owned, answer, kills, clock } = delayed();
    const first = owned.refresh(60_000);
    await settle();
    // Declared while the first read runs; its own refresh expires queued.
    owned.declare(500);
    const expired = owned.refresh(1);
    clock.ms = 2;
    expect(await expired).toEqual({ proven: [], gone: [] });
    // A teardown joins that queued read, which sees a reused leader PID.
    const joined = owned.refresh(60_000);
    answer(new Map());
    expect(await first).toEqual({ proven: [], gone: [] });
    expect((await joined).proven).toEqual([]);
    expect(owned.has(500)).toBe(false);
    expect(kills).toEqual([]);
  });

  it('never applies a shared read once one caller timed out and the other is past its deadline', async () => {
    const { owned, answer, kills, clock } = delayed();
    owned.declare(500);
    // Deadline 60_000, timer held. Then a later caller whose deadline is
    // further out but whose timer has already fired.
    const held = owned.refresh(60_000);
    clock.ms = 59_999;
    const fired = owned.refresh(5);
    // Both deadlines pass on the monotonic clock: the later caller's timer
    // expires it, while the earlier caller's timer is still held.
    clock.ms = 60_005;
    expect(await fired).toEqual({ proven: [], gone: [] });
    answer(leader('reused'));
    expect(await held).toEqual({ proven: [], gone: [] });
    expect(owned.members(500)).toEqual([]);
    // A later read inside its bound still finds that foreign group: unproven.
    expect((await owned.refresh()).proven).toEqual([]);
    expect(owned.has(500)).toBe(false);
    expect(kills).toEqual([]);
  });

  it('never lets an expired caller strip leader-only proof from a declaration made after its call', async () => {
    const { owned, answer, kills, clock } = delayed();
    const first = owned.refresh(60_000);
    await settle();
    // Queued behind the running read; it expires before that read runs.
    const expired = owned.refresh(1);
    // Declared after the expired caller joined; a teardown then joins too.
    owned.declare(500);
    const joined = owned.refresh(60_000);
    clock.ms = 2;
    expect(await expired).toEqual({ proven: [], gone: [] });
    answer(new Map());
    expect(await first).toEqual({ proven: [], gone: [] });
    // The queued read sees the leader inside the teardown's deadline.
    expect(await joined).toEqual({ proven: [500], gone: [] });
    expect(owned.members(500)).toEqual([[500, 'reused']]);
    expect(kills).toEqual([]);
  });

  it('keeps ownership when a caller bound timer fires before its monotonic deadline', async () => {
    const { owned, answer, clock } = delayed();
    owned.declare(500);
    const early = owned.refresh(5);
    const shared = owned.refresh(30);
    await settle();
    // The 5 ms timer fires while the monotonic clock is still inside it.
    await new Promise((done) => setTimeout(done, 20));
    clock.ms = 4;
    answer(leader('t1'));
    expect(await early).toEqual({ proven: [500], gone: [] });
    expect(await shared).toEqual({ proven: [500], gone: [] });
    expect(owned.members(500)).toEqual([[500, 't1']]);
  });

  it('never records a reused leader PID once the deadline passes while verify runs', async () => {
    const { owned, answer, kills, clock } = delayed();
    // A group whose leader was reaped: verify logs dropping it, and that
    // synchronous log write stalls past the only caller's deadline.
    owned.declare(400, () => false);
    owned.declare(500);
    clock.onLog = (): void => {
      clock.ms = 2_000;
    };
    const pending = owned.refresh(1_000);
    await settle();
    answer(
      new Map([
        [400, new Map([[400, 'x']])],
        [500, new Map([[500, 'reused']])],
      ]),
    );
    expect(await pending).toEqual({ proven: [], gone: [] });
    expect(owned.members(500)).toEqual([]);
    // A later read inside its bound still finds that foreign group: unproven.
    clock.onLog = undefined;
    expect((await owned.refresh()).proven).toEqual([]);
    expect(owned.has(500)).toBe(false);
    expect(kills).toEqual([]);
  });

  it('never records a reused leader PID once the deadline passes while its members are copied', async () => {
    const { owned, answer, kills, clock } = delayed();
    owned.declare(500);
    const pending = owned.refresh(1_000);
    await settle();
    // Copying the group's members stalls past the only caller's deadline.
    const members = new Map([[500, 'reused']]);
    const entries = members[Symbol.iterator].bind(members);
    members[Symbol.iterator] = (): MapIterator<[number, string]> => {
      clock.ms = 2_000;
      return entries();
    };
    answer(new Map([[500, members]]));
    expect(await pending).toEqual({ proven: [], gone: [] });
    expect(owned.members(500)).toEqual([]);
    // A later read inside its bound still finds that foreign group: unproven.
    expect((await owned.refresh()).proven).toEqual([]);
    expect(owned.has(500)).toBe(false);
    expect(kills).toEqual([]);
  });

  it('lapses the declarations of a shorter caller whose deadline passes while verify runs for a longer one', async () => {
    const { owned, answer, kills, clock } = delayed();
    // Dropping the reaped group logs, and that write stalls past the shorter
    // caller's deadline only.
    owned.declare(400, () => false);
    owned.declare(500);
    clock.onLog = (): void => {
      clock.ms = 2_000;
    };
    const short = owned.refresh(1_000);
    const long = owned.refresh(60_000);
    await settle();
    answer(
      new Map([
        [400, new Map([[400, 'x']])],
        [500, new Map([[500, 'reused']])],
      ]),
    );
    expect(await short).toEqual({ proven: [], gone: [] });
    expect(await long).toEqual({ proven: [], gone: [400, 500] });
    expect(owned.members(500)).toEqual([]);
    expect(owned.has(500)).toBe(false);
    expect(kills).toEqual([]);
  });

  it('never lets a queued read whose callers all expired strip leader-only proof from a declaration made after they joined', async () => {
    const { owned, answer, clock } = delayed([leader('t1')]);
    const first = owned.refresh(60_000);
    await settle();
    // Queued behind the running read; it expires before that read runs, and
    // no other caller joins it.
    const expired = owned.refresh(1);
    owned.declare(500);
    clock.ms = 2;
    expect(await expired).toEqual({ proven: [], gone: [] });
    answer(new Map());
    expect(await first).toEqual({ proven: [], gone: [] });
    // The queued read runs with no caller left; it changes nothing.
    await settle();
    // The declaration came after the expired caller joined: its leader
    // still proves it on the next read inside its bound.
    expect(await owned.refresh()).toEqual({ proven: [500], gone: [] });
    expect(owned.members(500)).toEqual([[500, 't1']]);
  });

  it('never keeps a record from a read whose verify outlives its only caller', async () => {
    const { owned, answer, kills, clock } = delayed();
    // The bare declaration is judged first; dropping the reaped group after
    // it logs, and that write stalls past the only caller's deadline.
    owned.declare(500);
    owned.declare(600, () => false);
    clock.onLog = (): void => {
      clock.ms = 2_000;
    };
    const pending = owned.refresh(1_000);
    await settle();
    answer(
      new Map([
        [500, new Map([[500, 'reused']])],
        [600, new Map([[600, 'x']])],
      ]),
    );
    expect(await pending).toEqual({ proven: [], gone: [] });
    expect(owned.members(500)).toEqual([]);
    // A later read inside its bound still finds that foreign group: unproven.
    clock.onLog = undefined;
    expect((await owned.refresh()).proven).toEqual([]);
    expect(owned.has(500)).toBe(false);
    expect(kills).toEqual([]);
  });

  it('re-reads the clock after lapsing an expired caller, so a second caller expiring meanwhile lapses its declarations too', async () => {
    const { owned, answer, kills, clock } = delayed();
    const first = owned.refresh(1_000);
    // Declared after the first caller joined, before the second did.
    owned.declare(500);
    const second = owned.refresh(1_500);
    const third = owned.refresh(60_000);
    await settle();
    // Copying the members stalls past the first deadline; the clock passes
    // the second while the first caller's declarations are lapsed.
    const members = new Map([[500, 'reused']]);
    const entries = members[Symbol.iterator].bind(members);
    members[Symbol.iterator] = (): MapIterator<[number, string]> => {
      clock.ms = 1_200;
      clock.next = 1_600;
      return entries();
    };
    answer(new Map([[500, members]]));
    expect(await first).toEqual({ proven: [], gone: [] });
    expect(await second).toEqual({ proven: [], gone: [] });
    // The caller still in time sees the lapsed group forgotten.
    expect(await third).toEqual({ proven: [], gone: [500] });
    expect(owned.members(500)).toEqual([]);
    expect((await owned.refresh()).proven).toEqual([]);
    expect(owned.has(500)).toBe(false);
    expect(kills).toEqual([]);
  });

  it('gives a longer caller no proof of a declaration a shorter caller lapsed while its members were copied', async () => {
    const { owned, answer, kills, clock } = delayed();
    owned.declare(500);
    const short = owned.refresh(1_000);
    const long = owned.refresh(60_000);
    await settle();
    const members = new Map([[500, 'reused']]);
    const entries = members[Symbol.iterator].bind(members);
    members[Symbol.iterator] = (): MapIterator<[number, string]> => {
      clock.ms = 2_000;
      return entries();
    };
    answer(new Map([[500, members]]));
    expect(await short).toEqual({ proven: [], gone: [] });
    expect((await long).proven).toEqual([]);
    expect(owned.members(500)).toEqual([]);
    expect((await owned.refresh()).proven).toEqual([]);
    expect(owned.has(500)).toBe(false);
    expect(kills).toEqual([]);
  });

  it('runs no log between its last in-time check and its record writes, so a stalled log never strands a record its caller is denied', async () => {
    const { owned, answer, kills, clock } = delayed();
    // 500 predates the short caller; 600 only the long one; 700's reaped
    // leader is forgotten, and that log write stalls past the short deadline.
    owned.declare(500);
    const short = owned.refresh(10);
    owned.declare(600);
    const long = owned.refresh(20);
    owned.declare(700, () => false);
    const stalls = [11, 21];
    clock.onLog = (): void => {
      clock.ms = stalls.shift() ?? clock.ms;
    };
    await settle();
    answer(
      new Map([
        [500, new Map([[500, 'reused']])],
        [600, new Map([[600, 'r']])],
        [700, new Map([[700, 'x']])],
      ]),
    );
    expect(await short).toEqual({ proven: [], gone: [] });
    // The long caller was in time when 600's record was written, and gets it.
    expect(await long).toEqual({ proven: [600], gone: [700] });
    expect(owned.members(600)).toEqual([[600, 'r']]);
    // 500, lapsed by the short caller, is never proven by its leader again.
    expect(owned.members(500)).toEqual([]);
    clock.onLog = undefined;
    expect((await owned.refresh()).proven).toEqual([]);
    expect(owned.has(500)).toBe(false);
    expect(kills).toEqual([]);
  });

  it('re-reads the clock after lapsing an expired caller in its last in-time check too', async () => {
    const { owned, answer, kills, clock } = delayed();
    const first = owned.refresh(1_000);
    owned.declare(500);
    owned.declare(600, () => false);
    const second = owned.refresh(1_500);
    const third = owned.refresh(60_000);
    // Forgetting 600 (judged after 500 was staged) stalls past the first
    // deadline; the clock passes the second while the first is lapsed.
    clock.onLog = (): void => {
      clock.ms = 1_200;
      clock.next = 1_600;
    };
    await settle();
    answer(
      new Map([
        [500, new Map([[500, 'reused']])],
        [600, new Map([[600, 'x']])],
      ]),
    );
    expect(await first).toEqual({ proven: [], gone: [] });
    expect(await second).toEqual({ proven: [], gone: [] });
    expect(await third).toEqual({ proven: [], gone: [600] });
    expect(owned.members(500)).toEqual([]);
    clock.onLog = undefined;
    expect((await owned.refresh()).proven).toEqual([]);
    expect(owned.has(500)).toBe(false);
    expect(kills).toEqual([]);
  });

  it('negative control: of two callers sharing a read, only the one inside its deadline gets the proof', async () => {
    const { owned, answer, clock } = delayed();
    owned.declare(500, () => true);
    const short = owned.refresh(60_000);
    const long = owned.refresh(120_000);
    await settle();
    clock.ms = 90_000;
    answer(leader('t1'));
    expect(await short).toEqual({ proven: [], gone: [] });
    expect(await long).toEqual({ proven: [500], gone: [] });
    expect(owned.members(500)).toEqual([[500, 't1']]);
  });

  it('negative control: the same read inside the bound still proves the declared group', async () => {
    const { owned, answer } = delayed();
    owned.declare(500);
    const pending = owned.refresh(1_000);
    await settle();
    answer(leader('t1'));
    expect(await pending).toEqual({ proven: [500], gone: [] });
    expect(owned.members(500)).toEqual([[500, 't1']]);
  });
});

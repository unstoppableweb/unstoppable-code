import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { buildSync } from 'esbuild';
import type { PlatformExecutionProcessServices } from '@canopy/core-runtime';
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
  type ExecutionHostBudget,
  type ExecutionHostProcess,
  executionHostLimitFromExitCode,
} from '../execution-host/port';
import {
  parsePsProcessGroupTable,
  type ProcessGroupTable,
  ProvenProcessGroups,
  readProcessGroupTable,
} from '../execution-host/process-group';
import {
  EXECUTION_HOST_SHELL_USAGE_EXIT_CODE,
  executionHostShellArgs,
  parseExecutionHostShellArgs,
} from '../execution-host/shell';
import { hostPlatformOperatingSystem } from '../platform-services';

const os = hostPlatformOperatingSystem();
const ROOT = path.resolve(__dirname, '../../../..');
const addon = process.env.CANOPY_OWNED_CHILD_ADDON
  ? path.resolve(ROOT, process.env.CANOPY_OWNED_CHILD_ADDON)
  : undefined;
const available = os !== 'win32' || (addon !== undefined && existsSync(addon));
const ENTRY = 'channel-host.js';
const BUDGET: ExecutionHostBudget = { heapMb: 64, rssMb: 2048 };
const NODE_OPTIONS = '--max-old-space-size=4096';

jest.setTimeout(60_000);

let dir = '';
let services: PlatformExecutionProcessServices;
let output = '';

function port(extra: Record<string, string> = {}): OwnedExecutionHostPort {
  return createOwnedProcessHostPort({
    services,
    shell: { executable: process.execPath, args: [path.join(dir, 'shell.js')] },
    cwd: dir,
    environment: () => ({ ...process.env, ...extra }),
    diagnostics: (_stream, bytes) => {
      output += Buffer.from(bytes).toString('utf8');
    },
  });
}

const typeOf = (message: unknown): unknown =>
  Reflect.get(Object(message), 'type');

function record(host: ExecutionHostProcess): {
  messages: unknown[];
  exit: Promise<number>;
} {
  const messages: unknown[] = [];
  host.on('message', (message) => messages.push(message));
  return {
    messages,
    exit: new Promise((resolve) => host.on('exit', resolve)),
  };
}

beforeAll(() => {
  const temporary = realpathSync.native(tmpdir());
  dir = mkdtempSync(path.join(temporary, 'execution-shell-'));
  for (const [source, outfile] of [
    ['execution-host-channel-host.ts', ENTRY],
    ['execution-host-shell.ts', 'shell.js'],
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
  output = '';
  services = createExecutionProcessServices({ os, nativePath: addon });
});

afterEach(async () => {
  if (available) await services.shutdown();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('accepts only a bundled entry with a whole memory budget', () => {
  const args = executionHostShellArgs({ entry: ENTRY, budget: BUDGET });
  expect(parseExecutionHostShellArgs(args)).toEqual({
    entry: ENTRY,
    budget: BUDGET,
  });
  expect(parseExecutionHostShellArgs(['--version'])).toBeUndefined();
  const outside = path.join(dir, ENTRY);
  for (const request of [
    { entry: outside, budget: BUDGET },
    { entry: ENTRY, budget: { ...BUDGET, heapMb: 0 } },
    { entry: ENTRY, budget: { ...BUDGET, rssMb: 1.5 } },
  ])
    expect(() => executionHostShellArgs(request)).toThrow();
  for (const bad of [
    [...args, '--extra'],
    [args[0].replace(ENTRY, outside), ...args.slice(1)],
    [args[0], args[1].replace('64', '0'), args[2]],
    [args[0], args[1], args[2].replace('2048', 'x')],
  ])
    expect(() => parseExecutionHostShellArgs(bad)).toThrow('Malformed');
});

it('never starts a host whose memory limit it cannot enforce', () => {
  const unlimited = createOwnedProcessHostPort({
    services,
    nodeExecutable: process.execPath,
    entryDirectory: dir,
    cwd: dir,
    environment: () => process.env,
  });
  const request = { entry: ENTRY, serviceName: 'x' };
  expect(() => unlimited.launch({ ...request, budget: BUDGET })).toThrow(
    'cannot enforce a budget',
  );
  expect(() => port().launch(request)).toThrow('only budgeted hosts');
});

(available ? describe : describe.skip)('a host with a memory limit', () => {
  const launch = (
    budget = BUDGET,
    entry = ENTRY,
    from = port(),
  ): ExecutionHostProcess =>
    from.launch({ entry, serviceName: 'test-host', budget });

  it('delivers every message before it ends, then reports its peak memory', async () => {
    const host = launch();
    const seen = record(host);
    host.postMessage({ type: 'burst', count: 64, size: 64 * 1024 });
    expect(await seen.exit).toBe(0);
    expect(seen.messages).toHaveLength(65);
    expect(typeOf(seen.messages[64])).toBe('done');
    expect(output).toMatch(
      /peaked at \d+ MiB of heap and \d+ MiB resident\.\n/,
    );
  });

  it('runs only the programs it serves', async () => {
    const seen = record(launch(BUDGET, 'shell.js'));
    expect(await seen.exit).toBe(EXECUTION_HOST_SHELL_USAGE_EXIT_CODE);
    expect(seen.messages).toEqual([]);
    expect(output).toContain('Malformed execution host request.');
  });

  it.each([
    ['its heap limit', 'heap', 'heap limit of 64 MiB'],
    ['its total memory limit', 'resident', 'resident memory limit of 256 MiB'],
    ...(os === 'win32'
      ? []
      : [
          ['a cancel', 'kill', ''],
          ['an app shutdown', 'shutdown', ''],
        ]),
  ])('closes its database when stopped by %s', async (_name, how, message) => {
    const database = path.join(dir, `writer-${how}.db`);
    const from = port();
    const budget = how === 'resident' ? { heapMb: 512, rssMb: 256 } : BUDGET;
    const host = launch(budget, ENTRY, from);
    const seen = record(host);
    const writing = new Promise((resolve) => host.on('message', resolve));
    host.postMessage({ type: 'writer', path: database });
    await writing;
    expect(existsSync(`${database}-wal`)).toBe(true);
    if (how === 'kill') expect(host.kill()).toBe(true);
    else if (how === 'shutdown') await from.shutdown();
    else host.postMessage({ type: 'exhaust', memory: how });
    const code = await seen.exit;
    if (message === '') expect(code).toBe(143);
    else
      expect(executionHostLimitFromExitCode(code)).toBe(
        how === 'heap' ? 'heap' : 'rss',
      );
    expect(output).toContain(message);
    expect(existsSync(`${database}-wal`)).toBe(false);
  });

  it('keeps its heap limit with slow checks and other Node options', async () => {
    const extra = {
      NODE_OPTIONS,
      EXECUTION_HOST_SHELL_TEST_SAMPLE_INTERVAL_MS: '10000',
    };
    const host = launch(BUDGET, ENTRY, port(extra));
    const seen = record(host);
    host.postMessage({ type: 'exhaust', memory: 'heap' });
    expect(executionHostLimitFromExitCode(await seen.exit)).toBe('heap');
    expect(output).toContain('heap limit of 64 MiB');
    expect(output).not.toContain('<--- Last few GCs --->');
  });

  const direct = (
    extra: Record<string, string>,
  ): { child: ReturnType<typeof spawn>; exit: Promise<number | null> } => {
    const args = executionHostShellArgs({ entry: ENTRY, budget: BUDGET });
    const child = spawn(
      process.execPath,
      [path.join(dir, 'shell.js'), ...args],
      {
        env: {
          ...process.env,
          CANOPY_EXECUTION_HOST_CHANNEL: 'stdio',
          ...extra,
        },
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    return { child, exit: new Promise((done) => child.on('exit', done)) };
  };

  it('keeps its heap limit when Node options lift the cap of the whole process', async () => {
    const { child, exit } = direct({ NODE_OPTIONS });
    child.stdout?.resume();
    child.stdin?.write(
      encodeExecutionHostFrame({ type: 'exhaust', memory: 'heap' }),
    );
    expect(executionHostLimitFromExitCode((await exit) ?? 0)).toBe('heap');
  });

  it('finishes its cleanup after the app that started it is gone', async () => {
    const { child, exit } = direct({});
    const armed = new Promise<void>((resolve) => {
      const reader = new ExecutionHostFrameReader(
        (message) => {
          if (typeOf(message) === 'orphan') resolve();
        },
        () => undefined,
      );
      child.stdout?.on('data', (chunk: Buffer) => reader.push(chunk));
    });
    child.stdin?.write(encodeExecutionHostFrame({ type: 'orphan', code: 7 }));
    await armed;
    child.stdout?.destroy();
    child.stdin?.end();
    expect(await exit).toBe(7);
  });
});

describe('stopping process groups without hitting someone else', () => {
  type Groups = Record<number, Record<number, string>>;
  const table = (groups: Groups): ProcessGroupTable =>
    new Map(
      Object.entries(groups).map(([pgid, members]) => [
        Number(pgid),
        new Map(Object.entries(members).map(([pid, at]) => [Number(pid), at])),
      ]),
    );
  const OURS = { 500: { 500: 't1' } };
  const REUSED = { 500: { 500: 'reused' } };
  const NOTHING = { proven: [], gone: [] };
  const settle = async (): Promise<void> => {
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
  };

  function groups(...reads: (Groups | null | 'held')[]): {
    owned: ProvenProcessGroups;
    events: string[];
    logs: string[];
    clock: { ms?: number; onLog?: () => void };
    answer: (read: Groups) => void;
    kill: () => Promise<number[]>;
  } {
    const events: string[] = [];
    const logs: string[] = [];
    const clock: { ms?: number; onLog?: () => void } = {};
    let answer: (read: ProcessGroupTable) => void = () => undefined;
    const owned = new ProvenProcessGroups({
      max: 3,
      log: (message): void => {
        logs.push(message);
        clock.onLog?.();
      },
      read: (): Promise<ProcessGroupTable | null> => {
        events.push('read');
        const next = reads.shift();
        if (next === undefined) throw new Error('unexpected read');
        return next === 'held'
          ? new Promise((resolve) => (answer = resolve))
          : Promise.resolve(next && table(next));
      },
      kill: (pid, signal): number => events.push(`${signal} ${pid}`),
      now: (): number => clock.ms ?? performance.now(),
    });
    return {
      owned,
      events,
      logs,
      clock,
      answer: (read) => answer(table(read)),
      kill: async () => owned.signal('SIGKILL', (await owned.refresh()).proven),
    };
  }

  it.each<[string, Groups[], number[]]>([
    ['is still led by the process we started', [OURS], [500]],
    [
      'lives on through members we saw',
      [
        { 500: { 500: 't1', 501: 't2' } },
        { 500: { 501: 't2', 502: 't3' } },
        { 500: { 502: 't3' } },
      ],
      [500],
    ],
    ['came back as another group', [OURS, REUSED], []],
    ['has only members we never saw', [OURS, { 500: { 501: 't2' } }], []],
    ['never had its leader', [{ 500: { 501: 't2' } }], []],
    ['has ended', [OURS, { 9: { 9: 't0' } }], []],
  ])('a group that %s', async (_name, reads, killed) => {
    const { owned, events, kill } = groups(...reads);
    owned.declare(500);
    for (let left = reads.length; left > 1; left -= 1) await owned.refresh();
    expect(await kill()).toEqual(killed);
    expect(events.filter((event) => event !== 'read')).toEqual(
      killed.map((pgid) => `SIGKILL -${pgid}`),
    );
    expect(owned.has(500)).toBe(killed.length > 0);
  });

  it('trusts a leader only until it is collected, and a new leader afresh', async () => {
    const { owned, kill } = groups(OURS, REUSED);
    owned.declare(500, () => false);
    expect(await kill()).toEqual([]);
    owned.adopt(500, [[500, 't1']]);
    owned.declare(500, () => true);
    expect(await kill()).toEqual([500]);
    expect(owned.members(500)).toEqual([[500, 'reused']]);
  });

  it('stops nothing it cannot check, and says so', async () => {
    const { owned, logs, kill } = groups(null, {
      ...REUSED,
      600: { 600: 'u1' },
    });
    owned.declare(500);
    owned.adopt(600, [[600, 'u1']]);
    expect(await kill()).toEqual([]);
    expect(logs.join()).toContain('Could not read the process table');
    expect(await kill()).toEqual([600]);
    expect(logs.join()).toContain("500: it can't be proven");
  });

  it('refuses more groups than its limit', () => {
    const { owned, logs } = groups();
    for (const pgid of [1, 2, 3]) expect(owned.declare(pgid)).toBe(true);
    expect(owned.declare(4)).toBe(false);
    expect(owned.adopt(5, [[5, 'e']])).toBe(false);
    expect(owned.adopt(2, [[2, 'b']])).toBe(true);
    expect(owned.pgids()).toEqual([1, 2, 3]);
    expect(logs).toHaveLength(2);
  });

  it('freezes groups before their owner stops, then kills after a second check', async () => {
    const both = { 500: { 501: 't2' }, 600: { 600: 'u1' } };
    const { owned, events } = groups(both, both);
    owned.adopt(500, [[501, 't2']]);
    owned.adopt(600, [[600, 'u1']]);
    const stopOwner = async (): Promise<void> => {
      await settle();
      events.push('owner stops');
    };
    await expect(owned.freezeAndKill(stopOwner)).resolves.toEqual({
      frozen: [500, 600],
      killed: [500, 600],
    });
    expect(events).toEqual([
      ...['read', 'SIGSTOP -500', 'SIGSTOP -600', 'owner stops'],
      ...['read', 'SIGKILL -500', 'SIGKILL -600'],
      ...['SIGCONT -500', 'SIGCONT -600'],
    ]);
  });

  it.each([[null], ['held']] as const)(
    'kills nothing when the second check gives %s',
    async (second) => {
      const { owned, events } = groups(OURS, second);
      owned.adopt(500, [[500, 't1']]);
      const stopped = owned.freezeAndKill(() => Promise.resolve(), 50);
      await expect(stopped).resolves.toEqual({ frozen: [500], killed: [] });
      expect(events).toEqual(['read', 'SIGSTOP -500', 'read']);
    },
  );

  it.each<[string, number, (clock: { ms?: number }) => void]>([
    ['after the caller gave up', 20, (clock): number => (clock.ms = 21)],
    ['just after the deadline', 60_000, (clock): number => (clock.ms = 60_001)],
    ['as the deadline passes', 60_000, (): undefined => undefined],
  ])(
    'never trusts a reused ID from a check that ends %s',
    async (_name, bound, pass) => {
      const { owned, answer, clock, events } = groups('held', REUSED);
      clock.ms = 0;
      owned.declare(400, () => false);
      owned.declare(500);
      clock.onLog = (): void => void (clock.ms = 60_001);
      const pending = owned.refresh(bound);
      await settle();
      pass(clock);
      if (bound === 20) expect(await pending).toEqual(NOTHING);
      answer({ 400: { 400: 'x' }, ...REUSED });
      expect(await pending).toEqual(NOTHING);
      expect((await owned.refresh()).proven).toEqual([]);
      expect(owned.has(500)).toBe(false);
      expect(events).toEqual(['read', 'read']);
    },
  );

  it('answers each caller sharing a check by its own deadline', async () => {
    const { owned, answer, clock } = groups('held');
    clock.ms = 0;
    owned.declare(500, () => true);
    const short = owned.refresh(60_000);
    const long = owned.refresh(120_000);
    await settle();
    clock.ms = 90_000;
    answer(OURS);
    expect(await short).toEqual(NOTHING);
    expect(await long).toEqual({ proven: [500], gone: [] });
  });

  it.each([
    ['before', []],
    ['after', [500]],
  ])(
    'a check that timed out counts only against groups started %s it',
    async (when, proven) => {
      const { owned, answer, clock } = groups('held', REUSED);
      clock.ms = 0;
      const first = owned.refresh(60_000);
      await settle();
      if (when === 'before') owned.declare(500);
      const expired = owned.refresh(1);
      if (when === 'after') owned.declare(500);
      const joined = owned.refresh(60_000);
      clock.ms = 2;
      expect(await expired).toEqual(NOTHING);
      answer({});
      expect(await first).toEqual(NOTHING);
      expect((await joined).proven).toEqual(proven);
      expect(owned.has(500)).toBe(when === 'after');
    },
  );

  it('reads running processes, leaving out ended ones', async () => {
    const at = 'Thu Dec 11 21:00:00 2026';
    const read = parsePsProcessGroupTable(
      `  500   500 Ss   ${at}\n  501   500 S+   ${at}\n  502   500 Z    ${at}\ngarbage`,
    );
    expect(read).toEqual(table({ 500: { 500: at, 501: at } }));
    const real = await readProcessGroupTable();
    const mine = [...(real?.values() ?? [])].find((group) =>
      group.has(process.pid),
    );
    if (os === 'win32') expect(real).toBeNull();
    else expect(mine?.get(process.pid)).toMatch(/\S/);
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

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { buildSync } from 'esbuild';
import type { PlatformExecutionProcessServices } from '@canopy/core-runtime';
import {
  EXECUTION_HOST_CHANNEL_ENV,
  EXECUTION_HOST_STDIO_CHANNEL,
  encodeExecutionHostFrame,
} from '../execution-host/channel';
import {
  createOwnedProcessHostPort,
  ExecutionHostEnvironmentAmbiguousError,
  type OwnedExecutionHostPort,
  type OwnedProcessHostPortOptions,
} from '../execution-host/owned-process-host';
import { createExecutionProcessServices } from '../index';

const windows = process.platform === 'win32';
const os = windows
  ? 'win32'
  : process.platform === 'darwin'
    ? 'darwin'
    : 'linux';
const addon = process.env.CANOPY_OWNED_CHILD_ADDON
  ? path.resolve(__dirname, '../../../..', process.env.CANOPY_OWNED_CHILD_ADDON)
  : undefined;
const available = !windows || (addon !== undefined && existsSync(addon));
if (!available && process.env.CANOPY_OWNED_CHILD_ACCEPTANCE === '1')
  throw new Error('Owned-child acceptance requires CANOPY_OWNED_CHILD_ADDON');
const ENTRY = 'channel-host.js';

jest.setTimeout(30_000);

let dir = '';
let services: PlatformExecutionProcessServices;
let port: OwnedExecutionHostPort;
let diagnostics: string[];
const strays = new Set<number>();

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;

function present(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return field(error, 'code') === 'EPERM';
  }
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const portWith = (
  options: Partial<OwnedProcessHostPortOptions> = {},
): OwnedExecutionHostPort =>
  createOwnedProcessHostPort({
    services,
    nodeExecutable: process.execPath,
    entryDirectory: dir,
    cwd: dir,
    environment: () => process.env,
    ...options,
  });

function launch(
  from = port,
  request: object = {},
): {
  host: ReturnType<OwnedExecutionHostPort['launch']>;
  events: string[];
  messages: unknown[];
  exit: Promise<number>;
  next: (type: string) => Promise<unknown>;
} {
  const host = from.launch({
    entry: ENTRY,
    serviceName: 'test-host',
    ...request,
  });
  const events: string[] = [];
  const messages: unknown[] = [];
  host.on('spawn', () => events.push('spawn'));
  host.on('message', (message) => {
    events.push('message');
    messages.push(message);
  });
  const exit = new Promise<number>((resolve) =>
    host.on('exit', (code) => {
      events.push('exit');
      resolve(code);
    }),
  );
  const of = (type: string): unknown =>
    messages.find((message) => field(message, 'type') === type);
  return {
    host,
    events,
    messages,
    exit,
    next: async (type) => {
      await until(() => of(type) !== undefined);
      return of(type);
    },
  };
}

beforeAll(() => {
  dir = realpathSync.native(
    mkdtempSync(path.join(realpathSync.native(tmpdir()), 'execution-host-')),
  );
  buildSync({
    entryPoints: [
      path.join(__dirname, 'fixtures', 'execution-host-channel-host.ts'),
    ],
    outfile: path.join(dir, ENTRY),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
});
beforeEach(() => {
  diagnostics = [];
  services = createExecutionProcessServices({ os, nativePath: addon });
  port = portWith({
    diagnostics: (stream, bytes) =>
      diagnostics.push(`${stream}:${Buffer.from(bytes).toString('utf8')}`),
  });
});
afterEach(async () => {
  if (available) await services.shutdown();
  for (const pid of strays) if (present(pid)) process.kill(pid, 'SIGKILL');
  strays.clear();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const describeHosts = available ? describe : describe.skip;

describeHosts('a host in its own process', () => {
  it('gets messages sent before it started, answers with rich values, and exits after its last one', async () => {
    const { host, events, messages, next, exit } = launch();
    expect(host.pid).toBeUndefined();
    host.postMessage({ type: 'echo', value: 'early' });
    expect(await next('echo')).toEqual({ type: 'echo', value: 'early' });
    expect(host.pid).toEqual(expect.any(Number));
    host.postMessage({ type: 'structured' });
    host.postMessage({ type: 'exit', code: 3 });
    expect(await exit).toBe(3);
    const rich = messages[1];
    expect(rich).toMatchObject({
      map: new Map([['a', 1]]),
      date: new Date(0),
      big: 10n,
    });
    expect(rich).toHaveProperty('missing', undefined);
    const bytes = field(rich, 'bytes');
    expect(bytes instanceof Uint8Array && Array.from(bytes)).toEqual([0, 255]);
    expect(events).toEqual(['spawn', 'message', 'message', 'exit']);
    expect(diagnostics).toContain('stdout:not a frame\n');
    expect(() => host.postMessage({ type: 'echo' })).toThrow();
    expect(host.kill()).toBe(false);
  });

  it('loses nothing when it sends faster than it is read', async () => {
    const { host, events, messages, exit } = launch();
    host.postMessage({ type: 'burst', count: 64, size: 64 * 1024 });
    expect(await exit).toBe(0);
    expect(messages.map((message) => field(message, 'index'))).toEqual([
      ...Array.from({ length: 64 }, (_, index) => index),
      undefined,
    ]);
    expect(messages.at(-1)).toEqual({ type: 'done' });
    expect(events.indexOf('exit')).toBe(events.length - 1);
  });

  it('reports a crash once and takes no more messages', async () => {
    const { host, events, exit } = launch();
    host.postMessage({ type: 'crash' });
    const code = await exit;
    if (windows) expect(code).not.toBe(0);
    else expect(code).toBe(137);
    expect(events).toEqual(['spawn', 'exit']);
    expect(() => host.postMessage({ type: 'echo' })).toThrow();
  });

  it.each(['is killed', 'is shut down with its port', 'is shut down with all'])(
    'takes the processes it started with it when it %s',
    async (how) => {
      const { host, events, next, exit } = launch();
      host.postMessage({ type: 'grandchild' });
      const pid = Number(field(await next('grandchild'), 'pid'));
      strays.add(pid);
      expect(present(pid)).toBe(true);
      if (how === 'is killed') expect(host.kill()).toBe(true);
      else if (how.endsWith('port')) await port.shutdown();
      else await services.shutdown();
      await exit;
      await until(() => !present(pid));
      expect(events).toEqual(['spawn', 'message', 'exit']);
      if (how.endsWith('port')) expect(() => launch()).toThrow('is shut down');
    },
  );

  it('can be killed only once it has started', async () => {
    const { host, events, exit } = launch();
    expect(host.kill()).toBe(false);
    host.once('spawn', () => expect(host.kill()).toBe(true));
    await exit;
    expect(events).toEqual(['spawn', 'exit']);
  });

  it('is only ever a bundled program, and exits without starting if it cannot run', async () => {
    expect(() => launch(port, { entry: `../${ENTRY}` })).toThrow(
      'Unknown execution host entry.',
    );
    const { events, exit } = launch(portWith({ nodeExecutable: 'node' }));
    expect(await exit).toBe(1);
    expect(events).toEqual(['exit']);
  });

  it('on Windows replaces every spelling of a variable, and refuses two at once', async () => {
    const started: unknown[] = [];
    const guarded = portWith({
      services: {
        ...services,
        start: ({ environment }) => {
          started.push(environment);
          return Promise.reject(new Error('record only'));
        },
      },
      shell: { executable: process.execPath, args: [] },
      environment: () => ({ Path: 'old', PATH: 'old' }),
      refuseCaseAmbiguousKeys: true,
    });
    expect(() => launch(guarded, { env: { Path: 'a', PATH: 'b' } })).toThrow(
      ExecutionHostEnvironmentAmbiguousError,
    );
    await launch(guarded, {
      env: { path: 'new', Node_Options: '--require=x' },
      budget: { heapMb: 128, rssMb: 256 },
    }).exit;
    expect(started).toEqual([
      {
        path: 'new',
        [EXECUTION_HOST_CHANNEL_ENV]: EXECUTION_HOST_STDIO_CHANNEL,
      },
    ]);
  });

  it('exits when its launcher goes away', async () => {
    const child = spawn(process.execPath, [path.join(dir, ENTRY)], {
      env: {
        ...process.env,
        [EXECUTION_HOST_CHANNEL_ENV]: EXECUTION_HOST_STDIO_CHANNEL,
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += String(chunk)));
    const closed = new Promise((resolve) => child.once('close', resolve));
    child.stdin.write(encodeExecutionHostFrame({ type: 'echo', value: 'x' }));
    await until(() => output.includes('canopy-host:'));
    child.stdin.end();
    expect(await closed).toBe(0);
  });
});

describeHosts('a probe', () => {
  const node = (
    script: string,
  ): Parameters<OwnedExecutionHostPort['probe']>[0] => ({
    executable: process.execPath,
    args: ['-e', script],
    environment: {
      ...(windows
        ? {
            SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
            TEMP: dir,
            TMP: dir,
          }
        : { PATH: process.env.PATH ?? '' }),
      REQUESTED: 'requested',
    },
    timeoutMs: 10_000,
    maxOutputBytes: 1024,
  });

  it.each<[string, string, object, object]>([
    [
      'returns its output, seeing only the variables it was given',
      'process.stdout.write(`${process.env.HOST_ONLY}\\n${process.env.REQUESTED}`)',
      {},
      { ok: true, stdout: 'undefined\nrequested' },
    ],
    ['fails', 'process.exit(2)', {}, { ok: false, reason: 'failed' }],
    [
      'is stopped once it prints too much',
      'process.stdout.write("x".repeat(4096)); setInterval(() => {}, 1e9)',
      {},
      { ok: false, reason: 'too-large' },
    ],
    [
      'does not run a program without a full path',
      '',
      { executable: 'node' },
      { ok: false, reason: 'not-started' },
    ],
  ])('%s', async (_case, script, request, expected) => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      HOST_ONLY: 'host-only',
    });
    try {
      expect(await port.probe({ ...node(script), ...request })).toEqual(
        expected,
      );
    } finally {
      environment.restore();
    }
  });

  it('takes the processes it started with it when it times out', async () => {
    const pidFile = path.join(dir, 'probe.pid');
    const result = port.probe({
      ...node(`
        const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1 << 30)'], { stdio: 'ignore', detached: process.platform === 'win32' });
        require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
        setInterval(() => undefined, 1 << 30);
      `),
      timeoutMs: 1_500,
    });
    expect(await result).toEqual({ ok: false, reason: 'timeout' });
    const pid = Number(readFileSync(pidFile, 'utf8'));
    strays.add(pid);
    await until(() => !present(pid));
  });
});

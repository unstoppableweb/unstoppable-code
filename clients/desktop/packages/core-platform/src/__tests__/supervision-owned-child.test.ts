import { execFile, execFileSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as Runtime from '@canopy/core-runtime';
import {
  createJobLauncher,
  createOwnedChildServices,
} from '../supervision/owned-child';

const linux = process.platform === 'linux';
const posix = linux || process.platform === 'darwin';
const posixDescribe = posix ? describe : describe.skip;
const os: 'darwin' | 'linux' = linux ? 'linux' : 'darwin';
const BUILD = path.resolve(
  __dirname,
  '../../../../scripts/build-owned-child.mjs',
);
const MODULE = path.resolve(__dirname, '../supervision/owned-child.ts');
const ENV = { PATH: '/usr/bin:/bin' };
const TREE = `trap '' TERM; /bin/sh -c 'trap "" TERM; n=0; while [ ! -f "$1" ] && [ "$n" -lt 600 ]; do /bin/sleep 0.05; n=$((n+1)); done' sh "$2" & echo $! > "$1";`;

const PROBE = `#include <node_api.h>
#include <fcntl.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif
static napi_value leak(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value out;
  napi_create_int32(env, open("/dev/null", O_RDONLY), &out);
  return out;
}
static napi_value subreaper(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value out;
#ifdef __linux__
  napi_create_int32(env, prctl(PR_SET_CHILD_SUBREAPER, 1), &out);
#else
  napi_create_int32(env, -1, &out);
#endif
  return out;
}
NAPI_MODULE_INIT() {
  napi_property_descriptor methods[] = {
      {"leak", NULL, leak, NULL, NULL, NULL, napi_enumerable, NULL},
      {"subreaper", NULL, subreaper, NULL, NULL, NULL, napi_enumerable, NULL},
  };
  napi_define_properties(env, exports, 2, methods);
  return exports;
}
`;

let dir = '';
let addon = '';
const fixtures = new Set<number>();
const stops = new Map<number, string>();
const rawCleanups = new Set<() => unknown>();
const children = new Set<Runtime.PlatformOwnedChild>();

function present(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Reflect.get(Object(error), 'code') !== 'ESRCH';
  }
}

function ps(pid: number, column: 'stat' | 'start'): string {
  if (linux) return proc(pid)[{ stat: 0, start: 19 }[column]] ?? '';
  try {
    return execFileSync(
      '/bin/ps',
      ['-o', `${column === 'start' ? 'lstart' : column}=`, '-p', String(pid)],
      { encoding: 'utf8' },
    ).trim();
  } catch (error) {
    expect(error).toMatchObject({ status: 1 });
    return '';
  }
}

function proc(pid: number): string[] {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 2).split(' ');
  } catch (error) {
    expect(String(error)).toMatch(/ENOENT|ESRCH/);
    return [];
  }
}

function finished(pid: number): boolean {
  const fields = proc(pid);
  return (
    fields.length === 0 ||
    (/^[ZX]$/.test(fields[0] ?? '') && Number(fields[17]) <= 1)
  );
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function gone(pid: number): void {
  expect(ps(pid, 'stat')).toBe('');
  expect(present(pid)).toBe(false);
}

function dead(pid: number): void {
  if (linux) expect(finished(pid)).toBe(true);
  else gone(pid);
}

const lingering = (pid: number): boolean =>
  linux ? !finished(pid) : present(pid);

async function descendantOf(file: string): Promise<number> {
  let pid = 0;
  await until(() => {
    try {
      pid = Number(readFileSync(file, 'utf8').trim());
    } catch (error) {
      expect(error).toMatchObject({ code: 'ENOENT' });
      pid = 0;
    }
    return pid > 1;
  });
  fixtures.add(pid);
  stops.set(pid, `${file}.stop`);
  return pid;
}

let probeFile = '';
function probe(): string {
  if (probeFile) return probeFile;
  const source = path.join(dir, 'probe.c');
  const out = path.join(dir, 'probe.node');
  writeFileSync(source, PROBE);
  execFileSync(
    linux ? '/usr/bin/cc' : '/usr/bin/clang',
    [
      '-std=c11',
      '-fPIC',
      ...(linux ? ['-shared'] : ['-bundle', '-undefined', 'dynamic_lookup']),
      '-DNAPI_VERSION=8',
      '-I',
      path.resolve(path.dirname(process.execPath), '..', 'include', 'node'),
      '-o',
      out,
      source,
    ],
    { stdio: 'pipe' },
  );
  probeFile = out;
  return out;
}

const THREADED = `#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <time.h>
#include <unistd.h>
static void *run(void *file) {
  struct timespec pause = {0, 50000000};
  for (int n = 0; n < 600 && access(file, F_OK) != 0; n++)
    nanosleep(&pause, NULL);
  return NULL;
}
int main(int argc, char **argv) {
  pthread_t thread;
  if (argc < 2 || pthread_create(&thread, NULL, run, argv[1]) != 0) return 1;
  pthread_exit(NULL);
}
`;

function threaded(): string {
  const source = path.join(dir, 'threaded.c');
  const out = path.join(dir, 'threaded');
  writeFileSync(source, THREADED);
  execFileSync('/usr/bin/cc', ['-std=c11', '-pthread', '-o', out, source], {
    stdio: 'pipe',
  });
  return out;
}

const services = (): Runtime.PlatformOwnedChildServices =>
  createOwnedChildServices({ os, nativePath: addon });

async function tree(
  tail: string,
): Promise<[Runtime.PlatformOwnedChild, number]> {
  const file = path.join(dir, `pid-${fixtures.size}-${Date.now()}`);
  const child = await run({
    args: ['-c', `${TREE} ${tail}`, 'sh', file, `${file}.stop`],
  });
  return [child, await descendantOf(file)];
}

const failsWith = (work: () => unknown, code: string): Promise<void> =>
  expect(Promise.resolve().then(work)).rejects.toMatchObject({
    name: 'OwnedChildError',
    code,
  });

const field = (value: unknown, key: string): unknown =>
  Reflect.get(Object(value), key);
const codeOf = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return field(error, 'code');
  }
  return 'did not throw';
};
type Native = Record<string, (...args: unknown[]) => unknown>;
function load(file: string): Native {
  const module = { exports: {} };
  process.dlopen(module, file);
  return module.exports;
}
function nativeSpawn(native: Native, file: string, ...args: string[]): unknown {
  const spawned = native.spawn(file, [file, ...args], [], null);
  const handle = field(spawned, 'handle');
  fixtures.add(Number(field(spawned, 'pid')));
  rawCleanups.add(() => native.rollbackSync(handle));
  return handle;
}
const state = (native: Native, handle: unknown): unknown =>
  field(native.observe(handle), 'state');

async function run(
  request: Partial<Parameters<Runtime.PlatformOwnedChildServices['spawn']>[0]>,
): Promise<Runtime.PlatformOwnedChild> {
  const child = await services().spawn({
    executable: '/bin/sh',
    args: ['-c', 'exit 0'],
    environment: ENV,
    ...request,
  });
  children.add(child);
  fixtures.add(child.pid);
  return child;
}

function runHost(
  source: string,
  args: string[],
): Promise<{ code: number; out: string }> {
  const script = path.join(dir, 'host.mjs');
  writeFileSync(script, source);
  const argv = [script, pathToFileURL(MODULE).href, addon, ...args];
  return new Promise((resolve) =>
    execFile(
      process.execPath,
      argv,
      { env: ENV, timeout: 10_000 },
      (error, out) => resolve({ code: Number(error?.code ?? 0), out }),
    ),
  );
}

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'owned-child-'));
  if (!posix) return;
  addon = path.join(dir, 'core-owned-child.node');
  execFileSync(process.execPath, [BUILD, '--out', addon], { stdio: 'pipe' });
}, 60_000);

afterEach(async () => {
  for (const child of Array.from(children)) await child.terminate();
  children.clear();
  stops.forEach((file) => writeFileSync(file, ''));
  rawCleanups.forEach((cleanup) => {
    try {
      cleanup();
    } catch (error) {
      expect(String(error)).toContain('Owned child handle is invalid.');
    }
  });
  rawCleanups.clear();
  await until(() => Array.from(fixtures).every((pid) => !lingering(pid)));
  stops.clear();
  fixtures.clear();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

type HostOs = Runtime.PlatformOperatingSystem;

it.each<[HostOs, string, string]>([
  ['darwin', '/missing/core-owned-child.node', '/bin/true'],
  ['linux', 'core-owned-child.node', '/bin/true'],
  ['linux', '/bin/sh', '/bin/true'],
  ['win32', 'C:\\missing\\core-owned-child.node', 'C:\\x.exe'],
  ['win32', 'C:core-owned-child.node', 'C:\\x.exe'],
  ['win32', '\\\\?\\C:\\core-owned-child.node', 'C:\\x.exe'],
])(
  '%s starts nothing without its helper (%s)',
  async (host, nativePath, executable) => {
    const owned = createOwnedChildServices({ os: host, nativePath });
    const request = { executable, args: [], environment: {} };
    const error: unknown = await owned.spawn(request).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'capability_unavailable' });
    if (nativePath !== '/bin/sh') return;
    const reason = String(Reflect.get(Object(error), 'loadDiagnostic'));
    expect(reason).toContain('<addon>');
    expect(reason).not.toContain(nativePath);
  },
);

it('starts nothing on an unknown system, and Windows jobs only on Windows', async () => {
  const dlopen = jest.spyOn(process, 'dlopen');
  try {
    const options = { os: 'linux' as const, nativePath: '/missing.node' };
    const unknown = createOwnedChildServices(
      Object.assign({ ...options }, { os: 'freebsd' }),
    );
    const request = { executable: '/bin/true', args: [], environment: {} };
    for (const work of [
      (): unknown => unknown.spawn(request),
      (): unknown => unknown.spawnWithChannel(request),
      (): unknown => createJobLauncher(options).ready(),
    ])
      await failsWith(work, 'capability_unavailable');
    expect(dlopen).not.toHaveBeenCalled();
  } finally {
    dlopen.mockRestore();
  }
});

posixDescribe(`${os} owned child`, () => {
  it('says why a program could not start', async () => {
    const plain = path.join(dir, 'plain-file');
    writeFileSync(plain, '#!/bin/sh\n', { mode: 0o644 });
    for (const [executable, spawnErrno] of [
      [path.join(dir, 'absent'), 'ENOENT'],
      [plain, 'EACCES'],
    ])
      await expect(run({ executable })).rejects.toMatchObject({
        code: 'failed_precondition',
        spawnErrno,
      });
  });

  it('delivers error output written just before the program ended', async () => {
    const child = await run({
      args: ['-c', 'printf "CAPTURE-END\\n" >&2; exit 7'],
      captureStderr: true,
    });
    await expect(child.exited).resolves.toEqual({ code: 7, signal: null });
    let captured = '';
    for await (const chunk of child.stderr ?? []) captured += String(chunk);
    expect(captured).toBe('CAPTURE-END\n');
  });

  it('keeps a finished program reserved until everything it started is stopped', async () => {
    const [child, descendant] = await tree('exit 17');
    const started = ps(child.pid, 'start');
    await expect(child.exited).resolves.toEqual({ code: 17, signal: null });
    await failsWith(() => child.commit(), 'failed_precondition');
    expect(present(descendant)).toBe(true);
    expect(ps(child.pid, 'stat')).toMatch(/^Z/);
    expect(ps(child.pid, 'start')).toBe(started);
    await child.terminate();
    dead(descendant);
    gone(child.pid);
    await expect(child.terminate()).resolves.toBeUndefined();
  });

  it('stops a running program and its children, even if the caller stops waiting', async () => {
    const [child, descendant] = await tree('wait');
    const early = AbortSignal.abort();
    expect(() => child.commit(early)).toThrow();
    await expect(child.terminate(early)).rejects.toBe(early.reason);
    expect(present(child.pid) && present(descendant)).toBe(true);
    const leaving = new AbortController();
    const waiting = child.terminate(leaving.signal);
    leaving.abort();
    await expect(waiting).rejects.toBe(leaving.signal.reason);
    await failsWith(() => child.commit(), 'failed_precondition');
    await child.terminate();
    await expect(child.exited).resolves.toEqual({
      code: null,
      signal: 'SIGKILL',
    });
    dead(descendant);
    gone(child.pid);
  });

  it('never stops a committed program, and reaps it when it ends', async () => {
    const [child, descendant] = await tree('wait');
    child.commit();
    child.commit();
    await failsWith(() => child.terminate(), 'failed_precondition');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(present(child.pid) && present(descendant)).toBe(true);
    writeFileSync(stops.get(descendant) ?? '', '');
    await expect(child.exited).resolves.toEqual({ code: 0, signal: null });
    await until(() => ps(child.pid, 'stat') === '');
  });

  it('starts programs with default signals', async () => {
    const child = await run({ args: ['-c', 'kill -PIPE $$; exit 0'] });
    await expect(child.exited).resolves.toEqual({
      code: null,
      signal: 'SIGPIPE',
    });
  });

  it('passes only the given input and environment, and no other open file', async () => {
    const leaked = Number(load(probe()).leak());
    try {
      expect(leaked).toBeGreaterThan(2);
      const out = path.join(dir, 'handoff');
      const stdin = JSON.stringify({ claim: 'x'.repeat(4000) });
      const child = await run({
        args: [
          '-c',
          '/bin/cat > "$1"; /usr/bin/env > "$1.env"; [ -e /dev/fd/2 ]; a=$?; [ -e "/dev/fd/$2" ]; echo "$a $?" > "$1.fds"',
          ...['sh', out, String(leaked)],
        ],
        environment: { ...ENV, MARKER: 'v1' },
        stdin,
      });
      await expect(child.exited).resolves.toEqual({ code: 0, signal: null });
      expect(readFileSync(out, 'utf8')).toBe(stdin);
      const env = readFileSync(`${out}.env`, 'utf8');
      expect(env).toContain('MARKER=v1');
      expect(env).not.toMatch(/HOME=|claim/);
      expect(readFileSync(`${out}.fds`, 'utf8')).toBe('0 1\n');
    } finally {
      closeSync(leaked);
    }
  });

  const linuxIt = linux ? it : it.skip;

  linuxIt('stops children that the host adopted but never reaped', async () => {
    const file = path.join(dir, `subreaper-${Date.now()}`);
    const { code, out } = await runHost(
      `
      const [, , module, nativePath, probePath, file] = process.argv;
      const { readFileSync } = await import('node:fs');
      const probe = { exports: {} };
      process.dlopen(probe, probePath);
      if (probe.exports.subreaper() !== 0) process.exit(4);
      const { createOwnedChildServices } = await import(module);
      const child = await createOwnedChildServices({ os: 'linux', nativePath })
        .spawn({ executable: '/bin/sh', args: ['-c', ${JSON.stringify(TREE)} + ' wait', 'sh', file, file + '.stop'], environment: { PATH: '/usr/bin:/bin' } });
      const read = () => { try { return readFileSync(file, 'utf8').trim(); } catch { return ''; } };
      while (!/^[0-9]+$/.test(read())) await new Promise((r) => setTimeout(r, 10));
      const descendant = read();
      process.stdout.write(child.pid + ' ' + descendant);
      try { await child.terminate(); } catch (error) { process.stdout.write(' ' + error.code); process.exit(2); }
      const stat = readFileSync('/proc/' + descendant + '/stat', 'utf8');
      const [state, parent] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      process.stdout.write(state === 'Z' && Number(parent) === process.pid ? ' adopted' : ' ' + state + ' ' + parent);
    `,
      [probe(), file],
    );
    const [root, descendant, ...rest] = out.split(' ');
    fixtures.add(Number(root));
    fixtures.add(Number(descendant));
    expect([code, rest.join(' ')]).toEqual([0, 'adopted']);
  });

  linuxIt('stops a child whose main thread ended before the rest', async () => {
    const native = load(addon);
    const file = path.join(dir, `threaded-${Date.now()}`);
    const script = '"$1" "$2.stop" & echo $! > "$2"; wait';
    const args = ['-c', script, 'sh', threaded(), file];
    const handle = nativeSpawn(native, '/bin/sh', ...args);
    const member = await descendantOf(file);
    await until(() => {
      const fields = proc(member);
      return fields[0] === 'Z' && fields[17] === '2';
    });
    expect(native.members(handle)).toBe(1);
    expect(native.stopGroup(handle)).toBe(true);
    await until(() => native.release(handle) === true);
    dead(member);
  });

  it('controls a program only through the handle it was given', async () => {
    const copy = path.join(dir, 'second.node');
    copyFileSync(addon, copy);
    const [first, second] = [load(addon), load(copy)];
    const refused = 'ERR_OWNED_CHILD_HANDLE';
    const running = nativeSpawn(first, '/bin/sleep', '30');
    for (const [native, handle] of [
      [second, running],
      [load(addon), running],
      [first, {}],
      [first, 42],
    ] as const)
      expect(codeOf(() => native.stopGroup(handle))).toBe(refused);
    expect(state(first, running)).toBe('running');
    expect(first.rollbackSync(running)).toBe(true);
    expect(codeOf(() => first.stopGroup(running))).toBe(refused);
    const finished = nativeSpawn(first, '/bin/sh', '-c', 'exit 0');
    await until(() => state(first, finished) === 'exited');
    expect(codeOf(() => first.commit(finished))).toBe('ERR_OWNED_CHILD_EXITED');
  });

  it.each([
    ['process.exit', 'wait', 'owned-exit', 3],
    ['an uncaught error', 'wait', 'owned-throw', 1],
    ['a natural end', 'exit 17', 'owned', 0],
    ['a natural end after a commit', 'wait', 'commit', 0],
    ['process.exit after a commit', 'wait', 'commit-exit', 3],
  ])(
    'when the app ends by %s, stops only what was not committed',
    async (_case, tail, mode, exit) => {
      const file = path.join(dir, `host-${mode}`);
      const { code, out } = await runHost(
        `
      const [, , module, nativePath, file, tail, mode, os] = process.argv;
      const { createOwnedChildServices } = await import(module);
      const child = await createOwnedChildServices({ os, nativePath })
        .spawn({ executable: '/bin/sh', args: ['-c', ${JSON.stringify(TREE)} + ' ' + tail, 'sh', file, file + '.stop'], environment: { PATH: '/usr/bin:/bin' } });
      process.stdout.write(String(child.pid));
      const { readFileSync } = await import('node:fs');
      const written = () => { try { return /^[0-9]+$/.test(readFileSync(file, 'utf8').trim()); } catch { return false; } };
      while (!written()) await new Promise((r) => setTimeout(r, 10));
      if (mode.startsWith('commit')) child.commit();
      if (mode.endsWith('exit')) process.exit(3);
      if (mode === 'owned-throw') throw new Error('host failed');
      if (mode === 'owned') await child.exited;
    `,
        [file, tail, mode, os],
      );
      const root = Number(out);
      fixtures.add(root);
      const descendant = await descendantOf(file);
      expect(code).toBe(exit);
      if (mode.startsWith('commit')) {
        await until(() => /^S/.test(ps(root, 'stat')));
        expect(present(descendant)).toBe(true);
      } else {
        dead(descendant);
        gone(root);
      }
    },
  );
});

describe('when the native helper misbehaves', () => {
  const listeners = new Set<(code: number) => void>();
  beforeEach(() => {
    jest.useFakeTimers();
    process.listeners('exit').forEach((listener) => listeners.add(listener));
  });
  const added = (): ((code: number) => void)[] =>
    process.listeners('exit').filter((listener) => !listeners.has(listener));
  afterEach(() => {
    added().forEach((each) => process.removeListener('exit', each));
    listeners.clear();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  interface Observed {
    state: 'running' | 'exited' | 'lost';
    code?: number | null;
    signal?: number | null;
  }
  const EXITED: Observed = { state: 'exited', code: 17, signal: null };
  const failure = (code: string) => (): never => {
    throw Object.assign(new Error('private native detail'), { code });
  };
  const LISTING = failure('ERR_OWNED_CHILD_ENUMERATION');
  const paths = (host: HostOs): [string, string] =>
    host === 'win32'
      ? ['C:\\app\\helper.node', 'C:\\app\\canopyd.exe']
      : ['/app/helper.node', '/app/canopyd'];

  function helper(host: HostOs = 'darwin'): {
    native: {
      spawn: jest.Mock;
      release: jest.Mock<boolean>;
      commit: jest.Mock<boolean>;
      stopGroup: jest.Mock<boolean>;
      rollbackUndelivered: jest.Mock<boolean>;
    };
    owned: ReturnType<typeof createOwnedChildServices>;
    request: Parameters<Runtime.PlatformOwnedChildServices['spawn']>[0];
    become: (next: Observed) => void;
  } {
    let observed: Observed = { state: 'running' };
    const native = {
      spawn: jest.fn(() => ({ handle: {}, pid: 101 })),
      observe: (): Observed => observed,
      stopGroup: jest.fn(() => {
        observed = EXITED;
        return true;
      }),
      members: (): number => 0,
      release: jest.fn(() => true),
      commit: jest.fn(() => true),
      rollbackSync: (): boolean => true,
      rollbackUndelivered: jest.fn(() => true),
    };
    jest.spyOn(process, 'dlopen').mockImplementation((module) => {
      Object.assign(module, { exports: native });
    });
    const [nativePath, executable] = paths(host);
    return {
      native,
      owned: createOwnedChildServices({ os: host, nativePath }),
      request: { executable, args: [], environment: {} },
      become: (next) => (observed = next),
    };
  }
  const stopping = async (
    child: Runtime.PlatformOwnedChild,
    ms = 30,
  ): Promise<unknown> => {
    const result = child.terminate().then(
      () => 'stopped',
      (error: unknown) => field(error, 'message'),
    );
    await jest.advanceTimersByTimeAsync(ms);
    return result;
  };
  const INCOMPLETE = 'Owned child cleanup did not complete.';
  const LOST = 'Owned child ownership was lost.';

  it('does not call a committed program finished if it could not be reaped', async () => {
    const { owned, request, native, become } = helper();
    const child = await owned.spawn(request);
    child.commit();
    become(EXITED);
    native.release.mockImplementation(failure('x'));
    const ended = failsWith(() => child.exited, 'unavailable');
    await jest.advanceTimersByTimeAsync(20);
    await ended;
    expect(native.stopGroup).not.toHaveBeenCalled();
  });

  it('signals nothing once the process is no longer ours', async () => {
    const { owned, request, native, become } = helper();
    const child = await owned.spawn(request);
    become({ state: 'lost' });
    expect(await stopping(child)).toBe(LOST);
    expect(native.stopGroup).not.toHaveBeenCalled();
    expect(native.release).not.toHaveBeenCalled();
  });

  it('retries a changing process list, for up to two seconds', async () => {
    const { owned, request, native } = helper();
    const brief = await owned.spawn(request);
    native.release.mockImplementationOnce(LISTING);
    expect(await stopping(brief)).toBe('stopped');
    for (const stuck of [LISTING, (): boolean => false]) {
      const child = await owned.spawn(request);
      native.release.mockImplementation(stuck);
      const leaving = new AbortController();
      const left = expect(child.terminate(leaving.signal)).rejects.toBe('left');
      leaving.abort('left');
      await left;
      const ended = jest.fn();
      const joined = child.terminate().then(ended, ended);
      await jest.advanceTimersByTimeAsync(1_980);
      expect(ended).not.toHaveBeenCalled();
      await failsWith(() => child.commit(), 'failed_precondition');
      expect(await stopping(child)).toBe(INCOMPLETE);
      expect(ended).toHaveBeenCalledTimes(1);
      await joined;
      native.release.mockImplementation(() => true);
      expect(await stopping(child)).toBe('stopped');
    }
  });

  it('gives up retrying once the process is no longer ours', async () => {
    const { owned, request, native, become } = helper();
    const child = await owned.spawn(request);
    native.release.mockImplementationOnce(LISTING);
    const result = stopping(child);
    become({ state: 'lost' });
    expect(await result).toBe(LOST);
    expect(native.stopGroup).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['ERR_OWNED_CHILD_LOST', LOST],
    ['ERR_OWNED_CHILD_HANDLE', LOST],
    ['ERR_OWNED_CHILD_CLEANUP', INCOMPLETE],
  ])('reports %s at once and can try again', async (code, message) => {
    const { owned, request, native, become } = helper();
    const child = await owned.spawn(request);
    become(EXITED);
    native.release.mockImplementationOnce(failure(code));
    expect(await stopping(child)).toBe(message);
    expect(native.release).toHaveBeenCalledTimes(1);
    expect(await stopping(child)).toBe('stopped');
  });

  it('cleans up at exit a program whose start failed half way', async () => {
    const { owned, request, native } = helper();
    native.spawn.mockImplementation(failure('ERR_OWNED_CHILD_CLEANUP'));
    await failsWith(() => owned.spawn(request), 'unavailable');
    added().forEach((listener) => listener(0));
    expect(native.rollbackUndelivered).toHaveBeenCalledTimes(1);
  });

  it.each<[HostOs, string[]]>([
    [
      'win32',
      ['C:\\app\\canopyd.exe', 'C:/a/canopyd.exe', '\\\\srv\\s\\canopyd.exe'],
    ],
    ['darwin', ['/app/canopyd']],
    ['linux', ['/app/a b/canopyd']],
  ])('%s passes a program its exact request', async (host, executables) => {
    const { owned, native, request } = helper(host);
    const environment: Record<string, string> =
      host === 'win32' ? { PATH: 'C:\\x' } : { Path: '/a', PATH: '/b' };
    for (const executable of executables)
      for (const stdin of [undefined, '', 'x'.repeat(4096)]) {
        const args = ['--data-root', '/a b'];
        const spawnChannel = jest.fn();
        Object.assign(native, {
          spawnChannel,
          channelRead: jest.fn(),
          channelWrite: jest.fn(),
          channelPeer: jest.fn(),
          channelClose: jest.fn(),
          connectLauncher: jest.fn(),
        });
        native.spawn.mockClear();
        await owned.spawn({ ...request, executable, args, environment, stdin });
        expect(native.spawn).toHaveBeenCalledTimes(1);
        expect(spawnChannel).not.toHaveBeenCalled();
        expect(native.spawn).toHaveBeenLastCalledWith(
          executable,
          [executable, ...args],
          Object.entries(environment).map((pair) => pair.join('=')),
          stdin ?? null,
        );
      }
  });

  it.each<HostOs>(['darwin', 'linux', 'win32'])(
    '%s refuses a malformed request without starting anything',
    async (host) => {
      const { owned, native, request } = helper(host);
      const windows = host === 'win32';
      const programs = windows
        ? 'canopyd /canopyd C:canopyd.exe \\canopyd.exe \\\\?\\C:\\x.exe \\\\.\\pipe\\x'
        : 'canopyd C:\\canopyd.exe';
      const bad: object[] = [
        ...programs.split(' ').map((executable) => ({ executable })),
        { stdin: 'x'.repeat(4097) },
        { stdin: 'é'.repeat(2049) },
        { stdin: '{}\0' },
        { environment: { 'A=B': 'c' } },
        { args: ['\0'] },
        ...(windows ? [{ environment: { Path: 'a', PATH: 'b' } }] : []),
      ];
      for (const change of bad)
        await failsWith(
          () => owned.spawn({ ...request, ...change }),
          'invalid_argument',
        );
      expect(native.spawn).not.toHaveBeenCalled();
    },
  );

  it('Windows reports a stopped program as killed and a crash by its code', async () => {
    for (const [observed, expected] of [
      [
        { code: null, signal: 9 },
        { code: null, signal: 'SIGKILL' },
      ],
      [
        { code: 0xc0000005, signal: null },
        { code: 3221225477, signal: null },
      ],
    ] as const) {
      const { owned, request, become } = helper('win32');
      const child = await owned.spawn(request);
      become({ state: 'exited', ...observed });
      await jest.advanceTimersByTimeAsync(20);
      await expect(child.exited).resolves.toEqual(expected);
    }
  });

  it('still owns, and can stop, a program that could not be committed', async () => {
    const { owned, request, native } = helper('win32');
    const child = await owned.spawn(request);
    native.commit.mockImplementationOnce(failure('ERR_OWNED_CHILD_COMMIT'));
    expect(() => child.commit()).toThrow('Owned child could not be committed.');
    expect(await stopping(child)).toBe('stopped');
    expect(native.stopGroup).toHaveBeenCalled();
  });

  it.each<HostOs>(['darwin', 'linux', 'win32'])(
    '%s never starts a program without the private channel it was asked for',
    async (host) => {
      const { owned, request, native } = helper(host);
      await failsWith(
        () => owned.spawnWithChannel(request),
        'capability_unavailable',
      );
      expect(native.spawn).not.toHaveBeenCalled();
    },
  );

  it('says which Linux feature a private channel needs', async () => {
    const { owned, request, native } = helper('linux');
    for (const name of ['Read', 'Write', 'Peer', 'Close'])
      Object.assign(native, { [`channel${name}`]: jest.fn() });
    Object.assign(native, {
      spawnChannel: failure('ERR_OWNED_CHILD_CHANNEL_UNSUPPORTED'),
    });
    await expect(owned.spawnWithChannel(request)).rejects.toMatchObject({
      code: 'capability_unavailable',
      message: 'Linux launcher channels require stale-sender pidfds and pidfs.',
    });
    expect(native.spawn).not.toHaveBeenCalled();
  });
});

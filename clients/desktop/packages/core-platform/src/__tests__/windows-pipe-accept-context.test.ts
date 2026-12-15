import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createConnection, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  PlatformByteStream,
  PlatformNamedPipeAddress,
  PlatformPipeEndpointServices,
  PlatformPipePeer,
} from '@canopy/core-runtime';
import {
  createPlatformEndpointServices,
  loadWindowsPipeSecurity,
  windowsPipePeerCapture,
  type WindowsPipeSecurity,
} from '../endpoints';
import { openSecurePipe } from '../endpoints/windows-pipe';
import {
  captureWindowsClosureContext,
  createWindowsClosureWitness,
  observeWindowsClosure,
} from '../supervision/windows-closure';
import { FixtureCleanup } from './fixtures/pipe-test-cleanup';

// Kept out of windows-pipe-security.test.ts: that file is the qualified
// eight-case native gate (windows-pipe-inventory.json).

const windows = process.platform === 'win32';
const acceptance = process.env.CANOPY_PIPE_SECURITY_ACCEPTANCE === '1';
const ADDON =
  process.env.CANOPY_PIPE_SECURITY_ADDON ??
  path.resolve(
    __dirname,
    '../../native/windows-pipe/build/Release/windows_pipe_security.node',
  );
const addonMissing = existsSync(ADDON)
  ? null
  : `the addon is not built at ${ADDON} (run pnpm run build:windows-pipe-security or set CANOPY_PIPE_SECURITY_ADDON)`;

const TITLE = 'Windows named-pipe accept-thread context';
const available = windows && addonMissing === null;
if (windows && addonMissing !== null && !acceptance)
  process.stdout.write(`${TITLE}: skipped because ${addonMissing}.\n`);

const uniqueAddress = (): PlatformNamedPipeAddress => ({
  kind: 'named-pipe',
  path: `\\\\.\\pipe\\canopy-pipe-test-${randomBytes(8).toString('hex')}`,
});

async function within<T>(
  work: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out after ${ms} ms: ${label}.`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let cleanups = new FixtureCleanup();
beforeEach(() => {
  cleanups = new FixtureCleanup();
});
afterEach(async () => {
  const failures = await cleanups.close();
  if (failures)
    throw new Error(`Native teardown incomplete (${failures} releases).`);
}, 20_000);

let native: WindowsPipeSecurity | undefined;
function addon(): WindowsPipeSecurity {
  native ??= loadWindowsPipeSecurity(ADDON);
  return native;
}

if (windows && addonMissing !== null && acceptance)
  describe(TITLE, () => {
    it('has its prerequisites under CANOPY_PIPE_SECURITY_ACCEPTANCE=1', () => {
      throw new Error(`Acceptance run, but ${addonMissing}.`);
    });
  });

(available ? describe : describe.skip)(TITLE, () => {
  // C1: openSecurePipe binds delivery to the async context that opened the
  // pipe, so a closure run owns what its connections start. The bare
  // threadsafe callback does not carry it (Node 24.15, Windows 11 x64).
  it('a connection from outside the run is admitted and read inside the run that listened', async () => {
    // `listener` names the context that called listen; undefined means the
    // callback ran somewhere else.
    type Seen = { readonly edge: boolean; readonly listener?: string };
    const marker = new AsyncLocalStorage<string>();
    const serve = (
      address: PlatformNamedPipeAddress,
    ): {
      admitted: Promise<Seen>;
      read: Promise<Seen>;
      close(): void;
    } => {
      // Production's runner/host guard: a mismatch marks both runs unsafe.
      const check = captureWindowsClosureContext();
      const observe = (): Seen => {
        const edge = observeWindowsClosure('git');
        edge?.close();
        check();
        return { edge: edge !== undefined, listener: marker.getStore() };
      };
      let admitted!: (seen: Seen) => void;
      let read!: (seen: Seen) => void;
      const server = openSecurePipe(addon(), address.path, (socket) => {
        admitted(observe());
        socket.once('data', () => {
          read(observe());
          socket.destroy();
        });
      });
      if (server === 'in-use') throw new Error('Pipe name in use.');
      cleanups.own(() => {
        server.close();
        return Promise.resolve();
      });
      return {
        admitted: new Promise((resolve) => (admitted = resolve)),
        read: new Promise((resolve) => (read = resolve)),
        close: () => server.close(),
      };
    };
    const connectFromOutside = async (pipePath: string): Promise<void> => {
      const socket = createConnection(pipePath);
      socket.on('error', () => undefined);
      const closed = new Promise<void>((resolve) =>
        socket.once('close', () => resolve()),
      );
      cleanups.own(() => {
        socket.destroy();
        return closed;
      });
      await within(
        Promise.race([
          once(socket, 'connect'),
          closed.then(() => {
            throw new Error('Client closed before connecting.');
          }),
        ]),
        10_000,
        'client connect',
      );
      socket.write('ping');
      await within(closed, 10_000, 'server close');
    };

    const witness = createWindowsClosureWitness();
    const address = uniqueAddress();
    let listening!: (served: ReturnType<typeof serve>) => void;
    const ready = new Promise<ReturnType<typeof serve>>(
      (resolve) => (listening = resolve),
    );
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const run = witness.run(async () => {
      const served = marker.run('run', () => serve(address));
      listening(served);
      await finished;
      served.close();
    });
    // This continuation, and the client, run outside the witness run.
    const served = await within(ready, 10_000, 'listen');
    expect(observeWindowsClosure('git')).toBeUndefined();
    expect(marker.getStore()).toBeUndefined();
    await within(connectFromOutside(address.path), 10_000, 'client');
    const seen = await within(
      Promise.all([served.admitted, served.read]),
      10_000,
      'admit and read',
    );
    finish();
    await within(run, 10_000, 'run');
    const report = witness.finalize();
    expect(seen).toEqual([
      { edge: true, listener: 'run' },
      { edge: true, listener: 'run' },
    ]);
    expect(report).toMatchObject({ started: 2, pending: 0, unsafe: false });
    expect(witness.accepts(report)).toBe(true);

    // Control: listened outside any run, the same callbacks observe no run but
    // still the listener's own context.
    const control = uniqueAddress();
    const outside = marker.run('control', () => serve(control));
    await within(connectFromOutside(control.path), 10_000, 'control client');
    expect(
      await within(
        Promise.all([outside.admitted, outside.read]),
        10_000,
        'control admit and read',
      ),
    ).toEqual([
      { edge: false, listener: 'control' },
      { edge: false, listener: 'control' },
    ]);
    outside.close();
  }, 60_000);
});

// CAN-6986: the client identity the addon records at accept. Same addon,
// helpers and skip rules as above; still outside the 28-case inventory.
const PEER_TITLE = 'Windows named-pipe peer identity after first input';
const IL_MEDIUM = 0x2000;
const IL_SYSTEM = 0x4000;

async function serve(): Promise<{
  readonly address: PlatformNamedPipeAddress;
  readonly next: () => Promise<PlatformByteStream>;
}> {
  const endpoints = createPlatformEndpointServices('win32', {
    namedPipeSecurity: addon(),
  }) as PlatformPipeEndpointServices;
  const address = uniqueAddress();
  const { value: listener } = await cleanups.acquire(
    async () => {
      const bound = await endpoints.bind(address);
      if (bound.kind !== 'bound') throw new Error('Pipe name in use.');
      return bound.listener;
    },
    (listener) => listener.close(),
  );
  const incoming = listener.connections()[Symbol.asyncIterator]();
  return {
    address,
    next: async () => {
      const result = await within(incoming.next(), 10_000, 'accept');
      if (result.done) throw new Error('No stream.');
      return result.value;
    },
  };
}

(available ? describe : describe.skip)(PEER_TITLE, () => {
  // Diagnostic first: the raw record says why no token was read (tokenError
  // is the Win32 code), which the classified stream peer does not carry.
  it('the raw record of a same-user client carries a token', async () => {
    const security = addon();
    const address = uniqueAddress();
    const server = security.createServer(address.path);
    if (server === null || typeof server !== 'object')
      throw new Error('createServer returned no server.');
    cleanups.own(() => {
      security.close(server);
      return Promise.resolve();
    });
    const record = new Promise<unknown>((resolve) => {
      security.listen(server, (_error, fd, raw) => {
        if (typeof fd !== 'number') throw new Error('No pipe descriptor.');
        const accepted = new Socket({ fd, readable: true, writable: true });
        accepted.on('error', () => accepted.destroy());
        accepted.once('readable', () => {
          const peer = security.readPeer?.(raw);
          expect(security.readPeer?.(raw)).toEqual(peer);
          security.closePeer?.(raw);
          accepted.destroy();
          resolve(peer);
        });
      });
    });
    const socket = createConnection(address.path);
    socket.once('connect', () => socket.write('handshake'));
    socket.on('error', () => undefined);
    const closed = once(socket, 'close');
    cleanups.own(async () => {
      socket.destroy();
      await closed;
    });
    expect(await within(record, 10_000, 'raw record')).toMatchObject({
      pid: process.pid,
      tokenError: null,
      token: { sameUser: true, sameSession: true, belowServer: false },
    });
  }, 30_000);

  it('the addon exports the peer capture version', () => {
    expect(windowsPipePeerCapture(addon())).toBe(true);
  });

  it('a same-user client in this process is same-user, at medium or above, with this pid', async () => {
    const served = await serve();
    const socket = createConnection(served.address.path);
    socket.once('connect', () => socket.write('handshake'));
    socket.on('error', () => undefined);
    const closed = once(socket, 'close');
    cleanups.own(async () => {
      socket.destroy();
      await closed;
    });
    const stream = await served.next();
    expect(Buffer.from((await stream.read()) ?? []).toString()).toBe(
      'handshake',
    );
    const peer = stream.pipePeer?.();
    expect(peer).toMatchObject({
      trust: 'same-user',
      pid: process.pid,
    });
    expect(typeof peer?.elevated).toBe('boolean');
    expect(peer?.integrity).toBeGreaterThanOrEqual(IL_MEDIUM);
    expect(peer?.integrity).toBeLessThanOrEqual(IL_SYSTEM);
    expect(typeof peer?.sessionId).toBe('number');
    // The same token as the server: same session, not below it.
    expect(peer).toMatchObject({ sameSession: true, belowServer: false });
    // The identity is read once, after input, and never carries the SID.
    expect(JSON.stringify(peer)).not.toContain('S-1-');
  }, 30_000);

  it('a medium-integrity same-user child reports its own pid (a hint, not authority)', async () => {
    const served = await serve();
    const { value: directory, release: files } = await cleanups.acquire(
      () => mkdtemp(path.join(tmpdir(), 'canopy-medium-il-')),
      (directory) => rm(directory, { recursive: true, force: true }),
    );
    const mediumNode = path.join(directory, 'node-medium.exe');
    await copyFile(process.execPath, mediumNode);
    execFileSync('icacls', [mediumNode, '/setintegritylevel', 'medium'], {
      stdio: 'ignore',
    });
    const child = spawn(
      mediumNode,
      [
        '-e',
        `const s = require('node:net').createConnection(process.argv[1]);
         s.on('connect', () => { s.write('handshake'); process.stdin.once('data', () => s.destroy()); });
         s.on('close', () => process.exit(0));`,
        served.address.path,
      ],
      { stdio: ['pipe', 'ignore', 'inherit'] },
    );
    const exited = once(child, 'exit');
    const childRelease = cleanups.own(async () => {
      child.stdin?.end('x');
      await within(exited, 10_000, 'child exit');
    });
    files.dependsOn(childRelease);
    const stream = await served.next();
    await stream.read();
    expect(stream.pipePeer?.()).toMatchObject({
      trust: 'same-user',
      pid: child.pid,
      integrity: IL_MEDIUM,
    });
  }, 30_000);

  // Plan row 4's negative case. A copy of node.exe labelled low starts at low
  // integrity (a new process gets min(parent, image label)). Either wall may
  // stop it: the kernel denies CreateFile (the pipe's medium no-write-up
  // label), or the first read refuses its bytes. The next normal client must
  // still be same-user, so no low-client bytes were processed and no client
  // left the JavaScript thread impersonating.
  it('a low-integrity same-user client is denied or refused, and the next client is same-user', async () => {
    const served = await serve();
    const first = (async (): Promise<PlatformPipePeer | undefined> => {
      const stream = await served.next();
      await stream.read();
      return stream.pipePeer?.();
    })();
    const { value: directory, release: files } = await cleanups.acquire(
      () => mkdtemp(path.join(tmpdir(), 'canopy-low-il-')),
      (directory) => rm(directory, { recursive: true, force: true }),
    );
    const lowNode = path.join(directory, 'node-low.exe');
    await copyFile(process.execPath, lowNode);
    execFileSync('icacls', [lowNode, '/setintegritylevel', 'low'], {
      stdio: 'ignore',
    });
    const child = spawn(
      lowNode,
      [
        '-e',
        `const say = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
         let groups = '';
         try { groups = require('node:child_process').execFileSync(require('node:path').join(process.env.SystemRoot || 'C:/Windows', 'System32', 'whoami.exe'), ['/groups'], { encoding: 'utf8' }); } catch {}
         say({ low: groups.includes('S-1-16-4096') });
         const s = require('node:net').createConnection(process.argv[1]);
         s.on('error', (e) => { say({ connect: 'denied', code: e.code }); process.exit(0); });
         s.on('connect', () => { s.write('handshake'); say({ connect: 'ok' }); });
         s.on('close', () => { say({ closed: true }); process.exit(0); });
         setTimeout(() => { say({ timeout: true }); process.exit(0); }, 8000);`,
        served.address.path,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => (output += chunk));
    const exited = once(child, 'exit');
    const childRelease = cleanups.own(async () => {
      child.kill();
      await within(exited, 10_000, 'low child exit');
    });
    files.dependsOn(childRelease);
    await within(exited, 20_000, 'low child');
    const events = output
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line): unknown => JSON.parse(line));
    const denied = events.some(
      (event) =>
        typeof event === 'object' &&
        event !== null &&
        Reflect.get(event, 'connect') === 'denied',
    );
    if (!denied) {
      // Never vacuous: a same-user client at medium or above always opens
      // the pipe (the cases above), so a denial alone proves the child was
      // restricted. Without one, the child must have reported low integrity
      // and the first read must have refused its bytes and closed it.
      expect(events).toContainEqual({ low: true });
      expect(events).toContainEqual({ connect: 'ok' });
      expect(events).toContainEqual({ closed: true });
    }
    expect(events).not.toContainEqual({ timeout: true });

    const socket = createConnection(served.address.path);
    socket.once('connect', () => socket.write('handshake'));
    socket.on('error', () => undefined);
    const closed = once(socket, 'close');
    cleanups.own(async () => {
      socket.destroy();
      await closed;
    });
    let peer = await first;
    if (!denied) {
      expect(peer?.trust).toBe('low-integrity');
      const stream = await served.next();
      await stream.read();
      peer = stream.pipePeer?.();
    }
    expect(peer).toMatchObject({
      trust: 'same-user',
      pid: process.pid,
      belowServer: false,
    });
  }, 60_000);

  it('accepts many clients in a row: impersonation is reverted after each read', async () => {
    // The native capture also requires ERROR_NO_TOKEN after every revert.
    const served = await serve();
    for (let i = 0; i < 8; i += 1) {
      const socket = createConnection(served.address.path);
      socket.once('connect', () => socket.write('handshake'));
      socket.on('error', () => undefined);
      const closed = once(socket, 'close');
      cleanups.own(async () => {
        socket.destroy();
        await closed;
      });
      const stream = await served.next();
      await stream.read();
      expect(stream.pipePeer?.()).toMatchObject({
        trust: 'same-user',
        pid: process.pid,
      });
    }
  }, 60_000);
});

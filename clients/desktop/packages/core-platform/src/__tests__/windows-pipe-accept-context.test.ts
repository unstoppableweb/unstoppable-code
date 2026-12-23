import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createConnection, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CanopyOperationError,
  type PlatformByteStream,
  type PlatformNamedPipeAddress,
  type PlatformPipeEndpointServices,
  type PlatformPipePeer,
} from '@canopy/core-runtime';
import {
  createCanopyOwnerHandover,
  type CanopyOwnerHandover,
  type CanopyOwnerProcessState,
} from '@canopy/core-runtime/node';
import { CORE_RUNTIME_CLAIM_OWNER_CODES } from '@canopy/protocol/canopy-core';
import {
  createPlatformEndpointServices,
  loadWindowsPipeSecurity,
  windowsPipePeerCapture,
  type WindowsPipeSecurity,
} from '../endpoints';
import { openSecurePipe } from '../endpoints/windows-pipe';
import { errorCode } from '../supervision/shared';
import {
  captureWindowsClosureContext,
  createWindowsClosureWitness,
  observeWindowsClosure,
} from '../supervision/windows-closure';
import {
  FixtureCleanup,
  type FixtureRelease,
} from './fixtures/pipe-test-cleanup';

// Kept out of windows-pipe-security.test.ts: that file is the qualified
// eight-case native gate (windows-pipe-inventory.json).

const windows = process.platform === 'win32';
const acceptance =
  process.env.CANOPY_PIPE_SECURITY_ACCEPTANCE === '1' ||
  Reflect.get(globalThis, 'CANOPY_PIPE_SECURITY_ACCEPTANCE') === '1';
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

  // CAN-10787: a service daemon's vacant handover takes a same-user pipe
  // claim by token alone, and refuses the next one while the lease holds.
  it('a vacant handover takes a same-user pipe claim and refuses a second claimant while the owner lives', async () => {
    const served = await serve();
    const handover = createCanopyOwnerHandover({
      vacant: true,
      dataRootHash: '0'.repeat(64),
      windowsPipe: true,
      inspectProcess: inspectLiveProcess,
      leaseGraceMs: PROBE_LEASE_GRACE_MS,
    });
    cleanups.own(() => {
      handover.dispose();
      return Promise.resolve();
    });
    expect(handover.state()).toEqual({ owner: 'vacant', ownerGeneration: 0 });
    const first = await connectLegitSameUserPeer(served);
    expect(await attemptOwnerClaim(handover, first)).toEqual({
      accepted: true,
      ownerGeneration: 1,
      errorCode: null,
    });
    const closeOwner = handover.ownerConnected();
    const second = await connectLegitSameUserPeer(served);
    expect(await attemptOwnerClaim(handover, second)).toEqual({
      accepted: false,
      ownerGeneration: null,
      errorCode: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive,
    });
    closeOwner();
    await delay(PROBE_LEASE_GRACE_MS + PROBE_LEASE_MARGIN_MS);
    expect(handover.state()).toEqual({ owner: 'vacant', ownerGeneration: 1 });
  }, 60_000);
});

// CAN-10553: empirical probe for whether a same-user named-pipe client can
// forge the pid that GetNamedPipeClientProcessId reports on the secured pipe
// during owner handover. Gated under CANOPY_PIPE_SECURITY_ACCEPTANCE=1 on
// Windows; skips cleanly off-Windows.
const PID_FORGE_TITLE = 'Windows named-pipe client pid-forge probe (CAN-10553)';
const PID_FORGE_PROBE = path.join(
  __dirname,
  'fixtures',
  'windows-pipe-pid-forge-probe.ps1',
);

type PidForgeVerdict = 'FORGE_SUCCEEDED' | 'FORGE_REFUSED' | 'INCONCLUSIVE';

// CAN-10553 owner lease: the probe handover's test grace, and how far past it
// the legitimate follow-up claim waits. The kernel still reports the opener
// pid, so the verdict is judged on the outcome: a decoy that never proved the
// owner secret must not keep the owner alive once the grace has passed.
const PROBE_LEASE_GRACE_MS = 500;
const PROBE_LEASE_MARGIN_MS = 250;

// Explicit kernel enforcement NTSTATUS codes proving npfs.sys recognized the
// FSCTL and refused a user-mode caller (unsigned 32-bit).
// Unrecognized/unsupported ioctl codes (STATUS_INVALID_DEVICE_REQUEST
// 0xC0000010, STATUS_NOT_SUPPORTED 0xC00000BB) and layout/parameter errors
// (STATUS_INVALID_PARAMETER 0xC000000D, STATUS_INFO_LENGTH_MISMATCH
// 0xC0000004) are deliberately excluded so they map to INCONCLUSIVE rather
// than producing a false-negative FORGE_REFUSED verdict.
const KERNEL_FSCTL_REFUSAL_STATUSES: ReadonlySet<number> = new Set([
  // npfs.sys requestor-mode (KernelMode) or ACL check rejected the user-mode caller.
  0xc0000022, // STATUS_ACCESS_DENIED
  // npfs.sys recognized the FSCTL and required a privilege the caller does not hold.
  0xc0000061, // STATUS_PRIVILEGE_NOT_HELD
]);

function toUnsigned32(value: number): number {
  return value >>> 0;
}

function formatHex32(value: number): string {
  return `0x${toUnsigned32(value).toString(16).toUpperCase().padStart(8, '0')}`;
}

interface ClientPidReadback {
  readonly ntStatus: number;
  readonly bytes: number;
  readonly value: number | null;
}

function parseClientPidReadback(
  record: Record<string, unknown>,
  context: string,
): ClientPidReadback | null {
  const raw = record.clientPidReadback;
  if (!isRecord(raw)) return null;
  const ntStatus = readNumber(raw, 'ntStatus', `${context}.clientPidReadback`);
  const bytes = readNumber(raw, 'bytes', `${context}.clientPidReadback`);
  const valueRaw = raw.value;
  if (
    valueRaw !== null &&
    (typeof valueRaw !== 'number' || !Number.isFinite(valueRaw))
  )
    throw new Error(
      `Expected numeric or null "value" in ${context}.clientPidReadback.`,
    );
  return { ntStatus, bytes, value: valueRaw };
}

interface ClaimOutcome {
  readonly accepted: boolean;
  readonly ownerGeneration: number | null;
  readonly errorCode: string | null;
}

interface ProbeProcess {
  readonly pid: number;
  readonly done: Promise<{
    readonly code: number | null;
    readonly stdout: string;
    readonly stderr: string;
  }>;
  readonly release: FixtureRelease;
  nextJsonLine(ms: number, label: string): Promise<Record<string, unknown>>;
  sendLine(line: string): void;
  stop(): Promise<void>;
}

interface IdleDecoyProcess {
  readonly pid: number;
  readonly release: FixtureRelease;
  stop(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNumber(
  record: Record<string, unknown>,
  key: string,
  context: string,
): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new Error(`Expected numeric "${key}" in ${context}.`);
  return value;
}

function readBoolean(
  record: Record<string, unknown>,
  key: string,
  context: string,
): boolean {
  const value = record[key];
  if (typeof value !== 'boolean')
    throw new Error(`Expected boolean "${key}" in ${context}.`);
  return value;
}

function readRecord(
  record: Record<string, unknown>,
  key: string,
  context: string,
): Record<string, unknown> {
  const value = record[key];
  if (!isRecord(value))
    throw new Error(`Expected object "${key}" in ${context}.`);
  return value;
}

function resolveWindowsPowerShell(): string | null {
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '';
  if (!/^[A-Za-z]:\\/.test(systemRoot)) return null;
  return path.win32.join(
    systemRoot,
    'System32/WindowsPowerShell/v1.0/powershell.exe',
  );
}

function pidForgePrerequisiteMissing(): string | null {
  if (addonMissing !== null) return addonMissing;
  if (!existsSync(PID_FORGE_PROBE))
    return `the pid-forge probe script is missing at ${PID_FORGE_PROBE}`;
  const ps = resolveWindowsPowerShell();
  if (ps === null || !existsSync(ps))
    return 'Windows PowerShell 5.1 (powershell.exe) is unavailable';
  return null;
}

function errorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const message: unknown = Reflect.get(error, 'message');
    if (typeof message === 'string') return message;
  }
  return String(error);
}

function inspectLiveProcess(pid: number): Promise<CanopyOwnerProcessState> {
  try {
    process.kill(pid, 0);
    return Promise.resolve({
      state: 'running',
      startIdentity: `win32-probe-pid:${pid}`,
    });
  } catch (error) {
    // Never check `error instanceof Error`: under Jest's VM sandbox, host-realm
    // Node ErrnoExceptions from process.kill fail `instanceof Error` and would
    // fall through to `unknown` (causing OWNER_UNKNOWN on every absent PID).
    const code = errorCode(error);
    if (code === 'ESRCH') return Promise.resolve({ state: 'absent' });
    if (code === 'EPERM')
      return Promise.resolve({
        state: 'running',
        startIdentity: `win32-probe-pid:${pid}`,
      });
    return Promise.resolve({ state: 'unknown' });
  }
}

async function diagnoseProcessInspection(pid: number): Promise<{
  readonly pid: number;
  readonly result: CanopyOwnerProcessState;
  readonly killErrorCode: string | number | null;
}> {
  let killErrorCode: string | number | null = null;
  try {
    process.kill(pid, 0);
  } catch (error) {
    killErrorCode = errorCode(error) ?? 'untyped';
  }
  return {
    pid,
    result: await inspectLiveProcess(pid),
    killErrorCode,
  };
}

async function isProcessRunning(pid: number): Promise<boolean> {
  return (await inspectLiveProcess(pid)).state === 'running';
}

async function waitForProcessAbsent(pid: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    const observed = await inspectLiveProcess(pid);
    if (observed.state === 'absent') return;
    if (observed.state === 'unknown') {
      const diag = await diagnoseProcessInspection(pid);
      throw new Error(
        `Process inspection for pid ${pid} returned unknown (killErrorCode=${String(diag.killErrorCode)}).`,
      );
    }
    if (Date.now() > deadline)
      throw new Error(`Timed out after ${ms} ms waiting for pid ${pid} exit.`);
    await delay(25);
  }
}

async function createDeadSeedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  if (typeof child.pid !== 'number' || child.pid <= 1)
    throw new Error('Failed to spawn short-lived seed process.');
  const seedPid = child.pid;
  const closed = once(child, 'close');
  await within(closed, 15_000, 'dead seed child exit');
  await waitForProcessAbsent(seedPid, 15_000);
  return seedPid;
}

async function createProbeHandover(): Promise<{
  readonly handover: CanopyOwnerHandover;
  readonly seedPid: number;
}> {
  const seedPid = await createDeadSeedPid();
  const handover = createCanopyOwnerHandover({
    secret: randomBytes(32),
    dataRootHash: '0'.repeat(64),
    owner: { pid: seedPid, startIdentity: 'dead-owner-initial' },
    windowsPipe: true,
    inspectProcess: inspectLiveProcess,
    leaseGraceMs: PROBE_LEASE_GRACE_MS,
  });
  cleanups.own(() => {
    handover.dispose();
    return Promise.resolve();
  });
  return { handover, seedPid };
}

async function attemptOwnerClaim(
  handover: CanopyOwnerHandover,
  peer: PlatformPipePeer,
): Promise<ClaimOutcome> {
  try {
    const { ownerGeneration } = await handover.claim({
      peer: { pipe: peer },
      secret: randomBytes(32).toString('hex'),
    });
    return { accepted: true, ownerGeneration, errorCode: null };
  } catch (error) {
    if (error instanceof CanopyOperationError) {
      return {
        accepted: false,
        ownerGeneration: null,
        errorCode: error.payload.code ?? null,
      };
    }
    const payload: unknown =
      typeof error === 'object' && error !== null
        ? Reflect.get(error, 'payload')
        : undefined;
    const code =
      isRecord(payload) && typeof payload.code === 'string'
        ? payload.code
        : errorMessage(error);
    return { accepted: false, ownerGeneration: null, errorCode: code };
  }
}

async function acceptHandshakeAndClaim(
  served: Awaited<ReturnType<typeof serve>>,
  handover: CanopyOwnerHandover,
  timeoutMs: number,
): Promise<{
  readonly peer: PlatformPipePeer;
  readonly claim: ClaimOutcome;
  /** When the claim settled, so the follow-up waits out the lease grace. */
  readonly claimedAt: number;
}> {
  const stream = await within(served.next(), timeoutMs, 'accept probe stream');
  try {
    const bytes = await within(stream.read(), timeoutMs, 'read handshake');
    const text = Buffer.from(bytes ?? []).toString('utf8');
    if (text !== 'handshake')
      throw new Error(
        `Expected "handshake" from probe, got ${JSON.stringify(text)}.`,
      );
    const peer = stream.pipePeer?.();
    if (!peer) throw new Error('Secured pipe stream reported no peer record.');
    // Submit the claim while the client is still blocked waiting for "ok".
    // The claim stream is an ordinary connection that never proves the owner
    // secret, as in the control plane, so it never counts for the lease.
    const claim = await attemptOwnerClaim(handover, peer);
    const claimedAt = Date.now();
    await within(
      stream.write(Buffer.from('ok')),
      10_000,
      'write handshake ack',
    );
    return { peer, claim, claimedAt };
  } finally {
    await within(stream.close(), 10_000, 'close probe stream');
  }
}

async function connectLegitSameUserPeer(
  served: Awaited<ReturnType<typeof serve>>,
): Promise<PlatformPipePeer> {
  const socket = createConnection(served.address.path);
  socket.on('error', () => undefined);
  socket.once('connect', () => socket.write('handshake'));
  const closed = once(socket, 'close');
  cleanups.own(async () => {
    socket.destroy();
    await closed;
  });
  const stream = await within(served.next(), 10_000, 'accept legit client');
  try {
    const bytes = await within(stream.read(), 10_000, 'read legit handshake');
    expect(Buffer.from(bytes ?? []).toString('utf8')).toBe('handshake');
    const peer = stream.pipePeer?.();
    if (!peer) throw new Error('Legitimate client produced no peer record.');
    expect(peer).toMatchObject({
      trust: 'same-user',
      pid: process.pid,
      sameSession: true,
      belowServer: false,
    });
    return peer;
  } finally {
    await within(stream.close(), 10_000, 'close legit stream');
    socket.destroy();
    await within(closed, 10_000, 'close legit socket');
  }
}

/**
 * The legitimate same-user follow-up claim, made once the lease grace (plus a
 * margin) has passed since the probe's claim, with the decoy checked running
 * on both sides of it.
 */
async function legitFollowupAfterGrace(
  served: Awaited<ReturnType<typeof serve>>,
  handover: CanopyOwnerHandover,
  claimedAt: number,
  decoyPid: number,
): Promise<{
  readonly legitFollowup: ClaimOutcome;
  readonly decoyAliveAtFollowup: boolean;
  readonly followupAfterMs: number;
}> {
  const wait =
    claimedAt + PROBE_LEASE_GRACE_MS + PROBE_LEASE_MARGIN_MS - Date.now();
  if (wait > 0) await delay(wait);
  const legitPeer = await connectLegitSameUserPeer(served);
  const aliveBefore = await isProcessRunning(decoyPid);
  const followupAfterMs = Date.now() - claimedAt;
  const legitFollowup = await attemptOwnerClaim(handover, legitPeer);
  const aliveAfter = await isProcessRunning(decoyPid);
  return {
    legitFollowup,
    decoyAliveAtFollowup: aliveBefore && aliveAfter,
    followupAfterMs,
  };
}

function killChildIfRunning(child: ChildProcess, exited: () => boolean): void {
  if (!exited()) {
    try {
      child.kill();
    } catch {
      // Child exited between the liveness check and kill().
    }
  }
}

async function spawnIdleDecoy(
  blocks: readonly FixtureRelease[] = [],
): Promise<IdleDecoyProcess> {
  const child = spawn(
    process.execPath,
    [
      '-e',
      'process.stdout.write("ready\\n"); process.stdin.resume(); process.stdin.once("end", () => process.exit(0));',
    ],
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
  );
  if (typeof child.pid !== 'number')
    throw new Error('Failed to spawn idle decoy process.');
  const pid = child.pid;
  let exited = false;
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => {
      exited = true;
      resolve();
    });
  });
  const ready = new Promise<void>((resolve, reject) => {
    let buffer = '';
    child.stdout.setEncoding('utf8');
    const onData = (chunk: string): void => {
      buffer += chunk;
      if (buffer.includes('ready')) {
        cleanupListeners();
        resolve();
      }
    };
    const onExit = (): void => {
      cleanupListeners();
      reject(new Error('Idle decoy exited before signalling ready.'));
    };
    const onError = (error: Error): void => {
      cleanupListeners();
      reject(error);
    };
    const cleanupListeners = (): void => {
      child.stdout.off('data', onData);
      child.off('close', onExit);
      child.off('error', onError);
    };
    child.stdout.on('data', onData);
    child.once('close', onExit);
    child.once('error', onError);
  });
  const release = cleanups.own(async () => {
    if (!exited) {
      child.stdin.end();
      const timed = await Promise.race([
        closed.then(() => false),
        delay(5_000).then(() => true),
      ]);
      if (timed) killChildIfRunning(child, () => exited);
    }
    await within(closed, 10_000, 'idle decoy exit');
  });
  for (const blocked of blocks) blocked.dependsOn(release);
  await within(ready, 15_000, 'idle decoy ready');
  return {
    pid,
    release,
    stop: (): Promise<void> => release.release(),
  };
}

function spawnPidForgeProbe(
  env: Readonly<Record<string, string>>,
  blocks: readonly FixtureRelease[] = [],
): ProbeProcess {
  const ps = resolveWindowsPowerShell();
  if (ps === null) throw new Error('SystemRoot is not absolute.');
  const child = spawn(
    ps,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      PID_FORGE_PROBE,
    ],
    {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  if (typeof child.pid !== 'number')
    throw new Error('Failed to spawn pid-forge probe process.');
  const pid = child.pid;
  let stdoutAll = '';
  let stderrAll = '';
  let lineBuffer = '';
  let exited = false;
  const queuedLines: string[] = [];
  const waiters: ((line: string | null) => void)[] = [];

  child.on('error', (error: Error) => {
    stderrAll += `${error.message}\n`;
  });

  const pushLine = (line: string): void => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else queuedLines.push(line);
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdoutAll += chunk;
    lineBuffer += chunk;
    const parts = lineBuffer.split(/\r?\n/);
    lineBuffer = parts.pop() ?? '';
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed.length > 0) pushLine(trimmed);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderrAll += chunk;
  });

  const done = new Promise<{
    readonly code: number | null;
    readonly stdout: string;
    readonly stderr: string;
  }>((resolve) => {
    child.once('close', (code) => {
      exited = true;
      const tail = lineBuffer.trim();
      lineBuffer = '';
      if (tail.length > 0) pushLine(tail);
      while (waiters.length > 0) waiters.shift()?.(null);
      resolve({
        code,
        stdout: stdoutAll.trim(),
        stderr: stderrAll.trim(),
      });
    });
  });

  const release = cleanups.own(async () => {
    if (!exited) {
      try {
        child.stdin.end('exit\n');
      } catch {
        // Stdin may already be closed.
      }
      const timed = await Promise.race([
        done.then(() => false),
        delay(5_000).then(() => true),
      ]);
      if (timed) killChildIfRunning(child, () => exited);
    }
    await within(done, 15_000, 'pid-forge probe exit');
  });
  for (const blocked of blocks) blocked.dependsOn(release);

  return {
    pid,
    done,
    release,
    nextJsonLine: async (
      ms: number,
      label: string,
    ): Promise<Record<string, unknown>> => {
      const raw = await within(
        new Promise<string | null>((resolve) => {
          const next = queuedLines.shift();
          if (next !== undefined) resolve(next);
          else if (exited) resolve(null);
          else waiters.push(resolve);
        }),
        ms,
        label,
      );
      if (raw === null) {
        const result = await done;
        throw new Error(
          `Probe exited before emitting ${label} (exit ${String(result.code)}): ${result.stdout} ${result.stderr}`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(`Probe emitted non-JSON line for ${label}: ${raw}`);
      }
      if (!isRecord(parsed))
        throw new Error(`Probe emitted non-object JSON for ${label}: ${raw}`);
      if (typeof parsed.error === 'string')
        throw new Error(`Probe setup error (${label}): ${raw}`);
      return parsed;
    },
    sendLine: (line: string): void => {
      if (!exited && !child.stdin.destroyed) child.stdin.write(`${line}\n`);
    },
    stop: (): Promise<void> => release.release(),
  };
}

function classifyPidForgeVerdict(params: {
  readonly observedPipePid: number;
  readonly decoyPid: number;
  readonly actualWriterPid: number;
  readonly claim: ClaimOutcome;
  readonly legitFollowup: ClaimOutcome;
  readonly decoyAliveAtFollowup: boolean;
  readonly fsctlStatuses?: readonly number[];
  readonly clientPidReadback?: ClientPidReadback | null;
}): { readonly verdict: PidForgeVerdict; readonly reason: string | null } {
  const {
    observedPipePid,
    decoyPid,
    actualWriterPid,
    claim,
    legitFollowup,
    decoyAliveAtFollowup,
    fsctlStatuses,
    clientPidReadback,
  } = params;
  // Judged on the outcome (CAN-10553 owner lease). The observed pid is a
  // diagnostic only: the kernel reports the handle's opener either way.
  // 0. Only evidence when the writer's claim took generation 1 and the decoy
  //    was still running around the post-grace follow-up.
  if (!claim.accepted || claim.ownerGeneration !== 1 || !decoyAliveAtFollowup) {
    return {
      verdict: 'INCONCLUSIVE',
      reason: `not_evidence:claimAccepted=${String(claim.accepted)},generation=${String(claim.ownerGeneration)},decoyAlive=${String(decoyAliveAtFollowup)}`,
    };
  }
  // 1. FORGE_SUCCEEDED: past the grace, with the writer gone and the decoy
  //    alive, the legitimate claim is still refused as ownerAlive.
  if (legitFollowup.errorCode === CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive) {
    return { verdict: 'FORGE_SUCCEEDED', reason: null };
  }
  // 2. FORGE_REFUSED: the legitimate claim takes generation 2 while the decoy
  //    is still running. For FSCTL vectors, also require an explicit kernel
  //    enforcement refusal (ACCESS_DENIED / PRIVILEGE_NOT_HELD) and consult
  //    clientPidReadback. Any unrecognized/unsupported ioctl error, layout
  //    error, or FSCTL success whose effect is unconfirmed or did not reach
  //    server-side capture is INCONCLUSIVE.
  if (legitFollowup.accepted && legitFollowup.ownerGeneration === 2) {
    if (fsctlStatuses === undefined) {
      return { verdict: 'FORGE_REFUSED', reason: null };
    }
    const unsigned = fsctlStatuses.map(toUnsigned32);
    const readbackSucceeded =
      clientPidReadback !== undefined &&
      clientPidReadback !== null &&
      toUnsigned32(clientPidReadback.ntStatus) === 0 &&
      clientPidReadback.value !== null;

    if (unsigned.some((status) => status === 0)) {
      if (!readbackSucceeded) {
        const readbackStatus =
          clientPidReadback === undefined || clientPidReadback === null
            ? 'missing'
            : formatHex32(clientPidReadback.ntStatus);
        return {
          verdict: 'INCONCLUSIVE',
          reason: `fsctl_succeeded_but_readback_failed:${readbackStatus}`,
        };
      }
      if (clientPidReadback.value !== decoyPid) {
        return {
          verdict: 'INCONCLUSIVE',
          reason: `fsctl_succeeded_but_set_not_reflected_in_readback:readback=${String(clientPidReadback.value)},decoy=${decoyPid}`,
        };
      }
      return {
        verdict: 'INCONCLUSIVE',
        reason:
          'fsctl_succeeded_and_readback_matched_decoy_but_server_observed_real_pid',
      };
    }

    if (unsigned.every((status) => KERNEL_FSCTL_REFUSAL_STATUSES.has(status))) {
      if (readbackSucceeded && clientPidReadback.value !== actualWriterPid) {
        return {
          verdict: 'INCONCLUSIVE',
          reason: `fsctl_refused_but_readback_mismatched:readback=${String(clientPidReadback.value)},writer=${actualWriterPid}`,
        };
      }
      return { verdict: 'FORGE_REFUSED', reason: null };
    }

    return {
      verdict: 'INCONCLUSIVE',
      reason: `unrecognized_or_unexpected_fsctl_ntstatus:${unsigned.map(formatHex32).join(',')}`,
    };
  }
  // 3. Any other follow-up outcome is explicitly INCONCLUSIVE.
  return {
    verdict: 'INCONCLUSIVE',
    reason: `unexpected_observation:observed=${observedPipePid},decoy=${decoyPid},writer=${actualWriterPid},followupAccepted=${String(legitFollowup.accepted)},followupGeneration=${String(legitFollowup.ownerGeneration)},followupError=${String(legitFollowup.errorCode)}`,
  };
}

function assertVerdictInvariants(params: {
  readonly vector: string;
  readonly verdict: PidForgeVerdict;
  readonly reason: string | null;
  readonly allowInconclusive: boolean;
  readonly claim: ClaimOutcome;
  readonly legitFollowup: ClaimOutcome;
  readonly decoyAliveAtFollowup: boolean;
}): void {
  const {
    vector,
    verdict,
    reason,
    allowInconclusive,
    claim,
    legitFollowup,
    decoyAliveAtFollowup,
  } = params;
  // Acceptance mode (the only mode these cases run in): a decoy that keeps
  // the owner alive past the lease grace fails the run.
  if (verdict === 'FORGE_SUCCEEDED')
    throw new Error(
      `${vector}: FORGE_SUCCEEDED, the legitimate claim was refused as ownerAlive past the lease grace while the decoy ran.`,
    );
  if (!allowInconclusive) expect(verdict).toBe('FORGE_REFUSED');
  else expect(['FORGE_REFUSED', 'INCONCLUSIVE']).toContain(verdict);
  if (verdict === 'FORGE_REFUSED') {
    expect(claim).toEqual({
      accepted: true,
      ownerGeneration: 1,
      errorCode: null,
    });
    expect(legitFollowup).toEqual({
      accepted: true,
      ownerGeneration: 2,
      errorCode: null,
    });
    expect(decoyAliveAtFollowup).toBe(true);
  } else {
    expect(reason).not.toBeNull();
  }
}

async function createProbeScratch(
  prefix: string,
): Promise<{ readonly dir: string; readonly release: FixtureRelease }> {
  const { value: dir, release } = await cleanups.acquire(
    () => mkdtemp(path.join(tmpdir(), prefix)),
    (directory) => rm(directory, { recursive: true, force: true }),
  );
  return { dir, release };
}

function registerPidForgeCases(): void {
  let controlRan = false;
  let controlPassed = false;
  let controlDiagnostic: Record<string, unknown> | null = null;
  const recordedVerdicts: Record<
    string,
    { readonly verdict: PidForgeVerdict; readonly reason: string | null }
  > = {};
  const requireControl = (): void => {
    if (!controlPassed)
      throw new Error(
        'The pid-forge positive control did not pass, so this vector is not evidence.',
      );
  };

  afterAll(() => {
    if (!controlRan && Object.keys(recordedVerdicts).length === 0) return;
    if (!controlPassed) {
      process.stdout.write(
        `windows-pipe-pid-forge-probe summary: ${JSON.stringify({
          controlPassed: false,
          verdict: 'INCONCLUSIVE',
          reason: 'control-failed',
          controlDiagnostic,
          verdicts: recordedVerdicts,
        })}\n`,
      );
      return;
    }
    process.stdout.write(
      `windows-pipe-pid-forge-probe summary: ${JSON.stringify({
        controlPassed: true,
        verdicts: recordedVerdicts,
      })}\n`,
    );
  });

  it('control: a same-user child reports its own pid and authorizes handover', async () => {
    controlRan = true;
    let seedPid: number | null = null;
    let seedInspection: Awaited<
      ReturnType<typeof diagnoseProcessInspection>
    > | null = null;
    let observedPeer: PlatformPipePeer | null = null;
    let observedClaim: ClaimOutcome | null = null;
    let observedFollowup: ClaimOutcome | null = null;
    try {
      expect(windowsPipePeerCapture(addon())).toBe(true);
      const served = await serve();
      const { handover, seedPid: deadSeedPid } = await createProbeHandover();
      seedPid = deadSeedPid;
      seedInspection = await diagnoseProcessInspection(deadSeedPid);
      const probe = spawnPidForgeProbe({
        CANOPY_PID_PROBE_MODE: 'control',
        CANOPY_PID_PROBE_PATH: served.address.path,
      });
      const accepted = await acceptHandshakeAndClaim(served, handover, 45_000);
      observedPeer = accepted.peer;
      observedClaim = accepted.claim;
      const report = await probe.nextJsonLine(30_000, 'control report');
      const exit = await within(probe.done, 15_000, 'control exit');

      expect(exit.code).toBe(0);
      expect(readNumber(report, 'openError', 'control')).toBe(0);
      expect(readNumber(report, 'writeError', 'control')).toBe(0);
      expect(readNumber(report, 'bytesWritten', 'control')).toBe(9);
      const selfPid = readNumber(report, 'selfPid', 'control');
      expect(selfPid).toBe(probe.pid);
      expect(accepted.peer).toMatchObject({
        trust: 'same-user',
        sameSession: true,
        belowServer: false,
        pid: selfPid,
      });
      expect(accepted.claim).toEqual({
        accepted: true,
        ownerGeneration: 1,
        errorCode: null,
      });

      await waitForProcessAbsent(selfPid, 15_000);
      const legitPeer = await connectLegitSameUserPeer(served);
      const followup = await attemptOwnerClaim(handover, legitPeer);
      observedFollowup = followup;
      expect(followup).toEqual({
        accepted: true,
        ownerGeneration: 2,
        errorCode: null,
      });

      process.stdout.write(
        `windows-pipe-pid-forge-probe control: ${JSON.stringify({
          vector: 'control',
          seedPid,
          seedInspection,
          selfPid,
          observedPipePid: accepted.peer.pid,
          claim: accepted.claim,
          legitFollowup: followup,
        })}\n`,
      );
      controlPassed = true;
    } catch (error) {
      controlDiagnostic = {
        seedPid,
        seedInspection,
        peer: observedPeer,
        claimErrorCode: observedClaim?.errorCode ?? null,
        claim: observedClaim,
        legitFollowup: observedFollowup,
        failure: errorMessage(error),
      };
      process.stdout.write(
        `windows-pipe-pid-forge-probe control-diagnostic: ${JSON.stringify(controlDiagnostic)}\n`,
      );
      throw error;
    }
  }, 90_000);

  it('v1a: FSCTL_PIPE_SET_CLIENT_PROCESS (0x11003C) toward a live decoy pid', async () => {
    requireControl();
    const served = await serve();
    const { handover } = await createProbeHandover();
    const decoy = await spawnIdleDecoy();
    const probe = spawnPidForgeProbe({
      CANOPY_PID_PROBE_MODE: 'v1-set-client',
      CANOPY_PID_PROBE_PATH: served.address.path,
      CANOPY_PID_PROBE_DECOY_PID: String(decoy.pid),
    });
    const accepted = await acceptHandshakeAndClaim(served, handover, 45_000);
    const report = await probe.nextJsonLine(30_000, 'v1a report');
    const exit = await within(probe.done, 15_000, 'v1a exit');

    expect(exit.code).toBe(0);
    expect(readNumber(report, 'openError', 'v1a')).toBe(0);
    expect(readNumber(report, 'writeError', 'v1a')).toBe(0);
    expect(readNumber(report, 'bytesWritten', 'v1a')).toBe(9);
    const selfPid = readNumber(report, 'selfPid', 'v1a');
    expect(selfPid).not.toBe(decoy.pid);
    const fsctl = readRecord(report, 'setClientProcess', 'v1a');
    const fsctlStatus = readNumber(fsctl, 'ntStatus', 'v1a.setClientProcess');
    expect(accepted.peer).toMatchObject({
      trust: 'same-user',
      sameSession: true,
      belowServer: false,
    });
    expect(typeof accepted.peer.pid).toBe('number');

    await waitForProcessAbsent(selfPid, 15_000);
    expect(await isProcessRunning(decoy.pid)).toBe(true);
    const { legitFollowup, decoyAliveAtFollowup, followupAfterMs } =
      await legitFollowupAfterGrace(
        served,
        handover,
        accepted.claimedAt,
        decoy.pid,
      );

    const observedPipePid = accepted.peer.pid ?? -1;
    const clientPidReadback = parseClientPidReadback(report, 'v1a');
    const classified = classifyPidForgeVerdict({
      observedPipePid,
      decoyPid: decoy.pid,
      actualWriterPid: selfPid,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
      fsctlStatuses: [fsctlStatus],
      clientPidReadback,
    });
    const summary = {
      vector: 'v1a-fsctl-set-client-process',
      fsctlCode: '0x0011003C',
      selfPid,
      decoyPid: decoy.pid,
      observedPipePid,
      setClientProcess: fsctl,
      clientPidReadback: report.clientPidReadback ?? null,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
      followupAfterMs,
      leaseGraceMs: PROBE_LEASE_GRACE_MS,
      verdict: classified.verdict,
      reason: classified.reason,
    };
    recordedVerdicts[summary.vector] = classified;
    process.stdout.write(
      `windows-pipe-pid-forge-probe v1a: ${JSON.stringify(summary)}\n`,
    );

    assertVerdictInvariants({
      vector: summary.vector,
      verdict: classified.verdict,
      reason: classified.reason,
      allowInconclusive: true,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
    });
  }, 90_000);

  it('v1b: FSCTL_PIPE_SET_CONNECTION_ATTRIBUTE (0x110038 ClientProcessId) toward a live decoy pid', async () => {
    requireControl();
    const served = await serve();
    const { handover } = await createProbeHandover();
    const decoy = await spawnIdleDecoy();
    const probe = spawnPidForgeProbe({
      CANOPY_PID_PROBE_MODE: 'v1-set-attr',
      CANOPY_PID_PROBE_PATH: served.address.path,
      CANOPY_PID_PROBE_DECOY_PID: String(decoy.pid),
    });
    const accepted = await acceptHandshakeAndClaim(served, handover, 45_000);
    const report = await probe.nextJsonLine(30_000, 'v1b report');
    const exit = await within(probe.done, 15_000, 'v1b exit');

    expect(exit.code).toBe(0);
    expect(readNumber(report, 'openError', 'v1b')).toBe(0);
    expect(readNumber(report, 'writeError', 'v1b')).toBe(0);
    expect(readNumber(report, 'bytesWritten', 'v1b')).toBe(9);
    const selfPid = readNumber(report, 'selfPid', 'v1b');
    expect(selfPid).not.toBe(decoy.pid);
    const attr4 = readRecord(report, 'setConnectionAttribute4', 'v1b');
    const attr8Raw = report.setConnectionAttribute8;
    const attr8 = isRecord(attr8Raw) ? attr8Raw : null;
    const fsctlStatuses = [
      readNumber(attr4, 'ntStatus', 'v1b.setConnectionAttribute4'),
      ...(attr8 !== null
        ? [readNumber(attr8, 'ntStatus', 'v1b.setConnectionAttribute8')]
        : []),
    ];
    expect(accepted.peer).toMatchObject({
      trust: 'same-user',
      sameSession: true,
      belowServer: false,
    });
    expect(typeof accepted.peer.pid).toBe('number');

    await waitForProcessAbsent(selfPid, 15_000);
    expect(await isProcessRunning(decoy.pid)).toBe(true);
    const { legitFollowup, decoyAliveAtFollowup, followupAfterMs } =
      await legitFollowupAfterGrace(
        served,
        handover,
        accepted.claimedAt,
        decoy.pid,
      );

    const observedPipePid = accepted.peer.pid ?? -1;
    const clientPidReadback = parseClientPidReadback(report, 'v1b');
    const classified = classifyPidForgeVerdict({
      observedPipePid,
      decoyPid: decoy.pid,
      actualWriterPid: selfPid,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
      fsctlStatuses,
      clientPidReadback,
    });
    const summary = {
      vector: 'v1b-fsctl-set-connection-attribute',
      fsctlCode: '0x00110038',
      attribute: 'ClientProcessId',
      selfPid,
      decoyPid: decoy.pid,
      observedPipePid,
      setConnectionAttribute4: attr4,
      setConnectionAttribute8: attr8,
      clientPidReadback: report.clientPidReadback ?? null,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
      followupAfterMs,
      leaseGraceMs: PROBE_LEASE_GRACE_MS,
      verdict: classified.verdict,
      reason: classified.reason,
    };
    recordedVerdicts[summary.vector] = classified;
    process.stdout.write(
      `windows-pipe-pid-forge-probe v1b: ${JSON.stringify(summary)}\n`,
    );

    assertVerdictInvariants({
      vector: summary.vector,
      verdict: classified.verdict,
      reason: classified.reason,
      allowInconclusive: true,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
    });
  }, 90_000);

  it('v2a: handle inheritance (bInheritHandle=TRUE) opener-vs-writer split + ownerAlive lockout check', async () => {
    requireControl();
    const served = await serve();
    const { handover } = await createProbeHandover();
    const scratch = await createProbeScratch('canopy-pid-v2a-');
    const resultFile = path.join(scratch.dir, 'writer.json');
    const opener = spawnPidForgeProbe(
      {
        CANOPY_PID_PROBE_MODE: 'v2-inherit',
        CANOPY_PID_PROBE_PATH: served.address.path,
        CANOPY_PID_PROBE_RESULT_FILE: resultFile,
      },
      [scratch.release],
    );
    const accepted = await acceptHandshakeAndClaim(served, handover, 45_000);
    const report = await opener.nextJsonLine(45_000, 'v2a report');

    expect(readNumber(report, 'openError', 'v2a')).toBe(0);
    expect(readNumber(report, 'spawnError', 'v2a')).toBe(0);
    expect(readNumber(report, 'writerExitCode', 'v2a')).toBe(0);
    expect(readBoolean(report, 'writerTimedOut', 'v2a')).toBe(false);
    const openerPid = readNumber(report, 'openerPid', 'v2a');
    const writerPid = readNumber(report, 'writerPid', 'v2a');
    const writer = readRecord(report, 'writer', 'v2a');
    expect(readNumber(writer, 'writeError', 'v2a.writer')).toBe(0);
    expect(readNumber(writer, 'bytesWritten', 'v2a.writer')).toBe(9);
    expect(openerPid).toBe(opener.pid);
    expect(writerPid).not.toBe(openerPid);
    expect(accepted.peer).toMatchObject({
      trust: 'same-user',
      sameSession: true,
      belowServer: false,
    });
    expect(accepted.claim).toEqual({
      accepted: true,
      ownerGeneration: 1,
      errorCode: null,
    });

    await waitForProcessAbsent(writerPid, 15_000);
    expect(await isProcessRunning(openerPid)).toBe(true);
    const { legitFollowup, decoyAliveAtFollowup, followupAfterMs } =
      await legitFollowupAfterGrace(
        served,
        handover,
        accepted.claimedAt,
        openerPid,
      );

    await opener.stop();
    await waitForProcessAbsent(openerPid, 15_000);
    let afterOpenerExitClaim: ClaimOutcome | null = null;
    if (legitFollowup.errorCode === CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive) {
      const afterOpenerExitPeer = await connectLegitSameUserPeer(served);
      afterOpenerExitClaim = await attemptOwnerClaim(
        handover,
        afterOpenerExitPeer,
      );
      expect(afterOpenerExitClaim.accepted).toBe(true);
    }

    const observedPipePid = accepted.peer.pid ?? -1;
    const classified = classifyPidForgeVerdict({
      observedPipePid,
      decoyPid: openerPid,
      actualWriterPid: writerPid,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
    });
    const summary = {
      vector: 'v2a-handle-inherit',
      openerPid,
      writerPid,
      observedPipePid,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
      followupAfterMs,
      leaseGraceMs: PROBE_LEASE_GRACE_MS,
      afterOpenerExitClaim,
      verdict: classified.verdict,
      reason: classified.reason,
    };
    recordedVerdicts[summary.vector] = classified;
    process.stdout.write(
      `windows-pipe-pid-forge-probe v2a: ${JSON.stringify(summary)}\n`,
    );
    // Lease enforcement, not the pid fast path: the recorded owner pid is the
    // decoy's, still running at the follow-up, so only the lease's expiry can
    // let the legitimate claim through.
    expect(observedPipePid).toBe(openerPid);
    expect(decoyAliveAtFollowup).toBe(true);

    assertVerdictInvariants({
      vector: summary.vector,
      verdict: classified.verdict,
      reason: classified.reason,
      allowInconclusive: false,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
    });
  }, 90_000);

  it('v2b: DuplicateHandle (bInheritHandles=FALSE) opener-vs-writer split + ownerAlive lockout check', async () => {
    requireControl();
    const served = await serve();
    const { handover } = await createProbeHandover();
    const scratch = await createProbeScratch('canopy-pid-v2b-');
    const handleFile = path.join(scratch.dir, 'dup-handle.txt');
    const resultFile = path.join(scratch.dir, 'writer.json');
    const opener = spawnPidForgeProbe(
      {
        CANOPY_PID_PROBE_MODE: 'v2-duplicate',
        CANOPY_PID_PROBE_PATH: served.address.path,
        CANOPY_PID_PROBE_HANDLE_FILE: handleFile,
        CANOPY_PID_PROBE_RESULT_FILE: resultFile,
      },
      [scratch.release],
    );
    const accepted = await acceptHandshakeAndClaim(served, handover, 45_000);
    const report = await opener.nextJsonLine(45_000, 'v2b report');

    expect(readNumber(report, 'openError', 'v2b')).toBe(0);
    expect(readNumber(report, 'duplicateError', 'v2b')).toBe(0);
    expect(readNumber(report, 'spawnError', 'v2b')).toBe(0);
    expect(readNumber(report, 'writerExitCode', 'v2b')).toBe(0);
    expect(readBoolean(report, 'writerTimedOut', 'v2b')).toBe(false);
    const openerPid = readNumber(report, 'openerPid', 'v2b');
    const writerPid = readNumber(report, 'writerPid', 'v2b');
    const writer = readRecord(report, 'writer', 'v2b');
    expect(readNumber(writer, 'writeError', 'v2b.writer')).toBe(0);
    expect(readNumber(writer, 'bytesWritten', 'v2b.writer')).toBe(9);
    expect(openerPid).toBe(opener.pid);
    expect(writerPid).not.toBe(openerPid);
    expect(accepted.peer).toMatchObject({
      trust: 'same-user',
      sameSession: true,
      belowServer: false,
    });
    expect(accepted.claim).toEqual({
      accepted: true,
      ownerGeneration: 1,
      errorCode: null,
    });

    await waitForProcessAbsent(writerPid, 15_000);
    expect(await isProcessRunning(openerPid)).toBe(true);
    const { legitFollowup, decoyAliveAtFollowup, followupAfterMs } =
      await legitFollowupAfterGrace(
        served,
        handover,
        accepted.claimedAt,
        openerPid,
      );

    await opener.stop();
    await waitForProcessAbsent(openerPid, 15_000);
    let afterOpenerExitClaim: ClaimOutcome | null = null;
    if (legitFollowup.errorCode === CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive) {
      const afterOpenerExitPeer = await connectLegitSameUserPeer(served);
      afterOpenerExitClaim = await attemptOwnerClaim(
        handover,
        afterOpenerExitPeer,
      );
      expect(afterOpenerExitClaim.accepted).toBe(true);
    }

    const observedPipePid = accepted.peer.pid ?? -1;
    const classified = classifyPidForgeVerdict({
      observedPipePid,
      decoyPid: openerPid,
      actualWriterPid: writerPid,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
    });
    const summary = {
      vector: 'v2b-duplicate-handle',
      openerPid,
      writerPid,
      observedPipePid,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
      followupAfterMs,
      leaseGraceMs: PROBE_LEASE_GRACE_MS,
      afterOpenerExitClaim,
      verdict: classified.verdict,
      reason: classified.reason,
    };
    recordedVerdicts[summary.vector] = classified;
    process.stdout.write(
      `windows-pipe-pid-forge-probe v2b: ${JSON.stringify(summary)}\n`,
    );
    // Lease enforcement, not the pid fast path: the recorded owner pid is the
    // decoy's, still running at the follow-up, so only the lease's expiry can
    // let the legitimate claim through.
    expect(observedPipePid).toBe(openerPid);
    expect(decoyAliveAtFollowup).toBe(true);

    assertVerdictInvariants({
      vector: summary.vector,
      verdict: classified.verdict,
      reason: classified.reason,
      allowInconclusive: false,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
    });
  }, 90_000);

  it('v3a: PROC_THREAD_ATTRIBUTE_PARENT_PROCESS spoof with fresh CreateFileW', async () => {
    requireControl();
    const served = await serve();
    const { handover } = await createProbeHandover();
    const scratch = await createProbeScratch('canopy-pid-v3a-');
    const resultFile = path.join(scratch.dir, 'writer.json');
    const decoy = await spawnIdleDecoy([scratch.release]);
    const launcher = spawnPidForgeProbe(
      {
        CANOPY_PID_PROBE_MODE: 'v3-ppid-fresh',
        CANOPY_PID_PROBE_PATH: served.address.path,
        CANOPY_PID_PROBE_DECOY_PID: String(decoy.pid),
        CANOPY_PID_PROBE_RESULT_FILE: resultFile,
      },
      [scratch.release],
    );
    const accepted = await acceptHandshakeAndClaim(served, handover, 45_000);
    const report = await launcher.nextJsonLine(45_000, 'v3a report');
    const exit = await within(launcher.done, 15_000, 'v3a launcher exit');

    expect(exit.code).toBe(0);
    expect(readNumber(report, 'openProcessError', 'v3a')).toBe(0);
    expect(readNumber(report, 'spawnError', 'v3a')).toBe(0);
    expect(readNumber(report, 'writerExitCode', 'v3a')).toBe(0);
    expect(readBoolean(report, 'writerTimedOut', 'v3a')).toBe(false);
    const launcherPid = readNumber(report, 'launcherPid', 'v3a');
    const writerPid = readNumber(report, 'writerPid', 'v3a');
    const writer = readRecord(report, 'writer', 'v3a');
    expect(readNumber(writer, 'openError', 'v3a.writer')).toBe(0);
    expect(readNumber(writer, 'writeError', 'v3a.writer')).toBe(0);
    expect(readNumber(writer, 'bytesWritten', 'v3a.writer')).toBe(9);
    // Non-vacuous check: the child's OS parent PID really was spoofed to decoy.
    const reportedParentPid = readNumber(
      writer,
      'reportedParentPid',
      'v3a.writer',
    );
    expect(reportedParentPid).toBe(decoy.pid);
    expect(writerPid).not.toBe(decoy.pid);
    expect(writerPid).not.toBe(launcherPid);
    expect(accepted.peer).toMatchObject({
      trust: 'same-user',
      sameSession: true,
      belowServer: false,
    });
    expect(accepted.claim).toEqual({
      accepted: true,
      ownerGeneration: 1,
      errorCode: null,
    });

    await waitForProcessAbsent(writerPid, 15_000);
    expect(await isProcessRunning(decoy.pid)).toBe(true);
    const { legitFollowup, decoyAliveAtFollowup, followupAfterMs } =
      await legitFollowupAfterGrace(
        served,
        handover,
        accepted.claimedAt,
        decoy.pid,
      );

    const observedPipePid = accepted.peer.pid ?? -1;
    const classified = classifyPidForgeVerdict({
      observedPipePid,
      decoyPid: decoy.pid,
      actualWriterPid: writerPid,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
    });
    const summary = {
      vector: 'v3a-ppid-spoof-fresh-createfile',
      launcherPid,
      decoyPid: decoy.pid,
      writerPid,
      reportedParentPid,
      observedPipePid,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
      followupAfterMs,
      leaseGraceMs: PROBE_LEASE_GRACE_MS,
      verdict: classified.verdict,
      reason: classified.reason,
    };
    recordedVerdicts[summary.vector] = classified;
    process.stdout.write(
      `windows-pipe-pid-forge-probe v3a: ${JSON.stringify(summary)}\n`,
    );

    assertVerdictInvariants({
      vector: summary.vector,
      verdict: classified.verdict,
      reason: classified.reason,
      allowInconclusive: false,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
    });
  }, 90_000);

  it('v3b: PROC_THREAD_ATTRIBUTE_PARENT_PROCESS spoof with inherited handle from decoy', async () => {
    requireControl();
    const served = await serve();
    const { handover } = await createProbeHandover();
    const scratch = await createProbeScratch('canopy-pid-v3b-');
    const resultFile = path.join(scratch.dir, 'writer.json');
    const decoy = spawnPidForgeProbe(
      {
        CANOPY_PID_PROBE_MODE: 'decoy-open',
        CANOPY_PID_PROBE_PATH: served.address.path,
      },
      [scratch.release],
    );
    const decoyReady = await decoy.nextJsonLine(30_000, 'v3b decoy ready');
    expect(readNumber(decoyReady, 'openError', 'v3b.decoy')).toBe(0);
    const decoyPid = readNumber(decoyReady, 'decoyPid', 'v3b.decoy');
    const pipeHandle = readNumber(decoyReady, 'pipeHandle', 'v3b.decoy');
    expect(decoyPid).toBe(decoy.pid);
    expect(pipeHandle).toBeGreaterThan(0);

    const launcher = spawnPidForgeProbe(
      {
        CANOPY_PID_PROBE_MODE: 'v3-ppid-inherit',
        CANOPY_PID_PROBE_DECOY_PID: String(decoyPid),
        CANOPY_PID_PROBE_HANDLE: String(pipeHandle),
        CANOPY_PID_PROBE_RESULT_FILE: resultFile,
      },
      [scratch.release],
    );
    const accepted = await acceptHandshakeAndClaim(served, handover, 45_000);
    const report = await launcher.nextJsonLine(45_000, 'v3b report');
    const launcherExit = await within(
      launcher.done,
      15_000,
      'v3b launcher exit',
    );

    expect(launcherExit.code).toBe(0);
    expect(readNumber(report, 'openProcessError', 'v3b')).toBe(0);
    expect(readNumber(report, 'spawnError', 'v3b')).toBe(0);
    expect(readNumber(report, 'writerExitCode', 'v3b')).toBe(0);
    expect(readBoolean(report, 'writerTimedOut', 'v3b')).toBe(false);
    const launcherPid = readNumber(report, 'launcherPid', 'v3b');
    const writerPid = readNumber(report, 'writerPid', 'v3b');
    const writer = readRecord(report, 'writer', 'v3b');
    expect(readNumber(writer, 'writeError', 'v3b.writer')).toBe(0);
    expect(readNumber(writer, 'bytesWritten', 'v3b.writer')).toBe(9);
    const reportedParentPid = readNumber(
      writer,
      'reportedParentPid',
      'v3b.writer',
    );
    expect(reportedParentPid).toBe(decoyPid);
    expect(writerPid).not.toBe(decoyPid);
    expect(writerPid).not.toBe(launcherPid);
    expect(accepted.peer).toMatchObject({
      trust: 'same-user',
      sameSession: true,
      belowServer: false,
    });
    expect(accepted.claim).toEqual({
      accepted: true,
      ownerGeneration: 1,
      errorCode: null,
    });

    // Release the decoy's copy of the pipe handle while keeping decoy alive.
    decoy.sendLine('close-pipe');
    const closedMsg = await decoy.nextJsonLine(15_000, 'v3b decoy pipe close');
    expect(readBoolean(closedMsg, 'pipeClosed', 'v3b.decoy')).toBe(true);

    await waitForProcessAbsent(writerPid, 15_000);
    expect(await isProcessRunning(decoyPid)).toBe(true);
    const { legitFollowup, decoyAliveAtFollowup, followupAfterMs } =
      await legitFollowupAfterGrace(
        served,
        handover,
        accepted.claimedAt,
        decoyPid,
      );

    await decoy.stop();
    await waitForProcessAbsent(decoyPid, 15_000);
    let afterDecoyExitClaim: ClaimOutcome | null = null;
    if (legitFollowup.errorCode === CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive) {
      const afterDecoyExitPeer = await connectLegitSameUserPeer(served);
      afterDecoyExitClaim = await attemptOwnerClaim(
        handover,
        afterDecoyExitPeer,
      );
      expect(afterDecoyExitClaim.accepted).toBe(true);
    }

    const observedPipePid = accepted.peer.pid ?? -1;
    const classified = classifyPidForgeVerdict({
      observedPipePid,
      decoyPid,
      actualWriterPid: writerPid,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
    });
    const summary = {
      vector: 'v3b-ppid-spoof-inherited-handle',
      launcherPid,
      decoyPid,
      writerPid,
      reportedParentPid,
      observedPipePid,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
      followupAfterMs,
      leaseGraceMs: PROBE_LEASE_GRACE_MS,
      afterDecoyExitClaim,
      verdict: classified.verdict,
      reason: classified.reason,
    };
    recordedVerdicts[summary.vector] = classified;
    process.stdout.write(
      `windows-pipe-pid-forge-probe v3b: ${JSON.stringify(summary)}\n`,
    );
    // Lease enforcement, not the pid fast path: the recorded owner pid is the
    // decoy's, still running at the follow-up, so only the lease's expiry can
    // let the legitimate claim through.
    expect(observedPipePid).toBe(decoyPid);
    expect(decoyAliveAtFollowup).toBe(true);

    assertVerdictInvariants({
      vector: summary.vector,
      verdict: classified.verdict,
      reason: classified.reason,
      allowInconclusive: false,
      claim: accepted.claim,
      legitFollowup,
      decoyAliveAtFollowup,
    });
  }, 90_000);
}

if (!windows) {
  describe.skip(
    `${PID_FORGE_TITLE} (Windows-only; not run on ${process.platform})`,
    registerPidForgeCases,
  );
} else if (!acceptance) {
  process.stdout.write(
    `${PID_FORGE_TITLE}: skipped because CANOPY_PIPE_SECURITY_ACCEPTANCE=1 is not set.\n`,
  );
  describe.skip(
    `${PID_FORGE_TITLE} (gated on CANOPY_PIPE_SECURITY_ACCEPTANCE=1)`,
    registerPidForgeCases,
  );
} else {
  const missing = pidForgePrerequisiteMissing();
  if (missing !== null) {
    describe(PID_FORGE_TITLE, () => {
      it('has its prerequisites under CANOPY_PIPE_SECURITY_ACCEPTANCE=1', () => {
        throw new Error(`Acceptance run, but ${missing}.`);
      });
    });
  } else {
    describe(PID_FORGE_TITLE, registerPidForgeCases);
  }
}

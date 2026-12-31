import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanopyStartupClaimPort } from '@canopy/core-transport/node';
import {
  assertCanopyDaemonEndpointFree,
  bindCanopyDaemonEndpoint,
} from '@canopy/core-runtime/node';
import type {
  PlatformEndpointListener,
  PlatformPipeEndpointServices,
  PlatformPipeProbeResult,
  PlatformProcessInspection,
  PlatformUnixSocketAddress,
} from '@canopy/core-runtime';
import { createPlatformEndpointServices, createPlatformServices } from '..';

type Boot = 'before_boot' | 'this_boot' | 'unknown';
type Options = Parameters<typeof bindCanopyDaemonEndpoint>[0];
const os = process.platform === 'darwin' ? 'darwin' : 'linux';
const posix = process.platform === 'win32' ? test.skip : test;
const ABSENT: PlatformProcessInspection = { state: 'absent' };
const REUSED: PlatformProcessInspection = {
  state: 'running',
  startIdentity: 'reused-pid',
};
const RUNNING: PlatformProcessInspection = {
  state: 'running',
  startIdentity: 'old-owner',
};
const HIDDEN: PlatformProcessInspection = {
  state: 'unverifiable',
  reason: 'permission denied',
};

let root: string;
let address: PlatformUnixSocketAddress;
let inspect: () => Promise<PlatformProcessInspection>;
let bootRelation: (() => Promise<Boot>) | undefined;
const children: ChildProcess[] = [];
const clients: Socket[] = [];
const listeners: PlatformEndpointListener<unknown>[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'b-')));
  await mkdir(join(root, 'runtime'), { mode: 0o700 });
  address = { kind: 'unix-socket', path: join(root, 'runtime', 'core.sock') };
  inspect = (): Promise<{ readonly state: 'absent' }> =>
    Promise.resolve(ABSENT);
  bootRelation = (): Promise<'before_boot'> => Promise.resolve('before_boot');
});

async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

afterEach(async () => {
  clients.splice(0).forEach((client) => client.destroy());
  await Promise.all(listeners.splice(0).map((listener) => listener.close()));
  await Promise.all(children.splice(0).map(kill));
  await rm(root, { recursive: true, force: true });
});

async function host(): Promise<Options> {
  const claims = createCanopyStartupClaimPort({
    dataRoot: root,
    owner: { pid: process.pid, startIdentity: 'test-start' },
    inspectProcess: () =>
      Promise.resolve({ kind: 'alive', startIdentity: 'test-start' }),
  });
  const acquired = await claims.tryAcquire();
  if (acquired.kind !== 'acquired') throw new Error('Claim unavailable');
  const endpoints = createPlatformEndpointServices(os, {
    validateStartupClaim: (claim) => claims.verify(claim),
  });
  const platform = createPlatformServices(os, endpoints);
  const supervision = {
    ...platform.supervision,
    inspectProcess: (): Promise<PlatformProcessInspection> => inspect(),
    bootRelation,
  };
  return {
    dataRoot: root,
    claims,
    claimHandle: acquired.handle,
    platform: { ...platform, supervision },
  };
}

async function bind(options: Options): Promise<unknown> {
  const { listener, socketIdentity } = await bindCanopyDaemonEndpoint(options);
  listeners.push(listener);
  expect(listener.address).toEqual(address);
  expect(await options.claims.identity(options.claimHandle)).not.toBeNull();
  return socketIdentity;
}

async function daemon(stuck = false): Promise<ChildProcess> {
  const wait = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)';
  const script = `require('net').createServer().listen({ path: process.argv[1], backlog: 1 }, () => {
    process.stdout.write('ready');
    ${stuck ? wait : ''}
  });`;
  const child = spawn(process.execPath, ['-e', script, address.path], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  children.push(child);
  await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(() => Promise.reject(new Error('No socket'))),
  ]);
  return child;
}

async function identity(): Promise<{ device: string; inode: string }> {
  const stat = await lstat(address.path, { bigint: true });
  return { device: String(stat.dev), inode: String(stat.ino) };
}

const REMAPPED = '999999999999';
async function publish(
  { pid }: ChildProcess,
  fields: object = {},
): Promise<void> {
  const descriptor = {
    version: 1,
    pid,
    startIdentity: 'old-owner',
    endpoint: { kind: 'socket', path: address.path },
    protocolRange: { min: 1, max: 1 },
    buildVersion: 'test',
    tokenRef: join(root, 'runtime', 'old.token'),
    socketIdentity: await identity(),
    ...fields,
  };
  await writeFile(
    join(root, 'runtime', 'core.json'),
    JSON.stringify(descriptor),
    { mode: 0o600 },
  );
}

const replaceSocket = async (): Promise<void> => {
  await link(address.path, join(root, 'runtime', 'departed.sock'));
  await unlink(address.path);
};

posix(
  'a daemon starts on a free endpoint without announcing itself early',
  async () => {
    const options = await host();
    await assertCanopyDaemonEndpointFree(options);
    await expect(lstat(address.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await bind(options)).toEqual(await identity());
    await expect(
      lstat(join(root, 'runtime', 'core.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

describe('a socket left behind', () => {
  posix.each<[string, PlatformProcessInspection, boolean]>([
    ['has ended', ABSENT, false],
    ['has ended and its process number was reused', REUSED, false],
    ['ended before a restart that renumbered the disk', ABSENT, true],
    ['ended before such a restart, number reused', REUSED, true],
  ])('is replaced when its daemon %s', async (_name, owner, remapped) => {
    const child = await daemon();
    const device = REMAPPED;
    const socketIdentity = { ...(await identity()), device };
    await publish(child, remapped ? { socketIdentity } : {});
    await kill(child);
    inspect = (): ReturnType<typeof inspect> => Promise.resolve(owner);
    bootRelation = (): Promise<'before_boot' | 'this_boot'> =>
      Promise.resolve(remapped ? 'before_boot' : 'this_boot');
    await bind(await host());
  });

  const fails = (): Promise<Boot> => Promise.reject(new Error('unreadable'));
  const says = (boot: Boot) => (): Promise<Boot> => Promise.resolve(boot);
  const before = says('before_boot');
  posix.each<
    [string, object | null, PlatformProcessInspection, typeof bootRelation]
  >([
    ['nothing describes it', null, ABSENT, before],
    ['its description is damaged', { pid: 'x' }, ABSENT, before],
    ['its description has no version', { version: undefined }, ABSENT, before],
    ['its description is from a newer app', { version: 2 }, ABSENT, before],
    [
      'another socket is described',
      { endpoint: { kind: 'socket', path: '/foreign.sock' } },
      ABSENT,
      before,
    ],
    [
      'the description names no socket',
      { socketIdentity: undefined },
      ABSENT,
      before,
    ],
    [
      'it is a later socket',
      { socketIdentity: { device: REMAPPED, inode: '1' } },
      ABSENT,
      before,
    ],
    ['its daemon still runs', {}, RUNNING, before],
    ['its daemon cannot be checked', {}, HIDDEN, before],
    ['the disk changed but its daemon runs', { remap: 1 }, RUNNING, before],
    ['the disk changed, daemon unknown', { remap: 1 }, HIDDEN, before],
    [
      'the disk changed without a restart',
      { remap: 1 },
      ABSENT,
      says('this_boot'),
    ],
    ['the restart is unknown', { remap: 1 }, ABSENT, says('unknown')],
    ['the restart cannot be read', { remap: 1 }, ABSENT, fails],
    ['restarts are not supported', { remap: 1 }, ABSENT, undefined],
  ])('is kept when %s', async (_name, described, owner, boot) => {
    const child = await daemon();
    const found = await identity();
    if (described) {
      const socketIdentity = { ...found, device: REMAPPED };
      await publish(
        child,
        'remap' in described ? { socketIdentity } : described,
      );
    }
    await kill(child);
    inspect = (): ReturnType<typeof inspect> => Promise.resolve(owner);
    bootRelation = boot;
    await expect(bind(await host())).rejects.toThrow('offline repair');
    expect(await identity()).toEqual(found);
  });

  posix.each(['', 'runtime'])(
    'is kept until the data folder is private (/%s)',
    async (folder) => {
      const child = await daemon();
      await publish(child);
      await kill(child);
      const found = await identity();
      const options = await host();
      await chmod(join(root, folder), 0o755);
      await expect(
        assertCanopyDaemonEndpointFree(options),
      ).rejects.toMatchObject({
        message: 'Runtime permissions are not private.',
        recovery: 'runtime_not_private',
      });
      expect(await identity()).toEqual(found);
      await chmod(join(root, folder), 0o700);
      await assertCanopyDaemonEndpointFree(options);
      await expect(identity()).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  posix('is kept when a new daemon takes its place meanwhile', async () => {
    const child = await daemon();
    await publish(child);
    await kill(child);
    inspect = async (): Promise<{ readonly state: 'absent' }> => {
      await replaceSocket();
      await daemon();
      return ABSENT;
    };
    await expect(bind(await host())).rejects.toThrow('Stale endpoint changed.');
    const [, successor] = children;
    expect(successor?.exitCode).toBeNull();
    await expect(identity()).resolves.toBeDefined();
  });
});

describe('a running daemon', () => {
  posix('keeps its socket, before services start and after', async () => {
    await daemon();
    const found = await identity();
    const options = await host();
    const refusal = {
      message: 'Endpoint is live.',
      recovery: 'endpoint_live',
    };
    await expect(assertCanopyDaemonEndpointFree(options)).rejects.toMatchObject(
      refusal,
    );
    await expect(bind(options)).rejects.toMatchObject(refusal);
    expect(await identity()).toEqual(found);
  });

  (process.platform === 'darwin' ? test : test.skip).each([
    'described',
    'described before a restart',
    'successor',
  ])('too busy to answer keeps its socket (%s)', async (kind) => {
    if (kind === 'successor') {
      const departed = await daemon();
      await publish(departed);
      await kill(departed);
      await replaceSocket();
    }
    const busy = await daemon(true);
    const found = await identity();
    if (kind !== 'successor') {
      const socketIdentity = { ...found, device: REMAPPED };
      await publish(busy, kind === 'described' ? {} : { socketIdentity });
      inspect = (): Promise<{
        readonly state: 'running';
        readonly startIdentity: string;
      }> => Promise.resolve(RUNNING);
    }
    for (let count = 0; count < 3; count++) {
      const client = createConnection(address.path);
      clients.push(client);
      await new Promise<void>((resolve) => {
        client.once('connect', resolve);
        client.once('error', () => resolve());
      });
    }
    const options = await host();
    const { endpoints } = options.platform;
    if (endpoints.semantics !== 'filesystem-socket')
      throw new Error('Wrong family');
    expect((await endpoints.probe(address)).state).toBe('refused');
    await expect(bind(options)).rejects.toThrow('offline repair');
    expect(busy.exitCode).toBeNull();
    expect(await identity()).toEqual(found);
  });
});

posix.each<PlatformPipeProbeResult>([
  { state: 'absent' },
  { state: 'live' },
  { state: 'ambiguous', reason: 'EBUSY' },
])(
  'services start only when the Windows pipe is absent: $state',
  async (is) => {
    const options = await host();
    const endpoints: PlatformPipeEndpointServices = {
      semantics: 'first-instance-pipe',
      address: () => ({ kind: 'named-pipe', path: 'core-pipe' }),
      bind: () => Promise.reject(new Error('must not bind')),
      probe: () => Promise.resolve(is),
    };
    const platform = { ...options.platform, endpoints };
    const check = assertCanopyDaemonEndpointFree({ ...options, platform });
    if (is.state === 'absent') await expect(check).resolves.toBeUndefined();
    else await expect(check).rejects.toThrow('Endpoint is in use.');
  },
);

import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { Duplex } from 'node:stream';
import { createCanopyFramedConnection } from '@canopy/core-transport';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPlatformServices,
  createPlatformEndpointServices,
} from '@canopy/core-platform';
import {
  createCanopyStartupClaimPort,
  type CanopyStartupClaimPort,
} from '@canopy/core-transport/node';
import type {
  PlatformNamedPipeAddress,
  PlatformPipeEndpointServices,
  PlatformProcessIdentity,
  PlatformSocketBindResult,
  PlatformStartupClaim,
} from '@canopy/core-runtime';
import {
  publishCanopyDaemon,
  type CanopyDaemonHeldClaim,
  type CanopyDaemonPublicationOptions,
} from '@canopy/core-runtime/node';
import type * as RuntimeNode from '@canopy/core-runtime/node';
import type * as StorageOwnership from '@canopy/core-runtime/storage/storage-ownership.generated';
import type { PlatformRenameResult } from '@canopy/core-runtime';

const os =
  process.platform === 'darwin' || process.platform === 'win32'
    ? process.platform
    : 'linux';
const posix = process.platform === 'win32' ? test.skip : test;
const allowedOnWindows =
  (cases: RegExp) =>
  ([name]: readonly [string, ...unknown[]]): boolean =>
    process.platform !== 'win32' || cases.test(name);
type Host = CanopyDaemonPublicationOptions & { claims: CanopyStartupClaimPort };

let dataRoot: string;
let runtime: string;
beforeEach(async () => {
  dataRoot = await realpath(await mkdtemp(join(tmpdir(), 'c5-')));
  runtime = join(dataRoot, 'runtime');
});
afterEach(() => rm(dataRoot, { recursive: true, force: true }));

const files = (): Promise<string[]> => readdir(runtime);
const claimPort = (startIdentity: string): CanopyStartupClaimPort =>
  createCanopyStartupClaimPort({
    dataRoot,
    owner: { pid: process.pid, startIdentity },
    inspectProcess: () =>
      Promise.resolve({ kind: 'alive', startIdentity: 'test-start' }),
  });

function host(): Host {
  const claims = claimPort('test-start');
  return {
    platform: createPlatformServices(
      os,
      createPlatformEndpointServices(os, {
        validateStartupClaim: (claim: PlatformStartupClaim) =>
          claims.verify(claim),
      }),
    ),
    claims,
    dataRoot,
    runtimeMode: 'dev',
    pid: process.pid,
    startIdentity: 'test-start',
    buildVersion: 'test',
    protocolRange: { min: 1, max: 1 },
  };
}

function pipeHost(close = (): Promise<void> => Promise.resolve()): Host {
  const options = host();
  const address: PlatformNamedPipeAddress = {
    kind: 'named-pipe',
    path: '\\\\.\\pipe\\c5-test',
  };
  const endpoints: PlatformPipeEndpointServices = {
    semantics: 'first-instance-pipe',
    address: () => address,
    probe: () => Promise.resolve({ state: 'absent' }),
    bind: () =>
      Promise.resolve({
        kind: 'bound',
        listener: { address, async *connections() {}, close },
      }),
  };
  return {
    ...options,
    claims: { ...options.claims },
    platform: {
      ...options.platform,
      endpoints,
      secureFiles: {
        ...options.platform.secureFiles,
        permissionModel: 'windows-dacl',
        permissions: () => Promise.resolve({ state: 'private' }),
        syncDirectory: () => Promise.resolve('unsupported'),
      },
    },
  };
}

function inspecting(options: Host, owner: PlatformProcessIdentity): Host {
  const supervision = {
    ...options.platform.supervision,
    inspectProcess: (): Promise<PlatformProcessIdentity> =>
      Promise.resolve(owner),
  };
  return { ...options, platform: { ...options.platform, supervision } };
}

async function take(claims: CanopyStartupClaimPort): Promise<object> {
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  const acquired = await claims.tryAcquire();
  if (acquired.kind !== 'acquired') throw new Error(acquired.kind);
  return acquired.handle;
}

async function contend(): Promise<string> {
  const contender = claimPort('contender');
  const result = await contender.tryAcquire();
  if (result.kind === 'acquired') await contender.release(result.handle);
  return result.kind;
}

posix(
  'appears only once reachable, admits only its token and data root, and leaves nothing on close',
  async () => {
    const options = host();
    const descriptorPath = join(runtime, 'core.json');
    const endpoints = options.platform.endpoints;
    if (endpoints.semantics !== 'filesystem-socket')
      throw new Error('Wrong endpoint family');
    const bind = async (
      address: Parameters<typeof endpoints.bind>[0],
    ): Promise<PlatformSocketBindResult> => {
      const result = await endpoints.bind(address);
      expect(await files()).not.toContain('core.json');
      return result;
    };
    const bound = await publishCanopyDaemon({
      ...options,
      platform: { ...options.platform, endpoints: { ...endpoints, bind } },
    });
    const { descriptor, listener, auth } = bound;
    expect(JSON.parse(await readFile(descriptorPath, 'utf8'))).toEqual(
      descriptor,
    );
    const socket = await lstat(listener.address.path, { bigint: true });
    expect(descriptor).toMatchObject({
      version: 1,
      socketIdentity: {
        device: String(socket.dev),
        inode: String(socket.ino),
      },
    });
    expect((await stat(descriptor.tokenRef)).mode & 0o777).toBe(0o600);
    const secret = await readFile(descriptor.tokenRef, 'utf8');
    expect(auth).toEqual({
      secret,
      dataRootHash: createHash('sha256').update(dataRoot).digest('hex'),
    });

    const incoming = listener.connections()[Symbol.asyncIterator]();
    for (const [client, status] of [
      [auth, 'fulfilled'],
      [{ ...auth, dataRootHash: 'f'.repeat(64) }, 'rejected'],
      [{ ...auth, secret: 'f'.repeat(64) }, 'rejected'],
    ] as const) {
      const clientWire = createConnection(descriptor.endpoint.path);
      const accepted = await incoming.next();
      if (accepted.done) throw new Error('Listener ended');
      const stream = accepted.value;
      const serverWire = new Duplex({
        read(): void {
          void stream
            .read()
            .then((bytes) => this.push(bytes && Buffer.from(bytes)));
        },
        write(bytes: Uint8Array, _encoding, callback): void {
          void stream.write(bytes).then(() => callback(), callback);
        },
      });
      serverWire.on('error', () => undefined);
      const pair = await Promise.allSettled([
        createCanopyFramedConnection(serverWire, {
          role: 'server',
          auth,
          handshakeTimeoutMs: 500,
        }),
        createCanopyFramedConnection(clientWire, {
          role: 'client',
          auth: client,
          handshakeTimeoutMs: 500,
        }),
      ]);
      expect(pair.map((end) => end.status)).toEqual([status, status]);
      for (const end of pair) if (end.status === 'fulfilled') end.value.close();
      clientWire.destroy();
      serverWire.destroy();
      await stream.close();
    }

    await expect(publishCanopyDaemon(host())).rejects.toThrow(
      'Endpoint is live',
    );
    const closeListener = listener.close.bind(listener);
    const close = jest.fn(async () => {
      expect(await files()).toContain('core.json');
      await closeListener();
    });
    listener.close = close;
    await Promise.all([bound.close(), bound.close()]);
    await bound.close();
    expect(close).toHaveBeenCalledTimes(1);
    expect(await files()).toEqual([]);
  },
);

posix('takes over the socket and token of a daemon that died', async () => {
  const crashed = await publishCanopyDaemon(host());
  const socketPath = crashed.listener.address.path;
  await link(socketPath, join(runtime, 'pinned.sock'));
  await crashed.listener.close();
  await rename(join(runtime, 'pinned.sock'), socketPath);
  const successor = await publishCanopyDaemon({
    ...inspecting(host(), { state: 'absent' }),
    startIdentity: 'successor-start',
  });
  expect(successor.descriptor.endpoint.path).toBe(socketPath);
  expect(
    JSON.parse(await readFile(join(runtime, 'core.json'), 'utf8')),
  ).toEqual(successor.descriptor);
  expect(await files()).not.toContain(crashed.descriptor.tokenRef);
  await expect(stat(crashed.descriptor.tokenRef)).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await successor.close();
  expect(await files()).toEqual([]);
});

const oldToken = 'core-00000000-0000-4000-8000-000000000000.token';
const running = (startIdentity: string): PlatformProcessIdentity => ({
  state: 'running',
  startIdentity,
  processGroupId: 1,
  executablePath: '/daemon',
});
posix.each<[string, PlatformProcessIdentity, object, string[]]>([
  [
    'removes the token of an earlier process with a reused PID',
    running('new-start'),
    {},
    [],
  ],
  ['keeps the token of a running daemon', running('old-start'), {}, [oldToken]],
  [
    'keeps the token of a daemon it cannot identify',
    { state: 'unverifiable', reason: 'test' },
    {},
    [oldToken],
  ],
  [
    'keeps a file that is not a token',
    { state: 'absent' },
    { tokenRef: 'keep.json' },
    ['keep.json'],
  ],
  [
    'keeps the token of an unversioned record',
    { state: 'absent' },
    { version: undefined },
    [oldToken],
  ],
  [
    'keeps the token of a newer record',
    { state: 'absent' },
    { version: 2 },
    [oldToken],
  ],
])('replacing an old record %s', async (_case, owner, fields, kept) => {
  const old = { tokenRef: oldToken, ...fields };
  const tokenRef = join(runtime, old.tokenRef);
  await mkdir(runtime, { mode: 0o700 });
  await writeFile(tokenRef, 'old', { mode: 0o600 });
  await writeFile(
    join(runtime, 'core.json'),
    JSON.stringify({
      version: 1,
      pid: 4242,
      startIdentity: 'old-start',
      endpoint: { kind: 'socket', path: join(runtime, 'gone.sock') },
      protocolRange: { min: 1, max: 1 },
      buildVersion: 'test',
      ...old,
      tokenRef,
    }),
    { mode: 0o600 },
  );
  const bound = await publishCanopyDaemon(inspecting(pipeHost(), owner));
  await bound.close();
  expect(await files()).toEqual(kept);
});

const undone: [
  string,
  string,
  (options: Host, stop: AbortController) => void,
][] = [
  [
    'another process has the endpoint',
    'Endpoint is in use',
    ({ platform }) => {
      platform.endpoints.bind = (): Promise<{ kind: 'in-use' }> =>
        Promise.resolve({ kind: 'in-use' });
    },
  ],
  [
    'the token file is not private',
    'not private',
    ({ platform: { secureFiles } }) => {
      secureFiles.permissions = async ({
        kind,
        path,
      }): Promise<
        | { state: 'private'; reason?: undefined }
        | { state: 'unverifiable'; reason: string }
      > => {
        if (kind !== 'file') return { state: 'private' };
        expect(await readFile(path, 'utf8')).toBe('');
        return { state: 'unverifiable', reason: 'DACL unavailable' };
      };
    },
  ],
  [
    'the record cannot be written',
    'rename failed',
    ({ platform: { secureFiles } }) => {
      secureFiles.rename = (): Promise<PlatformRenameResult> =>
        Promise.reject(new Error('rename failed'));
    },
  ],
  [
    'the record may not have been written',
    'publication uncertain',
    ({ platform: { secureFiles } }) => {
      const move = secureFiles.rename.bind(secureFiles);
      secureFiles.rename = async (
        request,
      ): Promise<{ kind: 'renamed'; sourceState: 'unknown' }> => {
        await move(request);
        return { kind: 'renamed', sourceState: 'unknown' };
      };
    },
  ],
  [
    'the claim may not have been released',
    'release uncertain',
    ({ claims }) => {
      const release = claims.release;
      claims.release = async (handle): Promise<'ambiguous'> => {
        claims.release = release;
        await release(handle);
        return 'ambiguous';
      };
    },
  ],
  [
    'it is cancelled once the record is written',
    'aborted',
    ({ platform: { secureFiles } }, stop) => {
      const move = secureFiles.rename.bind(secureFiles);
      secureFiles.rename = async (request): Promise<PlatformRenameResult> => {
        const result = await move(request);
        stop.abort();
        return result;
      };
    },
  ],
  [
    'it is cancelled while the record is made durable',
    'aborted',
    ({ platform: { secureFiles } }, stop) => {
      secureFiles.syncDirectory = (): Promise<'flushed'> => {
        stop.abort();
        return Promise.resolve('flushed');
      };
    },
  ],
  [
    'it is cancelled once the claim is released',
    'aborted',
    ({ claims }, stop) => {
      const release = claims.release;
      claims.release = async (
        handle,
      ): Promise<'ambiguous' | 'released' | 'not_owner'> => {
        const result = await release(handle);
        stop.abort();
        return result;
      };
    },
  ],
];
test.each(undone.filter(allowedOnWindows(/cancelled|not private/)))(
  'a start undoes itself when %s, and only gives up a claim it took itself',
  async (_case, message, fail) => {
    for (const own of [true, false]) {
      const close = jest.fn(() => Promise.resolve());
      const options = pipeHost(close);
      const stop = new AbortController();
      const heldClaim: CanopyDaemonHeldClaim | undefined = own
        ? undefined
        : { current: await take(options.claims), released: false };
      fail(options, stop);
      await expect(
        publishCanopyDaemon({ ...options, signal: stop.signal, heldClaim }),
      ).rejects.toThrow(message);
      expect(close).toHaveBeenCalledTimes(message.includes('in use') ? 0 : 1);
      if (heldClaim) {
        expect(heldClaim.released).toBe(false);
        expect(await contend()).toBe('held');
        expect(await files()).toEqual(['startup-claim.json']);
        expect(await options.claims.release(heldClaim.current)).toBe(
          'released',
        );
      }
      expect(await files()).toEqual([]);
      expect(await contend()).toBe('acquired');
    }
  },
);

const closeFails = (): Promise<never> =>
  Promise.reject(new Error('close failed'));
const swapForFolder =
  (suffix: string) =>
  ({ platform: { secureFiles } }: Host): void => {
    secureFiles.rename = async (): Promise<never> => {
      const name = (await files()).find((file) => file.endsWith(suffix)) ?? '';
      await unlink(join(runtime, name));
      await mkdir(join(runtime, name));
      throw new Error('rename failed');
    };
  };
const rollbacks: [
  string,
  string[],
  string,
  string,
  () => Host,
  (options: Host) => unknown,
][] = [
  [
    'the folder cannot be made durable',
    [],
    'sync failed',
    'sync failed',
    pipeHost,
    ({ platform: { secureFiles } }) => {
      secureFiles.syncDirectory = (): Promise<'unsupported' | 'flushed'> =>
        Promise.reject(new Error('sync failed'));
    },
  ],
  [
    'the published endpoint will not close',
    ['core.json', 'token'],
    'rename failed',
    'close failed',
    () => pipeHost(closeFails),
    ({ platform: { secureFiles } }) => {
      const move = secureFiles.rename.bind(secureFiles);
      secureFiles.rename = async (request): Promise<never> => {
        await move(request);
        throw new Error('rename failed');
      };
    },
  ],
  [
    'the unpublished endpoint will not close',
    [],
    'Runtime permissions are not private.',
    'close failed',
    () => pipeHost(closeFails),
    ({ platform: { secureFiles } }) => {
      secureFiles.permissions = ({
        path,
      }): Promise<
        | { state: 'unverifiable'; reason: string }
        | { state: 'private'; reason?: undefined }
      > =>
        Promise.resolve(
          path.endsWith('.tmp')
            ? { state: 'unverifiable', reason: 'DACL unavailable' }
            : { state: 'private' },
        );
    },
  ],
  [
    'the token cannot be removed',
    ['token'],
    'rename failed',
    'unlink',
    pipeHost,
    swapForFolder('.token'),
  ],
  [
    'the draft record cannot be removed',
    ['tmp'],
    'rename failed',
    'unlink',
    pipeHost,
    swapForFolder('.tmp'),
  ],
  [
    'its claim cannot be verified',
    ['core.json', 'startup-claim.json'],
    'Startup claim release uncertain.',
    'Startup claim unavailable.',
    pipeHost,
    ({ claims }) => {
      claims.release = (): Promise<'ambiguous'> => {
        claims.identity = (): Promise<null> => Promise.resolve(null);
        return Promise.resolve('ambiguous');
      };
    },
  ],
  [
    'another start took the claim',
    ['core.json', 'startup-claim.json'],
    'Startup claim release uncertain.',
    'Startup claim unavailable.',
    pipeHost,
    ({ claims }) => {
      const release = claims.release;
      claims.release = async (handle): Promise<'ambiguous'> => {
        claims.release = release;
        await release(handle);
        await take(claims);
        return 'ambiguous';
      };
    },
  ],
];
test.each(rollbacks.filter(allowedOnWindows(/will not close/)))(
  'a failed start reports both failures and removes all it can when %s',
  async (_case, left, first, second, make, fail) => {
    const options = make();
    await fail(options);
    const cleanup: unknown = expect.stringContaining(second);
    const errors: unknown = expect.arrayContaining([
      expect.objectContaining({ message: first }),
      expect.objectContaining({ message: cleanup }),
    ]);
    await expect(publishCanopyDaemon(options)).rejects.toMatchObject({
      message: 'Daemon startup rollback failed.',
      errors,
    });
    expect(
      (await files())
        .map((name) => /\.(token|tmp)$/.exec(name)?.[1] ?? name)
        .sort(),
    ).toEqual(left);
    expect(await contend()).toBe(
      left.includes('startup-claim.json') ? 'held' : 'acquired',
    );
  },
);

test.each([false, true])(
  'a stop after publishing leaves shutdown to the host unless its deadline passed (%s)',
  async (expired) => {
    const options = pipeHost();
    const startup = new AbortController();
    const deadline = new AbortController();
    const { secureFiles } = options.platform;
    const move = secureFiles.rename.bind(secureFiles);
    secureFiles.rename = async (request): Promise<PlatformRenameResult> => {
      const result = await move(request);
      startup.abort();
      if (expired) deadline.abort();
      return result;
    };
    const starting = publishCanopyDaemon({
      ...options,
      signal: startup.signal,
      admitPublication: () => deadline.signal,
    });
    if (expired) await expect(starting).rejects.toThrow('aborted');
    else {
      const published = await starting;
      expect(await files()).toContain('core.json');
      await published.close();
    }
    expect(await files()).toEqual([]);
  },
);

posix(
  'shutdown keeps serving while another start holds the claim, and can be retried',
  async () => {
    const close = jest.fn(() => Promise.resolve());
    const options = pipeHost(close);
    const bound = await publishCanopyDaemon(options);
    const handle = await take(options.claims);
    await expect(bound.close()).rejects.toThrow('Startup claim unavailable');
    expect(close).not.toHaveBeenCalled();
    expect(await files()).toContain('core.json');
    await options.claims.release(handle);
    await bound.close();
    expect(await files()).toEqual([]);
  },
);

posix.each([
  ['a successor holds', false],
  ['a successor holds', true],
  ['nobody can verify', false],
  ['nobody can verify', true],
] as const)(
  'retrying a shutdown while %s the claim never cleans up under it (endpoint still open: %s)',
  async (situation, open) => {
    let failures = open ? 1 : 0;
    const options = pipeHost(() =>
      failures-- > 0 ? closeFails() : Promise.resolve(),
    );
    const bound = await publishCanopyDaemon(options);
    const release = options.claims.release.bind(options.claims);
    const identity = options.claims.identity.bind(options.claims);
    options.claims.release = async (handle): Promise<'ambiguous'> => {
      options.claims.release = release;
      if (situation === 'a successor holds') await release(handle);
      return 'ambiguous';
    };
    await expect(bound.close()).rejects.toThrow('release uncertain');
    const successor =
      situation === 'a successor holds'
        ? await take(options.claims)
        : undefined;
    if (!successor)
      options.claims.identity = (): Promise<null> => Promise.resolve(null);
    const published = await files();
    if (open) {
      await expect(bound.close()).rejects.toThrow('Startup claim unavailable');
      expect(await files()).toEqual(published);
      expect(published).toContain('core.json');
    } else await bound.close();
    options.claims.identity = identity;
    if (successor) expect(await release(successor)).toBe('released');
    await bound.close();
    expect(await files()).toEqual([]);
    expect(await contend()).toBe('acquired');
  },
);

posix(
  'shutdown removes the token even when the record cannot be removed',
  async () => {
    const bound = await publishCanopyDaemon(pipeHost());
    await rm(join(runtime, 'core.json'));
    await mkdir(join(runtime, 'core.json'));
    await expect(bound.close()).rejects.toThrow();
    expect(await files()).toEqual(['core.json']);
  },
);

(process.platform === 'win32'
  ? test.each(['pipe'])
  : test.each(['socket', 'pipe']))(
  'publishes on a %s under the claim it was handed, then releases it',
  async (kind) => {
    for (const handedBy of ['launcher', 'caller']) {
      const options = kind === 'pipe' ? pipeHost() : host();
      const claims =
        handedBy === 'launcher' ? claimPort('test-start') : options.claims;
      const handle = await take(claims);
      const heldClaim = { current: handle, released: false };
      const tryAcquire = jest.spyOn(options.claims, 'tryAcquire');
      const bound = await publishCanopyDaemon({
        ...options,
        ...(handedBy === 'launcher' ? { claimHandle: handle } : { heldClaim }),
      });
      expect(bound.descriptor.endpoint.kind).toBe(kind);
      expect(tryAcquire).not.toHaveBeenCalled();
      expect(heldClaim.released).toBe(handedBy === 'caller');
      expect(await claims.release(handle)).toBe('not_owner');
      expect(await contend()).toBe('acquired');
      await bound.close();
      expect(await files()).toEqual([]);
    }
  },
);

test('refuses a claim or launch it cannot trust before opening an endpoint', async () => {
  const options = pipeHost();
  const bind = jest.spyOn(options.platform.endpoints, 'bind');
  const tryAcquire = jest.spyOn(options.claims, 'tryAcquire');
  const held = { current: {}, released: false };
  const forged = {
    version: 1,
    dataRoot,
    claimId: randomUUID(),
    launcher: { pid: process.pid, startIdentity: 'launcher' },
  };
  for (const [fields, message] of [
    [{ claimHandle: {} }, 'Startup claim unavailable'],
    [{ claimHandle: forged }, 'Startup claim unavailable'],
    [{ heldClaim: { ...held, released: true } }, 'Startup claim unavailable'],
    [{ heldClaim: held, claimHandle: {} }, 'exclusive'],
    [{ dataRoot: 'relative' }, 'Explicit canonical'],
    [{ runtimeMode: 'test' }, 'Explicit canonical'],
  ] as const) {
    const launch = Object.assign({ ...options }, fields);
    await expect(publishCanopyDaemon(launch)).rejects.toThrow(message);
  }
  expect(bind).not.toHaveBeenCalled();
  expect(tryAcquire).not.toHaveBeenCalled();
  expect(await files()).toEqual([]);
});

posix(
  'writes nothing when another program owns the startup claim',
  async () => {
    const generated =
      '@canopy/core-runtime/storage/storage-ownership.generated';
    await jest.isolateModulesAsync(async () => {
      const actual: typeof StorageOwnership = jest.requireActual(generated);
      const rows = actual.STORAGE_OWNERSHIP.map((row) =>
        row.id === 'daemon_startup_claim'
          ? { ...row, transitionOwner: 'offline' }
          : row,
      );
      jest.doMock(generated, () => ({ ...actual, STORAGE_OWNERSHIP: rows }));
      const isolated: typeof RuntimeNode =
        await import('@canopy/core-runtime/node');
      await expect(isolated.publishCanopyDaemon(pipeHost())).rejects.toThrow(
        'daemon_startup_claim',
      );
    });
    await expect(stat(runtime)).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

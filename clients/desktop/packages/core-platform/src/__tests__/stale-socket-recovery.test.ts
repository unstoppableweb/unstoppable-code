import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPlatformEndpointServices,
  createPlatformServices,
} from '@canopy/core-platform';
import type {
  PlatformOperatingSystem,
  PlatformPipeEndpointServices,
  PlatformProcessInspection,
  PlatformSocketEndpointServices,
} from '@canopy/core-runtime';
import {
  publishCanopyDaemon,
  type CanopyDaemonPublicationOptions,
} from '@canopy/core-runtime/node';
import {
  createCanopyStartupClaimPort,
  type CanopyStartupGuardRecovery,
  type CanopyStartupProcessInspection,
} from '@canopy/core-transport/node';

const os: PlatformOperatingSystem =
  process.platform === 'win32'
    ? 'win32'
    : process.platform === 'darwin'
      ? 'darwin'
      : 'linux';
const posix = process.platform === 'win32' ? test.skip : test;
const CRASHED = { pid: 2_000_001, startIdentity: 'crashed-start' };
let dataRoot: string;
let socketPath: string;
// What the successor's claim port observes for the crashed claimant.
let crashed: CanopyStartupProcessInspection;
let descriptorOwner: PlatformProcessInspection;
beforeEach(async () => {
  dataRoot = await realpath(
    await mkdtemp(
      join(process.platform === 'win32' ? tmpdir() : '/tmp', 'c5d-'),
    ),
  );
  await mkdir(join(dataRoot, 'runtime'), { mode: 0o700 });
  crashed = { kind: 'dead' };
  descriptorOwner = { state: 'absent' };
});
afterEach(async () => {
  await rm(dataRoot, { recursive: true, force: true });
});

function host(): CanopyDaemonPublicationOptions {
  const claims = createCanopyStartupClaimPort({
    dataRoot,
    owner: { pid: process.pid, startIdentity: 'test-start' },
    inspectProcess: (pid) =>
      Promise.resolve(
        pid === CRASHED.pid
          ? crashed
          : { kind: 'alive', startIdentity: 'test-start' },
      ),
  });
  const platform = createPlatformServices(
    os,
    createPlatformEndpointServices(os, {
      validateStartupClaim: (claim) => claims.verify(claim),
    }),
  );
  return {
    platform: {
      ...platform,
      supervision: {
        ...platform.supervision,
        inspectProcess: () => Promise.resolve(descriptorOwner),
      },
    },
    claims,
    dataRoot,
    runtimeMode: 'dev',
    pid: process.pid,
    startIdentity: 'test-start',
    buildVersion: 'test',
    protocolRange: { min: 1, max: 1 },
  };
}

function socketHost(): CanopyDaemonPublicationOptions & {
  endpoints: PlatformSocketEndpointServices;
} {
  const options = host();
  const endpoints = options.platform.endpoints;
  if (endpoints.semantics !== 'filesystem-socket')
    throw new Error('Wrong endpoint family');
  return { ...options, endpoints };
}

/** A claimant that bound and then vanished: its claim and socket remain, no descriptor. */
async function crashAfterBind({ marked }: { marked: boolean }): Promise<void> {
  const claimant = createCanopyStartupClaimPort({
    dataRoot,
    owner: CRASHED,
    inspectProcess: () =>
      Promise.resolve({ kind: 'alive', startIdentity: CRASHED.startIdentity }),
  });
  const held = await claimant.tryAcquire();
  if (held.kind !== 'acquired') throw new Error('Claim unavailable');
  if (marked) expect(await claimant.markEndpointBind(held.handle)).toBe(true);
  await abandonSocket();
}

/** Leaves a bound, listener-less socket inode at the path, as a SIGKILLed owner would. */
async function abandonSocket(): Promise<void> {
  socketPath = socketHost().endpoints.address({
    dataRoot,
    endpointName: 'core',
  }).path;
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const pinned = join(dataRoot, 'runtime', 'pinned.sock');
  await link(socketPath, pinned);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rename(pinned, socketPath);
}

async function claimRecord(): Promise<unknown> {
  return JSON.parse(
    await readFile(join(dataRoot, 'runtime', 'startup-claim.json'), 'utf8'),
  );
}

posix(
  'a departed claimant that marked its bind leaves a socket the next start recovers',
  async () => {
    await crashAfterBind({ marked: true });
    const before = await lstat(socketPath, { bigint: true });
    // Pins the crashed inode so the successor's socket cannot reuse its number.
    await link(socketPath, join(dataRoot, 'crashed.sock'));
    const options = socketHost();
    const successor = await publishCanopyDaemon(options);
    try {
      expect(successor.descriptor.endpoint.path).toBe(socketPath);
      expect(successor.descriptor.socketIdentity?.inode).not.toBe(
        String(before.ino),
      );
      expect(
        JSON.parse(
          await readFile(join(dataRoot, 'runtime', 'core.json'), 'utf8'),
        ),
      ).toEqual(successor.descriptor);
    } finally {
      await successor.close();
    }
    expect(await readdir(join(dataRoot, 'runtime'))).toEqual([]);
  },
);

posix(
  'a changed start identity proves the claimant departed, like an absent pid',
  async () => {
    await crashAfterBind({ marked: true });
    crashed = { kind: 'alive', startIdentity: 'reused-pid' };
    const successor = await publishCanopyDaemon(socketHost());
    await successor.close();
  },
);

posix(
  'a socket with no descriptor and no claim held still fails closed',
  async () => {
    await abandonSocket();
    const before = await lstat(socketPath);
    await expect(publishCanopyDaemon(socketHost())).rejects.toThrow(
      'Stale owner unproven; offline repair required.',
    );
    expect((await lstat(socketPath)).ino).toBe(before.ino);
    expect(await readdir(join(dataRoot, 'runtime'))).toEqual(['core.sock']);
  },
);

posix(
  'a departed claim without a bind marker never vouches for a lingering socket',
  async () => {
    await crashAfterBind({ marked: false });
    const before = await lstat(socketPath);
    await expect(publishCanopyDaemon(socketHost())).rejects.toThrow(
      'Stale owner unproven; offline repair required.',
    );
    expect((await lstat(socketPath)).ino).toBe(before.ino);
  },
);

posix(
  'a departed claim without a bind marker leaves a foreign descriptor fail-closed',
  async () => {
    await crashAfterBind({ marked: false });
    await writeFile(
      join(dataRoot, 'runtime', 'core.json'),
      JSON.stringify({
        version: 1,
        pid: 2_000_002,
        startIdentity: 'older',
        endpoint: { kind: 'socket', path: socketPath },
        protocolRange: { min: 1, max: 1 },
        buildVersion: 'test',
        tokenRef: join(dataRoot, 'runtime', 'old.token'),
        socketIdentity: { device: '1', inode: '1' },
      }),
      { mode: 0o600 },
    );
    const before = await lstat(socketPath);
    await expect(publishCanopyDaemon(socketHost())).rejects.toThrow(
      'Foreign endpoint; offline repair required.',
    );
    expect((await lstat(socketPath)).ino).toBe(before.ino);
  },
);

posix.each<CanopyStartupProcessInspection>([
  { kind: 'unknown' },
  { kind: 'alive', startIdentity: CRASHED.startIdentity },
])(
  'a claim whose holder is live or unprovable is never recovered: %j',
  async (state) => {
    await crashAfterBind({ marked: true });
    crashed = state;
    const record = await claimRecord();
    const before = await lstat(socketPath);
    await expect(publishCanopyDaemon(socketHost())).rejects.toThrow(
      'Startup claim unavailable.',
    );
    expect((await lstat(socketPath)).ino).toBe(before.ino);
    expect(await claimRecord()).toEqual(record);
  },
);

posix(
  'a recovered claim still requires owner proof for a published descriptor',
  async () => {
    await crashAfterBind({ marked: true });
    const identity = await lstat(socketPath, { bigint: true });
    await writeFile(
      join(dataRoot, 'runtime', 'core.json'),
      JSON.stringify({
        version: 1,
        pid: 2_000_003,
        startIdentity: 'published',
        endpoint: { kind: 'socket', path: socketPath },
        protocolRange: { min: 1, max: 1 },
        buildVersion: 'test',
        tokenRef: join(dataRoot, 'runtime', 'old.token'),
        socketIdentity: {
          device: String(identity.dev),
          inode: String(identity.ino),
        },
      }),
      { mode: 0o600 },
    );
    descriptorOwner = { state: 'running', startIdentity: 'published' };
    await expect(publishCanopyDaemon(socketHost())).rejects.toThrow(
      'Stale owner unproven; offline repair required.',
    );
    expect((await lstat(socketPath, { bigint: true })).ino).toBe(identity.ino);
  },
);

posix.each([
  {
    failure: 'an ambiguous probe',
    message: 'Endpoint identity is ambiguous.',
    endpoints: (
      endpoints: PlatformSocketEndpointServices,
    ): PlatformSocketEndpointServices => ({
      ...endpoints,
      probe: () => Promise.resolve({ state: 'ambiguous', reason: 'lstat' }),
    }),
  },
  {
    failure: 'a changed identity at unlink',
    message: 'Stale endpoint changed.',
    endpoints: (
      endpoints: PlatformSocketEndpointServices,
    ): PlatformSocketEndpointServices => ({
      ...endpoints,
      unlinkStale: () => Promise.resolve('changed'),
    }),
  },
])('recovery fails closed on $failure', async ({ endpoints, message }) => {
  await crashAfterBind({ marked: true });
  const before = await lstat(socketPath);
  const options = socketHost();
  await expect(
    publishCanopyDaemon({
      ...options,
      platform: {
        ...options.platform,
        endpoints: endpoints(options.endpoints),
      },
    }),
  ).rejects.toThrow(message);
  expect((await lstat(socketPath)).ino).toBe(before.ino);
});

// CAN-7672: a pipe start replaces a claim whose owner the start identity proves
// departed. The pipe leaves no file behind, so nothing else needs recovering.
const PIPE = '\\\\.\\pipe\\c5d-test';
/** A pipe daemon killed before publication: its marked claim names it, no descriptor. */
async function strandPipeClaim(): Promise<string> {
  const claimant = createCanopyStartupClaimPort({
    dataRoot,
    owner: CRASHED,
    inspectProcess: () =>
      Promise.resolve({ kind: 'alive', startIdentity: CRASHED.startIdentity }),
  });
  const held = await claimant.tryAcquire();
  if (held.kind !== 'acquired') throw new Error('Claim unavailable');
  // A marker is harmless on a pipe: only the socket branch reads it.
  expect(await claimant.markEndpointBind(held.handle)).toBe(true);
  return readFile(join(dataRoot, 'runtime', 'startup-claim.json'), 'utf8');
}
function pipeHost(
  bind: PlatformPipeEndpointServices['bind'],
): CanopyDaemonPublicationOptions {
  const options = host();
  return {
    ...options,
    platform: {
      ...options.platform,
      endpoints: {
        semantics: 'first-instance-pipe',
        address: () => ({ kind: 'named-pipe', path: PIPE }),
        probe: () => Promise.resolve({ state: 'absent' }),
        bind,
      },
      secureFiles: {
        ...options.platform.secureFiles,
        permissionModel: 'windows-dacl',
        permissions: () => Promise.resolve({ state: 'private' }),
      },
    },
  };
}
function boundPipe(): ReturnType<PlatformPipeEndpointServices['bind']> {
  return Promise.resolve({
    kind: 'bound',
    listener: {
      address: { kind: 'named-pipe', path: PIPE },
      connections: async function* () {},
      close: () => Promise.resolve(),
    },
  });
}

test.each<CanopyStartupProcessInspection>([
  { kind: 'dead' },
  { kind: 'alive', startIdentity: 'reused-pid' },
])('a pipe start replaces a claim whose owner departed: %j', async (state) => {
  await strandPipeClaim();
  crashed = state;
  const options = pipeHost(boundPipe);
  const tryAcquire = jest.spyOn(options.claims, 'tryAcquire');
  const successor = await publishCanopyDaemon(options);
  try {
    expect(tryAcquire).toHaveBeenCalledWith(undefined, {
      recoverDeparted: true,
    });
    expect(successor.descriptor.endpoint).toEqual({
      kind: 'pipe',
      path: PIPE,
    });
    expect(
      JSON.parse(
        await readFile(join(dataRoot, 'runtime', 'core.json'), 'utf8'),
      ),
    ).toEqual(successor.descriptor);
  } finally {
    await successor.close();
  }
  expect(await readdir(join(dataRoot, 'runtime'))).toEqual([]);
});

test.each<CanopyStartupProcessInspection>([
  { kind: 'alive', startIdentity: CRASHED.startIdentity },
  { kind: 'unknown' },
])(
  'a pipe start never takes a claim whose owner is live or unprovable: %j',
  async (state) => {
    const record = await strandPipeClaim();
    crashed = state;
    const bind = jest.fn(boundPipe);
    await expect(publishCanopyDaemon(pipeHost(bind))).rejects.toThrow(
      'Startup claim unavailable.',
    );
    expect(bind).not.toHaveBeenCalled();
    expect(
      await readFile(join(dataRoot, 'runtime', 'startup-claim.json'), 'utf8'),
    ).toBe(record);
    expect(await readdir(join(dataRoot, 'runtime'))).toEqual([
      'startup-claim.json',
    ]);
  },
);

test('two starts recovering one departed claim: exactly one acquires it', async () => {
  await strandPipeClaim();
  const recoverers = [
    { pid: 2_000_010, startIdentity: 'first' },
    { pid: 2_000_011, startIdentity: 'second' },
  ].map((owner) =>
    createCanopyStartupClaimPort({
      dataRoot,
      owner,
      inspectProcess: (pid) =>
        Promise.resolve(
          pid === CRASHED.pid
            ? { kind: 'dead' }
            : {
                kind: 'alive',
                startIdentity: pid === 2_000_010 ? 'first' : 'second',
              },
        ),
    }),
  );
  const results = await Promise.all(
    recoverers.map((claims) =>
      claims.tryAcquire(undefined, { recoverDeparted: true }),
    ),
  );
  expect(results.map(({ kind }) => kind).sort()).toEqual(['acquired', 'held']);
  const winner = results.findIndex(({ kind }) => kind === 'acquired');
  const acquired = results[winner];
  if (acquired?.kind !== 'acquired') throw new Error('Claim unavailable');
  expect(await recoverers[winner]?.release(acquired.handle)).toBe('released');
  expect(await readdir(join(dataRoot, 'runtime'))).toEqual([]);
});

// CAN-8679 / CAN-7161: the startup guard names its holder, so one killed
// inside a guarded claim call no longer blocks every later start.
const GUARD = (): string => join(dataRoot, 'runtime', 'startup-claim.guard');
async function strandGuard(nonce = randomUUID()): Promise<string> {
  const text = JSON.stringify({
    version: 2,
    pid: CRASHED.pid,
    startIdentity: CRASHED.startIdentity,
    nonce,
    createdAt: new Date().toISOString(),
  });
  await writeFile(GUARD(), text, { mode: 0o600 });
  return text;
}
const successorClaims = (): CanopyDaemonPublicationOptions['claims'] =>
  host().claims;

test.each<CanopyStartupProcessInspection>([
  { kind: 'dead' },
  { kind: 'alive', startIdentity: 'reused-pid' },
])('a guard whose holder departed is reclaimed: %j', async (state) => {
  await strandGuard();
  crashed = state;
  const claims = successorClaims();
  const acquired = await claims.tryAcquire();
  if (acquired.kind !== 'acquired') throw new Error('Claim unavailable');
  expect(await claims.release(acquired.handle)).toBe('released');
  expect(await readdir(join(dataRoot, 'runtime'))).toEqual([]);
});

test('markers of reclaimers killed across every generation never block the next start', async () => {
  const key = randomUUID();
  await strandGuard(key);
  // Past the 64-attempt contention budget: each reclaimer died holding its marker.
  for (let generation = 0; generation <= 64; generation += 1)
    await writeFile(
      `${GUARD()}.reclaim-${key}-${generation}`,
      JSON.stringify({
        version: 2,
        pid: CRASHED.pid,
        startIdentity: CRASHED.startIdentity,
        nonce: randomUUID(),
        createdAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
  const claims = successorClaims();
  const acquired = await claims.tryAcquire();
  if (acquired.kind !== 'acquired') throw new Error('Claim unavailable');
  expect(await claims.release(acquired.handle)).toBe('released');
  expect(await readdir(join(dataRoot, 'runtime'))).toEqual([]);
});

test.each<[CanopyStartupProcessInspection, string]>([
  [{ kind: 'alive', startIdentity: CRASHED.startIdentity }, 'live'],
  [{ kind: 'unknown' }, 'unknown'],
])(
  'a guard whose holder is %j stays held as %s',
  async (state, guardHolder) => {
    const text = await strandGuard();
    crashed = state;
    expect(await successorClaims().tryAcquire()).toEqual({
      kind: 'ambiguous',
      cause: 'stale_guard',
      guardHolder,
    });
    expect(await readFile(GUARD(), 'utf8')).toBe(text);
  },
  10_000,
);

test('a kill before the claim release leaves only the departed claim to decide', async () => {
  const claimant = createCanopyStartupClaimPort({
    dataRoot,
    owner: CRASHED,
    inspectProcess: () =>
      Promise.resolve({ kind: 'alive', startIdentity: CRASHED.startIdentity }),
  });
  if ((await claimant.tryAcquire()).kind !== 'acquired')
    throw new Error('Claim unavailable');
  await strandGuard();
  const claims = successorClaims();
  // A caller that never replaces a departed owner still sees it ambiguous;
  // the guard is no longer what refuses it.
  expect(
    await claims.tryAcquire(undefined, { recoverDeparted: false }),
  ).toEqual({ kind: 'ambiguous' });
  expect(await readdir(join(dataRoot, 'runtime'))).toEqual([
    'startup-claim.json',
  ]);
  const acquired = await claims.tryAcquire(undefined, {
    recoverDeparted: true,
  });
  if (acquired.kind !== 'acquired') throw new Error('Claim unavailable');
  expect(await claims.release(acquired.handle)).toBe('released');
  expect(await readdir(join(dataRoot, 'runtime'))).toEqual([]);
});

// CAN-8679 D1 (c): a directory guard records no holder; it is reclaimed once
// 30 s old unless the claim record or daemon descriptor names a running owner.
let legacyGuardAtMs = 0;
async function plantLegacyGuard(): Promise<void> {
  await mkdir(GUARD(), { mode: 0o700 });
  // The clock is pinned to the guard's own times: filesystem and process
  // clocks can disagree by a tick (Windows), which would move the boundary.
  const stats = await lstat(GUARD(), { bigint: true });
  legacyGuardAtMs = Math.max(Number(stats.birthtimeMs), Number(stats.mtimeMs));
}
function legacyClaims(
  ageMs: number,
  recoveries: CanopyStartupGuardRecovery[] = [],
): CanopyDaemonPublicationOptions['claims'] {
  const nowMs = legacyGuardAtMs + ageMs;
  return createCanopyStartupClaimPort({
    dataRoot,
    owner: { pid: process.pid, startIdentity: 'test-start' },
    inspectProcess: (pid) =>
      Promise.resolve(
        pid === CRASHED.pid
          ? crashed
          : { kind: 'alive', startIdentity: 'test-start' },
      ),
    onGuardRecovered: (recovery) => recoveries.push(recovery),
    wallClockMs: () => nowMs,
  });
}
const crashedClaimRecord = (): string =>
  JSON.stringify({
    version: 1,
    dataRoot,
    claimId: randomUUID(),
    launcher: CRASHED,
    owner: CRASHED,
  });
const LEGACY_HELD = {
  kind: 'ambiguous',
  cause: 'stale_guard',
  guardHolder: 'legacy',
};

test('a directory guard from an older build waits and stays while under 30 s old', async () => {
  await plantLegacyGuard();
  expect(await legacyClaims(29_999).tryAcquire()).toEqual(LEGACY_HELD);
  expect((await lstat(GUARD())).isDirectory()).toBe(true);
}, 10_000);

test('an ownerless directory guard 30 s old is reclaimed', async () => {
  await plantLegacyGuard();
  const recoveries: CanopyStartupGuardRecovery[] = [];
  const claims = legacyClaims(30_000, recoveries);
  const acquired = await claims.tryAcquire();
  if (acquired.kind !== 'acquired') throw new Error('Claim unavailable');
  expect(recoveries).toEqual([{ format: 'legacy', proof: 'age_bound' }]);
  expect(await claims.release(acquired.handle)).toBe('released');
  expect(await readdir(join(dataRoot, 'runtime'))).toEqual([]);
});

test('an old directory guard whose claim owner departed is reclaimed', async () => {
  await plantLegacyGuard();
  await writeFile(
    join(dataRoot, 'runtime', 'startup-claim.json'),
    crashedClaimRecord(),
  );
  crashed = { kind: 'alive', startIdentity: 'reused-pid' };
  const claims = legacyClaims(60_000);
  const acquired = await claims.tryAcquire(undefined, {
    recoverDeparted: true,
  });
  if (acquired.kind !== 'acquired') throw new Error('Claim unavailable');
  expect(await claims.release(acquired.handle)).toBe('released');
  expect(await readdir(join(dataRoot, 'runtime'))).toEqual([]);
});

test.each<[string, CanopyStartupProcessInspection, string]>([
  [
    'claim owner is running',
    { kind: 'alive', startIdentity: CRASHED.startIdentity },
    'startup-claim.json',
  ],
  ['claim owner is uninspectable', { kind: 'unknown' }, 'startup-claim.json'],
  [
    'daemon descriptor owner is running',
    { kind: 'alive', startIdentity: CRASHED.startIdentity },
    'core.json',
  ],
  ['claim record is unparseable', { kind: 'dead' }, 'torn'],
])(
  'an old directory guard whose %s stays',
  async (_, state, evidence) => {
    await plantLegacyGuard();
    if (evidence === 'torn')
      await writeFile(
        join(dataRoot, 'runtime', 'startup-claim.json'),
        crashedClaimRecord().slice(0, 20),
      );
    else
      await writeFile(
        join(dataRoot, 'runtime', evidence),
        evidence === 'core.json'
          ? JSON.stringify({ version: 1, ...CRASHED })
          : crashedClaimRecord(),
      );
    crashed = state;
    expect(await legacyClaims(60_000).tryAcquire()).toEqual(LEGACY_HELD);
    expect((await lstat(GUARD())).isDirectory()).toBe(true);
  },
  10_000,
);

test('an older build cannot take a guard a current build holds', async () => {
  const recordPath = join(dataRoot, 'runtime', 'startup-claim.json');
  let guardHeld = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    guardHeld = resolve;
  });
  let finish = (): void => undefined;
  const resume = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const original = fsPromises.lstat;
  // The claim record is looked up only under the guard: pause there.
  const reads = jest
    .spyOn(fsPromises, 'lstat')
    .mockImplementation(async (path, options) => {
      if (path === recordPath) {
        guardHeld();
        await resume;
      }
      return original(path, options);
    });
  try {
    const claims = successorClaims();
    const acquiring = claims.tryAcquire();
    await held;
    expect(JSON.parse(await readFile(GUARD(), 'utf8'))).toMatchObject({
      version: 2,
      pid: process.pid,
      startIdentity: 'test-start',
    });
    // Older builds take the guard with mkdir.
    await expect(mkdir(GUARD(), { mode: 0o700 })).rejects.toMatchObject({
      code: 'EEXIST',
    });
    finish();
    const acquired = await acquiring;
    if (acquired.kind !== 'acquired') throw new Error('Claim unavailable');
    expect(await claims.release(acquired.handle)).toBe('released');
    expect(await readdir(join(dataRoot, 'runtime'))).toEqual([]);
  } finally {
    finish();
    reads.mockRestore();
  }
});

/**
 * A daemon killed inside its post-publication claim release (CAN-7161): its
 * token and descriptor are published, and its marked claim and guard remain.
 */
async function crashAfterPublication(): Promise<string> {
  await crashAfterBind({ marked: true });
  const identity = await lstat(socketPath, { bigint: true });
  const tokenRef = join(dataRoot, 'runtime', `core-${randomUUID()}.token`);
  await writeFile(tokenRef, 'departed-secret', { mode: 0o600 });
  await writeFile(
    join(dataRoot, 'runtime', 'core.json'),
    JSON.stringify({
      version: 1,
      secureStorageLayout: 'nested-v1',
      pid: CRASHED.pid,
      startIdentity: CRASHED.startIdentity,
      endpoint: { kind: 'socket', path: socketPath },
      protocolRange: { min: 1, max: 1 },
      buildVersion: 'test',
      tokenRef,
      socketIdentity: {
        device: String(identity.dev),
        inode: String(identity.ino),
      },
    }),
    { mode: 0o600 },
  );
  await strandGuard();
  return tokenRef;
}

posix(
  'a kill before the guard release leaves a published endpoint the next start replaces',
  async () => {
    const departedToken = await crashAfterPublication();
    // Publication released the claim record; the kill landed before the guard.
    await rm(join(dataRoot, 'runtime', 'startup-claim.json'));
    const successor = await publishCanopyDaemon(socketHost());
    await successor.close();
    await expect(lstat(departedToken)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await readdir(join(dataRoot, 'runtime'))).toEqual([]);
  },
);

posix(
  'a kill before the claim release leaves a guard and claim the next start recovers',
  async () => {
    const departedToken = await crashAfterPublication();
    const options = socketHost();
    const successor = await publishCanopyDaemon(options);
    try {
      expect(
        JSON.parse(
          await readFile(join(dataRoot, 'runtime', 'core.json'), 'utf8'),
        ),
      ).toEqual(successor.descriptor);
      expect(successor.descriptor.tokenRef).not.toBe(departedToken);
      await expect(lstat(departedToken)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await successor.close();
    }
    expect(await readdir(join(dataRoot, 'runtime'))).toEqual([]);
  },
);

posix(
  'after a kill before the claim release, the published descriptor still decides the socket',
  async () => {
    const departedToken = await crashAfterPublication();
    const before = await lstat(socketPath);
    // The bind marker alone would vouch for the socket; the descriptor's live
    // owner must still refuse it, so the fixture takes the published path.
    descriptorOwner = {
      state: 'running',
      startIdentity: CRASHED.startIdentity,
    };
    await expect(publishCanopyDaemon(socketHost())).rejects.toThrow(
      'Stale owner unproven; offline repair required.',
    );
    expect((await lstat(socketPath)).ino).toBe(before.ino);
    expect((await lstat(departedToken)).isFile()).toBe(true);
  },
);

posix(
  'publication recovers an abandoned device-remapped socket and closes normally',
  async () => {
    await abandonSocket();
    const identity = await lstat(socketPath, { bigint: true });
    await writeFile(
      join(dataRoot, 'runtime', 'core.json'),
      JSON.stringify({
        version: 1,
        pid: 2000002,
        startIdentity: 'before-boot',
        endpoint: { kind: 'socket', path: socketPath },
        protocolRange: { min: 1, max: 1 },
        buildVersion: 'test',
        tokenRef: join(dataRoot, 'runtime', 'old.token'),
        socketIdentity: { device: '999999999999', inode: String(identity.ino) },
      }),
      { mode: 0o600 },
    );
    const base = socketHost();
    const successor = await publishCanopyDaemon({
      ...base,
      platform: {
        ...base.platform,
        supervision: {
          ...base.platform.supervision,
          bootRelation: () => Promise.resolve('before_boot'),
        },
      },
    });
    await successor.close();
    expect(await readdir(join(dataRoot, 'runtime'))).toEqual([]);
  },
);

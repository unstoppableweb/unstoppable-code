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
import { setTimeout as delay } from 'node:timers/promises';
import {
  createPlatformEndpointServices,
  createPlatformServices,
} from '@canopy/core-platform';
import type { PlatformSocketEndpointServices } from '@canopy/core-runtime';
import {
  publishCanopyDaemon,
  type CanopyDaemonPublicationOptions,
} from '@canopy/core-runtime/node';
import {
  createCanopyStartupClaimPort,
  type CanopyStartupClaimPort,
  type CanopyStartupProcessInspection,
} from '@canopy/core-transport/node';

const windows = process.platform === 'win32';
const os = windows
  ? 'win32'
  : process.platform === 'darwin'
    ? 'darwin'
    : 'linux';
const CRASHED = { pid: 2_000_001, startIdentity: 'crashed-start' };
const SELF = { pid: process.pid, startIdentity: 'test-start' };
const running: CanopyStartupProcessInspection = {
  kind: 'alive',
  startIdentity: CRASHED.startIdentity,
};
const reused: CanopyStartupProcessInspection = {
  kind: 'alive',
  startIdentity: 'reused-pid',
};

type Inspect = (
  signal?: AbortSignal,
) => Promise<CanopyStartupProcessInspection>;
const cutOff: Inspect = (signal) =>
  new Promise((_resolve, reject) =>
    signal?.addEventListener('abort', () => reject(new Error('Cut off.'))),
  );
const runningThen = (next: Inspect): Inspect => {
  let checked = false;
  return (signal) => {
    if (checked) return next(signal);
    checked = true;
    return Promise.resolve(running);
  };
};

let dataRoot: string;
let crashed: CanopyStartupProcessInspection | Inspect;
let recordOwnerRuns: boolean;
let beforeBoot: boolean;
let nowMs: number;
let sockets: Partial<PlatformSocketEndpointServices>;
const at = (name: string): string => join(dataRoot, 'runtime', name);
const files = (): Promise<string[]> => readdir(at(''));

beforeEach(async () => {
  dataRoot = await realpath(
    await mkdtemp(join(windows ? tmpdir() : '/tmp', 'c5d-')),
  );
  await mkdir(at(''), { mode: 0o700 });
  crashed = { kind: 'dead' };
  recordOwnerRuns = false;
  beforeBoot = false;
  nowMs = Date.now();
  sockets = {};
});
afterEach(() => rm(dataRoot, { recursive: true, force: true }));

const claimPort = (owner = SELF): CanopyStartupClaimPort =>
  createCanopyStartupClaimPort({
    dataRoot,
    owner,
    inspectProcess: async (pid, signal) => {
      if (pid !== CRASHED.pid)
        return { kind: 'alive', startIdentity: SELF.startIdentity };
      return typeof crashed === 'function' ? crashed(signal) : crashed;
    },
    wallClockMs: () => nowMs,
  });

function host(kind: string): CanopyDaemonPublicationOptions {
  const claims = claimPort();
  const platform = createPlatformServices(
    os,
    createPlatformEndpointServices(os, {
      validateStartupClaim: (claim) => claims.verify(claim),
    }),
  );
  const pipe = { kind: 'named-pipe', path: '\\\\.\\pipe\\c5d-test' } as const;
  const { endpoints } = platform;
  return {
    platform: {
      ...platform,
      ...(kind === 'pipe'
        ? {
            endpoints: {
              semantics: 'first-instance-pipe',
              address: () => pipe,
              probe: () => Promise.resolve({ state: 'absent' }),
              bind: () =>
                Promise.resolve({
                  kind: 'bound',
                  listener: {
                    address: pipe,
                    async *connections() {},
                    close: () => Promise.resolve(),
                  },
                }),
            },
            secureFiles: {
              ...platform.secureFiles,
              permissionModel: 'windows-dacl',
              permissions: () => Promise.resolve({ state: 'private' }),
            },
          }
        : endpoints.semantics === 'filesystem-socket' && {
            endpoints: { ...endpoints, ...sockets },
          }),
      supervision: {
        ...platform.supervision,
        inspectProcess: () =>
          Promise.resolve(
            recordOwnerRuns
              ? {
                  state: 'running',
                  startIdentity: CRASHED.startIdentity,
                  processGroupId: 1,
                  executablePath: '/daemon',
                }
              : { state: 'absent' },
          ),
        bootRelation: () =>
          Promise.resolve(beforeBoot ? 'before_boot' : 'unknown'),
      },
    },
    claims,
    dataRoot,
    runtimeMode: 'dev',
    ...SELF,
    buildVersion: 'test',
    protocolRange: { min: 1, max: 1 },
  };
}

async function leaveClaim(bound = true): Promise<void> {
  const state = crashed;
  crashed = running;
  const claimant = claimPort(CRASHED);
  const held = await claimant.tryAcquire();
  if (held.kind !== 'acquired') throw new Error('Claim unavailable');
  if (bound) expect(await claimant.markEndpointBind(held.handle)).toBe(true);
  crashed = state;
}
async function leaveSocket(): Promise<void> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(at('core.sock'), resolve));
  await link(at('core.sock'), at('pinned.sock'));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rename(at('pinned.sock'), at('core.sock'));
}
async function leaveRecord(identity: object = {}): Promise<void> {
  const { dev, ino } = await lstat(at('core.sock'), { bigint: true });
  const tokenRef = at(`core-${randomUUID()}.token`);
  await writeFile(tokenRef, 'departed-secret', { mode: 0o600 });
  await writeFile(
    at('core.json'),
    JSON.stringify({
      version: 1,
      ...CRASHED,
      endpoint: { kind: 'socket', path: at('core.sock') },
      protocolRange: { min: 1, max: 1 },
      buildVersion: 'test',
      tokenRef,
      socketIdentity: { device: String(dev), inode: String(ino), ...identity },
    }),
    { mode: 0o600 },
  );
}
const GUARD = 'startup-claim.guard';
const leaveGuard = (name = GUARD, nonce = randomUUID()): Promise<void> =>
  writeFile(
    at(name),
    JSON.stringify({
      version: 2,
      ...CRASHED,
      nonce,
      createdAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
async function leaveOldGuard(ageMs: number): Promise<void> {
  await mkdir(at(GUARD), { mode: 0o700 });
  const { birthtimeMs, mtimeMs } = await lstat(at(GUARD), { bigint: true });
  nowMs = Math.max(Number(birthtimeMs), Number(mtimeMs)) + ageMs;
}
const leaveOldClaim = (length?: number): Promise<void> =>
  writeFile(
    at('startup-claim.json'),
    JSON.stringify({
      version: 1,
      dataRoot,
      claimId: randomUUID(),
      launcher: CRASHED,
      owner: CRASHED,
    }).slice(0, length),
  );

const on = (kind: string): typeof test =>
  kind === 'socket' && windows ? test.skip : test;
const left = async (): Promise<Record<string, string>> => {
  const found: Record<string, string> = {};
  for (const name of await files()) {
    const entry = await lstat(at(name));
    found[name] = entry.isFile()
      ? await readFile(at(name), 'utf8')
      : String(entry.ino);
  }
  return found;
};

for (const [kind, title, leave] of [
  [
    'socket',
    'was killed after binding',
    (): Promise<void> => leaveClaim().then(leaveSocket),
  ],
  [
    'socket',
    'was killed after binding and lost its PID to another process',
    (): Promise<void> => {
      crashed = reused;
      return leaveClaim().then(leaveSocket);
    },
  ],
  [
    'socket',
    'was killed after publishing, holding its claim',
    async (): Promise<void> => {
      await leaveClaim();
      await leaveSocket();
      await leaveRecord();
      await leaveGuard();
    },
  ],
  [
    'socket',
    'was killed after publishing, claim already released',
    async (): Promise<void> => {
      await leaveSocket();
      await leaveRecord();
      await leaveGuard();
    },
  ],
  [
    'socket',
    'ran before a reboot that renumbered the disk',
    async (): Promise<void> => {
      beforeBoot = true;
      await leaveSocket();
      await leaveRecord({ device: '999999999999' });
    },
  ],
  ['pipe', 'was killed holding its claim', leaveClaim],
  [
    'pipe',
    'was killed holding its claim and lost its PID to another process',
    (): Promise<void> => {
      crashed = reused;
      return leaveClaim();
    },
  ],
  ['pipe', 'was killed holding the guard', leaveGuard],
  [
    'pipe',
    'was killed holding the guard and lost its PID to another process',
    (): Promise<void> => {
      crashed = reused;
      return leaveGuard();
    },
  ],
  [
    'pipe',
    'was killed, as was everyone who tried to recover it',
    async (): Promise<void> => {
      const key = randomUUID();
      await leaveGuard(GUARD, key);
      for (let generation = 0; generation <= 64; generation += 1)
        await leaveGuard(`${GUARD}.reclaim-${key}-${generation}`);
    },
  ],
  [
    'pipe',
    'was an older build killed 30 seconds ago',
    (): Promise<void> => leaveOldGuard(30_000),
  ],
  [
    'pipe',
    'was an older build killed holding its claim',
    async (): Promise<void> => {
      crashed = reused;
      await leaveOldGuard(60_000);
      await leaveOldClaim();
    },
  ],
] as const)
  on(kind)(
    `starts on a ${kind} after a daemon that ${title}, and leaves nothing behind`,
    async () => {
      await leave();
      const before = await left();
      if (kind === 'socket')
        await link(at('core.sock'), join(dataRoot, 'crashed.sock'));
      const successor = await publishCanopyDaemon(host(kind));
      try {
        expect(successor.descriptor.endpoint.kind).toBe(kind);
        expect(JSON.parse((await left())['core.json'] ?? '')).toEqual(
          successor.descriptor,
        );
        expect((await left())['core.sock']).not.toBe(
          before['core.sock'] ?? 'none',
        );
      } finally {
        await successor.close();
      }
      expect(await files()).toEqual([]);
    },
  );

const unproven = 'Stale owner unproven; offline repair required.';
const claimed = 'Startup claim unavailable.';
for (const [kind, title, message, leave] of [
  ['socket', 'nobody claimed', unproven, leaveSocket],
  [
    'socket',
    'its dead claimant never bound',
    unproven,
    (): Promise<void> => leaveClaim(false).then(leaveSocket),
  ],
  [
    'socket',
    'belongs to neither the dead claimant nor the last record',
    'Foreign endpoint; offline repair required.',
    async (): Promise<void> => {
      await leaveClaim(false);
      await leaveSocket();
      await leaveRecord({ device: '1', inode: '1' });
    },
  ],
  [
    'socket',
    'a running daemon published',
    unproven,
    async (): Promise<void> => {
      recordOwnerRuns = true;
      await leaveClaim();
      await leaveSocket();
      await leaveRecord();
      await leaveGuard();
    },
  ],
  [
    'socket',
    'cannot be probed',
    'Endpoint identity is ambiguous.',
    async (): Promise<void> => {
      sockets.probe = (): Promise<{ state: 'ambiguous'; reason: string }> =>
        Promise.resolve({ state: 'ambiguous', reason: 'lstat' });
      await leaveClaim();
      await leaveSocket();
    },
  ],
  [
    'socket',
    'changed at the last moment',
    'Stale endpoint changed.',
    async (): Promise<void> => {
      sockets.unlinkStale = (): Promise<'changed'> =>
        Promise.resolve('changed');
      await leaveClaim();
      await leaveSocket();
    },
  ],
  ...(['socket', 'pipe'] as const).flatMap((kind) =>
    (
      [
        ['a running start has claimed', running],
        ['a start it cannot inspect has claimed', { kind: 'unknown' }],
      ] as const
    ).map(
      ([title, state]) =>
        [
          kind,
          title,
          claimed,
          async (): Promise<void> => {
            crashed = state;
            await leaveClaim();
            if (kind === 'socket') await leaveSocket();
          },
        ] as const,
    ),
  ),
] as const)
  on(kind)(`never takes a ${kind} that ${title}`, async () => {
    await leave();
    const recoverable =
      message === claimed ? [] : ['startup-claim.json', GUARD];
    const before = await left();
    await expect(publishCanopyDaemon(host(kind))).rejects.toThrow(message);
    for (const name of recoverable) delete before[name];
    expect(await left()).toEqual(before);
  });

test('two starts recovering the same dead claim: exactly one gets it', async () => {
  await leaveClaim();
  const starts = [claimPort(), claimPort()];
  const results = await Promise.all(
    starts.map((claims) =>
      claims.tryAcquire(undefined, { recoverDeparted: true }),
    ),
  );
  expect(results.map(({ kind }) => kind).sort()).toEqual(['acquired', 'held']);
  for (const [index, result] of results.entries())
    if (result.kind === 'acquired')
      expect(await starts[index]?.release(result.handle)).toBe('released');
  expect(await files()).toEqual([]);
});

test('clears a dead guard but leaves a dead claim to starts allowed to recover it', async () => {
  await leaveClaim();
  await leaveGuard();
  expect(
    await claimPort().tryAcquire(undefined, { recoverDeparted: false }),
  ).toEqual({ kind: 'ambiguous' });
  expect(await files()).toEqual(['startup-claim.json']);
});

test.each<
  [
    string,
    string,
    CanopyStartupProcessInspection | (() => Inspect),
    () => unknown,
  ]
>([
  ['a running start', 'live', running, leaveGuard],
  [
    'a running start whose next check runs out of time',
    'live',
    (): Inspect => runningThen(cutOff),
    leaveGuard,
  ],
  [
    'a start whose only check runs out of time',
    'unchecked',
    (): Inspect => cutOff,
    leaveGuard,
  ],
  ['a start it cannot inspect', 'unknown', { kind: 'unknown' }, leaveGuard],
  [
    'a running start it can no longer inspect',
    'unknown',
    (): Inspect => runningThen(() => Promise.resolve({ kind: 'unknown' })),
    leaveGuard,
  ],
  [
    'an older build for under 30 seconds',
    'legacy',
    { kind: 'dead' },
    (): Promise<void> => leaveOldGuard(29_999),
  ],
  [
    'an older build whose claimant runs',
    'legacy',
    running,
    (): Promise<void> => leaveOldGuard(60_000).then(() => leaveOldClaim()),
  ],
  [
    'an older build whose claimant it cannot inspect',
    'legacy',
    { kind: 'unknown' },
    (): Promise<void> => leaveOldGuard(60_000).then(() => leaveOldClaim()),
  ],
  [
    'an older build whose claim is cut short',
    'legacy',
    { kind: 'dead' },
    (): Promise<void> => leaveOldGuard(60_000).then(() => leaveOldClaim(20)),
  ],
  [
    'an older build whose daemon runs',
    'legacy',
    running,
    async (): Promise<void> => {
      await leaveOldGuard(60_000);
      await writeFile(
        at('core.json'),
        JSON.stringify({ version: 1, ...CRASHED }),
      );
    },
  ],
])(
  'waits for a guard held by %s, and leaves it there',
  async (_case, guardHolder, state, leave) => {
    await leave();
    crashed = typeof state === 'function' ? state() : state;
    const before = await left();
    expect(await claimPort().tryAcquire()).toEqual({
      kind: 'ambiguous',
      cause: 'stale_guard',
      guardHolder,
    });
    expect(await left()).toEqual(before);
  },
  10_000,
);

test('a guard seen held by a running start says nothing about the next guard', async () => {
  await leaveGuard();
  crashed = runningThen(cutOff);
  const waiting = claimPort().tryAcquire();
  await delay(300);
  await leaveGuard('next');
  await rename(at('next'), at(GUARD));
  expect(await waiting).toMatchObject({
    kind: 'ambiguous',
    guardHolder: 'unchecked',
  });
  expect(await files()).toEqual([GUARD]);
}, 10_000);

test('an older build cannot take a guard this build holds', async () => {
  const guarded = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const original = fsPromises.lstat;
  const reads = jest
    .spyOn(fsPromises, 'lstat')
    .mockImplementation(async (path, options) => {
      if (path === at('startup-claim.json')) {
        guarded.resolve();
        await resume.promise;
      }
      return original(path, options);
    });
  try {
    const acquiring = claimPort().tryAcquire();
    await guarded.promise;
    expect(JSON.parse(await readFile(at(GUARD), 'utf8'))).toMatchObject({
      version: 2,
      ...SELF,
    });
    await expect(mkdir(at(GUARD))).rejects.toMatchObject({ code: 'EEXIST' });
    resume.resolve();
    expect((await acquiring).kind).toBe('acquired');
  } finally {
    resume.resolve();
    reads.mockRestore();
  }
});

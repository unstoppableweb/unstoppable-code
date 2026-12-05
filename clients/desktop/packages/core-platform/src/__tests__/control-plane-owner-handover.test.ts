import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CanopyClient } from '@canopy/core-client';
import {
  connectCanopyClient,
  createDaemonOwnerCredential,
} from '@canopy/core-client/node';
import {
  createCanopyDesktopPeerProof,
  createCanopyOwnerProof,
} from '@canopy/core-transport';
import {
  CANOPY_RUNTIME_QUERY_DEFINITIONS,
  createCanopyDispatcher,
  createCanopyRuntime,
  type CanopyDispatcher,
  type CanopyRuntime,
  type CanopyRuntimeQueries,
  type CanopyRuntimeStreams,
  type PlatformEndpointListener,
  type PlatformUnixSocketAddress,
} from '@canopy/core-runtime';
import {
  createCanopyOwnerHandover,
  serveCanopyDaemonControlPlane,
  type CanopyControlConnectionIdentity,
  type CanopyOwnerHandover,
  type CanopyOwnerProcessState,
} from '@canopy/core-runtime/node';
import {
  CORE_RUNTIME_CLAIM_OWNER_CODES,
  CORE_RUNTIME_OWNER_INSTRUCTIONS,
} from '@canopy/protocol/canopy-core';
import { createPlatformEndpointServices, loadSocketPeer } from '../index';

const posix = process.platform === 'win32' ? describe.skip : describe;
const OS = process.platform === 'darwin' ? 'darwin' : 'linux';
const ROOT = resolve(__dirname, '../../../..');
const AUTH = { secret: 'socket-secret', dataRootHash: '0'.repeat(64) };
const DEFINITIONS = {
  queries: CANOPY_RUNTIME_QUERY_DEFINITIONS,
  instructions: CORE_RUNTIME_OWNER_INSTRUCTIONS,
  streams: {},
};
const UID = process.getuid?.() ?? 0;
const DEAD_OWNER = { pid: 2 ** 22 + 17, startIdentity: 'gone' };

let directory = '';
let sockets = 0;
const teardown: (() => Promise<unknown>)[] = [];

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'handover-')));
});
afterEach(async () => {
  for (const step of teardown.splice(0).reverse())
    await step().catch(() => undefined);
  await rm(directory, { recursive: true, force: true });
});

/** The owned-child addon, built only when absent. */
function ownedChildAddon(): string {
  const addon = join(
    ROOT,
    '.cache/native-owned-child',
    `${OS}-${process.arch}`,
    'core-owned-child.node',
  );
  if (!existsSync(addon))
    execFileSync(
      process.execPath,
      [join(ROOT, 'scripts/build-owned-child.mjs')],
      {
        cwd: ROOT,
      },
    );
  return addon;
}

async function bindListener(): Promise<
  PlatformEndpointListener<PlatformUnixSocketAddress>
> {
  const endpoints = createPlatformEndpointServices(OS);
  if (endpoints.semantics !== 'filesystem-socket')
    throw new Error('Unix sockets required.');
  const bound = await endpoints.bind({
    kind: 'unix-socket',
    path: join(directory, `${(sockets += 1)}.sock`),
  });
  if (bound.kind !== 'bound') throw new Error('Socket in use.');
  teardown.push(() => bound.listener.close());
  return bound.listener;
}

type Kernel = CanopyRuntime<
  CanopyDispatcher<
    CanopyRuntimeQueries,
    Record<never, never>,
    CanopyRuntimeStreams
  >
>;

async function startedKernel(): Promise<Kernel> {
  const runtime = createCanopyRuntime({
    profile: 'core',
    identity: { runtimeId: 'runtime', hostId: 'host', authorityId: null },
    definitions: { queries: {}, instructions: {}, streams: {} },
    owners: [],
    services: [],
    principalFor: () => 'interface',
    phaseDeadlineMs: 1_000,
    createDispatcher: (input) =>
      createCanopyDispatcher({
        profile: input.profile,
        definitions: input.definitions,
        handlers: { ...input.runtimeHandlers, instructions: {} },
      }),
  });
  await runtime.start();
  teardown.push(() => runtime.shutdown('test'));
  return runtime;
}

async function controlPlane(options: {
  readonly handover?: CanopyOwnerHandover;
  readonly socketPeer?: (fd: number) => { uid: number; pid: number } | null;
}): Promise<{ path: string; identities: CanopyControlConnectionIdentity[] }> {
  const listener = await bindListener();
  const runtime = await startedKernel();
  const identities: CanopyControlConnectionIdentity[] = [];
  const plane = serveCanopyDaemonControlPlane({
    binding: { listener, auth: AUTH },
    dispatcher: runtime.dispatcher,
    operations: runtime.operations,
    callerFor: (identity) => {
      identities.push(identity);
      return {
        principalId: 'local-user',
        clientInstanceId:
          identity.lease?.clientInstanceId ?? identity.connectionId,
        authorityId: 'local',
        interfaceKind: 'test',
        grants: ['core.runtime.read', 'core.client.manage'],
      };
    },
    ...(options.handover && {
      ownerProof: options.handover.verifier,
      ownerHandover: options.handover,
    }),
    ...(options.socketPeer && { socketPeer: options.socketPeer }),
    buildVersion: '0.0.0-test',
    idleGrace: { graceMs: 30_000 },
    onIdle: () => undefined,
  });
  teardown.push(() => plane.close());
  return { path: listener.address.path, identities };
}

async function client(
  path: string,
  ownerProof?: (connectionId: string) => string,
  desktopPeerProof?: (connectionId: string) => string,
): Promise<
  CanopyClient<
    typeof CANOPY_RUNTIME_QUERY_DEFINITIONS,
    typeof CORE_RUNTIME_OWNER_INSTRUCTIONS
  >
> {
  const connected = await connectCanopyClient({
    endpoint: { kind: 'socket', path, auth: AUTH },
    clientName: 'handover-test',
    clientVersion: '0',
    definitions: DEFINITIONS,
    ...(ownerProof && { ownerProof }),
    ...(desktopPeerProof && { desktopPeerProof }),
  });
  teardown.push(() => connected.close());
  return connected;
}

function handover(
  owner: { pid: number; startIdentity: string },
  inspect: (pid: number) => CanopyOwnerProcessState,
): { readonly subject: CanopyOwnerHandover; readonly secret: Buffer } {
  const secret = randomBytes(32);
  const subject = createCanopyOwnerHandover({
    secret,
    dataRootHash: AUTH.dataRootHash,
    owner,
    uid: UID,
    inspectProcess: (pid) => Promise.resolve(inspect(pid)),
  });
  teardown.push(() => Promise.resolve(subject.dispose()));
  return { subject, secret };
}

const running = (pid: number): CanopyOwnerProcessState =>
  pid === process.pid
    ? { state: 'running', startIdentity: 'this-test' }
    : { state: 'absent' };

posix('daemon owner handover over a socket (CAN-6986)', () => {
  it('reads the kernel peer credentials of a real socket', async () => {
    const read = loadSocketPeer(OS, ownedChildAddon());
    const seen: ({ uid: number; pid: number } | null)[] = [];
    const daemon = await controlPlane({
      handover: handover(DEAD_OWNER, running).subject,
      socketPeer: (fd) => {
        const peer = read(fd);
        seen.push(peer);
        return peer;
      },
    });
    const reopened = await client(daemon.path);
    await reopened.instruction('core.runtime.claimOwner', {
      secret: randomBytes(32).toString('hex'),
    });

    expect(seen).toContainEqual({ uid: UID, pid: process.pid });
  });

  it('a reopened app takes over a dead owner, then proves the new secret', async () => {
    const { subject, secret } = handover(DEAD_OWNER, running);
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const next = randomBytes(32);
    const reopened = await client(daemon.path);
    expect(reopened.manifest.has('operations', 'core.runtime.claimOwner')).toBe(
      true,
    );

    expect(
      await reopened.instruction('core.runtime.claimOwner', {
        secret: next.toString('hex'),
      }),
    ).toEqual({ ownerGeneration: 1 });
    const owner = await client(daemon.path, (id) =>
      createCanopyOwnerProof(next, id, AUTH.dataRootHash),
    );
    await owner.query('core.runtime.health.get', {});
    expect(owner.manifest.has('operations', 'core.runtime.claimOwner')).toBe(
      false,
    );
    expect(daemon.identities.some((identity) => identity.owner)).toBe(true);
    await expect(
      client(daemon.path, (id) =>
        createCanopyOwnerProof(secret, id, AUTH.dataRootHash),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unauthenticated' } });
  });

  it("after a takeover, only the new owner's secret proves the launching desktop's peer (CAN-8885)", async () => {
    const { subject, secret } = handover(DEAD_OWNER, running);
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const next = randomBytes(32);
    const reopened = await client(daemon.path);
    expect(
      await reopened.instruction('core.runtime.claimOwner', {
        secret: next.toString('hex'),
      }),
    ).toEqual({ ownerGeneration: 1 });
    const peerOf = async (ownerSecret: Buffer): Promise<boolean> => {
      const before = daemon.identities.length;
      const connected = await client(daemon.path, undefined, (id) =>
        createCanopyDesktopPeerProof(ownerSecret, id, AUTH.dataRootHash),
      );
      await connected.query('core.runtime.health.get', {});
      return daemon.identities.slice(before).some((identity) => identity.peer);
    };
    // The daemon grants the worktree hook pause only to a proven peer, so the
    // old desktop's sessions lose it and the new owner's gain it.
    expect(await peerOf(next)).toBe(true);
    expect(await peerOf(secret)).toBe(false);
  });

  it('a live owner keeps its session and its secret', async () => {
    const live = { pid: process.pid, startIdentity: 'this-test' };
    const { subject, secret } = handover(live, running);
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const owner = await client(daemon.path, (id) =>
      createCanopyOwnerProof(secret, id, AUTH.dataRootHash),
    );
    const reopened = await client(daemon.path);

    await expect(
      reopened.instruction('core.runtime.claimOwner', {
        secret: randomBytes(32).toString('hex'),
      }),
    ).rejects.toMatchObject({
      payload: { code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive },
    });
    await owner.query('core.runtime.health.get', {});
    expect(owner.signal.aborted).toBe(false);
  });

  it('refuses another user, and a socket whose credentials could not be read', async () => {
    const readers: (() => { uid: number; pid: number } | null)[] = [
      (): { uid: number; pid: number } => ({ uid: UID + 1, pid: process.pid }),
      (): null => null,
    ];
    for (const socketPeer of readers) {
      const daemon = await controlPlane({
        handover: handover(DEAD_OWNER, running).subject,
        socketPeer,
      });
      const other = await client(daemon.path);
      await expect(
        other.instruction('core.runtime.claimOwner', {
          secret: randomBytes(32).toString('hex'),
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'permission_denied',
          code: CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused,
        },
      });
    }
  });

  it('closes the earlier owner connections when ownership moves', async () => {
    let ownerAlive = true;
    const { subject, secret } = handover(
      { pid: process.pid, startIdentity: 'this-test' },
      (pid) =>
        pid === process.pid && ownerAlive
          ? { state: 'running', startIdentity: 'this-test' }
          : pid === process.pid
            ? { state: 'running', startIdentity: 'reused' }
            : { state: 'absent' },
    );
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const earlier = await client(daemon.path, (id) =>
      createCanopyOwnerProof(secret, id, AUTH.dataRootHash),
    );
    ownerAlive = false;
    const reopened = await client(daemon.path);
    await reopened.instruction('core.runtime.claimOwner', {
      secret: randomBytes(32).toString('hex'),
    });

    await expect(
      earlier.query('core.runtime.health.get', {}),
    ).rejects.toBeDefined();
    expect(earlier.signal.aborted).toBe(true);
  });

  it('keeps live sessions working and never accepts the dead owner credential again', async () => {
    const { subject, secret } = handover(DEAD_OWNER, running);
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const bystander = await client(daemon.path);
    await bystander.query('core.runtime.health.get', {});
    const next = randomBytes(32);
    const reopened = await client(daemon.path);
    await reopened.instruction('core.runtime.claimOwner', {
      secret: next.toString('hex'),
    });

    await bystander.query('core.runtime.health.get', {});
    await reopened.query('core.runtime.health.get', {});
    expect(bystander.signal.aborted).toBe(false);
    expect(reopened.signal.aborted).toBe(false);
    const owner = await client(daemon.path, (id) =>
      createCanopyOwnerProof(next, id, AUTH.dataRootHash),
    );
    await owner.query('core.runtime.health.get', {});
    for (let replay = 0; replay < 2; replay += 1)
      await expect(
        client(daemon.path, (id) =>
          createCanopyOwnerProof(secret, id, AUTH.dataRootHash),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unauthenticated' } });
  });

  it('a claim whose reply was lost is retried with the same candidate and still owns the daemon', async () => {
    const { subject } = handover(DEAD_OWNER, running);
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const credential = createDaemonOwnerCredential();
    const candidate = credential.candidate();
    // The daemon accepts, but the reply never reaches the app.
    await subject.claim({
      peer: { uid: UID, pid: process.pid },
      secret: candidate,
    });

    const reopened = await client(daemon.path);
    expect(credential.candidate()).toBe(candidate);
    await reopened.instruction('core.runtime.claimOwner', {
      secret: credential.candidate(),
    });
    credential.adoptCandidate({ pid: process.pid });
    const owner = await client(daemon.path, (id) =>
      credential.prove(id, AUTH.dataRootHash),
    );
    await owner.query('core.runtime.health.get', {});
  });

  it('a refused claim keeps the credential the daemon already verifies', async () => {
    const credential = createDaemonOwnerCredential();
    const current = credential.rotate();
    credential.recordSpawn({ pid: process.pid });
    const subject = createCanopyOwnerHandover({
      secret: Buffer.from(current, 'hex'),
      dataRootHash: AUTH.dataRootHash,
      owner: { pid: process.pid, startIdentity: 'this-test' },
      uid: UID,
      inspectProcess: (pid) => Promise.resolve(running(pid)),
    });
    teardown.push(() => Promise.resolve(subject.dispose()));
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const reopened = await client(daemon.path);
    await expect(
      reopened.instruction('core.runtime.claimOwner', {
        secret: credential.candidate(),
      }),
    ).rejects.toMatchObject({
      payload: { code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive },
    });
    credential.discardCandidate();

    expect(credential.spawnedPid()).toBe(process.pid);
    const owner = await client(daemon.path, (id) =>
      credential.prove(id, AUTH.dataRootHash),
    );
    await owner.query('core.runtime.health.get', {});
  });

  it('is not offered without a handover', async () => {
    const daemon = await controlPlane({});
    const plain = await client(daemon.path);
    expect(plain.manifest.has('operations', 'core.runtime.claimOwner')).toBe(
      false,
    );
  });
});

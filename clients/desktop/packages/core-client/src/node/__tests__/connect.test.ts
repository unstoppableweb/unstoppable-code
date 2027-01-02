import { spawnSync } from 'node:child_process';
import { chmodSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInMemoryFramedPair } from '@canopy/core-transport';
import type { CanopyFramedConnection } from '@canopy/core-transport/types';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';

import type { CanopyGuardHolder } from '../daemon-refusal';
import {
  describeCanopyClientConformance,
  rejection,
} from '../../__tests__/client-conformance';
import {
  CANONICAL_DEFINITIONS,
  CanonicalCoreError,
  canonicalInitializeResult,
  serveCanonicalCore,
} from '../../__tests__/fixtures/canonical-core';
import {
  attachOrStartCanopyDaemon,
  connectCanopyClient,
  connectCanopyFramedConnection,
  type CanopyClientEndpoint,
} from '../index';
import {
  listenSocketPeer,
  PEER_AUTH,
  PEER_MAX_FRAME_BYTES,
  PEER_SECRET,
  within,
  type PeerScript,
  type SocketPeer,
} from './fixtures/socket-peer';

type PathEndpoint = Extract<CanopyClientEndpoint, { path: string }>;
const isWindows = process.platform === 'win32';
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
const endpointOf = (
  peer: SocketPeer,
  overrides: Partial<PathEndpoint> = {},
): PathEndpoint => ({
  kind: peer.kind,
  path: peer.path,
  auth: PEER_AUTH,
  maxFrameBytes: PEER_MAX_FRAME_BYTES,
  ...overrides,
});
const client = {
  clientName: 'node-connector',
  clientVersion: '1.0.0',
  definitions: CANONICAL_DEFINITIONS,
};
function redacted(payload: CanopyErrorPayload | 'timeout', path: string): void {
  expect(JSON.stringify(payload)).not.toContain(path);
  expect(JSON.stringify(payload)).not.toContain(PEER_SECRET);
}
const connectPair = (
  peer: SocketPeer,
  options: Partial<Parameters<typeof connectCanopyFramedConnection>[0]> = {},
): Promise<[CanopyFramedConnection, CanopyFramedConnection]> =>
  Promise.all([
    connectCanopyFramedConnection({ endpoint: endpointOf(peer), ...options }),
    peer.next(),
  ]);

describeCanopyClientConformance(
  isWindows ? 'node named pipe' : 'node unix socket',
  async () => {
    const peer = await listenSocketPeer();
    const [connection, server] = await connectPair(peer);
    const close = async (): Promise<void> => {
      connection.close();
      server.close();
      await peer.close();
    };
    return { client: connection, server, close };
  },
);

describe('node connector', () => {
  const peers: SocketPeer[] = [];
  const releases: (() => void)[] = [];
  afterEach(async () => {
    releases.splice(0).forEach((release) => release());
    await Promise.all(peers.splice(0).map((peer) => peer.close()));
  });
  async function listen(script?: PeerScript): Promise<SocketPeer> {
    const peer = await listenSocketPeer(script);
    peers.push(peer);
    return peer;
  }
  const held = (): Promise<never> =>
    new Promise((_, reject) => releases.push(() => reject(new Error('end'))));

  it('keeps a connected client past its setup deadline until the caller aborts', async () => {
    const peer = await listen();
    const controller = new AbortController();
    const connecting = connectCanopyClient({
      endpoint: endpointOf(peer),
      timeoutMs: 300,
      signal: controller.signal,
      ...client,
    });
    const server = await peer.next();
    const echoed = { text: 'after', length: 5 };
    const core = serveCanonicalCore(server, { 'core.test.echo': () => echoed });
    const connected = await connecting;
    expect(connected.identity.connectionId).toBe(server.connectionId);
    await sleep(350);
    await expect(
      connected.query('core.test.echo', { text: 'after' }),
    ).resolves.toEqual(echoed);
    controller.abort();
    expect(connected.signal.aborted).toBe(true);
    expect(await within(core.done)).toBeUndefined();
    expect(await peer.allClosed()).toBe(true);
  });

  it('keeps a framed connection after setup and applies its frame limit to the bytes it counts', async () => {
    const peer = await listen();
    const controller = new AbortController();
    const [connection, server] = await connectPair(peer, {
      endpoint: endpointOf(peer, { maxFrameBytes: 4_096 }),
      timeoutMs: 100,
      signal: controller.signal,
    });
    controller.abort();
    await sleep(150);
    expect([connection.signal.aborted, server.signal.aborted]).toEqual([
      false,
      false,
    ]);
    const message = {
      jsonrpc: '2.0',
      method: 'core.test.pad',
      params: { pad: 'é'.repeat(100) },
    } as const;
    await server.send(message);
    const received = await connection.receive();
    expect(received).toEqual(message);
    expect(connection.receivedBytes?.(received)).toBe(
      Buffer.byteLength(JSON.stringify(message)),
    );
    const params = { pad: 'x'.repeat(8_192) };
    await expect(
      connection.send({ jsonrpc: '2.0', method: 'core.test.pad', params }),
    ).rejects.toMatchObject({ payload: { kind: 'resource_exhausted' } });
    connection.close();
    server.close();
  });

  const wrongSecret = { auth: { ...PEER_AUTH, secret: 'wrong-secret' } };
  it.each<[string, PeerScript, Partial<PathEndpoint>, string]>([
    ['a wrong secret', 'auth', wrongSecret, 'unauthenticated'],
    ['a silent peer', 'silent', {}, 'deadline_exceeded'],
    ['an abort', 'silent', {}, 'cancelled'],
    ['a peer that hangs up', 'drop', {}, 'unavailable'],
  ])(
    'fails authentication on %s and releases the socket',
    async (_, script, overrides, kind) => {
      const peer = await listen(script);
      const controller = new AbortController();
      const failing = rejection(
        connectCanopyFramedConnection({
          endpoint: endpointOf(peer, overrides),
          timeoutMs: kind === 'cancelled' ? undefined : 100,
          signal: controller.signal,
        }),
      );
      for (let i = 0; i < 200 && !peer.accepted.length; i += 1) await sleep(5);
      if (kind === 'cancelled') controller.abort();
      const payload = await within(failing);
      expect(payload).toMatchObject({ kind });
      redacted(payload, peer.path);
      expect(peer.accepted).toHaveLength(1);
      expect(await peer.allClosed()).toBe(true);
    },
  );

  const base = canonicalInitializeResult();
  const runtime = { ...base.runtime, protocolVersions: [2] };
  const newer = { ...base, selectedProtocolVersion: 2, runtime };
  it.each<[string, (abort: () => void) => unknown, string]>([
    ['the deadline lapses', held, 'deadline_exceeded'],
    [
      'the caller aborts',
      (abort): Promise<never> => Promise.resolve(abort()).then(held),
      'cancelled',
    ],
    [
      'the core is a newer major version',
      (): typeof newer => newer,
      'failed_precondition',
    ],
  ])(
    'closes the connection when initialize fails because %s',
    async (_, initialize, kind) => {
      const peer = await listen();
      const controller = new AbortController();
      const connecting = rejection(
        connectCanopyClient({
          endpoint: endpointOf(peer),
          timeoutMs: 150,
          signal: controller.signal,
          ...client,
        }),
      );
      const server = await peer.next();
      serveCanonicalCore(server, {
        'core.runtime.initialize': () => initialize(() => controller.abort()),
      });
      expect(await within(connecting)).toMatchObject({ kind });
      expect(await peer.allClosed()).toBe(true);
      expect(server.signal.aborted).toBe(true);
    },
  );

  it('refuses an aborted, mismatched or invalid setup before it opens a socket', async () => {
    const peer = await listen();
    const other = isWindows ? 'socket' : 'pipe';
    const cases: [Partial<PathEndpoint>, number | undefined, string][] = [
      [{}, undefined, 'cancelled'],
      [{ kind: other }, undefined, 'capability_unavailable'],
      [{ path: '' }, undefined, 'invalid_argument'],
      [{}, 0, 'invalid_argument'],
      [{}, 1.5, 'invalid_argument'],
      [{}, 2 ** 31, 'invalid_argument'],
    ];
    for (const [overrides, timeoutMs, kind] of cases) {
      const payload = await rejection(
        connectCanopyFramedConnection({
          endpoint: endpointOf(peer, overrides),
          timeoutMs,
          signal: kind === 'cancelled' ? AbortSignal.abort() : undefined,
        }),
      );
      expect(payload).toMatchObject({ kind });
      redacted(payload, peer.path);
    }
    const [probe, server] = await connectPair(peer);
    expect(peer.accepted).toHaveLength(1);
    probe.close();
    server.close();
  });

  it('uses an in-memory connection as it is', async () => {
    const { client: connection, server } = await createInMemoryFramedPair();
    const endpoint = { kind: 'inMemory', connection } as const;
    await expect(connectCanopyFramedConnection({ endpoint })).resolves.toBe(
      connection,
    );
    const core = serveCanonicalCore(server, {});
    const connected = await connectCanopyClient({ endpoint, ...client });
    expect(connected.connection).toBe(connection);
    await connected.close();
    expect(await within(core.done)).toBeUndefined();
  });

  const sixMiB = 6 * 1024 * 1024;
  it.each<[string, string, number | undefined]>([
    ['the connection counted', 'x', sixMiB],
    [
      'of the text when the connection counts none',
      'x'.repeat(sixMiB),
      undefined,
    ],
  ])(
    'ends an unread stream over its limit, by the size %s',
    async (_, pad, counted) => {
      const { client: wire, server } = await createInMemoryFramedPair();
      const core = serveCanonicalCore(server, {
        'core.test.echo': () => ({ text: 'flush', length: 5 }),
      });
      const connection: CanopyFramedConnection = {
        connectionId: wire.connectionId,
        signal: wire.signal,
        send: (message, options) => wire.send(message, options),
        receive: (options) => wire.receive(options),
        openChannel: (request) => wire.openChannel(request),
        onChannel: (listener, options) => wire.onChannel(listener, options),
        close: (error) => wire.close(error),
        ...(counted && { receivedBytes: (): number => counted }),
      };
      const connected = await connectCanopyClient({
        endpoint: { kind: 'inMemory', connection },
        ...client,
      });
      const stream = await connected.openStream('core.test.ticks', {
        count: 0,
        hold: true,
      });
      const { subscriptionId } = stream.openResult;
      for (const tick of [1, 2, 3])
        await core.emit(subscriptionId, { tick, pad });
      await core.end(subscriptionId);
      await connected.query('core.test.echo', { text: 'flush' });
      const frames: unknown[] = [];
      for await (const frame of stream.frames)
        frames.push(
          frame.kind === 'item' ? frame.item.tick : frame.error?.kind,
        );
      expect(frames).toEqual([1, 2, 'resource_exhausted']);
      await connected.close();
    },
  );

  it.each([true, false])(
    'closes an in-memory connection whose setup is cancelled (already aborted: %s)',
    async (already) => {
      for (const connect of [
        connectCanopyFramedConnection,
        connectCanopyClient,
      ]) {
        const { client: connection, server } = await createInMemoryFramedPair();
        const controller = new AbortController();
        if (already) controller.abort();
        const connecting = connect({
          endpoint: { kind: 'inMemory', connection },
          signal: controller.signal,
          ...client,
        });
        controller.abort();
        expect(await rejection(connecting)).toMatchObject({
          kind: 'cancelled',
        });
        expect(connection.signal.aborted).toBe(true);
        server.close();
      }
    },
  );

  it('connects under the longest deadline without overflowing a timer', async () => {
    const peer = await listen();
    const timers = jest.spyOn(globalThis, 'setTimeout');
    const now = jest.spyOn(performance, 'now').mockReturnValue(0);
    const timeoutMs = 2 ** 31 - 1;
    const connections = await connectPair(peer, { timeoutMs });
    const delays = timers.mock.calls.map(([, ms]) => ms ?? 0);
    timers.mockRestore();
    now.mockRestore();
    connections.forEach((connection) => connection.close());
    expect(Math.max(...delays)).toBeLessThanOrEqual(timeoutMs);
  });

  const unavailable = { kind: 'unavailable', retry: { kind: 'same_request' } };
  const denied = process.getuid?.() === 0 ? [] : ['EACCES'];
  (isWindows ? it.skip : it).each(['ENOENT', 'ECONNREFUSED', ...denied])(
    'reports a Unix %s without exposing the path',
    async (code) => {
      const peer = await listen();
      const path = join(dirname(peer.path), code);
      if (code === 'ECONNREFUSED') {
        const gone = await listenSocketPeer();
        renameSync(gone.path, path);
        await gone.close();
      }
      if (code === 'EACCES') chmodSync(peer.path, 0);
      const payload = await rejection(
        connectCanopyFramedConnection({
          endpoint: endpointOf(peer, code === 'EACCES' ? {} : { path }),
        }),
      );
      expect(payload).toMatchObject(
        code === 'EACCES' ? { kind: 'permission_denied' } : unavailable,
      );
      redacted(payload, dirname(path));
    },
  );
});

it.each(['connects', 'initializes', 'is refused'])(
  'fails setup that %s only after its deadline',
  async (outcome) => {
    const { client: connection, server } = await createInMemoryFramedPair();
    const now = jest.spyOn(performance, 'now').mockReturnValue(0);
    try {
      serveCanonicalCore(server, {
        'core.runtime.initialize': () => {
          now.mockReturnValue(1_001);
          if (outcome === 'initializes') return canonicalInitializeResult();
          throw new CanonicalCoreError({
            kind: 'unauthenticated',
            message: 'No.',
            retry: { kind: 'never' },
          });
        },
      });
      const options = {
        endpoint: { kind: 'inMemory', connection },
        timeoutMs: 1_000,
      } as const;
      const connecting =
        outcome === 'connects'
          ? connectCanopyFramedConnection(options)
          : connectCanopyClient({ ...options, ...client });
      if (outcome === 'connects') now.mockReturnValue(1_001);
      expect((await rejection(connecting)).kind).toBe('deadline_exceeded');
      expect(connection.signal.aborted).toBe(true);
    } finally {
      now.mockRestore();
      server.close();
    }
  },
);

it.each([
  ['the endpoint path', (peer: SocketPeer): string => peer.path, true],
  ['the auth secret', (): string => PEER_SECRET, true],
  ['nothing private', (): string => 'session', false],
])(
  'keeps the endpoint path and secret out of a refusal naming %s',
  async (_, name, leaks) => {
    const peer = await listenSocketPeer();
    const retry = { kind: 'after_refresh', resource: name(peer) } as const;
    const error = {
      kind: 'unauthenticated',
      message: 'Refresh.',
      retry,
    } as const;
    try {
      const connecting = connectCanopyClient({
        endpoint: endpointOf(peer),
        ...client,
      });
      serveCanonicalCore(await peer.next(), {
        'core.runtime.initialize': () =>
          Promise.reject(new CanonicalCoreError(error)),
      });
      const payload = await rejection(connecting);
      expect(payload.retry).toEqual(leaks ? { kind: 'never' } : retry);
      redacted(payload, peer.path);
    } finally {
      await peer.close();
    }
  },
);

(isWindows ? it.skip : it)(
  'does not crash the process when an over-long socket path is aborted',
  () => {
    const index = JSON.stringify(
      pathToFileURL(join(__dirname, '../index.ts')).href,
    );
    const script = `const node = await import(${index});
setTimeout(() => ['connectCanopyFramedConnection', 'connectCanopyClient'].forEach((name) => {
  const controller = new AbortController();
  const endpoint = { kind: 'socket', path: '/tmp/' + 'x'.repeat(200), auth: ${JSON.stringify(PEER_AUTH)} };
  const definitions = { queries: {}, instructions: {}, streams: {} };
  node[name]({ endpoint, signal: controller.signal, clientName: 'c', clientVersion: '1', definitions })
    .catch((error) => console.log(error.payload.kind));
  controller.abort();
}));`;
    const root = join(__dirname, '../../../../..');
    const env = {
      ...process.env,
      TSX_TSCONFIG_PATH: join(root, 'tsconfig.base.json'),
    };
    const args = ['--import', 'tsx', '--input-type=module', '-e', script];
    const child = spawnSync(process.execPath, args, {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect({
      status: child.status,
      stdout: child.stdout,
      unhandled: /Unhandled 'error'/.test(child.stderr),
    }).toEqual({
      status: 0,
      stdout: 'cancelled\ncancelled\n',
      unhandled: false,
    });
  },
  30_000,
);

it.each<[string, CanopyGuardHolder, 'freed' | 'kept', string]>([
  ['runs', 'live', 'freed', 'started once'],
  ['was not checked in time', 'unchecked', 'freed', 'started once'],
  ['runs', 'live', 'kept', 'deadline_exceeded'],
  ['was not checked in time', 'unchecked', 'kept', 'deadline_exceeded'],
  ['cannot be checked', 'unknown', 'freed', 'failed_precondition'],
  ['is an older build', 'legacy', 'freed', 'failed_precondition'],
  ['left no readable record', 'unreadable', 'freed', 'failed_precondition'],
])(
  'a start behind a guard whose holder %s (%s, %s) ends as %s',
  async (_title, guardHolder, guard, outcome) => {
    const service = { pid: 4242, startIdentity: 'service-start' };
    let tries = 0;
    let starts = 0;
    const starting = attachOrStartCanopyDaemon({
      dataRoot: '/data',
      dataRootHash: 'c'.repeat(64),
      runtimeMode: 'dev',
      daemon: { executable: '/app/daemon' },
      platform: 'linux',
      protocolVersions: [1],
      timeoutMs: guard === 'kept' ? 300 : 5_000,
      probeIntervalMs: 10,
      ports: {
        claim: {
          tryAcquire: () => {
            tries += 1;
            return Promise.resolve(
              guard === 'freed' && tries > 1
                ? { kind: 'acquired', handle: {} }
                : { kind: 'ambiguous', cause: 'stale_guard', guardHolder },
            );
          },
          release: () => Promise.resolve('released'),
        },
        descriptor: {
          read: () =>
            Promise.resolve(
              starts === 0
                ? null
                : {
                    version: 1,
                    ...service,
                    endpoint: { kind: 'socket', path: '/data/core.sock' },
                    protocolRange: { min: 1, max: 1 },
                    buildVersion: 'test',
                    tokenRef: '/data/core.token',
                  },
            ),
          readToken: () => Promise.resolve('b'.repeat(64)),
        },
        supervisor: {
          inspectProcess: () => Promise.resolve(service),
          spawnDaemon: () => {
            starts += 1;
            return Promise.resolve({
              pid: service.pid,
              exited: new Promise<never>(() => undefined),
            });
          },
          terminateDaemon: () => Promise.resolve(),
        },
      },
      attach: () => Promise.resolve('attached'),
      dispose: () => undefined,
    });
    if (outcome === 'started once') {
      expect(await starting).toMatchObject({
        value: 'attached',
        started: true,
      });
      expect(starts).toBe(1);
      return;
    }
    expect(await rejection(starting)).toMatchObject({
      kind: outcome,
      details: { claim: 'ambiguous', cause: 'stale_guard', guardHolder },
    });
    expect(starts).toBe(0);
    if (guard === 'freed') expect(tries).toBe(1);
  },
);

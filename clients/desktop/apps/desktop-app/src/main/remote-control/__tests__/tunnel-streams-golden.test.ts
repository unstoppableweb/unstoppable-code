import { standIn } from '@canopy/core-runtime/platform/testing';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import {
  createServer as createHttpServer,
  type Server as HttpServer,
} from 'node:http';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { getRemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import { z } from 'zod';

jest.mock('../../observability', () => ({
  getObservabilityService: (): { recordAppDiagnostic: () => void } => ({
    recordAppDiagnostic: (): void => undefined,
  }),
}));
const mockCloudAccount: { id: string | null; baseUrl: string } = {
  id: null,
  baseUrl: 'http://127.0.0.1:1',
};
jest.mock('../../ipc/cloud-chats', () => ({
  ...jest.requireActual<object>('../../ipc/cloud-chats'),
  signedInAccountId: (): Promise<string | null> =>
    Promise.resolve(mockCloudAccount.id),
}));
jest.mock('../../canopy-cloud/client', () => ({
  ...jest.requireActual<object>('../../canopy-cloud/client'),
  resolveCanopyCloudCredentialContext: (): Promise<{
    baseUrl: string;
    apiKey: string;
  }> =>
    Promise.resolve({
      baseUrl: mockCloudAccount.baseUrl,
      apiKey: 'desktop-key',
    }),
}));
const mockUnshare = jest.fn<
  Promise<LiveArtifactHostUnshareOutcome>,
  Parameters<typeof LiveArtifactsRoute.unshareArtifact>
>();
const mockRename = jest.fn<
  Promise<LiveArtifactHostRenameOutcome>,
  Parameters<typeof LiveArtifactsRoute.renameArtifact>
>();
jest.mock('../../lib/daemon-live-artifacts-route', () => ({
  ...jest.requireActual<object>('../../lib/daemon-live-artifacts-route'),
  unshareArtifact: (
    ...args: Parameters<typeof LiveArtifactsRoute.unshareArtifact>
  ): Promise<LiveArtifactHostUnshareOutcome> => mockUnshare(...args),
  renameArtifact: (
    ...args: Parameters<typeof LiveArtifactsRoute.renameArtifact>
  ): Promise<LiveArtifactHostRenameOutcome> => mockRename(...args),
}));

import type { HostBridge } from '../host/bridge-window';
import { RemoteHostSession } from '../host/host-session';
import { RemoteUploadStore } from '../host/uploads';
import {
  REMOTE_EVENTS,
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_TRANSPORT_RESUME_VERSION,
  TUNNEL_INITIAL_WINDOW_BYTES as WINDOW,
  TUNNEL_MAX_CHUNK_BYTES,
  TUNNEL_SESSION_WINDOW_BYTES,
  TunnelCreditParamsSchema,
  TunnelDataParamsSchema,
  TunnelEndParamsSchema,
  TunnelResetParamsSchema,
} from '../remote-protocol';
import { RpcPeer } from '../transport/rpc-peer';
import type { SecureSession } from '../transport/session-manager';
import {
  TunnelStreamMux,
  type TunnelOpenDecision,
  type TunnelOpenHandler,
  type TunnelOpenRequest,
  type TunnelSocket,
} from '@canopy/core-runtime/node/loopback-tunnel';
import { flushRelay, InMemoryRelayHub } from './in-memory-relay';
import {
  createTestDevice,
  openControlSession,
  type TestDevice,
} from './session-pair';
import {
  LIVE_ARTIFACT_CLOSE_REASONS,
  LiveArtifactDesktopMessageSchema,
  decodeLiveArtifactDataFrame,
  encodeLiveArtifactDataFrame,
  type LiveArtifactCloseReason,
  type LiveArtifactDesktopMessage,
} from '@canopy/protocol/live-artifacts';
import {
  LiveArtifactSchema,
  type LiveArtifact,
  type LiveArtifactHostRenameOutcome,
  type LiveArtifactHostReply,
  type LiveArtifactHostRequest,
  type LiveArtifactHostUnshareOutcome,
} from '@canopy/protocol/canopy-core';
import {
  LiveArtifactHostedError,
  LiveArtifactService,
  LiveArtifactShareStore,
  sameLiveArtifactWorkspace,
  type LiveArtifactHostedClient,
  type LiveArtifactPortGuardDeps,
  type LiveArtifactServiceDeps,
  type LiveArtifactSocketHandlers,
} from '@canopy/core-runtime/node/live-artifacts';
import type { SharedArtifactLiveServing } from '@canopy/desktop-shared/types';
import type * as LiveArtifactsRoute from '../../lib/daemon-live-artifacts-route';
import { answerLiveArtifactHostRequest } from '../../lib/daemon-live-artifacts-route';
import { getSharedArtifactPublisher } from '../../shared-artifacts/publish';
import {
  isReservedLoopbackPort,
  registerCanopyProcess,
  reserveLoopbackPort,
} from '../../lib/loopback-listeners';
import {
  liveArtifactServingRows,
  shareLiveArtifactFromBrowser,
} from '../../shared-artifacts/live-browser-share';

jest.setTimeout(60_000);

const LOOPBACK = { class: 'loopback' } as const;
const MiB = 1024 * 1024;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  jest.restoreAllMocks();
});

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(
  condition: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await condition())) {
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${condition.toString()}`);
    await pause(5);
  }
}
async function listening(server: Server | HttpServer): Promise<number> {
  for (;;) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = z.object({ port: z.number() }).parse(server.address());
    if (!isReservedLoopbackPort(port)) return port;
    await new Promise((resolve) => server.close(resolve));
  }
}
async function listen(onConnection: (socket: Socket) => void): Promise<number> {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    cleanups.push(() => socket.destroy());
    socket.on('error', () => undefined);
    onConnection(socket);
  });
  cleanups.push(() => server.close());
  return listening(server);
}
const echo = (socket: Socket): void => void socket.pipe(socket);
async function readAll(stream: Duplex): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of stream) if (Buffer.isBuffer(part)) parts.push(part);
  return Buffer.concat(parts);
}

const STALLED = 1;
const HANGING = 2;
const HOLDING = 3;

interface Computers {
  laptop: TestDevice;
  studio: TestDevice;
  hub: InMemoryRelayHub;
  host: RemoteHostSession;
  controller: RpcPeer;
  session: SecureSession;
  tunnels: TunnelStreamMux;
  opens: Array<TunnelOpenRequest & { signal: AbortSignal }>;
  dialed: Duplex[];
  heldWrites: Array<(error?: Error) => void>;
  invoked: string[];
  sentEnds: number[];
  resets: number[];
  flow: { arrived: number; credited: number; peak: number };
  open: (port: number, options?: { tls?: boolean }) => TunnelSocket;
}

async function computers(
  options: {
    kind?: DeviceKind;
    tunnels?: false;
    maxStreams?: number;
    openTimeoutMs?: number;
    heldBytesLimit?: number;
    sharedHost?: Pick<Computers, 'hub' | 'studio'>;
    disposition?: typeof getRemoteChannelDisposition;
    generated?: Duplex;
  } = {},
): Promise<Computers> {
  const hub = options.sharedHost?.hub ?? new InMemoryRelayHub();
  const laptop = createTestDevice(hub, 'Laptop');
  const studio = options.sharedHost?.studio ?? createTestDevice(hub, 'Studio');
  await flushRelay();
  const { initiator, responder } = await openControlSession(laptop, studio);
  const opens: Computers['opens'] = [];
  const dialed: Duplex[] = [];
  const heldWrites: Computers['heldWrites'] = [];
  const tunnelOpen: TunnelOpenHandler = (request, signal) =>
    new Promise((resolve) => {
      opens.push({ ...request, signal });
      if (request.port === 4 && options.generated) {
        dialed.push(options.generated);
        resolve({ ok: true, socket: options.generated });
        return;
      }
      if (request.port === HANGING) {
        signal.addEventListener('abort', () =>
          resolve({ ok: false, code: 'unavailable' }),
        );
        return;
      }
      if (request.port === STALLED || request.port === HOLDING) {
        const socket = new Duplex({
          read: (): void => undefined,
          write: (_chunk, _encoding, done): void => void heldWrites.push(done),
        });
        if (request.port === HOLDING) socket.push(null);
        dialed.push(socket);
        resolve({ ok: true, socket });
        return;
      }
      const socket = connect({
        host: '127.0.0.1',
        port: request.port,
        allowHalfOpen: true,
      });
      dialed.push(socket);
      socket.once('connect', () => resolve({ ok: true, socket }));
      socket.once('error', () => resolve({ ok: false, code: 'refused' }));
    });
  const unsubscribed = (): (() => void) => (): void => undefined;
  const invoked: string[] = [];
  const sentEnds: number[] = [];
  const resets: number[] = [];
  const flow = { arrived: 0, credited: 0, peak: 0 };
  const bridge: HostBridge = {
    getChatInterest: (): undefined => undefined,
    window: null,
    invoke: (channel: string): Promise<unknown> => {
      invoked.push(channel);
      return Promise.resolve({ answered: channel });
    },
    post: (): void => undefined,
    onPush: unsubscribed,
    onClosed: unsubscribed,
    destroy: (): void => undefined,
  };
  const version = {
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    appVersion: '1.0.0',
  };
  const host = new RemoteHostSession({
    session: responder,
    kind: options.kind ?? 'desktop',
    attributedDeviceId: responder.peerDeviceId,
    createBridge: (): Promise<HostBridge> => Promise.resolve(bridge),
    mainWindowPushes: { subscribe: unsubscribed },
    uploads: new RemoteUploadStore(join(tmpdir(), 'tunnel-streams-uploads')),
    readFile: (): Promise<never> => Promise.reject(new Error('unused')),
    disposition: options.disposition ?? ((): 'tunnel' => 'tunnel'),
    isAuthorized: (): boolean => true,
    version,
    hello: (): { name: string; platform: 'darwin' } => ({
      name: 'Studio',
      platform: 'darwin',
    }),
    onClose: (): void => undefined,
    ...(options.tunnels === false ? {} : { tunnelOpen }),
    ...(options.maxStreams === undefined
      ? {}
      : { tunnelMaxStreams: options.maxStreams }),
  });
  const controller: RpcPeer = new RpcPeer(initiator, {
    onRequest: (): Promise<never> => Promise.reject(new Error('unexpected')),
    onEvent: (name, payload): void => {
      if (name === REMOTE_EVENTS.tunnelData) {
        flow.arrived += TunnelDataParamsSchema.parse(payload).bytes.byteLength;
        flow.peak = Math.max(flow.peak, flow.arrived - flow.credited);
      }
      tunnels.handleEvent(name, payload);
    },
  });
  const tunnels: TunnelStreamMux = new TunnelStreamMux({
    role: 'controller',
    transport: {
      notify: (name, payload, more): boolean => {
        if (name === REMOTE_EVENTS.tunnelCredit)
          flow.credited += TunnelCreditParamsSchema.parse(payload).bytes;
        if (name === REMOTE_EVENTS.tunnelEnd)
          sentEnds.push(TunnelEndParamsSchema.parse(payload).streamId);
        if (name === REMOTE_EVENTS.tunnelReset)
          resets.push(TunnelResetParamsSchema.parse(payload).streamId);
        return controller.notify(name, payload, more);
      },
      request: (...args) => controller.request(...args),
      heldBytes: () => initiator.heldBytes,
      onHeldBytesReleased: (listener) =>
        initiator.onHeldBytesReleased(listener),
    },
    openTimeoutMs: options.openTimeoutMs,
    heldBytesLimit: options.heldBytesLimit,
  });
  controller.onClose(() => tunnels.close());
  await controller.request(REMOTE_METHODS.hello, {
    version,
    transport: { resume: REMOTE_TRANSPORT_RESUME_VERSION },
  });
  initiator.setResumeNegotiated(true);
  cleanups.push(async () => {
    controller.close('closed');
    host.close('closed');
    laptop.manager.dispose();
    if (!options.sharedHost) studio.manager.dispose();
    for (const socket of dialed) socket.destroy();
    await flushRelay();
  });
  return {
    laptop,
    studio,
    hub,
    host,
    controller,
    session: initiator,
    tunnels,
    opens,
    dialed,
    heldWrites,
    invoked,
    sentEnds,
    resets,
    flow,
    open: (port, more) =>
      tunnels
        .openStream('localhost', port, { ...LOOPBACK, ...more })
        .on('error', () => undefined),
  };
}
const connected = (socket: TunnelSocket): Promise<unknown> =>
  once(socket, 'connect');
const settled = async (socket: TunnelSocket): Promise<Buffer> => {
  const parts: Buffer[] = [];
  socket.on('data', (part: Buffer) => parts.push(part));
  await Promise.all([once(socket, 'end'), once(socket, 'finish')]);
  return Buffer.concat(parts);
};
const errorOf = (socket: TunnelSocket): Promise<Error> =>
  new Promise((resolve) => socket.once('error', resolve));
const getVersion = (controller: RpcPeer): Promise<unknown> =>
  controller.request(REMOTE_METHODS.invoke, {
    channel: 'app:get-version',
    args: [],
  });

describe('web preview streams between two computers', () => {
  it('carries many streams byte for byte through a relay drop, while other calls get answers', async () => {
    const { open, laptop, studio, controller, tunnels, dialed } =
      await computers();
    const port = await listen(echo);
    let arrived = 0;
    let dropped = false;
    const answers: Array<Promise<unknown>> = [];
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        const socket = open(port);
        const sent = randomBytes(MiB);
        socket.on('data', (part: Buffer) => {
          arrived += part.byteLength;
          if (dropped || arrived < MiB) return;
          dropped = true;
          answers.push(getVersion(controller));
          laptop.endpoint.dropConnection();
          setTimeout(
            () => laptop.endpoint.restoreConnection([studio.endpoint]),
            50,
          );
        });
        socket.end(sent);
        expect((await readAll(socket)).equals(sent)).toBe(true);
      }),
    );
    expect(await Promise.all(answers)).toEqual([
      { answered: 'app:get-version' },
    ]);
    await waitFor(
      () =>
        tunnels.streamCount === 0 && dialed.every((socket) => socket.destroyed),
    );
    expect(tunnels.problems).toMatchObject({ malformed: 0, overruns: 0 });
    expect(tunnels.inFlightBytes).toBe(0);
  });

  it('keeps equal stream ids on separate sessions isolated through completion and reset', async (): Promise<void> => {
    const first = await computers();
    const second = await computers({ sharedHost: first });
    const port = await listen(echo);
    const left = first.open(port);
    const right = second.open(port);
    expect(left.streamId).toBe(right.streamId);
    await Promise.all([connected(left), connected(right)]);
    const cancelled = first.open(port);
    await connected(cancelled);
    cancelled.destroy();
    const a = randomBytes(2 * MiB);
    const b = randomBytes(2 * MiB);
    left.end(a);
    right.end(b);
    const replies = await Promise.all([settled(left), settled(right)]);
    expect(replies[0].equals(a)).toBe(true);
    expect(replies[1].equals(b)).toBe(true);
    for (const side of [first, second]) {
      await waitFor((): boolean => side.tunnels.streamCount === 0);
      expect(side.tunnels.inFlightBytes).toBe(0);
      expect(side.tunnels.problems).toMatchObject({
        malformed: 0,
        overruns: 0,
      });
      expect(side.sentEnds).toEqual([left.streamId]);
    }
    expect(first.resets).toContain(cancelled.streamId);
    expect(second.resets).toEqual([]);
    expect(second.tunnels.problems.stray).toBe(0);
  });

  it('lets either side finish sending first', async () => {
    const { open } = await computers();
    const answering = await listen((server) => {
      void readAll(server).then((asked) => server.end(`bye ${String(asked)}`));
    });
    const socket = open(answering);
    socket.end('hello');
    expect(String(await readAll(socket))).toBe('bye hello');

    const received: Array<Promise<Buffer>> = [];
    const quiet = open(
      await listen((server) => {
        server.end();
        received.push(readAll(server));
      }),
    );
    expect(await readAll(quiet)).toHaveLength(0);
    const upload = randomBytes(MiB);
    quiet.end(upload);
    expect((await received[0])?.equals(upload)).toBe(true);
  });

  it('holds back upstream production until a slow reader consumes bytes', async (): Promise<void> => {
    const page = randomBytes(4 * WINDOW);
    let produced = 0;
    const generated = new Duplex({
      read(): void {
        const part = page.subarray(produced, produced + TUNNEL_MAX_CHUNK_BYTES);
        produced += part.length;
        this.push(part);
        if (produced === page.length) this.push(null);
      },
      write: (_chunk, _encoding, done): void => done(),
    });
    const { open, flow, tunnels } = await computers({ generated });
    const socket = open(4);
    await connected(socket);
    socket.end();
    socket.pause();
    await waitFor((): boolean => flow.arrived >= WINDOW);
    await pause(100);
    expect(flow.arrived).toBe(WINDOW);
    expect(flow.credited).toBe(0);
    expect(produced).toBeLessThan(2 * WINDOW);
    expect((await readAll(socket)).equals(page)).toBe(true);
    expect(flow.peak).toBeLessThanOrEqual(WINDOW);
    expect(tunnels.problems.overruns).toBe(0);
  });

  it('holds a fast server back for a slow reader, and gives a read larger than the window whole', async () => {
    const { open } = await computers();
    const page = randomBytes(4 * WINDOW);
    const slow = open(await listen((server) => void server.end(page)));
    await waitFor(() => slow.readableLength >= WINDOW);
    await pause(100);
    expect(slow.readableLength).toBe(WINDOW);
    const other = open(await listen(echo));
    other.end('not held back');
    expect(String(await readAll(other))).toBe('not held back');

    let first: unknown = null;
    await waitFor(() => (first = slow.read(WINDOW + 1)) !== null);
    expect(first).toHaveLength(WINDOW + 1);
    const rest = await readAll(slow);
    expect(
      Buffer.isBuffer(first) && Buffer.concat([first, rest]).equals(page),
    ).toBe(true);
  });

  it.each(['closed', 'read'])(
    'makes room for a waiting stream once stalled ones are %s',
    async (how) => {
      const { open, tunnels, heldWrites } = await computers();
      const stalled = Array.from({ length: 17 }, () => open(STALLED));
      for (const socket of stalled) socket.write(Buffer.alloc(2 * WINDOW));
      await waitFor(
        () => tunnels.inFlightBytes === TUNNEL_SESSION_WINDOW_BYTES,
      );
      const waiting = open(await listen(echo));
      waiting.end('after the cap');
      await pause(50);
      expect(waiting.readableLength).toBe(0);
      if (how === 'closed') for (const socket of stalled) socket.destroy();
      const answer = readAll(waiting);
      if (how === 'read')
        await waitFor(() => {
          heldWrites.shift()?.();
          return waiting.readableEnded;
        });
      expect(String(await answer)).toBe('after the cap');
      if (how === 'closed') await waitFor(() => tunnels.inFlightBytes === 0);
    },
  );

  it('keeps the session through a relay drop however many small writes pile up', async () => {
    const heldBytesLimit = 128 * 1024;
    const { open, laptop, studio, session } = await computers({
      heldBytesLimit,
    });
    let received = 0;
    const socket = open(
      await listen((server) => {
        server.on('data', (part) => (received += part.length));
        server.on('end', () => server.end());
      }),
    );
    await connected(socket);
    laptop.endpoint.dropConnection();
    for (let index = 0; index < 4_000; index += 1) socket.write('a');
    socket.end();
    await waitFor(() => session.heldBytes > heldBytesLimit);
    await pause(200);
    expect(session.heldBytes).toBeLessThan(heldBytesLimit + 16 * 1024);
    laptop.endpoint.restoreConnection([studio.endpoint]);
    expect(await readAll(socket)).toHaveLength(0);
    expect(received).toBe(4_000);
  });

  it.each([
    ['compresses a plain page', false, 0x61, true],
    ['leaves a stream opened as TLS alone', true, 0x61, false],
    ['leaves a stream that turns out to be TLS alone', false, 0x16, false],
  ])('%s, both ways', async (_case, tls, firstByte, compressed) => {
    const { open, hub } = await computers();
    const payload = Buffer.alloc(MiB, 0x61);
    payload[0] = firstByte;
    const socket = open(await listen(echo), { tls });
    socket.end(payload);
    expect((await readAll(socket)).equals(payload)).toBe(true);
    const relayed = hub.delivered.reduce((sum, frame) => sum + frame.bytes, 0);
    if (compressed) expect(relayed).toBeLessThan(MiB / 5);
    else expect(relayed).toBeGreaterThan(2 * MiB);
  });

  it('stops compressing once told to', async () => {
    const { open, hub } = await computers();
    const socket = open(
      await listen((server) => {
        server.resume().on('end', () => server.end());
      }),
    );
    socket.setCompression(false).end(Buffer.alloc(MiB, 0x61));
    await readAll(socket);
    expect(
      hub.delivered.reduce((sum, { bytes }) => sum + bytes, 0),
    ).toBeGreaterThan(MiB);
  });

  it.each<[string, Parameters<typeof computers>[0]]>([
    ['a computer without previews', { tunnels: false }],
    ['a browser', { kind: 'browser' }],
    ['a hosted session', { kind: 'hosted' }],
  ])('opens nothing for %s', async (_case, options) => {
    const { open, opens } = await computers(options);
    expect(await errorOf(open(await listen(echo)))).toMatchObject({
      name: 'TunnelOpenError',
      code: 'unavailable',
    });
    expect(opens).toEqual([]);
  });

  it('says why a stream did not open, and dials only valid destinations', async () => {
    const { open, opens, tunnels, controller, heldWrites } = await computers({
      maxStreams: 1,
      openTimeoutMs: 200,
    });
    const refusal = async (port: number): Promise<unknown> =>
      errorOf(open(port)).then((error): unknown => Reflect.get(error, 'code'));
    const closed = createServer();
    const closedPort = await listening(closed);
    await new Promise((resolve) => closed.close(resolve));
    expect(await refusal(closedPort)).toBe('refused');
    expect(await refusal(HANGING)).toBe('unavailable');
    await waitFor(() => opens[1]?.signal.aborted === true);
    const port = await listen(echo);
    const holding = open(HOLDING);
    await connected(holding);
    holding.resume().end('upload');
    await waitFor(() => heldWrites.length === 1);
    expect(await refusal(port)).toBe('limit');
    heldWrites[0]?.();
    await waitFor(() => tunnels.streamCount === 0);

    const lan = tunnels.openStream('localhost', port, { class: 'lan' });
    lan.end('room again');
    expect(String(await readAll(lan))).toBe('room again');
    expect(opens.map((request) => request.class)).toEqual([
      'loopback',
      'loopback',
      'loopback',
      'lan',
    ]);
    const request = { streamId: 100, host: 'localhost', port };
    for (const bad of [
      request,
      { ...request, class: 'internet' },
      { ...request, class: 'loopback', streamId: 1 },
    ])
      await expect(
        controller.request(REMOTE_METHODS.tunnelOpen, bad),
      ).rejects.toThrow();
    expect(opens).toHaveLength(4);
  });

  it('resets only the stream a bad message names', async () => {
    const { open, controller, opens, tunnels } = await computers();
    const port = await listen(echo);
    const bystander = open(port);
    await connected(bystander);
    const data = (streamId: number, bytes: number): void =>
      void controller.notify(REMOTE_EVENTS.tunnelData, {
        streamId,
        bytes: new Uint8Array(bytes),
      });
    const cases: Array<[number, string, (id: number) => void]> = [
      [port, 'protocol', (id) => data(id, TUNNEL_MAX_CHUNK_BYTES + 1)],
      [
        port,
        'protocol',
        (streamId) =>
          void controller.notify(REMOTE_EVENTS.tunnelCredit, {
            streamId,
            bytes: 1,
          }),
      ],
      [
        STALLED,
        'protocol',
        (streamId) => {
          controller.notify(REMOTE_EVENTS.tunnelEnd, { streamId });
          data(streamId, 1);
        },
      ],
      [
        STALLED,
        'flow_control',
        (id) => {
          for (let sent = 0; sent <= WINDOW; sent += TUNNEL_MAX_CHUNK_BYTES)
            data(id, TUNNEL_MAX_CHUNK_BYTES);
        },
      ],
      [HANGING, 'protocol', (id) => data(id, 1)],
    ];
    for (const [destination, code, misbehave] of cases) {
      const socket = open(destination);
      const failure = errorOf(socket);
      if (destination === HANGING)
        await waitFor(() => opens.at(-1)?.port === HANGING);
      else await connected(socket);
      misbehave(socket.streamId);
      expect(await failure).toMatchObject({ name: 'TunnelResetError', code });
    }
    await waitFor(() => opens.at(-1)?.signal.aborted === true);
    bystander.end('still here');
    expect(String(await readAll(bystander))).toBe('still here');
    await waitFor(() => tunnels.streamCount === 0);
    expect(await getVersion(controller)).toEqual({
      answered: 'app:get-version',
    });
    expect(controller.isClosed).toBe(false);
  });

  it('delivers no data before a failed open', async (): Promise<void> => {
    const { host, open, opens } = await computers({ openTimeoutMs: 300 });
    const early = open(HANGING);
    const failure = errorOf(early);
    const received = jest.fn();
    early.on('data', received);
    await waitFor((): boolean => opens.length === 1);
    host.rpc.notify(REMOTE_EVENTS.tunnelData, {
      streamId: early.streamId,
      bytes: new Uint8Array([1]),
    });
    await expect(failure).resolves.toMatchObject({
      name: 'TunnelOpenError',
      code: 'unavailable',
    });
    expect(received).not.toHaveBeenCalled();
    await waitFor((): boolean => opens[0]?.signal.aborted === true);
  });

  it.each(['the stream is cancelled', 'the tunnel closes'])(
    'destroys a connection that opens after %s',
    async (ending): Promise<void> => {
      const pending = Promise.withResolvers<TunnelOpenDecision>();
      const mux = new TunnelStreamMux({
        role: 'host',
        transport: {
          notify: (): boolean => true,
          request: (): Promise<unknown> =>
            Promise.reject(new Error('The host never asks.')),
          heldBytes: (): number => 0,
          onHeldBytesReleased: (): (() => void) => (): void => undefined,
        },
        open: (): Promise<TunnelOpenDecision> => pending.promise,
      });
      const answer = mux.serveOpen({
        streamId: 1,
        host: '127.0.0.1',
        port: 8080,
        class: 'loopback',
      });
      cleanups.push((): void => mux.close());
      if (ending === 'the tunnel closes') mux.close();
      else
        mux.handleEvent(REMOTE_EVENTS.tunnelReset, {
          streamId: 1,
          code: 'cancelled',
        });
      const late = new Duplex({
        read: (): void => undefined,
        write: (_chunk, _encoding, done): void => done(),
      });
      pending.resolve({ ok: true, socket: late });
      await expect(answer).resolves.toEqual({ ok: false, code: 'unavailable' });
      expect(late.destroyed).toBe(true);
      expect(mux.streamCount).toBe(0);
    },
  );

  it('keeps bytes that arrive together with the answer', async () => {
    const { open, hub, laptop } = await computers();
    const { deviceId } = laptop.identity;
    const page = randomBytes(64 * 1024);
    const port = await listen((server) => void server.end(page));
    hub.hold(deviceId);
    const socket = open(port);
    await waitFor(() => hub.heldCount(deviceId) >= 3);
    hub.release(deviceId);
    expect((await readAll(socket)).equals(page)).toBe(true);
  });

  it.each<[string, string | null, (computer: Computers) => void]>([
    ['arrived', null, ({ heldWrites }): void => heldWrites[0]?.()],
    [
      'failed to write',
      'TunnelResetError',
      ({ heldWrites }): void => heldWrites[0]?.(new Error('EPIPE')),
    ],
    [
      'was cut off by its server',
      'TunnelResetError',
      ({ dialed }): undefined => void dialed[0]?.destroy(),
    ],
    [
      'was cut off by the session',
      'TunnelClosedError',
      ({ host }): void => host.end('disconnected'),
    ],
  ])(
    'says an upload %s, not merely that it was sent',
    async (_case, failure, outcome) => {
      const computer = await computers();
      const socket = computer.open(HOLDING);
      expect(await readAll(socket)).toHaveLength(0);
      const settled = new Promise<string | null>((resolve) => {
        socket.once('error', (error) => resolve(error.name));
        socket.end('upload', (error?: Error | null) => {
          if (!error) resolve(null);
        });
      });
      await waitFor(() => computer.heldWrites.length === 1);
      await flushRelay();
      expect(socket.writableFinished).toBe(false);
      outcome(computer);
      expect(await settled).toBe(failure);
      await waitFor(
        () =>
          computer.tunnels.streamCount === 0 &&
          computer.dialed[0]?.destroyed === true,
      );
    },
  );

  it('closes the server connection when the reader cancels, before or after it opened', async () => {
    const { open, dialed, opens, tunnels } = await computers();
    const early = open(HANGING);
    await waitFor(() => opens.length === 1);
    early.destroy();
    await waitFor(() => opens[0]?.signal.aborted === true);
    for (const port of [await listen(echo), HOLDING]) {
      const socket = open(port);
      await connected(socket);
      socket.resume().write('unfinished');
      if (port === HOLDING) socket.end();
      await flushRelay();
      socket.destroy();
      await waitFor(() => dialed.every((destination) => destination.destroyed));
      expect(socket.errored).toBeNull();
    }
    expect(dialed).toHaveLength(2);
    expect(tunnels.streamCount).toBe(0);
  });

  it('closes every stream with the session, and opens no more', async () => {
    const { open, host, dialed, tunnels } = await computers();
    const port = await listen(echo);
    const sockets = [open(port), open(STALLED)];
    await Promise.all(sockets.map(connected));
    const closing = Promise.all(sockets.map(errorOf));
    host.end('disconnected');
    const errors = await closing;
    errors.push(await errorOf(open(port)));
    for (const error of errors)
      expect(error).toMatchObject({
        name: 'TunnelClosedError',
        code: 'ECONNRESET',
      });
    await waitFor(() => dialed.every((socket) => socket.destroyed));
    expect(dialed).toHaveLength(2);
    expect(tunnels.streamCount).toBe(0);
  });

  it('does not call a large upload to a slow server idle', async () => {
    const { open, heldWrites } = await computers();
    const socket = open(HOLDING);
    let idle = false;
    socket.setTimeout(400, () => {
      idle = true;
    });
    socket.resume().end(randomBytes(WINDOW + 12 * TUNNEL_MAX_CHUNK_BYTES));
    let taken = 0;
    const server = setInterval(() => {
      const done = heldWrites.shift();
      if (done) taken += 1;
      done?.();
    }, 40);
    cleanups.push(() => clearInterval(server));
    await waitFor(() => socket.writableFinished);
    expect(taken).toBeGreaterThan(12);
    expect(idle).toBe(false);
    await waitFor(() => socket.destroyed);
  });
});

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const ID = '44444444-4444-4444-8444-444444444444';
const DEVICE = 'AbCdEfGhIjKlMnOpQrStUv';
const AT = '2026-12-23T00:00:00.000Z';
const WORKSPACE = { kind: 'project', projectId: 'p1', taskId: 't1' } as const;
const NODE = '/usr/local/bin/node';

function artifactOn(port: number): LiveArtifact {
  return LiveArtifactSchema.parse({
    id: ID,
    kind: 'live',
    title: 'Dashboard',
    shareScope: 'organization',
    owner: { type: 'organization', organizationId: ORG, name: 'Acme' },
    createdBy: { userId: ACCOUNT, name: 'Ada' },
    createdAt: AT,
    updatedAt: AT,
    public: { enabled: false, publishedAt: null, unpublishedAt: null },
    takedown: null,
    permissions: {
      canEdit: true,
      canChangeAudience: true,
      canSetPublic: true,
      canUnshare: true,
      canViewAnalytics: true,
      canTakedown: false,
    },
    publicSharingAllowed: true,
    live: {
      connected: false,
      lastConnectedAt: null,
      publicLinkOffForInactivityAt: null,
      servedByCaller: true,
      source: { deviceId: DEVICE, workspace: WORKSPACE, port },
    },
  });
}

class Gateway {
  bufferedAmount = 0;
  readonly sent: LiveArtifactDesktopMessage[] = [];
  readonly bytes = new Map<number, Buffer>();
  closed = false;

  constructor(
    readonly target: { readonly url: string; readonly token: string },
    private readonly handlers: LiveArtifactSocketHandlers,
  ) {
    setImmediate(() => handlers.onOpen());
  }

  sendText(text: string): void {
    this.sent.push(LiveArtifactDesktopMessageSchema.parse(JSON.parse(text)));
  }

  sendBinary(frame: Uint8Array): void {
    const data = decodeLiveArtifactDataFrame(frame);
    if (data === null) throw new Error('malformed data frame');
    const { streamId, bytes } = data;
    this.bytes.set(
      streamId,
      Buffer.concat([this.received(streamId), Buffer.from(bytes)]),
    );
    setImmediate(() =>
      this.deliver({ type: 'credit', streamId, bytes: bytes.byteLength }),
    );
  }

  close(code: number): void {
    if (this.closed) return;
    this.closed = true;
    setImmediate(() => this.handlers.onClose(code));
  }

  closeAs(reason: LiveArtifactCloseReason): void {
    this.deliver({ type: 'closing', reason });
    this.close(LIVE_ARTIFACT_CLOSE_REASONS[reason]);
  }

  deliver(message: object): void {
    if (!this.closed) this.handlers.onText(JSON.stringify(message));
  }

  hello(tokenLastsMs = 10 * 60_000): void {
    this.deliver({
      type: 'hello',
      version: 1,
      connectionId: '33333333-3333-4333-8333-333333333333',
      maxStreams: 64,
      initialWindowBytes: 256 * 1024,
      connectionWindowBytes: 4 * MiB,
      tokenExpiresAt: new Date(Date.now() + tokenLastsMs).toISOString(),
    });
  }

  received(streamId: number): Buffer {
    return this.bytes.get(streamId) ?? Buffer.alloc(0);
  }

  async open(streamId: number): Promise<unknown> {
    this.deliver({ type: 'open', streamId });
    let result: unknown;
    await waitFor(() =>
      this.sent.some((message) => {
        if (message.type !== 'opened' || message.streamId !== streamId)
          return false;
        result = message.result;
        return true;
      }),
    );
    return result;
  }

  write(streamId: number, text: string): void {
    this.handlers.onBinary(
      encodeLiveArtifactDataFrame(streamId, Buffer.from(text)),
    );
  }

  async get(streamId: number, path: string): Promise<Buffer> {
    expect(await this.open(streamId)).toEqual({ ok: true });
    this.write(
      streamId,
      `GET ${path} HTTP/1.1\r\nHost: abc.live\r\nConnection: close\r\n\r\n`,
    );
    this.deliver({ type: 'end', streamId });
    await waitFor(() =>
      this.sent.some(
        (message) => message.type === 'end' && message.streamId === streamId,
      ),
    );
    return this.received(streamId);
  }
}

const BIG = randomBytes(2 * MiB);
async function startApp(): Promise<{
  port: number;
  stop: () => Promise<void>;
}> {
  const server = createHttpServer((request, response) => {
    response.end(
      request.url === '/big' ? BIG : `hello from ${request.headers.host ?? ''}`,
    );
  });
  server.on('upgrade', (_request, socket: Socket) => {
    cleanups.push(() => socket.destroy());
    socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n');
    socket.pipe(socket);
  });
  const port = await listening(server);
  const stop = async (): Promise<void> => {
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  cleanups.push(stop);
  return { port, stop };
}

type Share = Parameters<LiveArtifactService['share']>[0];
interface Control {
  program: string;
  inWorkspace: boolean;
  gone: boolean;
  enabled: boolean;
  account: string | null;
}
interface Sharing {
  app: Awaited<ReturnType<typeof startApp>>;
  calls: Array<[string, unknown]>;
  control: Control;
  dialed: string[];
  gateways: Gateway[];
  start: (
    guard?: Partial<LiveArtifactPortGuardDeps>,
    folder?: string,
  ) => LiveArtifactService;
  share: (
    service: LiveArtifactService,
    more?: Partial<Share>,
  ) => ReturnType<LiveArtifactService['share']>;
  online: (service: LiveArtifactService, count: number) => Promise<Gateway>;
  offline: (service: LiveArtifactService, reason: string) => Promise<void>;
  saved: () => Promise<boolean>;
}

async function sharing(
  timing: LiveArtifactServiceDeps['timing'] = {},
): Promise<Sharing> {
  const dir = await mkdtemp(join(tmpdir(), 'live-artifacts-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const app = await startApp();
  const calls: Sharing['calls'] = [];
  const control: Control = {
    program: NODE,
    inWorkspace: false,
    gone: false,
    enabled: true,
    account: ACCOUNT,
  };
  const dialed: string[] = [];
  const gateways: Gateway[] = [];
  let port = 0;
  let tokens = 0;
  const answer = (name: string, params: unknown): Promise<LiveArtifact> => {
    calls.push([name, params]);
    return Promise.resolve(artifactOn(port));
  };
  const client: LiveArtifactHostedClient = {
    liveCreate: async (params) => {
      const created = !calls.some(([name]) => name === 'create');
      port = params.source.port;
      return { artifact: await answer('create', params), created };
    },
    liveRepoint: (params) => {
      port = params.port;
      return answer('repoint', params);
    },
    liveGet: () => Promise.resolve(artifactOn(port)),
    liveUpdateAudience: (params) => answer('audience', params),
    liveSetPublic: (params) => answer('public', params),
    rename: () => Promise.reject(new Error('Not used.')),
    unshare: () => Promise.resolve({ unshared: true }),
    liveConnectorToken: () => {
      if (control.gone)
        return Promise.reject(
          new LiveArtifactHostedError({ kind: 'not_found' }),
        );
      tokens += 1;
      return Promise.resolve({
        token: `lac1.token-${tokens}.sig`,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        connectUrl: 'wss://live.example.com/v1/connect',
      });
    },
  };
  const start: Sharing['start'] = (guard = {}, folder = dir) => {
    const service = new LiveArtifactService({
      account: (): Promise<{
        accountId: string;
        client: LiveArtifactHostedClient;
      } | null> =>
        Promise.resolve(
          control.account === null
            ? null
            : { accountId: control.account, client },
        ),
      enabled: (): boolean => control.enabled,
      deviceId: (): Promise<string> => Promise.resolve(DEVICE),
      store: new LiveArtifactShareStore({ dataRoot: folder, rename }),
      guard: {
        portReserved: async (asked): Promise<boolean> => {
          const reply = await answerLiveArtifactHostRequest({
            requestId: 1,
            deadlineAtMs: Date.now() + 5_000,
            method: 'portReserved',
            params: { port: asked },
          });
          if (!reply.ok || reply.method !== 'portReserved')
            throw new Error('No answer.');
          return reply.result.reserved;
        },
        listenerOwner: (): Promise<'other'> => Promise.resolve('other'),
        holders: (): Promise<Set<number>> => Promise.resolve(new Set([4242])),
        belongsToWorkspace: (): Promise<boolean> =>
          Promise.resolve(control.inWorkspace),
        executable: (): Promise<string> => Promise.resolve(control.program),
        workspaceLookupAvailable: true,
        dialer: {
          connect: ({ address, family }, dialedPort): Socket => {
            dialed.push(address);
            return connect({
              host: address,
              port: dialedPort,
              family,
              allowHalfOpen: true,
            });
          },
        },
        ...guard,
      },
      socketFactory: (target, handlers): Gateway => {
        const gateway = new Gateway(target, handlers);
        gateways.push(gateway);
        return gateway;
      },
      log: (): undefined => undefined,
      timing: {
        offlinePollMs: 20,
        offlinePollMaxMs: 40,
        onlineCheckMs: 40,
        reconnectMs: 20,
        reconnectMaxMs: 40,
        replacedMs: 40,
        disabledMs: 40,
        budgetMs: 40,
        serverCheckMs: 60,
        ...timing,
      },
    });
    cleanups.push(() => service.stopAll());
    return service;
  };
  return {
    app,
    calls,
    control,
    dialed,
    gateways,
    start,
    share: (service, more) =>
      service.share({
        mode: 'person',
        workspace: WORKSPACE,
        port: app.port,
        title: 'Dashboard',
        audience: { scope: 'organization', organizationId: ORG },
        idempotencyKey: 'key',
        ...more,
      }),
    online: async (service, count) => {
      await waitFor(() => gateways.length >= count);
      const gateway = gateways[count - 1];
      if (!gateway) throw new Error('No connection.');
      gateway.hello();
      await waitFor(() => service.status(ID)?.connected === true);
      return gateway;
    },
    offline: (service, reason) =>
      waitFor(() => service.status(ID)?.offlineReason === reason),
    saved: () =>
      readFile(join(dir, 'live-artifact-shares.json'), 'utf8').then(
        (text) => text.includes(ID),
        (error: unknown): false => {
          if (Reflect.get(Object(error), 'code') === 'ENOENT') return false;
          throw error;
        },
      ),
  };
}

const AGENT = { mode: 'agent', roots: ['/work/p1/t1'] } as const;

describe('sharing a running localhost app', () => {
  it('serves pages, a large download and a WebSocket from this computer only, and renews its token', async () => {
    const { app, calls, dialed, gateways, share, start } = await sharing();
    const service = start();
    expect(await share(service)).toMatchObject({ status: 'created' });
    expect(calls).toMatchObject([
      [
        'create',
        {
          deviceId: DEVICE,
          source: { type: 'localPort', workspace: WORKSPACE, port: app.port },
          audience: { scope: 'organization', organizationId: ORG },
        },
      ],
    ]);
    await waitFor(() => gateways.length === 1);
    const [gateway] = gateways;
    if (!gateway) throw new Error('No connection.');
    expect(gateway.target).toEqual({
      url: 'wss://live.example.com/v1/connect',
      token: 'lac1.token-1.sig',
    });
    gateway.hello(60_000);
    await waitFor(() => gateway.sent.length > 0);
    expect(gateway.sent).toEqual([
      { type: 'renew', token: 'lac1.token-2.sig' },
    ]);

    expect(String(await gateway.get(1, '/'))).toContain('hello from abc.live');
    const download = await gateway.get(2, '/big');
    expect(download.subarray(-BIG.length).equals(BIG)).toBe(true);
    await gateway.open(3);
    gateway.write(
      3,
      'GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    );
    await waitFor(() => gateway.received(3).includes('101 Switching'));
    gateway.write(3, 'frame-bytes');
    await waitFor(() => gateway.received(3).includes('frame-bytes'));

    expect(new Set([...dialed, '127.0.0.1', '::1']).size).toBe(2);
    const before = dialed.length;
    gateway.deliver({ type: 'open', streamId: 9, host: '10.0.0.1', port: 22 });
    await waitFor(() => gateway.closed);
    expect(dialed).toHaveLength(before);
  });

  it('refuses to share what it must not serve, before anything leaves this computer', async () => {
    const { app, calls, control, dialed, share, start } = await sharing();
    const refuses = async (
      reason: string,
      more: Partial<Share> = {},
      guard: Partial<LiveArtifactPortGuardDeps> = {},
    ): Promise<void> =>
      expect(await share(start(guard), more)).toEqual({
        status: 'refused',
        reason,
      });
    const release = reserveLoopbackPort(app.port);
    await refuses('appListener');
    release();
    expect(dialed).toEqual([]);
    await refuses(
      'appListener',
      {},
      { listenerOwner: () => Promise.resolve('canopy') },
    );
    const closed = await startApp();
    await closed.stop();
    await refuses('notListening', { port: closed.port });
    await refuses('notInWorkspace', { ...AGENT });
    control.inWorkspace = true;
    await refuses('notInWorkspace', { mode: 'agent', roots: [] });
    const unknown: Array<Partial<LiveArtifactPortGuardDeps>> = [
      { workspaceLookupAvailable: false },
      { listenerOwner: () => Promise.resolve('unknown') },
      { portReserved: () => Promise.reject(new Error('No answer.')) },
      { holders: () => Promise.resolve(null) },
      { executable: () => Promise.resolve(null) },
    ];
    for (const guard of unknown)
      await refuses('ownershipUnavailable', { ...AGENT }, guard);
    await refuses('unavailable', { accountId: ORG });
    control.account = null;
    await refuses('disabled');
    control.account = ACCOUNT;
    control.enabled = false;
    await refuses('disabled');
    expect(calls).toEqual([]);
  });

  it('goes offline when the app stops, or another program or this app takes its port, and returns with the shared program', async () => {
    const { app, control, gateways, offline, online, share, start } =
      await sharing();
    const service = start();
    await share(service);
    const first = await online(service, 1);
    control.program = '/usr/bin/python3';
    await offline(service, 'otherProgram');
    expect(first.closed).toBe(true);
    await pause(150);
    expect(gateways).toHaveLength(1);

    control.program = NODE;
    const second = await online(service, 2);
    const release = reserveLoopbackPort(app.port);
    expect(await second.open(1)).toEqual({ ok: false, code: 'policy' });
    await offline(service, 'appListener');
    expect(second.closed).toBe(true);
    release();

    const third = await online(service, 3);
    await app.stop();
    await offline(service, 'notListening');
    expect(third.closed).toBe(true);
  });

  it('shares from the in-app browser, lists it for its task, and moves the same link to a new port', async () => {
    const { app, calls, offline, online, start } = await sharing();
    const service = start();
    const served = (taskId = 't1'): SharedArtifactLiveServing[] =>
      liveArtifactServingRows(
        service.list().filter((entry) =>
          sameLiveArtifactWorkspace(entry.workspace, {
            ...WORKSPACE,
            taskId,
          }),
        ),
      );
    const fromBrowser = (
      port: number,
      more: object = { audience: { scope: 'private' } },
    ): ReturnType<typeof shareLiveArtifactFromBrowser> =>
      shareLiveArtifactFromBrowser((input) => service.share(input), {
        source: { type: 'localPort', workspace: WORKSPACE, port },
        title: 'Dashboard',
        idempotencyKey: 'browser',
        ...more,
      });
    const release = reserveLoopbackPort(app.port);
    expect(await fromBrowser(app.port)).toEqual({
      ok: false,
      failure: { kind: 'permission_denied', live: 'appListener' },
    });
    release();
    expect(served()).toEqual([]);

    const shared = { ok: true, artifact: { id: ID, kind: 'live' } };
    expect(await fromBrowser(app.port)).toMatchObject(shared);
    expect(served()).toEqual([
      {
        artifactId: ID,
        port: app.port,
        connected: false,
        offlineReason: null,
        lastConnectedAt: null,
      },
    ]);
    expect(served('t2')).toEqual([]);
    await online(service, 1);
    await app.stop();
    await offline(service, 'notListening');
    const lastConnectedAt: unknown = expect.any(String);
    expect(served()).toMatchObject([
      {
        connected: false,
        offlineReason: 'notListening',
        lastConnectedAt,
      },
    ]);
    expect(await fromBrowser(app.port)).toEqual({
      ok: false,
      failure: { kind: 'failed_precondition', live: 'notListening' },
    });

    const { port } = await startApp();
    expect(await fromBrowser(port, { artifactId: ID })).toMatchObject(shared);
    expect(calls.at(-1)).toMatchObject([
      'repoint',
      { artifactId: ID, deviceId: DEVICE, port },
    ]);
    expect(served()).toMatchObject([{ artifactId: ID, port }]);
    const moved = await online(service, 2);
    expect(String(await moved.get(1, '/'))).toContain('hello from');
  });

  it('lets an agent share its own workspace, and keeps that link open when it asks again', async () => {
    const { control, gateways, online, share, start } = await sharing();
    control.inWorkspace = true;
    const service = start();
    expect(await share(service, AGENT)).toMatchObject({ status: 'created' });
    const gateway = await online(service, 1);
    expect(
      await share(service, { ...AGENT, idempotencyKey: 'again' }),
    ).toMatchObject({
      status: 'unchanged',
      artifact: { id: ID },
      serving: { connected: true },
    });
    expect(gateways).toHaveLength(1);
    expect(gateway.closed).toBe(false);
  });

  it("never lets an agent move a person's share or change who can open it", async () => {
    const { app, calls, control, share, start } = await sharing();
    control.inWorkspace = true;
    const service = start();
    await share(service, { audience: { scope: 'private' } });
    const { port } = await startApp();
    const empty = await mkdtemp(join(tmpdir(), 'live-artifacts-'));
    cleanups.push(() => rm(empty, { recursive: true, force: true }));
    const forgetful = start({}, empty);
    const attempts: Array<[LiveArtifactService, Partial<Share>]> = [
      [service, { public: true }],
      [service, { audience: undefined }],
      [service, { port, artifactId: ID, audience: undefined }],
      [forgetful, { public: true }],
    ];
    for (const [asked, more] of attempts)
      expect(await share(asked, { ...AGENT, ...more })).toMatchObject({
        status: 'refused',
        reason: 'sharedByPerson',
        artifact: { id: ID },
      });
    expect(
      await share(forgetful, { ...AGENT, port, artifactId: ID }),
    ).toMatchObject({ status: 'refused', reason: 'notFound' });
    expect(calls.every(([name]) => name === 'create')).toBe(true);
    expect(service.status(ID)).toMatchObject({
      mode: 'person',
      port: app.port,
    });
    expect(forgetful.status(ID)).toBeNull();
  });

  it('reconnects when a renewal gets no answer, waiting longer each time the gateway hangs up', async () => {
    const { gateways, online, share, start } = await sharing({
      renewTimeoutMs: 100,
      reconnectMs: 150,
      reconnectMaxMs: 2_000,
    });
    const service = start();
    await share(service);
    await waitFor(() => gateways.length === 1);
    gateways[0]?.hello(60_000);
    await waitFor(() => gateways[0]?.closed === true);
    const second = await online(service, 2);
    const hungUp = Date.now();
    second.closeAs('shutdown');
    await online(service, 3);
    expect(Date.now() - hungUp).toBeGreaterThanOrEqual(280);
  });

  it('comes back after a restart, and ends for good once unshared, connected or not', async () => {
    const world = await sharing();
    const { app, calls, control, gateways, online, saved, share, start } =
      world;
    const forgotten = (service: LiveArtifactService): Promise<void> =>
      waitFor(async () => service.status(ID) === null && !(await saved()));
    const before = start();
    await share(before);
    const first = await online(before, 1);
    before.stopAll();
    await waitFor(() => first.closed);
    await pause(100);
    expect(gateways).toHaveLength(1);

    const after = start();
    await after.resume();
    const second = await online(after, 2);
    expect(calls).toHaveLength(1);
    control.gone = true;
    second.closeAs('revoked');
    await forgotten(after);

    control.gone = false;
    await share(after);
    await online(after, 3);
    after.stopAll();
    control.gone = true;
    const restarted = start();
    await restarted.resume();
    await forgotten(restarted);

    control.gone = false;
    await share(restarted);
    await online(restarted, 4);
    await app.stop();
    await world.offline(restarted, 'notListening');
    control.gone = true;
    await forgotten(restarted);
    expect(gateways).toHaveLength(4);
  });
});

describe('the app and its background service', () => {
  it("tells the service which listeners are the app's own, and nothing past the deadline", async () => {
    cleanups.push(registerCanopyProcess(4242), reserveLoopbackPort(45_678));
    const ask = (
      method: 'listeners' | 'portReserved',
      port: number,
      ms = 5_000,
    ): Promise<LiveArtifactHostReply> =>
      answerLiveArtifactHostRequest({
        requestId: 7,
        deadlineAtMs: Date.now() + ms,
        method,
        params: { port },
      });
    expect(await ask('listeners', 45_678)).toEqual({
      requestId: 7,
      method: 'listeners',
      ok: true,
      result: { reserved: true, processIds: [] },
    });
    const processIds: unknown = expect.arrayContaining([process.pid, 4242]);
    expect(await ask('listeners', 45_679)).toMatchObject({
      result: { reserved: false, processIds },
    });
    expect(await ask('portReserved', 45_678, -1)).toEqual({
      requestId: 7,
      method: 'portReserved',
      ok: false,
      reason: 'expired',
    });
  });

  it('attaches again after the service restarts, stays away once the app quits, and still sends an unshare or an allowed rename', async () => {
    let renaming = false;
    type Listener = (frame: {
      kind: 'item';
      item: LiveArtifactHostRequest;
    }) => void;
    interface Daemon {
      session: unknown;
      ended: AbortController;
      ask: (item: LiveArtifactHostRequest) => void;
      calls: Array<[string, unknown]>;
    }
    const daemon = (): Daemon => {
      const ended = new AbortController();
      const calls: Daemon['calls'] = [];
      let listener: Listener = () => undefined;
      const client = {
        signal: ended.signal,
        openStream: (name: string): Promise<unknown> => {
          calls.push(['open', name]);
          return Promise.resolve({
            onFrame: (next: Listener): (() => void) => {
              listener = next;
              return () => undefined;
            },
            close: (): void => void calls.push(['close', name]),
          });
        },
        instruction: (name: string, params: unknown): Promise<unknown> => {
          calls.push([name, params]);
          return Promise.resolve({ status: 'answered', unshared: true });
        },
      };
      return {
        session: { signal: ended.signal, client },
        ended,
        ask: (item) => listener({ kind: 'item', item }),
        calls,
      };
    };
    const [first, second, third] = [daemon(), daemon(), daemon()];
    const connections = jest
      .fn<Promise<unknown>, []>()
      .mockResolvedValueOnce(first.session)
      .mockRejectedValueOnce(new Error('The daemon is starting.'))
      .mockResolvedValue(second.session);
    const protocol = jest.requireActual<object>('@canopy/protocol/canopy-core');
    const doubles: Record<string, () => unknown> = {
      '@canopy/protocol/canopy-core': () => protocol,
      '../../canopy-runtime/electron-daemon-access': () => ({
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          Promise.resolve({ authorityId: 'a', canonicalDataRoot: '/data' }),
        getElectronDaemonConnections: (): unknown => ({ get: connections }),
      }),
      '../../canopy-runtime/electron-daemon-health': () => ({
        getElectronDaemonHealth: (): unknown => ({
          isLatched: (): boolean => false,
        }),
      }),
      '../../canopy-cloud/daemon-account-provisioning': () => ({
        daemonCloudAccountAdmissionIdentity: (): Promise<undefined> =>
          Promise.resolve(undefined),
      }),
      '../../feature-flags': () => ({
        getFeatureFlagService: (): unknown => ({
          isEnabled: (key: string): boolean =>
            renaming || key !== 'canopy-shared-artifact-rename',
          onSnapshotChanged: (): (() => void) => () => undefined,
        }),
      }),
      '../../lib/paths': () => ({
        getDataDir: (): string => '/data',
        isSameDataRoot: (): Promise<boolean> => Promise.resolve(true),
      }),
    };
    const route: { current?: typeof LiveArtifactsRoute } = {};
    jest.isolateModules(() => {
      for (const [name, make] of Object.entries(doubles))
        jest.doMock(name, make);
      route.current = jest.requireActual<typeof LiveArtifactsRoute>(
        '../../lib/daemon-live-artifacts-route',
      );
      for (const name of Object.keys(doubles)) jest.dontMock(name);
    });
    const live = route.current;
    if (live === undefined) throw new Error('No route.');
    cleanups.push(() => live.stopLiveArtifacts());
    const attached = ['open', 'core.liveArtifactHost.requests'];

    live.startLiveArtifacts();
    await waitFor(() => first.calls.length === 1);
    first.ended.abort();
    await waitFor(() => second.calls.length === 1);
    second.ask({
      requestId: 3,
      deadlineAtMs: Date.now() + 5_000,
      method: 'portReserved',
      params: { port: 45_681 },
    });
    await waitFor(() => second.calls.length === 2);
    live.stopLiveArtifacts();
    expect(second.calls).toEqual([
      attached,
      [
        'core.liveArtifactHost.respond',
        {
          reply: {
            requestId: 3,
            method: 'portReserved',
            ok: true,
            result: { reserved: false },
          },
        },
      ],
      ['close', 'core.liveArtifactHost.requests'],
    ]);
    expect(first.calls[0]).toEqual(attached);
    second.ended.abort();
    connections.mockResolvedValue(third.session);
    await pause(1_200);
    expect(third.calls).toEqual([]);

    const target = { accountId: ACCOUNT, artifactId: ID };
    expect(
      await live.unshareArtifact({ ...target, idempotencyKey: 'key' }),
    ).toEqual({ status: 'answered', unshared: true });
    expect(third.calls).toEqual([
      [
        'core.liveArtifactHost.unshare',
        { ...target, _meta: { idempotencyKey: 'key' } },
      ],
    ]);
    const named = { ...target, title: 'Weekly numbers' };
    const rename = (): Promise<LiveArtifactHostRenameOutcome> =>
      live.renameArtifact({ ...named, idempotencyKey: 'key' });
    expect(await rename()).toEqual({
      status: 'refused',
      kind: 'capability_unavailable',
    });
    expect(third.calls).toHaveLength(1);
    renaming = true;
    expect(await rename()).toMatchObject({ status: 'answered' });
    expect(third.calls.slice(1)).toEqual([
      [
        'core.liveArtifactHost.rename',
        { ...named, _meta: { idempotencyKey: 'key' } },
      ],
    ]);
    connections.mockRejectedValue(new Error('The daemon is starting.'));
    expect(
      await live.unshareArtifact({ ...target, idempotencyKey: 'key' }),
    ).toEqual({ status: 'refused', kind: 'unavailable' });
    expect(await rename()).toEqual({ status: 'refused', kind: 'unavailable' });
  });
});

describe('managing a shared artifact from its window', () => {
  type Handler = (
    event: IpcMainInvokeEvent,
    ...args: unknown[]
  ) => Promise<unknown>;
  const mainWindow = standIn<IpcMainInvokeEvent>({ sender: { id: 1 } });
  const otherSender = standIn<IpcMainInvokeEvent>({ sender: { id: 2 } });

  async function channel(name: string): Promise<Handler> {
    const handlers = new Map<string, Handler>();
    jest.spyOn(ipcMain, 'removeHandler').mockImplementation(() => undefined);
    jest.spyOn(ipcMain, 'handle').mockImplementation((key, handler) => {
      handlers.set(key, async (...args): Promise<unknown> => {
        const answer: unknown = await Reflect.apply(handler, undefined, args);
        return answer;
      });
    });
    const { registerSharedArtifactsHandlers } =
      await import('../../ipc/shared-artifacts');
    registerSharedArtifactsHandlers((event) => {
      if (event !== mainWindow) throw new Error('Not an app window.');
      return { surface: 'main', caller: standIn({}) };
    });
    const handler = handlers.get(name);
    if (handler === undefined) throw new Error(`No ${name} channel.`);
    return handler;
  }
  const refused = (kind: string, more: object = {}): object => ({
    ok: false,
    kind,
    ...more,
  });
  beforeEach(() => {
    mockCloudAccount.id = ACCOUNT;
  });

  it('unshares as the signed-in account, passes failures on, and forgets the source only once unshared', async () => {
    const unshare = await channel(IPC_CHANNELS.sharedArtifactsUnshare);
    const forgotten = jest
      .spyOn(getSharedArtifactPublisher(), 'forgetArtifact')
      .mockResolvedValue(undefined);
    const input = { artifactId: ID, idempotencyKey: 'unshare-1' };
    expect(await unshare(otherSender, input)).toEqual(
      refused('permission_denied'),
    );
    expect(await unshare(mainWindow, { ...input, accountId: ORG })).toEqual(
      refused('invalid_argument'),
    );
    mockCloudAccount.id = null;
    expect(await unshare(mainWindow, input)).toEqual(
      refused('capability_unavailable'),
    );
    mockCloudAccount.id = ACCOUNT;
    expect(mockUnshare).not.toHaveBeenCalled();

    const code = 'core.sharedArtifact.storageUnavailable';
    const liveCode = 'core.sharedArtifact.live.disabled';
    const failures: Array<[LiveArtifactHostUnshareOutcome, object]> = [
      [
        { status: 'refused', kind: 'unavailable', code },
        refused('unavailable', { code }),
      ],
      [
        { status: 'refused', kind: 'failed_precondition', liveCode },
        refused('failed_precondition', { live: 'disabled' }),
      ],
    ];
    for (const [outcome, shown] of failures) {
      mockUnshare.mockResolvedValueOnce(outcome);
      expect(await unshare(mainWindow, input)).toEqual(shown);
    }
    expect(forgotten).not.toHaveBeenCalled();
    mockUnshare.mockResolvedValueOnce({ status: 'answered', unshared: true });
    expect(await unshare(mainWindow, input)).toEqual({
      ok: true,
      value: { unshared: true },
    });
    expect(forgotten.mock.calls).toEqual([[ACCOUNT, ID]]);
    expect(mockUnshare).toHaveBeenLastCalledWith({
      accountId: ACCOUNT,
      ...input,
    });
  });

  it('renames as the signed-in account with a trimmed title, passes failures on, and keeps the source', async () => {
    const rename = await channel(IPC_CHANNELS.sharedArtifactsRename);
    const forgotten = jest
      .spyOn(getSharedArtifactPublisher(), 'forgetArtifact')
      .mockResolvedValue(undefined);
    const input = {
      artifactId: ID,
      title: '  Weekly numbers ',
      idempotencyKey: 'rename-1',
    };
    expect(await rename(otherSender, input)).toEqual(
      refused('permission_denied'),
    );
    for (const bad of [
      { accountId: ORG },
      { artifactId: 'not-an-id' },
      { idempotencyKey: '' },
      { title: '   ' },
      { title: 'x'.repeat(257) },
    ])
      expect(await rename(mainWindow, { ...input, ...bad })).toEqual(
        refused('invalid_argument'),
      );
    mockCloudAccount.id = null;
    expect(await rename(mainWindow, input)).toEqual(
      refused('capability_unavailable'),
    );
    mockCloudAccount.id = ACCOUNT;
    expect(mockRename).not.toHaveBeenCalled();

    const code = 'core.sharedArtifact.takenDown';
    const failures: Array<[LiveArtifactHostRenameOutcome, object]> = [
      [
        { status: 'refused', kind: 'capability_unavailable' },
        refused('capability_unavailable'),
      ],
      [
        { status: 'refused', kind: 'failed_precondition', code },
        refused('failed_precondition', { code }),
      ],
    ];
    for (const [outcome, shown] of failures) {
      mockRename.mockResolvedValueOnce(outcome);
      expect(await rename(mainWindow, input)).toEqual(shown);
    }
    const artifact = artifactOn(4000);
    mockRename.mockResolvedValueOnce({ status: 'answered', artifact });
    expect(await rename(mainWindow, input)).toEqual({
      ok: true,
      value: artifact,
    });
    expect(mockRename).toHaveBeenLastCalledWith({
      accountId: ACCOUNT,
      ...input,
      title: 'Weekly numbers',
    });
    expect(forgotten).not.toHaveBeenCalled();
  });

  it('lists, adds and removes people as the signed-in person, and refuses other senders and bad requests', async () => {
    const calls: unknown[] = [];
    const personId = '77777777-7777-4777-8777-777777777777';
    const listed = {
      people: [
        {
          id: personId,
          email: 'ana@example.com',
          addedAt: AT,
          invitedBy: { userId: ACCOUNT, name: 'Me' },
        },
      ],
      maxPeople: 50,
    };
    const results: Record<string, object> = {
      list: listed,
      add: {
        ...listed,
        refused: [{ email: 'me@example.com', reason: 'self' }],
      },
      remove: { people: [], maxPeople: 50, removed: true },
    };
    let missing = false;
    const web = createHttpServer((request, response) => {
      const { url, headers } = request;
      let text = '';
      request.on('data', (chunk) => (text += String(chunk)));
      request.on('end', () => {
        const body = z
          .object({ method: z.string(), params: z.unknown() })
          .parse(JSON.parse(text));
        calls.push([url, headers.authorization, body.method, body.params]);
        response.writeHead(missing ? 404 : 200, {
          'Content-Type': 'application/json',
        });
        const error = {
          kind: 'not_found',
          message: 'Server text that never reaches the window.',
          retry: { kind: 'never' },
        };
        const result = results[body.method.split('.').at(-1) ?? ''];
        response.end(JSON.stringify(missing ? { error } : { result }));
      });
    });
    cleanups.push(() => web.close());
    mockCloudAccount.baseUrl = `http://127.0.0.1:${await listening(web)}`;
    const people = await channel(IPC_CHANNELS.sharedArtifactsPeople);
    const list = { type: 'list', artifactId: ID };

    mockCloudAccount.id = null;
    expect(await people(mainWindow, list)).toEqual(
      refused('capability_unavailable'),
    );
    mockCloudAccount.id = ACCOUNT;
    expect(await people(otherSender, list)).toEqual(
      refused('permission_denied'),
    );
    for (const bad of [
      { ...list, type: 'grant' },
      { ...list, everyone: true },
      { ...list, type: 'add', emails: [] },
      {
        ...list,
        type: 'add',
        emails: Array.from({ length: 11 }, (_, i) => `p${i}@example.com`),
      },
      { ...list, type: 'remove', personId: 'not-an-id' },
    ])
      expect(await people(mainWindow, bad)).toEqual(
        refused('invalid_argument'),
      );
    expect(calls).toEqual([]);

    const requests: Array<[string, object]> = [
      ['list', {}],
      ['add', { emails: ['ana@example.com', 'me@example.com'] }],
      ['remove', { personId }],
    ];
    for (const [type, params] of requests) {
      expect(await people(mainWindow, { ...list, type, ...params })).toEqual({
        ok: true,
        value: results[type],
      });
      expect(calls.at(-1)).toEqual([
        '/api/v1/shared-artifacts/operations',
        'Bearer desktop-key',
        `core.sharedArtifact.viewer.${type}`,
        { artifactId: ID, ...params },
      ]);
    }
    missing = true;
    expect(await people(mainWindow, list)).toEqual(refused('not_found'));
  });

  it('is never reachable over Remote Control', async (): Promise<void> => {
    const { controller, invoked } = await computers({
      disposition: getRemoteChannelDisposition,
    });
    for (const [name, input] of [
      [IPC_CHANNELS.sharedArtifactsPeople, { type: 'list', artifactId: ID }],
      [
        IPC_CHANNELS.sharedArtifactsRename,
        { artifactId: ID, title: 'Weekly numbers', idempotencyKey: 'rename-1' },
      ],
      [
        IPC_CHANNELS.sharedArtifactsUnshare,
        { artifactId: ID, idempotencyKey: 'unshare-1' },
      ],
    ] as const) {
      expect(getRemoteChannelDisposition(name)).toBe('blocked');
      await expect(
        controller.request(REMOTE_METHODS.invoke, {
          channel: name,
          args: [input],
        }),
      ).rejects.toThrow();
    }
    expect(invoked).toEqual([]);
  });
});

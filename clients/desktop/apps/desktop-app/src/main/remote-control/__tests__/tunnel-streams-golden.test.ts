import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import {
  createServer as createHttpServer,
  type Server as HttpServer,
} from 'node:http';
import {
  connect,
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, type Readable, type Writable } from 'node:stream';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  getRemoteChannelDisposition,
  type RemoteChannelDisposition,
} from '@canopy/desktop-shared/remote-control/channel-dispositions';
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
const refuseUnshare: typeof LiveArtifactsRoute.unshareArtifact = () =>
  Promise.resolve({ status: 'refused', kind: 'unavailable' });
const mockUnshare = { run: refuseUnshare };
const refuseRename: typeof LiveArtifactsRoute.renameArtifact = () =>
  Promise.resolve({ status: 'refused', kind: 'unavailable' });
const mockRename = { run: refuseRename };
jest.mock('../../lib/daemon-live-artifacts-route', () => ({
  ...jest.requireActual<object>('../../lib/daemon-live-artifacts-route'),
  unshareArtifact: (
    ...args: Parameters<typeof LiveArtifactsRoute.unshareArtifact>
  ): Promise<LiveArtifactHostUnshareOutcome> => mockUnshare.run(...args),
  renameArtifact: (
    ...args: Parameters<typeof LiveArtifactsRoute.renameArtifact>
  ): Promise<LiveArtifactHostRenameOutcome> => mockRename.run(...args),
}));

import type { HostBridge } from '../host/bridge-window';
import { RemoteHostSession } from '../host/host-session';
import { RemoteUploadStore } from '../host/uploads';
import {
  HelloResultSchema,
  REMOTE_EVENTS,
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_TRANSPORT_RESUME_VERSION,
  TUNNEL_INITIAL_WINDOW_BYTES,
  TUNNEL_MAX_CHUNK_BYTES,
  TUNNEL_SESSION_WINDOW_BYTES,
  TunnelCreditParamsSchema,
  TunnelDataParamsSchema,
  TunnelEndParamsSchema,
  TunnelOpenParamsSchema,
} from '../remote-protocol';
import { RpcPeer } from '../transport/rpc-peer';
import type { AckCadence, SecureSession } from '../transport/session-manager';
import {
  TunnelClosedError,
  TunnelStreamMux,
  type TunnelSocket,
  type TunnelOpenDecision,
  type TunnelOpenHandler,
  type TunnelOpenRequest,
  type TunnelTransport,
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
  AnySharedArtifactSchema,
  LiveArtifactSchema,
  type LiveArtifact,
  type LiveArtifactCreateParams,
  type LiveArtifactHostRenameOutcome,
  type LiveArtifactHostReply,
  type LiveArtifactHostRequest,
  type LiveArtifactHostUnshareOutcome,
  type LiveArtifactRepointParams,
} from '@canopy/protocol/canopy-core';
import {
  LiveArtifactHostedError,
  LiveArtifactService,
  LiveArtifactShareStore,
  sameLiveArtifactWorkspace,
  type LiveArtifactConnectorTiming,
  type LiveArtifactHostedClient,
  type LiveArtifactPortGuardDeps,
  type LiveArtifactSocket,
  type LiveArtifactSocketFactory,
  type LiveArtifactSocketHandlers,
} from '@canopy/core-runtime/node/live-artifacts';
import type { LiveArtifactWorkspace } from '@canopy/protocol/shared-artifacts';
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
  type LiveArtifactBrowserShare,
} from '../../shared-artifacts/live-browser-share';

jest.setTimeout(120_000);

const VERSION = {
  protocolVersion: REMOTE_PROTOCOL_VERSION,
  appVersion: '1.0.0',
};
const MiB = 1024 * 1024;

interface Harness {
  hub: InMemoryRelayHub;
  laptop: TestDevice;
  studio: TestDevice;
  host: RemoteHostSession;
  controller: RpcPeer;
  hostSession: SecureSession;
  controllerSession: SecureSession;
  tunnels: TunnelStreamMux;
  dialed: Socket[];
  opens: TunnelOpenRequest[];
  abortedOpens: { count: number };
  invokes: string[];
  flow: { arrived: number; credited: number; peak: number };
  ignoreCredit: Set<number>;
  sentEnds: number[];
  events: Map<string, string[]>;
}

const STALLED_PORT = 9;
const HANGING_PORT = 7;
const PENDING_PORT = 11;
const GENERATED_PORT = 17;

const generator: {
  total: number;
  produced: number;
  digests: Array<Promise<string>>;
} = { total: 0, produced: 0, digests: [] };

function generatedSocket(): Duplex {
  const total = generator.total;
  const hash = createHash('sha256');
  let produced = 0;
  let finish: (digest: string) => void = (): void => undefined;
  generator.digests.push(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  const socket: Duplex = new Duplex({
    read: (): void => {
      const size = Math.min(TUNNEL_MAX_CHUNK_BYTES, total - produced);
      if (size > 0) {
        const part = randomBytes(size);
        produced += size;
        generator.produced += size;
        hash.update(part);
        socket.push(part);
        if (produced < total) return;
      }
      socket.push(null);
      finish(hash.digest('hex'));
    },
    write: (_chunk, _encoding, done): void => done(),
  });
  return socket;
}

const fakeSockets: Duplex[] = [];
const heldWrites: Array<(error?: Error | null) => void> = [];

function pendingSocket(): Duplex {
  let writes = 0;
  const socket = new Duplex({
    highWaterMark: 64 * 1024 * 1024,
    read: (): void => undefined,
    write: (_chunk, _encoding, done): void => {
      writes += 1;
      if (writes > 1) done();
      else heldWrites.push(done);
    },
  });
  socket.push(null);
  return socket;
}

const LOOPBACK = { class: 'loopback' } as const;
function openLoopback(mux: TunnelStreamMux, port: number): TunnelSocket {
  return mux.openStream('localhost', port, LOOPBACK);
}

function stalledSocket(): Duplex {
  return new Duplex({
    read: (): void => undefined,
    write: (): void => undefined,
  });
}

function dialLocal(
  dialed: Socket[],
  opens: TunnelOpenRequest[],
  abortedOpens: { count: number },
): TunnelOpenHandler {
  return (request, signal) =>
    new Promise((resolve) => {
      opens.push(request);
      if (request.port === HANGING_PORT) {
        signal.addEventListener('abort', () => {
          abortedOpens.count += 1;
          resolve({ ok: false, code: 'unavailable' });
        });
        return;
      }
      const make = new Map([
        [PENDING_PORT, pendingSocket],
        [GENERATED_PORT, generatedSocket],
        [STALLED_PORT, stalledSocket],
      ]).get(request.port);
      if (make) {
        const socket = make();
        fakeSockets.push(socket);
        resolve({ ok: true, socket });
        return;
      }
      const socket = connect({
        host: '127.0.0.1',
        port: request.port,
        allowHalfOpen: true,
      });
      const abort = (): void => {
        socket.destroy();
        resolve({ ok: false, code: 'unavailable' });
      };
      signal.addEventListener('abort', abort, { once: true });
      socket.once('connect', () => {
        signal.removeEventListener('abort', abort);
        dialed.push(socket);
        resolve({ ok: true, socket });
      });
      socket.once('error', () => {
        signal.removeEventListener('abort', abort);
        resolve({ ok: false, code: 'refused' });
      });
    });
}

async function harness(
  options: {
    kind?: DeviceKind;
    open?: TunnelOpenHandler | null;
    openTimeoutMs?: number;
    controllerAckCadence?: AckCadence;
    hostMaxStreams?: number;
    controllerHeldBytesLimit?: number;
    sharedHost?: Pick<Harness, 'hub' | 'studio'>;
    recordEvents?: boolean;
    disposition?: (channel: string) => RemoteChannelDisposition;
  } = {},
): Promise<Harness> {
  const hub = options.sharedHost?.hub ?? new InMemoryRelayHub();
  const laptop = createTestDevice(
    hub,
    'Laptop',
    options.controllerAckCadence
      ? { ackCadence: options.controllerAckCadence }
      : {},
  );
  const studio = options.sharedHost?.studio ?? createTestDevice(hub, 'Studio');
  await flushRelay();
  const { initiator, responder } = await openControlSession(laptop, studio);
  const dialed: Socket[] = [];
  const opens: TunnelOpenRequest[] = [];
  const abortedOpens = { count: 0 };
  const invokes: string[] = [];
  const bridge: HostBridge = {
    getChatInterest: (): undefined => undefined,
    window: null,
    invoke: (channel: string): Promise<unknown> => {
      invokes.push(channel);
      return Promise.resolve({ answered: channel });
    },
    post: (): void => undefined,
    onPush: (): (() => void) => (): void => undefined,
    onClosed: (): (() => void) => (): void => undefined,
    destroy: (): void => undefined,
  };
  const open =
    options.open === undefined
      ? dialLocal(dialed, opens, abortedOpens)
      : options.open;
  const host = new RemoteHostSession({
    session: responder,
    kind: options.kind ?? 'desktop',
    attributedDeviceId: responder.peerDeviceId,
    createBridge: (): Promise<HostBridge> => Promise.resolve(bridge),
    mainWindowPushes: { subscribe: (): (() => void) => (): void => undefined },
    uploads: new RemoteUploadStore(join(tmpdir(), 'tunnel-streams-uploads')),
    readFile: (): Promise<never> =>
      Promise.reject(new Error('no reads in this test')),
    disposition: options.disposition ?? ((): 'tunnel' => 'tunnel'),
    isAuthorized: (): boolean => true,
    version: VERSION,
    hello: (): { name: string; platform: 'darwin' } => ({
      name: 'Studio',
      platform: 'darwin',
    }),
    onClose: (): void => undefined,
    ...(open === null ? {} : { tunnelOpen: open }),
    ...(options.hostMaxStreams === undefined
      ? {}
      : { tunnelMaxStreams: options.hostMaxStreams }),
  });
  const flow = { arrived: 0, credited: 0, peak: 0 };
  const ignoreCredit = new Set<number>();
  const sentEnds: number[] = [];
  const events = new Map<string, string[]>();
  function record(direction: string, name: string, payload: unknown): void {
    if (
      !options.recordEvents ||
      !payload ||
      typeof payload !== 'object' ||
      !('streamId' in payload)
    )
      return;
    const key = `${direction}-${String(payload.streamId)}`;
    const log = events.get(key) ?? [];
    log.push(name);
    events.set(key, log);
  }
  let tunnels: TunnelStreamMux | null = null;
  const controller = new RpcPeer(initiator, {
    onRequest: (): Promise<never> =>
      Promise.reject(new Error('unexpected request')),
    onEvent: (name, payload): void => {
      record('in', name, payload);
      if (name === REMOTE_EVENTS.tunnelData) {
        const data = TunnelDataParamsSchema.safeParse(payload);
        if (data.success) {
          flow.arrived += data.data.bytes.byteLength;
          flow.peak = Math.max(flow.peak, flow.arrived - flow.credited);
        }
      }
      const credit = TunnelCreditParamsSchema.safeParse(payload);
      if (
        name === REMOTE_EVENTS.tunnelCredit &&
        credit.success &&
        ignoreCredit.has(credit.data.streamId)
      )
        return;
      tunnels?.handleEvent(name, payload);
    },
  });
  const transport: TunnelTransport = {
    notify: (name, payload, notifyOptions) => {
      record('out', name, payload);
      if (name === REMOTE_EVENTS.tunnelCredit)
        flow.credited += TunnelCreditParamsSchema.parse(payload).bytes;
      if (name === REMOTE_EVENTS.tunnelEnd)
        sentEnds.push(TunnelEndParamsSchema.parse(payload).streamId);
      return controller.notify(name, payload, notifyOptions);
    },
    request: (method, params, requestOptions) =>
      controller.request(method, params, requestOptions),
    heldBytes: () => initiator.heldBytes,
    onHeldBytesReleased: (listener) => initiator.onHeldBytesReleased(listener),
  };
  tunnels = new TunnelStreamMux({
    role: 'controller',
    transport,
    ...(options.openTimeoutMs === undefined
      ? {}
      : { openTimeoutMs: options.openTimeoutMs }),
    ...(options.controllerHeldBytesLimit === undefined
      ? {}
      : { heldBytesLimit: options.controllerHeldBytesLimit }),
  });
  const mux = tunnels;
  controller.onClose(() => mux.close());
  const hello = HelloResultSchema.parse(
    await controller.request(REMOTE_METHODS.hello, {
      version: VERSION,
      transport: { resume: REMOTE_TRANSPORT_RESUME_VERSION },
    }),
  );
  initiator.setResumeNegotiated(
    (hello.transport?.resume ?? 0) >= REMOTE_TRANSPORT_RESUME_VERSION,
  );
  return {
    hub,
    laptop,
    studio,
    host,
    controller,
    hostSession: responder,
    controllerSession: initiator,
    tunnels,
    dialed,
    opens,
    abortedOpens,
    invokes,
    flow,
    ignoreCredit,
    sentEnds,
    events,
  };
}

const servers: Server[] = [];
const serverSockets: Socket[] = [];

async function listen(onConnection: (socket: Socket) => void): Promise<number> {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    serverSockets.push(socket);
    onConnection(socket);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('No port.');
  }
  return address.port;
}

function echo(socket: Socket): void {
  socket.on('error', () => undefined);
  socket.pipe(socket);
}

function serve(payload: Buffer): (socket: Socket) => void {
  return (socket) => {
    socket.on('error', () => undefined);
    socket.end(payload);
  };
}

function connected(socket: TunnelSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
}

async function readAll(socket: TunnelSocket): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of socket) {
    if (Buffer.isBuffer(part)) parts.push(part);
  }
  return Buffer.concat(parts);
}

async function readUntilClosed(socket: TunnelSocket): Promise<Buffer> {
  const parts: Buffer[] = [];
  socket.on('data', (part: Buffer) => parts.push(part));
  await once(socket, 'close');
  return Buffer.concat(parts);
}

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${condition.toString()}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

async function writeGenerated(
  socket: Writable,
  total: number,
): Promise<string> {
  const hash = createHash('sha256');
  const piece = 64 * 1024;
  for (let written = 0; written < total; written += piece) {
    const part = randomBytes(Math.min(piece, total - written));
    hash.update(part);
    if (!socket.write(part)) await once(socket, 'drain');
  }
  socket.end();
  return hash.digest('hex');
}

async function hashAll(
  readable: Readable,
  onRead: (bytes: number) => void = (): void => undefined,
): Promise<{ digest: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const part of readable) {
    if (!Buffer.isBuffer(part)) continue;
    hash.update(part);
    bytes += part.byteLength;
    onRead(part.byteLength);
  }
  return { digest: hash.digest('hex'), bytes };
}

function errorOf(socket: TunnelSocket): Promise<Error> {
  return new Promise((resolve) => socket.once('error', resolve));
}

function daemonLiveArtifactsRoute(
  connections: () => Promise<unknown>,
  flagOn: (key: string) => boolean = () => true,
): typeof LiveArtifactsRoute {
  const doubles: Record<string, () => unknown> = {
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
        isEnabled: flagOn,
        onSnapshotChanged: (): (() => void) => () => undefined,
      }),
    }),
    '../../lib/paths': () => ({
      getDataDir: (): string => '/data',
      isSameDataRoot: (): Promise<boolean> => Promise.resolve(true),
    }),
  };
  const protocol = jest.requireActual<object>('@canopy/protocol/canopy-core');
  const route: { current?: typeof LiveArtifactsRoute } = {};
  try {
    jest.isolateModules(() => {
      jest.doMock('@canopy/protocol/canopy-core', () => protocol);
      for (const [name, make] of Object.entries(doubles))
        jest.doMock(name, make);
      route.current = jest.requireActual<typeof LiveArtifactsRoute>(
        '../../lib/daemon-live-artifacts-route',
      );
    });
  } finally {
    for (const name of [
      '@canopy/protocol/canopy-core',
      ...Object.keys(doubles),
    ])
      jest.dontMock(name);
  }
  if (route.current === undefined) throw new Error('No route.');
  return route.current;
}

describe('tunnel streams over a Remote Control session', () => {
  let current: Harness | null = null;

  afterEach(async () => {
    if (current) {
      current.controller.close('closed');
      current.host.close('closed');
      current.laptop.manager.dispose();
      current.studio.manager.dispose();
    }
    current = null;
    for (const socket of serverSockets.splice(0)) socket.destroy();
    for (const socket of fakeSockets.splice(0)) socket.destroy();
    heldWrites.length = 0;

    for (const server of servers.splice(0)) server.close();
    generator.total = 0;

    generator.produced = 0;
    generator.digests = [];
    await flushRelay();
  });

  it('delivers a half-close: the server answers after the client ends', async () => {
    current = await harness();
    const port = await listen((server) => {
      const parts: Buffer[] = [];
      server.on('data', (part: Buffer) => parts.push(part));
      server.on('end', () => {
        server.end(`bye ${Buffer.concat(parts).toString()}`);
      });
    });

    const socket = openLoopback(current.tunnels, port);
    await connected(socket);
    socket.end('hello');
    const reply = await readAll(socket);

    expect(reply.toString()).toBe('bye hello');
    if (!socket.closed) await once(socket, 'close');
    expect(socket.errored).toBeNull();
    const [dialed] = current.dialed;
    if (!dialed) throw new Error('Nothing dialed.');
    if (!dialed.destroyed) await once(dialed, 'close');
  });

  it('never has more bytes in flight than the window while the reader is slow', async () => {
    current = await harness();
    const total = 4 * TUNNEL_INITIAL_WINDOW_BYTES;
    generator.total = total;

    const socket = openLoopback(current.tunnels, GENERATED_PORT);
    await connected(socket);
    socket.end();
    socket.pause();
    const { flow } = current;
    await waitFor(() => flow.arrived >= TUNNEL_INITIAL_WINDOW_BYTES);
    for (let round = 0; round < 10; round += 1) await flushRelay();
    expect(flow.arrived).toBe(TUNNEL_INITIAL_WINDOW_BYTES);
    expect(flow.credited).toBe(0);
    expect(generator.produced).toBeLessThan(2 * TUNNEL_INITIAL_WINDOW_BYTES);

    const hash = createHash('sha256');
    let read = 0;
    while (read < total) {
      const part: unknown = socket.read(16 * 1024) ?? socket.read();
      if (Buffer.isBuffer(part)) {
        hash.update(part);
        read += part.byteLength;
        expect(socket.readableLength).toBeLessThanOrEqual(
          TUNNEL_INITIAL_WINDOW_BYTES,
        );
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(hash.digest('hex')).toBe(await generator.digests[0]);
    expect(flow.peak).toBeLessThanOrEqual(TUNNEL_INITIAL_WINDOW_BYTES);
    expect(current.tunnels.problems.overruns).toBe(0);
  });

  it('resets every stream when the session closes', async () => {
    current = await harness();
    const port = await listen(echo);
    const sockets = [
      openLoopback(current.tunnels, port),
      openLoopback(current.tunnels, port),
      openLoopback(current.tunnels, port),
    ];
    await Promise.all(sockets.map(connected));
    for (const socket of sockets) socket.write('still open');
    await flushRelay();
    const errors = sockets.map(errorOf);
    const dialedClosed = current.dialed.map((socket) => once(socket, 'close'));

    current.host.end('disconnected');

    for (const error of await Promise.all(errors)) {
      expect(error).toBeInstanceOf(TunnelClosedError);
    }
    await Promise.all(dialedClosed);
    expect(current.dialed).toHaveLength(3);
    expect(current.tunnels.streamCount).toBe(0);
    const late = openLoopback(current.tunnels, port);
    expect(await errorOf(late)).toBeInstanceOf(TunnelClosedError);
  });

  it('resets only the stream a malformed or overrunning message names', async () => {
    current = await harness();
    const port = await listen(echo);
    const victim = openLoopback(current.tunnels, port);
    const overrun = openLoopback(current.tunnels, STALLED_PORT);
    const bystander = openLoopback(current.tunnels, port);
    await Promise.all([victim, overrun, bystander].map(connected));
    const victimError = errorOf(victim);
    const overrunError = errorOf(overrun);

    current.controller.notify(REMOTE_EVENTS.tunnelData, {
      streamId: victim.streamId,
      bytes: new Uint8Array(TUNNEL_MAX_CHUNK_BYTES + 1),
    });
    current.ignoreCredit.add(overrun.streamId);
    for (
      let sent = 0;
      sent <= 2 * TUNNEL_INITIAL_WINDOW_BYTES;
      sent += TUNNEL_MAX_CHUNK_BYTES
    ) {
      current.controller.notify(REMOTE_EVENTS.tunnelData, {
        streamId: overrun.streamId,
        bytes: new Uint8Array(TUNNEL_MAX_CHUNK_BYTES),
      });
    }

    expect(await victimError).toMatchObject({
      name: 'TunnelResetError',
      code: 'protocol',
    });
    expect(await overrunError).toMatchObject({
      name: 'TunnelResetError',
      code: 'flow_control',
    });
    bystander.end('still here');
    expect((await readAll(bystander)).toString()).toBe('still here');
    await expect(
      current.controller.request(REMOTE_METHODS.invoke, {
        channel: 'app:get-version',
        args: [],
      }),
    ).resolves.toEqual({ answered: 'app:get-version' });
    expect(current.controller.isClosed).toBe(false);
  });

  it.each(['declared', 'detected'])(
    'leaves %s TLS uncompressed and compresses plain streams',
    async (mode) => {
      current = await harness();
      const { hub, tunnels, laptop, studio } = current;
      const payload = Buffer.alloc(MiB, 0x61);
      const declared = mode === 'declared';
      const port = await listen(declared ? serve(payload) : echo);
      for (const tls of [false, true]) {
        const before = hub.delivered.length;
        const socket = tunnels.openStream(
          'localhost',
          port,
          declared ? { ...LOOPBACK, tls } : LOOPBACK,
        );
        if (declared) socket.end();
        else {
          await connected(socket);
          payload[0] = tls ? 0x16 : 0x47;
          socket.end(payload);
        }
        expect((await readAll(socket)).equals(payload)).toBe(true);
        for (const device of declared ? [laptop] : [studio, laptop]) {
          const bytes = hub.delivered
            .slice(before)
            .filter((frame) => frame.to === device.identity.deviceId)
            .reduce((sum, frame) => sum + frame.bytes, 0);
          if (tls) expect(bytes).toBeGreaterThan(MiB);
          else expect(bytes).toBeLessThan(MiB / (declared ? 10 : 5));
        }
      }
    },
  );
  it('keeps a stream open, holding its slot, until its destination takes the upload', async () => {
    current = await harness({ hostMaxStreams: 1 });
    fakeSockets.length = 0;
    const port = await listen(echo);
    const { tunnels } = current;
    const first = openLoopback(tunnels, PENDING_PORT);
    await connected(first);
    expect((await readAll(first)).byteLength).toBe(0);
    let finished = false;
    first.end(randomBytes(64 * 1024), () => {
      finished = true;
    });
    await waitFor(() => heldWrites.length === 1);
    await flushRelay();

    expect(finished).toBe(false);
    expect(tunnels.streamCount).toBe(1);
    const refused = openLoopback(tunnels, port);
    expect(await errorOf(refused)).toMatchObject({
      name: 'TunnelOpenError',
      code: 'limit',
    });

    for (const done of heldWrites.splice(0)) done();
    await waitFor(() => finished && tunnels.streamCount === 0);
    const next = openLoopback(tunnels, port);
    next.end('room again');
    expect((await readAll(next)).toString()).toBe('room again');
  });

  it.each(['no handler', 'browser', 'hosted', 'closed port'])(
    'refuses tunnel opens for %s',
    async (reason) => {
      const kind: DeviceKind =
        reason === 'hosted' || reason === 'browser' ? reason : 'desktop';
      current = await harness(
        reason === 'no handler' ? { open: null } : { kind },
      );
      if (reason === 'no handler') {
        const hello = HelloResultSchema.parse(
          await current.controller.request(REMOTE_METHODS.hello, {
            version: VERSION,
          }),
        );
        expect(hello.features?.webPreview).toBeUndefined();
      }
      let port = 1;
      if (reason === 'closed port') {
        port = await listen(echo);
        const server = servers.pop();
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }
      expect(await errorOf(openLoopback(current.tunnels, port))).toMatchObject({
        name: 'TunnelOpenError',
        code: reason === 'closed port' ? 'refused' : 'unavailable',
      });
      expect(current.dialed).toHaveLength(0);
      if (kind !== 'desktop') expect(current.opens).toEqual([]);
    },
  );
  it('passes the destination class to the host and refuses opens without a valid one', async () => {
    current = await harness();
    const port = await listen(echo);
    const loopback = openLoopback(current.tunnels, port);
    const lan = current.tunnels.openStream('localhost', port, { class: 'lan' });
    loopback.end('a');
    lan.end('b');
    expect((await readAll(loopback)).toString()).toBe('a');
    expect((await readAll(lan)).toString()).toBe('b');
    expect(current.opens.map((open) => open.class)).toEqual([
      'loopback',
      'lan',
    ]);

    const base = { streamId: 100, host: 'localhost', port };
    expect(TunnelOpenParamsSchema.safeParse(base).success).toBe(false);
    expect(
      TunnelOpenParamsSchema.safeParse({ ...base, class: 'internet' }).success,
    ).toBe(false);
    expect(
      TunnelOpenParamsSchema.safeParse({ ...base, class: 'lan' }).success,
    ).toBe(true);
    await expect(
      current.controller.request(REMOTE_METHODS.tunnelOpen, base),
    ).rejects.toThrow();
    await expect(
      current.controller.request(REMOTE_METHODS.tunnelOpen, {
        ...base,
        streamId: 101,
        class: 'internet',
      }),
    ).rejects.toThrow();
    expect(current.opens).toHaveLength(2);
  });

  it('resets a stream that sends before its open is answered', async () => {
    current = await harness();
    const socket = openLoopback(current.tunnels, HANGING_PORT);
    const { abortedOpens } = current;
    await waitFor(() => current?.opens.length === 1);
    current.controller.notify(REMOTE_EVENTS.tunnelData, {
      streamId: socket.streamId,
      bytes: new Uint8Array([1, 2, 3]),
    });

    expect(await errorOf(socket)).toMatchObject({
      name: 'TunnelResetError',
      code: 'protocol',
    });
    await waitFor(() => abortedOpens.count === 1);
    expect(current.tunnels.streamCount).toBe(0);
    expect(current.controller.isClosed).toBe(false);
  });

  it('holds bytes the host sends before its answer, and drops them if the open fails', async () => {
    current = await harness({ openTimeoutMs: 300 });
    const { tunnels, abortedOpens, host, controller } = current;

    const early = openLoopback(tunnels, HANGING_PORT);
    let delivered = 0;
    early.on('data', (part: Buffer) => {
      delivered += part.byteLength;
    });
    await waitFor(() => current?.opens.length === 1);
    host.rpc.notify(REMOTE_EVENTS.tunnelData, {
      streamId: early.streamId,
      bytes: new Uint8Array([1]),
    });
    expect(await errorOf(early)).toMatchObject({
      name: 'TunnelOpenError',
      code: 'unavailable',
    });
    expect(delivered).toBe(0);
    await waitFor(() => abortedOpens.count === 1);

    const named = openLoopback(tunnels, HANGING_PORT);
    await waitFor(() => current?.opens.length === 2);
    controller.notify(REMOTE_EVENTS.tunnelData, {
      streamId: named.streamId,
      bytes: new Uint8Array(TUNNEL_MAX_CHUNK_BYTES + 1),
    });
    expect(await errorOf(named)).toMatchObject({
      name: 'TunnelResetError',
      code: 'protocol',
    });
    await waitFor(() => abortedOpens.count === 2);
    expect(tunnels.streamCount).toBe(0);
    expect(controller.isClosed).toBe(false);
  });

  it.each(['the stream is cancelled', 'the tunnel closes'])(
    'destroys a connection that opens after %s',
    async (ending): Promise<void> => {
      const pending: Array<(decision: TunnelOpenDecision) => void> = [];
      const mux = new TunnelStreamMux({
        role: 'host',
        transport: {
          notify: (): boolean => true,
          request: (): Promise<unknown> =>
            Promise.reject(new Error('The host never asks.')),
          heldBytes: (): number => 0,
          onHeldBytesReleased: (): (() => void) => () => undefined,
        },
        open: (): Promise<TunnelOpenDecision> =>
          new Promise((resolve) => {
            pending.push(resolve);
          }),
      });
      const answer = mux.serveOpen({
        streamId: 1,
        host: '127.0.0.1',
        port: 8080,
        class: 'loopback',
      });
      expect(pending).toHaveLength(1);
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
      pending[0]?.({ ok: true, socket: late });
      await expect(answer).resolves.toEqual({ ok: false, code: 'unavailable' });
      expect(late.destroyed).toBe(true);
      expect(mux.streamCount).toBe(0);
      mux.close();
    },
  );

  it('ignores an end for a stream that does not exist and keeps the others working', async () => {
    current = await harness();
    const { tunnels } = current;
    const socket = openLoopback(tunnels, await listen(echo));
    await connected(socket);
    expect(
      tunnels.handleEvent(REMOTE_EVENTS.tunnelEnd, {
        streamId: socket.streamId + 1,
      }),
    ).toBe(true);
    expect(tunnels.problems).toEqual({ malformed: 0, overruns: 0, stray: 1 });
    const reply = once(socket, 'data');
    socket.write('still here');
    expect(await reply).toEqual([Buffer.from('still here')]);
    expect(tunnels.streamCount).toBe(1);
  });

  it('keeps a stream whose answer and first bytes arrive in one read', async () => {
    current = await harness();
    const { hub, laptop, tunnels } = current;
    generator.total = 64 * 1024;
    const controllerId = laptop.identity.deviceId;
    hub.hold(controllerId);
    const socket = openLoopback(tunnels, GENERATED_PORT);
    socket.end();
    await waitFor(() => hub.heldCount(controllerId) >= 3);
    const result = hashAll(socket);
    hub.release(controllerId);

    const { digest, bytes } = await result;
    expect(bytes).toBe(64 * 1024);
    expect(digest).toBe(await generator.digests[0]);
    expect(tunnels.problems.malformed).toBe(0);
  });

  it('gives the session window back to waiting streams when streams holding it are dropped', async () => {
    current = await harness();
    const { tunnels } = current;
    const port = await listen(echo);
    const stalled = Array.from({ length: 17 }, () =>
      openLoopback(tunnels, STALLED_PORT),
    );
    await Promise.all(stalled.map(connected));
    const writeErrors: Error[] = [];
    const filler = Buffer.alloc(2 * TUNNEL_INITIAL_WINDOW_BYTES);
    for (const socket of stalled) {
      socket.on('error', () => undefined);
      socket.write(filler, (error) => {
        if (error) writeErrors.push(error);
      });
    }
    await waitFor(() => tunnels.inFlightBytes >= TUNNEL_SESSION_WINDOW_BYTES);
    expect(tunnels.inFlightBytes).toBe(TUNNEL_SESSION_WINDOW_BYTES);

    const waiting = openLoopback(tunnels, port);
    await connected(waiting);
    waiting.write('after the cap');
    waiting.end();
    let answered = false;
    const reply = readAll(waiting).then((body) => {
      answered = true;
      return body;
    });
    for (let round = 0; round < 5; round += 1) await flushRelay();
    expect(answered).toBe(false);

    for (const socket of stalled) socket.destroy();

    expect((await reply).toString()).toBe('after the cap');
    await waitFor(() => writeErrors.length === stalled.length);
    await waitFor(() => tunnels.inFlightBytes === 0);
  });
  it('keeps held bytes under the cap when acks come back slowly, and still resumes', async () => {
    current = await harness({
      controllerAckCadence: { bytes: 64 * MiB, intervalMs: 300 },
    });
    const { hub, laptop, studio, hostSession, tunnels } = current;
    let peakHeld = 0;
    hub.tap = (_from, _to, payload): Buffer => {
      peakHeld = Math.max(peakHeld, hostSession.heldBytes);
      return payload;
    };
    const perStream = 2 * TUNNEL_INITIAL_WINDOW_BYTES;
    generator.total = perStream;
    const sockets = Array.from({ length: 16 }, () =>
      openLoopback(tunnels, GENERATED_PORT),
    );
    for (const socket of sockets) socket.end();
    let total = 0;
    let dropped = false;
    const results = await Promise.all(
      sockets.map((socket) =>
        hashAll(socket, (bytes) => {
          total += bytes;
          if (dropped || total < 4 * MiB) return;
          dropped = true;
          laptop.endpoint.dropConnection();
          setTimeout(
            () => laptop.endpoint.restoreConnection([studio.endpoint]),
            50,
          );
        }),
      ),
    );

    const sent = new Set(await Promise.all(generator.digests));
    for (const result of results) {
      expect(result.bytes).toBe(perStream);
      expect(sent.has(result.digest)).toBe(true);
    }
    expect(dropped).toBe(true);
    expect(peakHeld).toBeGreaterThan(3 * MiB);
    expect(peakHeld).toBeLessThan(5 * MiB);
    expect(hostSession.resumable).toBe(true);
  });

  it('delivers every byte to a destination that half-closed first', async () => {
    current = await harness();
    let received: Promise<{ digest: string; bytes: number }> = Promise.resolve({
      digest: '',
      bytes: 0,
    });
    const port = await listen((server) => {
      server.on('error', () => undefined);
      server.end();
      received = hashAll(server);
    });
    const socket = openLoopback(current.tunnels, port);
    await connected(socket);
    expect((await readAll(socket)).byteLength).toBe(0);
    const sent = await writeGenerated(socket, MiB);
    if (!socket.closed) await once(socket, 'close');

    const result = await received;
    expect(result.bytes).toBe(MiB);
    expect(result.digest).toBe(sent);
  });

  it('sends the end of one stream while held bytes keep the data of another waiting', async () => {
    const limit = 64 * 1024;
    current = await harness({ controllerHeldBytesLimit: limit });
    const { laptop, studio, tunnels, sentEnds } = current;
    const received = new Map<string, number>();
    const port = await listen((server) => {
      server.on('error', () => undefined);
      const key = String(server.remotePort);
      server.on('data', (part: Buffer) => {
        received.set(key, (received.get(key) ?? 0) + part.byteLength);
      });
      server.on('end', () => server.end());
    });
    const bulk = openLoopback(tunnels, port);
    const quiet = openLoopback(tunnels, port);
    await Promise.all([bulk, quiet].map(connected));

    laptop.endpoint.dropConnection();
    let written = false;
    bulk.write(randomBytes(4 * limit), () => {
      written = true;
    });
    const session = current.controllerSession;
    await waitFor(() => session.heldBytes > limit);
    for (let round = 0; round < 5; round += 1) await flushRelay();
    quiet.end();
    await waitFor(() => sentEnds.includes(quiet.streamId));
    expect(written).toBe(false);

    laptop.endpoint.restoreConnection([studio.endpoint]);
    await waitFor(() => written);
    bulk.end();
    await Promise.all([readAll(bulk), readAll(quiet)]);
    const total = Array.from(received.values()).reduce((a, b) => a + b, 0);
    expect(total).toBe(4 * limit);
  });

  it('holds small writes back during a relay drop instead of overflowing the re-send buffer', async () => {
    const limit = 512 * 1024;
    current = await harness({ controllerHeldBytesLimit: limit });
    const { laptop, studio, tunnels } = current;
    let received = 0;
    const port = await listen((server) => {
      server.on('error', () => undefined);
      server.on('data', (part: Buffer) => {
        received += part.byteLength;
      });
      server.on('end', () => server.end());
    });
    const socket = openLoopback(tunnels, port);
    await connected(socket);

    laptop.endpoint.dropConnection();
    const writes = 6_000;
    const one = Buffer.from([0x61]);
    for (let index = 0; index < writes; index += 1) socket.write(one);
    socket.end();
    const session = current.controllerSession;
    let held = -1;
    let still = 0;
    for (let round = 0; round < 40_000 && !session.isClosed; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      still = session.heldBytes === held ? still + 1 : 0;
      held = session.heldBytes;
      if (still >= 200) break;
    }
    expect(session.heldBytes).toBeGreaterThan(limit);
    expect(session.heldBytes).toBeLessThan(limit + 16 * 1024);
    laptop.endpoint.restoreConnection([studio.endpoint]);

    expect((await readAll(socket)).byteLength).toBe(0);
    expect(received).toBe(writes);
  });
  it.each(['write failure', 'destination close', 'session close'])(
    'ends an unfinished upload on %s',
    async (cause) => {
      current = await harness();
      fakeSockets.length = 0;
      const socket = openLoopback(current.tunnels, PENDING_PORT);
      await connected(socket);
      expect((await readAll(socket)).byteLength).toBe(0);
      const failure = errorOf(socket);
      socket.end(randomBytes(64 * 1024));
      await waitFor(() => heldWrites.length === 1);
      await flushRelay();
      expect(socket.closed).toBe(false);
      const [destination] = fakeSockets;
      if (!destination) throw new Error('Nothing dialed.');
      expect(destination.destroyed).toBe(false);
      if (cause === 'session close') {
        current.host.end('disconnected');
        await flushRelay();
        expect(destination.destroyed).toBe(true);
        expect(await failure).toMatchObject({ name: 'TunnelClosedError' });
        return;
      }
      if (cause === 'destination close') destination.destroy();
      else heldWrites.splice(0)[0]?.(new Error('write EPIPE'));
      expect(await failure).toMatchObject({
        name: 'TunnelResetError',
        code: 'error',
      });
      const { tunnels } = current;
      await waitFor(() => tunnels.streamCount === 0);
    },
  );

  it('resets a stream destroyed while its end still waits for credit', async () => {
    current = await harness();
    fakeSockets.length = 0;
    const { tunnels } = current;
    const socket = openLoopback(tunnels, PENDING_PORT);
    await connected(socket);
    expect((await readAll(socket)).byteLength).toBe(0);
    socket.end(randomBytes(16 * 1024));
    await waitFor(() => heldWrites.length === 1);
    const [destination] = fakeSockets;
    if (!destination) throw new Error('Nothing dialed.');

    socket.destroy();
    await waitFor(() => tunnels.streamCount === 0 && destination.destroyed);
  });

  it('copies received bytes, so a chunk holds only its own memory', async () => {
    const mux = new TunnelStreamMux({
      role: 'controller',
      transport: {
        notify: (): boolean => true,
        request: (): Promise<unknown> => Promise.resolve({ ok: true }),
      },
    });
    const socket = mux.openStream('localhost', 1, LOOPBACK);
    await connected(socket);
    const message = new ArrayBuffer(MiB);
    mux.handleEvent(REMOTE_EVENTS.tunnelData, {
      streamId: socket.streamId,
      bytes: new Uint8Array(message, 1000, 16 * 1024),
    });
    const chunk: unknown = socket.read();
    if (!Buffer.isBuffer(chunk)) throw new Error('Nothing delivered.');
    expect(chunk.byteLength).toBe(16 * 1024);
    expect(chunk.buffer).not.toBe(message);
    expect(chunk.buffer.byteLength).toBeLessThan(MiB);
    mux.close();
  });

  it('destroys the destination when a reset for its stream arrives late', async () => {
    for (const accepts of [false, true]) {
      const sent: string[] = [];
      const destination = new Duplex({
        autoDestroy: false,
        read(): void {
          this.push(null);
        },
        write: (_chunk, _encoding, done): void => {
          if (accepts) done();
        },
      });
      const host = new TunnelStreamMux({
        role: 'host',
        creditTickMs: 1,
        transport: {
          notify: (name): boolean => {
            sent.push(name);
            return true;
          },
          request: (): Promise<unknown> => Promise.resolve(null),
        },
        open: (): Promise<TunnelOpenDecision> =>
          Promise.resolve({ ok: true, socket: destination }),
      });
      await host.serveOpen({
        streamId: 1,
        host: 'localhost',
        port: 1,
        class: 'loopback',
      });
      host.handleEvent(REMOTE_EVENTS.tunnelData, {
        streamId: 1,
        bytes: new Uint8Array(10),
      });
      host.handleEvent(REMOTE_EVENTS.tunnelEnd, { streamId: 1 });
      await waitFor(() => sent.includes(REMOTE_EVENTS.tunnelEnd));
      await waitFor(() => host.streamCount === (accepts ? 0 : 1));
      expect(destination.destroyed).toBe(false);

      host.handleEvent(REMOTE_EVENTS.tunnelReset, {
        streamId: 1,
        code: 'cancelled',
      });
      expect(destination.destroyed).toBe(true);
      host.close();
    }
  });

  it('completes a sized read larger than the window', async () => {
    current = await harness();
    const port = await listen(echo);
    const socket = openLoopback(current.tunnels, port);
    const size = TUNNEL_INITIAL_WINDOW_BYTES + 1;
    socket.end(Buffer.alloc(size, 7));
    const whole = await new Promise<Buffer>((resolve) => {
      const take = (): void => {
        const chunk: unknown = socket.read(size);
        if (Buffer.isBuffer(chunk)) resolve(chunk);
        else socket.once('readable', take);
      };
      take();
    });
    expect(whole.byteLength).toBe(size);
    expect(whole.every((byte) => byte === 7)).toBe(true);
    expect((await readAll(socket)).byteLength).toBe(0);
  });

  it('refuses to decode, so credit always counts bytes', async () => {
    current = await harness();
    const port = await listen(echo);
    const socket = openLoopback(current.tunnels, port);
    expect(() => socket.setEncoding('utf8')).toThrow();
    socket.end();
    await readAll(socket);
  });

  it('stays out of idle timeout while one large write is still going out', async () => {
    let slowReceived = 0;
    const destination = new Duplex({
      read: (): void => undefined,
      write: (chunk: Buffer, _encoding, done): void => {
        setTimeout(() => {
          slowReceived += chunk.byteLength;
          done();
        }, 60);
      },
      final: (done): void => {
        destination.push(null);
        done();
      },
    });
    fakeSockets.push(destination);
    current = await harness({
      open: (): Promise<TunnelOpenDecision> =>
        Promise.resolve({ ok: true, socket: destination }),
    });
    const socket = openLoopback(current.tunnels, 13);
    await connected(socket);
    let timedOut = false;
    socket.setTimeout(1000, () => {
      timedOut = true;
    });
    await new Promise<void>((resolve, reject) =>
      socket.end(randomBytes(MiB), (error?: Error | null) =>
        error ? reject(error) : resolve(),
      ),
    );
    expect(slowReceived).toBe(MiB);
    expect(timedOut).toBe(false);
    socket.setTimeout(0);
    socket.destroy();
  });

  it('keeps equal stream IDs on separate sessions isolated through completion and reset', async () => {
    current = await harness({ recordEvents: true });
    const other = await harness({ sharedHost: current, recordEvents: true });
    try {
      const port = await listen(echo);
      const left = openLoopback(current.tunnels, port);
      const right = openLoopback(other.tunnels, port);
      expect(left.streamId).toBe(right.streamId);
      await Promise.all([connected(left), connected(right)]);
      const cancelled = openLoopback(current.tunnels, port);
      await connected(cancelled);
      cancelled.destroy();
      const a = randomBytes(2 * MiB),
        b = randomBytes(2 * MiB);
      left.end(a);
      right.end(b);
      const replies = await Promise.all([
        readUntilClosed(left),
        readUntilClosed(right),
      ]);
      expect(replies[0]?.equals(a)).toBe(true);
      expect(replies[1]?.equals(b)).toBe(true);
      for (const side of [current, other]) {
        await waitFor(() => side.tunnels.streamCount === 0);
        expect(side.tunnels.inFlightBytes).toBe(0);
        expect(side.tunnels.problems).toMatchObject({
          malformed: 0,
          overruns: 0,
        });
        if (side === other) expect(side.tunnels.problems.stray).toBe(0);
        expect(side.sentEnds).toEqual([left.streamId]);
        for (const log of side.events.values()) {
          const end = log.indexOf(REMOTE_EVENTS.tunnelEnd);
          const reset = log.indexOf(REMOTE_EVENTS.tunnelReset);
          if (end >= 0)
            expect(log.slice(end + 1)).not.toContain(REMOTE_EVENTS.tunnelData);
          if (reset >= 0) expect(log.slice(reset + 1)).toEqual([]);
          expect(
            log.filter((name) => name === REMOTE_EVENTS.tunnelEnd).length,
          ).toBeLessThanOrEqual(1);
        }
      }
      expect(current.events.get(`out-${cancelled.streamId}`)).toContain(
        REMOTE_EVENTS.tunnelReset,
      );
    } finally {
      other.controller.close('closed');
      other.host.close('closed');
      other.laptop.manager.dispose();
    }
  });
});

const artifactDefaults = {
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
};
const disconnected = {
  connected: false,
  lastConnectedAt: null,
  publicLinkOffForInactivityAt: null,
  servedByCaller: true,
};
describe('live artifact desktop connector (CAN-10939)', () => {
  const ACCOUNT = '11111111-1111-4111-8111-111111111111';
  const ORG = '22222222-2222-4222-8222-222222222222';
  const DEVICE = 'AbCdEfGhIjKlMnOpQrStUv';
  const AT = '2026-12-23T00:00:00.000Z';
  const WORKSPACE = { kind: 'project', projectId: 'p1', taskId: 't1' } as const;
  const APP = '/usr/local/bin/node';

  function liveArtifact(id: string, port: number): LiveArtifact {
    return LiveArtifactSchema.parse({
      id,
      kind: 'live',
      title: 'Dashboard',
      shareScope: 'organization',
      owner: { type: 'organization', organizationId: ORG, name: 'Acme' },
      createdBy: { userId: ACCOUNT, name: 'Ada' },
      createdAt: AT,
      updatedAt: AT,
      ...artifactDefaults,
      live: {
        ...disconnected,
        source: { deviceId: DEVICE, workspace: WORKSPACE, port },
      },
    });
  }

  class GatewaySide implements LiveArtifactSocket {
    bufferedAmount = 0;
    readonly sent: LiveArtifactDesktopMessage[] = [];
    closedWith: number | null = null;
    private readonly chunks = new Map<number, Buffer[]>();

    constructor(
      readonly target: { readonly url: string; readonly token: string },
      private readonly handlers: LiveArtifactSocketHandlers,
    ) {
      setImmediate(() => handlers.onOpen());
    }

    sendText(text: string): void {
      const message = LiveArtifactDesktopMessageSchema.parse(JSON.parse(text));
      this.sent.push(message);
    }

    sendBinary(bytes: Uint8Array): void {
      const frame = decodeLiveArtifactDataFrame(bytes);
      if (frame === null) throw new Error('malformed data frame');
      const chunks = this.chunks.get(frame.streamId) ?? [];
      chunks.push(Buffer.from(frame.bytes));
      this.chunks.set(frame.streamId, chunks);
      setImmediate(() =>
        this.deliver({
          type: 'credit',
          streamId: frame.streamId,
          bytes: frame.bytes.byteLength,
        }),
      );
    }

    close(code: number): void {
      if (this.closedWith !== null) return;
      this.closedWith = code;
      setImmediate(() => this.handlers.onClose(code));
    }

    deliver(message: Record<string, unknown>): void {
      if (this.closedWith === null)
        this.handlers.onText(JSON.stringify(message));
    }

    hello(
      tokenExpiresAt = new Date(Date.now() + 10 * 60_000).toISOString(),
    ): void {
      this.deliver({
        type: 'hello',
        version: 1,
        connectionId: '33333333-3333-4333-8333-333333333333',
        maxStreams: 64,
        initialWindowBytes: 256 * 1024,
        connectionWindowBytes: 4 * 1024 * 1024,
        tokenExpiresAt,
      });
    }

    async open(streamId: number): Promise<unknown> {
      this.deliver({ type: 'open', streamId });
      const result = (): unknown =>
        this.sent.flatMap((m) =>
          m.type === 'opened' && m.streamId === streamId ? [m.result] : [],
        )[0];
      await waitFor(() => result() !== undefined);
      return result();
    }

    write(streamId: number, data: Buffer): void {
      this.handlers.onBinary(encodeLiveArtifactDataFrame(streamId, data));
    }
    async get(streamId: number, path = '/'): Promise<Buffer> {
      expect(await this.open(streamId)).toEqual({ ok: true });
      this.write(
        streamId,
        Buffer.from(
          `GET ${path} HTTP/1.1\r\nHost: abc.live.example.com\r\nConnection: close\r\n\r\n`,
        ),
      );
      this.deliver({ type: 'end', streamId });
      await waitFor(() => {
        const ended = this.sent.find(
          (m) =>
            (m.type === 'reset' || m.type === 'end') && m.streamId === streamId,
        );
        if (ended?.type === 'reset') throw new Error(ended.code);
        return ended !== undefined;
      });
      return this.bytes(streamId);
    }
    bytes(streamId: number): Buffer {
      return Buffer.concat(this.chunks.get(streamId) ?? []);
    }
    closeAs(reason: LiveArtifactCloseReason): void {
      this.deliver({ type: 'closing', reason });
      this.closedWith = LIVE_ARTIFACT_CLOSE_REASONS[reason];
      setImmediate(() =>
        this.handlers.onClose(LIVE_ARTIFACT_CLOSE_REASONS[reason]),
      );
    }
  }

  class FakeGateway {
    readonly connections: GatewaySide[] = [];
    readonly factory: LiveArtifactSocketFactory = (target, handlers) => {
      const side = new GatewaySide(target, handlers);
      this.connections.push(side);
      return side;
    };

    async next(count: number): Promise<GatewaySide> {
      await waitFor(() => this.connections.length >= count);
      const side = this.connections[count - 1];
      if (!side) throw new Error('no connection');
      return side;
    }
  }

  const BIG = randomBytes(5 * 1024 * 1024);

  async function startApp(
    port = 0,
  ): Promise<{ server: HttpServer; port: number }> {
    const server = createHttpServer((request, response) => {
      if (request.url === '/big') {
        response.writeHead(200, { 'Content-Length': String(BIG.byteLength) });
        response.end(BIG);
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end(`hello from ${request.headers.host ?? ''}`);
    });
    server.on('upgrade', (_request, socket: Socket) => {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      );
      socket.pipe(socket);
    });
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address() as AddressInfo;
    if (port === 0 && isReservedLoopbackPort(address.port)) {
      try {
        return await startApp();
      } finally {
        await stopApp(server);
      }
    }
    return { server, port: address.port };
  }

  async function stopApp(server: HttpServer): Promise<void> {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  interface HostedCalls {
    create: LiveArtifactCreateParams[];
    repoint: LiveArtifactRepointParams[];
    tokens: number;
    access: number;
  }

  function fakeHosted(options: {
    artifactId: string;
    tokenFailure?: () => LiveArtifactHostedError | null;
  }): {
    client: LiveArtifactHostedClient;
    calls: HostedCalls;
  } {
    const calls: HostedCalls = {
      create: [],
      repoint: [],
      tokens: 0,
      access: 0,
    };
    let port = 0;
    function changeAccess(): Promise<LiveArtifact> {
      calls.access += 1;
      return Promise.resolve(liveArtifact(options.artifactId, port));
    }
    const client: LiveArtifactHostedClient = {
      liveCreate: (params: LiveArtifactCreateParams) => {
        calls.create.push(params);
        port = params.source.port;
        return Promise.resolve({
          artifact: liveArtifact(options.artifactId, port),
          created: calls.create.length === 1,
        });
      },
      liveRepoint: (params: LiveArtifactRepointParams) => {
        calls.repoint.push(params);
        port = params.port;
        return Promise.resolve(liveArtifact(options.artifactId, port));
      },
      liveGet: () => Promise.resolve(liveArtifact(options.artifactId, port)),
      liveUpdateAudience: changeAccess,
      liveSetPublic: changeAccess,
      rename: ({ artifactId }) =>
        Promise.reject(new Error(`Unexpected rename of ${artifactId}`)),
      unshare: () => Promise.resolve({ unshared: true }),
      liveConnectorToken: () => {
        calls.tokens += 1;
        const failure = options.tokenFailure?.() ?? null;
        if (failure) return Promise.reject(failure);
        return Promise.resolve({
          token: `lac1.token-${String(calls.tokens)}.sig`,
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          connectUrl: 'wss://live.example.com/v1/connect',
        });
      },
    };
    return { client, calls };
  }

  interface GuardControl {
    program: string;
    inWorkspace: boolean;
    dialed: string[];
  }

  function guard(
    control: GuardControl,
    overrides: Partial<LiveArtifactPortGuardDeps> = {},
  ): LiveArtifactPortGuardDeps {
    return {
      portReserved: async (port) => {
        const reply = await answerLiveArtifactHostRequest({
          requestId: 1,
          deadlineAtMs: Date.now() + 5_000,
          method: 'portReserved',
          params: { port },
        });
        if (!reply.ok || reply.method !== 'portReserved')
          throw new Error('No answer.');
        return reply.result.reserved;
      },
      listenerOwner: () => Promise.resolve('other'),
      holders: () => Promise.resolve(new Set([4242])),
      belongsToWorkspace: () => Promise.resolve(control.inWorkspace),
      executable: () => Promise.resolve(control.program),
      workspaceLookupAvailable: true,
      dialer: {
        connect: (address, port) => {
          control.dialed.push(address.address);
          return connect({
            host: address.address,
            port,
            family: address.family,
            allowHalfOpen: true,
          });
        },
      },
      ...overrides,
    };
  }

  const TIMING = {
    offlinePollMs: 20,
    offlinePollMaxMs: 40,
    onlineCheckMs: 40,
    reconnectMs: 20,
    reconnectMaxMs: 40,
    replacedMs: 40,
    disabledMs: 40,
    budgetMs: 40,
    serverCheckMs: 60,
  };

  function liveArtifactsServedIn(
    service: LiveArtifactService,
    workspace: LiveArtifactWorkspace,
  ): SharedArtifactLiveServing[] {
    return liveArtifactServingRows(
      service
        .list()
        .filter((entry) =>
          sameLiveArtifactWorkspace(entry.workspace, workspace),
        ),
    );
  }

  describe('serving a live artifact', () => {
    let dir: string;
    const services: LiveArtifactService[] = [];
    const appServers: HttpServer[] = [];

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'live-artifacts-'));
    });

    afterEach(async () => {
      for (const service of services.splice(0)) service.stopAll();
      for (const server of appServers.splice(0))
        if (server.listening) await stopApp(server);
      await rm(dir, { recursive: true, force: true });
    });

    async function savedIds(): Promise<string[]> {
      try {
        const saved = JSON.parse(
          await readFile(join(dir, 'live-artifact-shares.json'), 'utf8'),
        ) as {
          accounts: Record<string, Record<string, unknown>>;
        };
        return Object.keys(saved.accounts[ACCOUNT] ?? {});
      } catch {
        return [];
      }
    }

    function compose(options: {
      hosted: LiveArtifactHostedClient;
      control: GuardControl;
      gateway: FakeGateway;
      guardOverrides?: Partial<LiveArtifactPortGuardDeps>;
      timing?: Partial<LiveArtifactConnectorTiming>;
      dataRoot?: string;
    }): LiveArtifactService {
      const service = new LiveArtifactService({
        account: (): Promise<{
          accountId: string;
          client: LiveArtifactHostedClient;
        }> => Promise.resolve({ accountId: ACCOUNT, client: options.hosted }),
        enabled: (): boolean => true,
        deviceId: (): Promise<string> => Promise.resolve(DEVICE),
        store: new LiveArtifactShareStore({
          dataRoot: options.dataRoot ?? dir,
          rename,
        }),
        guard: guard(options.control, options.guardOverrides),
        socketFactory: options.gateway.factory,
        log: (): void => undefined,
        timing: { ...TIMING, ...options.timing },
      });
      services.push(service);
      return service;
    }
    type Share = Parameters<LiveArtifactService['share']>[0];
    const organization: Share['audience'] = {
      scope: 'organization',
      organizationId: ORG,
    };
    function personShare(
      port: number,
      idempotencyKey: string,
      overrides: Partial<Share> = {},
    ): Share {
      return {
        mode: 'person',
        workspace: WORKSPACE,
        port,
        title: 'Dashboard',
        idempotencyKey,
        audience: { scope: 'private' },
        ...overrides,
      };
    }
    function agentShare(port: number): Share {
      return personShare(port, 'agent', {
        mode: 'agent',
        roots: ['/work/p1/t1'],
        audience: organization,
      });
    }
    async function connectedSide(
      gateway: FakeGateway,
      service: LiveArtifactService,
      count: number,
    ): Promise<GatewaySide> {
      const side = await gateway.next(count);
      side.hello();
      await waitFor(() => service.status(artifactId)?.connected === true);
      return side;
    }
    const artifactId = '55555555-5555-4555-8555-555555555555';
    async function serving(
      inWorkspace = false,
      tokenFailure: () => LiveArtifactHostedError | null = () => null,
      timing: Partial<LiveArtifactConnectorTiming> = {},
    ): Promise<{
      app: Awaited<ReturnType<typeof startApp>>;
      hosted: ReturnType<typeof fakeHosted>;
      control: GuardControl;
      gateway: FakeGateway;
      service: LiveArtifactService;
    }> {
      const app = await startApp();
      appServers.push(app.server);
      const hosted = fakeHosted({ artifactId, tokenFailure });
      const control: GuardControl = {
        program: APP,
        inWorkspace,
        dialed: [],
      };
      const gateway = new FakeGateway();
      const service = compose({
        hosted: hosted.client,
        control,
        gateway,
        timing,
      });

      return { app, hosted, control, gateway, service };
    }
    it('serves a page, a large download and a WebSocket upgrade end to end, renews its token, and dials only loopback', async () => {
      const { app, hosted, control, gateway, service } = await serving();

      const outcome = await service.share(
        personShare(app.port, 'key-1', { audience: organization }),
      );
      expect(outcome.status).toBe('created');
      expect(hosted.calls.create).toHaveLength(1);
      expect(hosted.calls.create[0]?.source).toEqual({
        type: 'localPort',
        workspace: WORKSPACE,
        port: app.port,
      });
      expect(hosted.calls.create[0]?.deviceId).toBe(DEVICE);

      const side = await gateway.next(1);
      expect(side.target).toEqual({
        url: 'wss://live.example.com/v1/connect',
        token: 'lac1.token-1.sig',
      });
      side.hello(new Date(Date.now() + 60_000).toISOString());
      await waitFor(() => service.status(artifactId)?.connected === true);
      await waitFor(() =>
        side.sent.some((message) => message.type === 'renew'),
      );
      expect(side.sent.find((message) => message.type === 'renew')).toEqual({
        type: 'renew',
        token: 'lac1.token-2.sig',
      });

      const page = (await side.get(1)).toString('latin1');
      expect(page).toMatch(/^HTTP\/1\.1 200 OK/);
      expect(page).toContain('hello from abc.live.example.com');

      const download = await side.get(2, '/big');
      const body = download.subarray(download.indexOf('\r\n\r\n') + 4);
      expect(body.equals(BIG)).toBe(true);

      expect(await side.open(3)).toEqual({ ok: true });
      side.write(
        3,
        Buffer.from(
          'GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        ),
      );
      await waitFor(() => side.bytes(3).includes('\r\n\r\n'));
      expect(side.bytes(3).toString('latin1')).toMatch(/^HTTP\/1\.1 101/);
      side.write(3, Buffer.from('frame-bytes'));
      await waitFor(() =>
        side.bytes(3).toString('latin1').endsWith('frame-bytes'),
      );

      expect(control.dialed.length).toBeGreaterThan(0);
      for (const address of control.dialed)
        expect(['127.0.0.1', '::1']).toContain(address);
      const dialsBefore = control.dialed.length;
      side.deliver({ type: 'open', streamId: 9, host: '10.0.0.1', port: 22 });
      await waitFor(
        () => side.closedWith === LIVE_ARTIFACT_CLOSE_REASONS.protocol,
      );
      expect(control.dialed.length).toBe(dialsBefore);
    });

    it("never serves one of the desktop app's own listeners, and a person may share any other localhost port", async () => {
      const { app, hosted, control, gateway, service } = await serving();

      const release = reserveLoopbackPort(app.port);
      try {
        const refused = await service.share(personShare(app.port, 'own'));
        expect(refused).toEqual({ status: 'refused', reason: 'appListener' });
        expect(control.dialed).toEqual([]);
      } finally {
        release();
      }
      const ownProcess = compose({
        hosted: hosted.client,
        control,
        gateway,
        guardOverrides: { listenerOwner: () => Promise.resolve('canopy') },
      });
      expect(await ownProcess.share(personShare(app.port, 'process'))).toEqual({
        status: 'refused',
        reason: 'appListener',
      });
      expect(hosted.calls.create).toHaveLength(0);

      const shared = await service.share(personShare(app.port, 'person'));
      expect(shared.status).toBe('created');

      const side = await connectedSide(gateway, service, 1);
      const releaseAgain = reserveLoopbackPort(app.port);
      try {
        expect(await side.open(1)).toEqual({ ok: false, code: 'policy' });
        await waitFor(
          () => service.status(artifactId)?.offlineReason === 'appListener',
        );
        expect(side.closedWith).not.toBeNull();
      } finally {
        releaseAgain();
      }
    });

    it("refuses an agent's port its workspace doesn't hold with a typed reason, shares one it does, and refuses agents where ownership can't be told", async () => {
      const { app, hosted, control, gateway, service } = await serving();
      const agent = agentShare(app.port);

      expect(await service.share(agent)).toEqual({
        status: 'refused',
        reason: 'notInWorkspace',
      });
      expect(hosted.calls.create).toHaveLength(0);

      const closed = await startApp();
      await stopApp(closed.server);
      expect(await service.share({ ...agent, port: closed.port })).toEqual({
        status: 'refused',
        reason: 'notListening',
      });

      const unknown: Partial<LiveArtifactPortGuardDeps>[] = [
        { workspaceLookupAvailable: false },
        { listenerOwner: (): Promise<'unknown'> => Promise.resolve('unknown') },
      ];
      for (const guardOverrides of unknown) {
        const guarded = compose({
          hosted: hosted.client,
          control: { ...control, inWorkspace: true },
          gateway,
          guardOverrides,
        });
        expect(await guarded.share(agent)).toEqual({
          status: 'refused',
          reason: 'ownershipUnavailable',
        });
        guarded.stopAll();
      }
      expect(hosted.calls.create).toHaveLength(0);

      control.inWorkspace = true;
      const shared = await service.share(agent);
      expect(shared.status).toBe('created');
      expect(hosted.calls.create[0]?.audience).toEqual(organization);
      const side = await connectedSide(gateway, service, 1);
      const again = await service.share({
        ...agent,
        idempotencyKey: 'key-agent-2',
      });
      expect(again).toMatchObject({
        status: 'unchanged',
        artifact: { id: artifactId },
        serving: { connected: true },
      });
      expect(gateway.connections).toHaveLength(1);
      expect(side.closedWith).toBeNull();
    });

    it('reads offline when the app stops or a different program takes its port, comes back with the shared program, and keeps its link on a new port', async () => {
      const { app, hosted, control, gateway, service } = await serving();
      await service.share(personShare(app.port, 'key-2'));
      const first = await connectedSide(gateway, service, 1);

      control.program = '/usr/bin/python3';
      await waitFor(
        () => service.status(artifactId)?.offlineReason === 'otherProgram',
      );
      expect(first.closedWith).not.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(gateway.connections).toHaveLength(1);

      control.program = APP;
      const second = await connectedSide(gateway, service, 2);

      await stopApp(app.server);
      await waitFor(
        () => service.status(artifactId)?.offlineReason === 'notListening',
      );
      expect(second.closedWith).not.toBeNull();

      const moved = await startApp();
      appServers.push(moved.server);
      const repointed = await service.share({
        mode: 'person',
        workspace: WORKSPACE,
        port: moved.port,
        title: 'Dashboard',
        artifactId,
        idempotencyKey: 'move',
      });
      expect(repointed).toMatchObject({
        status: 'repointed',
        artifact: { id: artifactId },
      });
      expect(hosted.calls.repoint).toMatchObject([
        { artifactId, deviceId: DEVICE, port: moved.port },
      ]);
      const third = await connectedSide(gateway, service, 3);
      expect((await third.get(1)).toString('latin1')).toContain(
        'hello from abc.live.example.com',
      );
    });

    it("never lets an agent re-point a person's share or change who can open it", async () => {
      const { app, hosted, control, gateway, service } = await serving(true);
      const person = await service.share(personShare(app.port, 'person'));
      expect(person.status).toBe('created');
      const wider = { ...agentShare(app.port), public: true };
      expect(await service.share(wider)).toMatchObject({
        status: 'refused',
        reason: 'sharedByPerson',
        artifact: { id: artifactId },
      });
      const moved = await startApp();
      appServers.push(moved.server);
      const repointed = await service.share({
        mode: 'agent',
        workspace: WORKSPACE,
        roots: ['/work/p1/t1'],
        title: 'Dashboard',
        idempotencyKey: 'move',
        port: moved.port,
        artifactId,
      });
      expect(repointed).toMatchObject({
        status: 'refused',
        reason: 'sharedByPerson',
      });
      expect(hosted.calls.access).toBe(0);
      expect(hosted.calls.repoint).toEqual([]);
      expect(service.status(artifactId)).toMatchObject({
        mode: 'person',
        port: app.port,
      });

      const forgetful = compose({
        hosted: hosted.client,
        control,
        gateway,
        dataRoot: join(dir, 'empty'),
      });
      expect(await forgetful.share(wider)).toMatchObject({
        status: 'refused',
        reason: 'sharedByPerson',
      });
      expect(hosted.calls.access).toBe(0);
      expect(forgetful.status(artifactId)).toBeNull();
    });

    it('drops a connection whose renewal gets no answer, and reconnects', async () => {
      const { app, gateway, service } = await serving(false, () => null, {
        renewTimeoutMs: 100,
      });
      await service.share(personShare(app.port, 'half-open'));
      const first = await gateway.next(1);
      first.hello(new Date(Date.now() + 60_000).toISOString());
      await waitFor(() =>
        first.sent.some((message) => message.type === 'renew'),
      );
      await waitFor(() => first.closedWith !== null);
      await connectedSide(gateway, service, 2);
    });

    it('backs off when the gateway keeps accepting and closing the connection', async () => {
      const { app, gateway, service } = await serving(false, () => null, {
        reconnectMs: 150,
        reconnectMaxMs: 2_000,
      });
      await service.share(personShare(app.port, 'key-flap'));
      const first = await connectedSide(gateway, service, 1);
      first.closeAs('shutdown');
      const closedFirst = Date.now();
      const second = await gateway.next(2);
      const firstGap = Date.now() - closedFirst;
      second.hello();
      await waitFor(() => service.status(artifactId)?.connected === true);
      second.closeAs('shutdown');
      const closedSecond = Date.now();
      await gateway.next(3);
      const secondGap = Date.now() - closedSecond;
      expect(firstGap).toBeGreaterThanOrEqual(140);
      expect(secondGap).toBeGreaterThanOrEqual(280);
    });

    it('comes back after a restart, ends when unshared even if that happened while offline, and stops when the app quits', async () => {
      let gone = false;
      const {
        app,
        hosted,
        control,
        gateway,
        service: before,
      } = await serving(false, () =>
        gone ? new LiveArtifactHostedError({ kind: 'not_found' }) : null,
      );
      const restart = (): LiveArtifactService =>
        compose({ hosted: hosted.client, control, gateway });
      await before.share(personShare(app.port, 'initial'));
      const first = await connectedSide(gateway, before, 1);

      before.stopAll();
      await waitFor(() => first.closedWith !== null);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(gateway.connections).toHaveLength(1);

      const after = restart();
      await after.resume();
      const second = await connectedSide(gateway, after, 2);
      expect(hosted.calls.create).toHaveLength(1);

      gone = true;
      second.closeAs('revoked');
      await waitFor(() => after.status(artifactId) === null);
      await waitFor(() => savedIds().then((ids) => !ids.includes(artifactId)));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(gateway.connections).toHaveLength(2);

      gone = false;
      const offline = restart();
      await offline.share(personShare(app.port, 'offline'));
      await connectedSide(gateway, offline, 3);
      offline.stopAll();
      gone = true;
      const restarted = restart();
      await restarted.resume();
      await waitFor(() => savedIds().then((ids) => !ids.includes(artifactId)));
      expect(restarted.status(artifactId)).toBeNull();
      expect(gateway.connections).toHaveLength(3);

      gone = false;
      const stopping = restart();
      await stopping.share(personShare(app.port, 'stopping'));
      await connectedSide(gateway, stopping, 4);
      await stopApp(app.server);
      await waitFor(
        () => stopping.status(artifactId)?.offlineReason === 'notListening',
      );
      gone = true;
      await waitFor(() => stopping.status(artifactId) === null);
      await waitFor(() => savedIds().then((ids) => !ids.includes(artifactId)));
      expect(gateway.connections).toHaveLength(4);
    });

    it("answers core-daemon which listeners are the app's own, and nothing past its deadline (CAN-10949)", async () => {
      const deadlineAtMs = Date.now() + 5_000;
      const forgetProcess = registerCanopyProcess(4242);
      const release = reserveLoopbackPort(45_678);
      try {
        const listeners = (
          port: number,
        ): ReturnType<typeof answerLiveArtifactHostRequest> =>
          answerLiveArtifactHostRequest({
            requestId: 7,
            deadlineAtMs,
            method: 'listeners',
            params: { port },
          });
        expect(await listeners(45678)).toEqual({
          requestId: 7,
          method: 'listeners',
          ok: true,
          result: { reserved: true, processIds: [] },
        });
        const other = await listeners(45679);
        if (!other.ok || other.method !== 'listeners')
          throw new Error('No answer.');
        expect(other.result.reserved).toBe(false);
        expect(other.result.processIds).toEqual(
          expect.arrayContaining([process.pid, 4242]),
        );
        expect(
          await answerLiveArtifactHostRequest({
            requestId: 9,
            deadlineAtMs: Date.now() - 1,
            method: 'portReserved',
            params: { port: 45_678 },
          }),
        ).toEqual({
          requestId: 9,
          method: 'portReserved',
          ok: false,
          reason: 'expired',
        });
      } finally {
        release();
        forgetProcess();
      }
    });

    it('opens its stream again after core-daemon restarts, answers the new one, leaves it closed once the app quits, and sends an unshare without it (CAN-10949)', async () => {
      class DaemonSession {
        readonly ended = new AbortController();
        readonly signal = this.ended.signal;
        readonly replies: LiveArtifactHostReply[] = [];
        readonly unshares: unknown[] = [];
        opened = 0;
        closed = 0;
        private listener?: (frame: {
          kind: 'item';
          item: LiveArtifactHostRequest;
        }) => void;
        ask(item: LiveArtifactHostRequest): void {
          this.listener?.({ kind: 'item', item });
        }
        end(): void {
          this.ended.abort();
        }
        get client(): unknown {
          if (this.signal.aborted) throw new Error('The session ended.');
          return this;
        }
        openStream(name: string): Promise<unknown> {
          expect(name).toBe('core.liveArtifactHost.requests');
          this.opened++;
          return Promise.resolve({
            onFrame: (next: DaemonSession['listener']): (() => void) => {
              this.listener = next;
              return () => undefined;
            },
            close: (): void => {
              this.closed++;
            },
          });
        }
        instruction(
          name: string,
          params: { reply: LiveArtifactHostReply },
        ): Promise<unknown> {
          if (name === 'core.liveArtifactHost.unshare') {
            this.unshares.push(params);
            return Promise.resolve({ status: 'answered', unshared: true });
          }
          expect(name).toBe('core.liveArtifactHost.respond');
          this.replies.push(params.reply);
          return Promise.resolve({});
        }
      }
      const first = new DaemonSession();
      const second = new DaemonSession();
      const connections = jest
        .fn<Promise<unknown>, []>()
        .mockResolvedValueOnce(first)
        .mockRejectedValueOnce(new Error('The daemon is starting.'))
        .mockResolvedValue(second);
      const live = daemonLiveArtifactsRoute(connections);
      try {
        live.startLiveArtifacts();
        await waitFor(() => first.opened === 1);

        first.end();
        await waitFor(() => second.opened === 1);
        second.ask({
          requestId: 3,
          deadlineAtMs: Date.now() + 5_000,
          method: 'portReserved',
          params: { port: 45_681 },
        });
        await waitFor(() => second.replies.length === 1);
        expect(second.replies[0]).toEqual({
          requestId: 3,
          method: 'portReserved',
          ok: true,
          result: { reserved: false },
        });
        expect(first.replies).toEqual([]);

        live.stopLiveArtifacts();
        expect(second.closed).toBe(1);
        second.end();
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        expect(connections).toHaveBeenCalledTimes(3);

        const target = {
          accountId: 'account-1',
          artifactId: '55555555-5555-4555-8555-555555555555',
        };
        const third = new DaemonSession();
        connections.mockResolvedValue(third);
        expect(
          await live.unshareArtifact({ ...target, idempotencyKey: 'key-1' }),
        ).toEqual({ status: 'answered', unshared: true });
        expect(third.unshares).toEqual([
          { ...target, _meta: { idempotencyKey: 'key-1' } },
        ]);
        expect(third.opened).toBe(0);
        connections.mockRejectedValue(new Error('The daemon is starting.'));
        expect(
          await live.unshareArtifact({ ...target, idempotencyKey: 'key-2' }),
        ).toEqual({ status: 'refused', kind: 'unavailable' });
      } finally {
        live.stopLiveArtifacts();
      }
    });

    it('shares a localhost page from the in-app browser over shared-artifacts:live-share, lists it over shared-artifacts:live-served, and moves an offline link to a new port (CAN-10940)', async () => {
      const { app, hosted, gateway, service } = await serving();
      const source = {
        type: 'localPort' as const,
        workspace: WORKSPACE,
        port: app.port,
      };
      const share: LiveArtifactBrowserShare = (input) => service.share(input);
      const browser = (
        port: number,
        idempotencyKey: string,
      ): ReturnType<typeof shareLiveArtifactFromBrowser> =>
        shareLiveArtifactFromBrowser(share, {
          source: { ...source, port },
          title: 'Dashboard',
          audience: { scope: 'private' },
          idempotencyKey,
        });
      const closed = await startApp();
      await stopApp(closed.server);
      expect(await browser(closed.port, 'closed')).toEqual({
        ok: false,
        failure: { kind: 'failed_precondition', live: 'notListening' },
      });
      const release = reserveLoopbackPort(app.port);
      try {
        expect(await browser(app.port, 'own')).toEqual({
          ok: false,
          failure: { kind: 'permission_denied', live: 'appListener' },
        });
      } finally {
        release();
      }
      expect(hosted.calls.create).toHaveLength(0);
      expect(liveArtifactsServedIn(service, WORKSPACE)).toEqual([]);

      const shared = await shareLiveArtifactFromBrowser(share, {
        source,
        title: 'Dashboard',
        audience: { scope: 'organization', organizationId: ORG },
        idempotencyKey: 'browser-share',
      });
      expect(shared).toMatchObject({
        ok: true,
        artifact: { id: artifactId, kind: 'live' },
      });
      expect(hosted.calls.create[0]?.source).toEqual(source);
      expect(liveArtifactsServedIn(service, WORKSPACE)).toEqual([
        {
          artifactId,
          port: app.port,
          connected: false,
          offlineReason: null,
          lastConnectedAt: null,
        },
      ]);
      expect(
        liveArtifactsServedIn(service, { ...WORKSPACE, taskId: 't2' }),
      ).toEqual([]);
      const side = await gateway.next(1);
      side.hello(new Date(Date.now() + 10 * 60_000).toISOString());
      await waitFor(
        () => liveArtifactsServedIn(service, WORKSPACE)[0]?.connected === true,
      );

      await stopApp(app.server);
      const status = ():
        | ReturnType<typeof liveArtifactsServedIn>[number]
        | undefined => liveArtifactsServedIn(service, WORKSPACE)[0];
      await waitFor(() => status()?.offlineReason === 'notListening');
      expect(status()?.connected).toBe(false);
      expect(status()?.lastConnectedAt).toEqual(expect.any(String));
      const moved = await startApp();
      appServers.push(moved.server);
      expect(
        await shareLiveArtifactFromBrowser(share, {
          source: { ...source, port: moved.port },
          title: 'Dashboard',
          artifactId,
          idempotencyKey: 'browser-move',
        }),
      ).toMatchObject({ ok: true, artifact: { id: artifactId } });
      expect(hosted.calls.repoint).toEqual([
        expect.objectContaining({ artifactId, port: moved.port }),
      ]);
      expect(liveArtifactsServedIn(service, WORKSPACE)).toEqual([
        expect.objectContaining({ artifactId, port: moved.port }),
      ]);
    });
  });
});

describe('shared artifact people over shared-artifacts:people (CAN-10986)', () => {
  async function artifactHandlers(): Promise<{
    handlers: Map<string, (event: object, input: unknown) => Promise<unknown>>;
    mainWindow: object;
    otherSender: object;
  }> {
    const handlers = new Map<
      string,
      (event: object, input: unknown) => Promise<unknown>
    >();
    jest.spyOn(ipcMain, 'removeHandler').mockImplementation(() => undefined);
    jest.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
      handlers.set(channel, (event, input) =>
        Promise.resolve(Reflect.apply(handler, undefined, [event, input])),
      );
    });
    const mainWindow = { sender: { id: 1 } };
    const otherSender = { sender: { id: 2 } };
    const { registerSharedArtifactsHandlers } =
      await import('../../ipc/shared-artifacts');
    registerSharedArtifactsHandlers((event) => {
      if (!Object.is(event, mainWindow)) throw new Error('Not an app window.');
      return {
        surface: 'main',
        caller: {
          principalId: ME,
          clientInstanceId: 'window',
          authorityId: 'a',
          interfaceKind: 'desktop',
          grants: [],
        },
      };
    });
    return { handlers, mainWindow, otherSender };
  }
  const ARTIFACT = '66666666-6666-4666-8666-666666666666';
  const PERSON = '77777777-7777-4777-8777-777777777777';
  const ME = '88888888-8888-4888-8888-888888888888';
  const person = {
    id: PERSON,
    email: 'ana@example.com',
    addedAt: '2026-12-23T10:00:00.000Z',
    invitedBy: { userId: ME, name: 'Me' },
  };
  let webCore: HttpServer | null = null;
  let remote: Harness | null = null;

  afterEach(async () => {
    jest.restoreAllMocks();
    mockCloudAccount.id = null;
    if (remote) {
      remote.controller.close('closed');
      remote.host.close('closed');
      remote.laptop.manager.dispose();
      remote.studio.manager.dispose();
      remote = null;
    }
    if (webCore) {
      webCore.close();
      webCore = null;
    }
    await flushRelay();
  });

  const unavailable = { ok: false, kind: 'capability_unavailable' };
  async function windowAction(
    channel: string,
    input: object,
    invalid: object[],
  ): Promise<(value?: object) => Promise<unknown>> {
    const { handlers, mainWindow, otherSender } = await artifactHandlers();
    const handler = handlers.get(channel);
    if (!handler) throw new Error(channel);
    const send = (value = input): Promise<unknown> =>
      handler(mainWindow, value);
    expect(await send()).toEqual(unavailable);
    mockCloudAccount.id = ME;
    expect(await handler(otherSender, input)).toEqual({
      ok: false,
      kind: 'permission_denied',
    });
    for (const request of invalid)
      expect(await handler(mainWindow, request)).toEqual({
        ok: false,
        kind: 'invalid_argument',
      });
    expect(getRemoteChannelDisposition(channel)).toBe('blocked');
    remote = await harness({ disposition: getRemoteChannelDisposition });
    await expect(
      remote.controller.request(REMOTE_METHODS.invoke, {
        channel,
        args: [input],
      }),
    ).rejects.toThrow();
    expect(remote.invokes).toEqual([]);
    return send;
  }
  function renameResults(): unknown[] {
    const common = {
      id: ARTIFACT,
      title: 'Weekly numbers',
      shareScope: 'private',
      owner: { type: 'user', userId: ME, name: 'Me' },
      createdBy: { userId: ME, name: 'Me' },
      createdAt: '2026-12-23T10:00:00.000Z',
      updatedAt: '2026-12-23T10:00:00.000Z',
      ...artifactDefaults,
    };
    const published = AnySharedArtifactSchema.parse({
      ...common,
      kind: 'html',
      mediaType: 'text/html',
      latestRevision: {
        id: PERSON,
        revisionNumber: 1,
        sha256: 'a'.repeat(64),
        byteLength: 10,
        mediaType: 'text/html',
        author: { userId: ME, name: 'Me' },
        createdAt: '2026-12-23T10:00:00.000Z',
      },
      revisionCount: 1,
    });
    const live = AnySharedArtifactSchema.parse({
      ...common,
      kind: 'live',
      live: disconnected,
    });
    return [published, live];
  }
  it.each(['unshare', 'rename'])(
    'scopes %s to the window account and key and returns daemon outcomes',
    async (action) => {
      const rename = action === 'rename';
      const channel = rename
        ? IPC_CHANNELS.sharedArtifactsRename
        : IPC_CHANNELS.sharedArtifactsUnshare;
      const idempotencyKey = action + '-1';
      const input = {
        artifactId: ARTIFACT,
        idempotencyKey,
        ...(rename ? { title: '  Weekly numbers ' } : {}),
      };
      const forgotten = jest
        .spyOn(getSharedArtifactPublisher(), 'forgetArtifact')
        .mockResolvedValue(undefined);
      let outcome: unknown;
      let enabled = false;
      const signal = new AbortController().signal;
      const instruction = jest.fn((): Promise<unknown> =>
        Promise.resolve(outcome),
      );
      const route = daemonLiveArtifactsRoute(
        () => Promise.resolve({ signal, client: { signal, instruction } }),
        (key) => key === 'canopy-shared-artifact-rename' && enabled,
      );
      mockRename.run = route.renameArtifact;
      mockUnshare.run = route.unshareArtifact;
      try {
        const send = await windowAction(channel, input, [
          { ...input, accountId: ME },
          { ...input, artifactId: 'bad' },
          { ...input, idempotencyKey: '' },
          ...(rename
            ? [
                { ...input, title: '   ' },
                { ...input, title: 'x'.repeat(257) },
              ]
            : []),
        ]);
        if (rename) expect(await send()).toEqual(unavailable);
        expect(instruction).not.toHaveBeenCalled();
        enabled = true;
        const failures = rename
          ? [
              { kind: 'capability_unavailable' },
              {
                kind: 'failed_precondition',
                code: 'core.sharedArtifact.takenDown',
              },
            ]
          : [
              { kind: 'not_found' },
              {
                kind: 'unavailable',
                code: 'core.sharedArtifact.storageUnavailable',
              },
              {
                kind: 'failed_precondition',
                liveCode: 'core.sharedArtifact.live.disabled',
              },
            ];
        for (const failure of failures) {
          outcome = { status: 'refused', ...failure };
          expect(await send()).toEqual({
            ok: false,
            ...('liveCode' in failure
              ? { kind: failure.kind, live: 'disabled' }
              : failure),
          });
        }
        expect(forgotten).not.toHaveBeenCalled();
        for (const value of rename ? renameResults() : [{ unshared: true }]) {
          outcome = rename
            ? { status: 'answered', artifact: value }
            : { status: 'answered', unshared: true };
          expect(await send()).toEqual({ ok: true, value });
        }
        expect(forgotten.mock.calls).toEqual(rename ? [] : [[ME, ARTIFACT]]);
        expect(instruction.mock.calls).toEqual(
          Array.from({ length: 4 }, () => [
            'core.liveArtifactHost.' + action,
            {
              accountId: ME,
              artifactId: ARTIFACT,
              _meta: { idempotencyKey },
              ...(rename ? { title: 'Weekly numbers' } : {}),
            },
          ]),
        );
      } finally {
        mockRename.run = refuseRename;
        mockUnshare.run = refuseUnshare;
      }
    },
  );

  it('scopes people list, add and remove to the signed-in window and filters web core failures', async () => {
    const people = { people: [person], maxPeople: 50 };
    const actions = [
      { type: 'list', params: { artifactId: ARTIFACT }, result: people },
      {
        type: 'add',
        params: {
          artifactId: ARTIFACT,
          emails: [person.email, 'me@example.com'],
        },
        result: {
          ...people,
          refused: [{ email: 'me@example.com', reason: 'self' }],
        },
      },
      {
        type: 'remove',
        params: { artifactId: ARTIFACT, personId: PERSON },
        result: { people: [], maxPeople: 50, removed: true },
      },
    ];
    const prefix = 'core.sharedArtifact.viewer.';
    const calls: Array<{ path: string; auth: string; body: unknown }> = [];
    let refuseAs: string | null = null;
    webCore = createHttpServer((request, response) => {
      let text = '';
      request.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
      });
      request.on('end', () => {
        const body: unknown = JSON.parse(text);
        calls.push({
          path: request.url ?? '',
          auth: request.headers.authorization ?? '',
          body,
        });
        const method = z.object({ method: z.string() }).parse(body).method;
        response.writeHead(refuseAs === null ? 200 : 404, {
          'Content-Type': 'application/json',
        });
        if (refuseAs !== null) {
          response.end(
            JSON.stringify({
              error: {
                kind: refuseAs,
                message: 'Server text that never reaches the window.',
                retry: { kind: 'never' },
              },
            }),
          );
          return;
        }

        const result = actions.find((a) => prefix + a.type === method)?.result;
        response.end(JSON.stringify({ result }));
      });
    });
    webCore.listen(0, '127.0.0.1');
    await once(webCore, 'listening');

    const address = webCore.address();
    if (!address || typeof address === 'string')
      throw new Error('No web core address');
    mockCloudAccount.baseUrl = `http://127.0.0.1:${address.port}`;

    const list = { type: 'list', artifactId: ARTIFACT };
    const channel = IPC_CHANNELS.sharedArtifactsPeople;
    const send = await windowAction(channel, list, [
      { type: 'grant', artifactId: ARTIFACT },
      { type: 'add', artifactId: ARTIFACT, emails: [] },
      {
        type: 'add',
        artifactId: ARTIFACT,
        emails: Array.from({ length: 11 }, (_, i) => `p${i}@example.com`),
      },
      { type: 'remove', artifactId: ARTIFACT, personId: 'not-an-id' },
      { type: 'list', artifactId: ARTIFACT, everyone: true },
    ]);
    expect(calls).toEqual([]);

    for (const { type, params, result } of actions) {
      expect(await send({ type, ...params })).toEqual({
        ok: true,
        value: result,
      });
      expect(calls.splice(0)).toEqual([
        {
          path: '/api/v1/shared-artifacts/operations',
          auth: 'Bearer desktop-key',
          body: { method: prefix + type, params },
        },
      ]);
    }
    refuseAs = 'not_found';
    expect(await send()).toEqual({ ok: false, kind: 'not_found' });
  });
});

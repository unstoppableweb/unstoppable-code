import { toAppError } from '@canopy/protocol/app-errors';
import { randomBytes } from 'node:crypto';
import { serialize } from 'node:v8';
import {
  DEVICE_RELAY_CLOSE_CODES,
  DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES,
  decodeDeviceRelayDataFrame,
  deviceRelayTokenFromSubprotocols,
  encodeDeviceRelayDataFrame,
  parseDeviceRelayClientMessage,
  type DeviceRelayDeviceInfo,
  type DeviceRelayServerMessage,
  type DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import {
  HelloParamsSchema,
  HelloResultSchema,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_TRANSPORT_RESUME_VERSION,
} from '@canopy/protocol/remote-control';
import {
  generateDeviceKeyPair,
  type DeviceKeyPair,
} from '../../crypto/device-key';
import { decodeEnvelope, encodeEnvelope } from '../envelope';
import {
  SYNC_CODEC_BYTES,
  zlibMessageCompressor,
  type MessageCompressor,
} from '../message-codec';
import {
  RelayClient,
  type RelayClientDiagnostic,
  type RelayClientOptions,
  type RelaySocketFactory,
  type RelaySocketHandlers,
} from '../relay-client';
import { RpcDiscardableReply, RpcPeer } from '../rpc-peer';
import {
  RemoteSessionManager,
  type RelayFrameSendFailure,
  type RelayFrameSendOptions,
  type RelayTransport,
  type SecureSession,
  type SessionCloseReason,
  type SessionGrant,
  type SessionManagerOptions,
} from '../session-manager';

const MIB = 1024 * 1024;
const GRANT: SessionGrant = {
  kind: 'desktop',
  kindAuthenticated: true,
  rootDeviceId: null,
  expiresAt: null,
};

const nextTurn = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

class TestRelay {
  readonly endpoints = new Map<string, TestEndpoint>();
  private readonly links = new Map<string, number>();
  private queue: Promise<void> = Promise.resolve();
  largestPayload = 0;

  isConnected(deviceId: string): boolean {
    return this.link(deviceId) > 0;
  }

  link(deviceId: string): number {
    return this.links.get(deviceId) ?? 0;
  }

  connect(deviceId: string): void {
    this.links.set(deviceId, Math.abs(this.link(deviceId)) + 1);
    const self = this.endpoints.get(deviceId);
    for (const peer of this.endpoints.keys()) {
      if (peer !== deviceId && this.isConnected(peer))
        this.later(() => self?.emit('online', peer));
    }
    this.announce(deviceId);
  }

  announce(deviceId: string): void {
    for (const [peer, endpoint] of this.endpoints) {
      if (peer !== deviceId && this.isConnected(peer))
        this.later(() => endpoint.emit('online', deviceId));
    }
  }

  drop(deviceId: string): void {
    this.links.set(deviceId, -Math.abs(this.link(deviceId)));
    for (const [peer, endpoint] of this.endpoints) {
      if (peer === deviceId) continue;
      this.endpoints.get(deviceId)?.emit('offline', peer);
      if (this.isConnected(peer))
        this.later(() => endpoint.emit('offline', deviceId));
    }
  }

  send(from: string, to: string, payload: Buffer): boolean {
    if (!this.isConnected(from)) return false;
    this.largestPayload = Math.max(this.largestPayload, payload.byteLength);
    const links = [this.link(from), this.link(to)];
    if (!this.isConnected(to)) {
      this.later(() => this.endpoints.get(from)?.emit('undeliverable', to));
      return true;
    }
    this.later(() => {
      if (this.link(from) === links[0] && this.link(to) === links[1])
        this.endpoints.get(to)?.deliver(from, payload);
    });
    return true;
  }

  private later(run: () => void): void {
    this.queue = this.queue.then(async () => {
      await nextTurn();
      run();
    });
  }

  async settle(): Promise<void> {
    for (let round = 0; round < 50; round += 1) {
      await this.queue;
      await nextTurn();
    }
  }
}

type PeerSignal = 'online' | 'offline' | 'undeliverable';

class TestEndpoint implements RelayTransport {
  private readonly frames = new Set<(peer: string, payload: Buffer) => void>();
  private readonly signals = new Set<
    (signal: PeerSignal, peer: string) => void
  >();
  readonly sent: Array<{ type: string | undefined; bytes: Buffer }> = [];
  hold: 'resume2' | 'data' | null = null;
  readonly held: Buffer[] = [];
  refuseDataAs: RelayFrameSendFailure | null = null;
  afterSend: ((type: string | undefined) => void) | null = null;

  constructor(
    readonly deviceId: string,
    private readonly relay: TestRelay,
  ) {
    relay.endpoints.set(deviceId, this);
  }

  sendFrame(
    peer: string,
    payload: Uint8Array,
    options: RelayFrameSendOptions,
  ): boolean | RelayFrameSendFailure;
  sendFrame(peer: string, payload: Uint8Array): boolean;
  sendFrame(
    peer: string,
    payload: Uint8Array,
    options?: RelayFrameSendOptions,
  ): boolean | RelayFrameSendFailure {
    const bytes = Buffer.from(payload);
    const type = decodeEnvelope(bytes)?.type;
    if (type === this.hold) {
      this.held.push(bytes);
      return true;
    }
    const refusal = this.refuseDataAs;
    if (type === 'data' && refusal) {
      this.refuseDataAs = null;
      return options?.includeFailureReason ? refusal : false;
    }
    this.sent.push({ type, bytes });
    const sent = this.relay.send(this.deviceId, peer, bytes);
    this.afterSend?.(type);
    return sent;
  }

  onFrame(listener: (peer: string, payload: Buffer) => void): () => void {
    this.frames.add(listener);
    return () => this.frames.delete(listener);
  }

  private on(wanted: PeerSignal, listener: (peer: string) => void): () => void {
    const heard = (signal: PeerSignal, peer: string): void => {
      if (signal === wanted) listener(peer);
    };
    this.signals.add(heard);
    return () => this.signals.delete(heard);
  }

  onPeerOffline(listener: (peer: string) => void): () => void {
    return this.on('offline', listener);
  }

  onPeerOnline(listener: (peer: string) => void): () => void {
    return this.on('online', listener);
  }

  onUndeliverable(listener: (peer: string) => void): () => void {
    return this.on('undeliverable', listener);
  }

  deliver(from: string, payload: Buffer): void {
    for (const listener of Array.from(this.frames)) listener(from, payload);
  }

  emit(signal: PeerSignal, peer: string): void {
    for (const listener of Array.from(this.signals)) listener(signal, peer);
  }

  count(type: string): number {
    return this.sent.filter((frame) => frame.type === type).length;
  }
}

interface Ends {
  relay: { settle(): Promise<void> };
  controller: { manager: RemoteSessionManager };
  host: { identity: DeviceKeyPair; incoming: SecureSession[] };
}

const managers: RemoteSessionManager[] = [];
const peers: RpcPeer[] = [];
const clients: RelayClient[] = [];
const gates: Array<() => void> = [];
const rejections: unknown[] = [];
const onRejection = (reason: unknown): void => {
  rejections.push(reason);
};

beforeAll(() => {
  process.on('unhandledRejection', onRejection);
});

afterAll(() => {
  process.off('unhandledRejection', onRejection);
});

afterEach(async () => {
  jest.useRealTimers();
  for (const client of clients.splice(0)) client.stop();
  for (const peer of peers.splice(0)) peer.close();
  for (const manager of managers.splice(0)) manager.dispose();
  for (const open of gates.splice(0)) open();
  await nextTurn();
  expect(rejections.splice(0)).toEqual([]);
});

function openManager(
  transport: RelayTransport,
  identity: DeviceKeyPair,
  more: Partial<SessionManagerOptions> = {},
): { manager: RemoteSessionManager; incoming: SecureSession[] } {
  const incoming: SecureSession[] = [];
  const manager = new RemoteSessionManager({
    transport,
    identity: (): DeviceKeyPair => identity,
    authorize: (): SessionGrant => GRANT,
    onIncomingSession: (session): void => {
      incoming.push(session);
    },
    resumeDeadlineMs: { initiator: 1_500, responder: 2_000 },
    resumeRetryMs: 50,
    ...more,
  });
  managers.push(manager);
  return { manager, incoming };
}

function side(
  relay: TestRelay,
  more?: Partial<SessionManagerOptions>,
): {
  manager: RemoteSessionManager;
  incoming: SecureSession[];
  identity: DeviceKeyPair;
  id: string;
  endpoint: TestEndpoint;
} {
  const identity = generateDeviceKeyPair();
  const id = identity.deviceId;
  const endpoint = new TestEndpoint(id, relay);
  return { identity, id, endpoint, ...openManager(endpoint, identity, more) };
}

function pair(
  more: {
    controller?: Partial<SessionManagerOptions>;
    host?: Partial<SessionManagerOptions>;
  } = {},
): {
  relay: TestRelay;
  controller: ReturnType<typeof side>;
  host: ReturnType<typeof side>;
} {
  const relay = new TestRelay();
  const controller = side(relay, more.controller);
  const host = side(relay, more.host);
  relay.connect(controller.id);
  relay.connect(host.id);
  return { relay, controller, host };
}

async function connect(
  env: Ends,
  resume = true,
): Promise<{
  controllerSession: SecureSession;
  hostSession: SecureSession;
  controllerRpc: RpcPeer;
  hostRpc: RpcPeer;
  atController: unknown[];
  atHost: unknown[];
  servedAtHost: string[];
  closes: Record<'controller' | 'host', SessionCloseReason[]>;
}> {
  const controllerSession = await env.controller.manager.connect({
    peerDeviceId: env.host.identity.deviceId,
    purpose: 'control',
    pinnedPeerPublicKey: env.host.identity.publicKey,
  });
  await env.relay.settle();
  const hostSession = env.host.incoming.at(-1);
  if (!hostSession) throw new Error('The host did not accept the session.');
  hostSession.setResumeNegotiated(resume);
  controllerSession.setResumeNegotiated(resume);
  const atController: unknown[] = [];
  const atHost: unknown[] = [];
  const servedAtHost: string[] = [];
  const controllerRpc = new RpcPeer(controllerSession, {
    onRequest: (): Promise<null> => Promise.resolve(null),
    onEvent: (_name, payload): void => {
      atController.push(label(payload));
    },
  });
  const hostRpc = new RpcPeer(hostSession, {
    onRequest: (method, params): Promise<unknown> => {
      servedAtHost.push(method);
      if (params instanceof Uint8Array)
        return Promise.resolve(params.byteLength);
      return Promise.resolve(
        method === 'picture' ? new RpcDiscardableReply(params) : params,
      );
    },
    onEvent: (_name, payload): void => {
      atHost.push(label(payload));
    },
  });
  peers.push(controllerRpc, hostRpc);
  const closes: Record<'controller' | 'host', SessionCloseReason[]> = {
    controller: [],
    host: [],
  };
  controllerSession.onClose((reason) => closes.controller.push(reason));
  hostSession.onClose((reason) => closes.host.push(reason));
  return {
    controllerSession,
    hostSession,
    controllerRpc,
    hostRpc,
    atController,
    atHost,
    servedAtHost,
    closes,
  };
}

const OPEN = { controller: [], host: [] };
const LARGE_TEXT = 'a line of build output for the transcript\n'.repeat(40_000);
const large = (n: number, text = LARGE_TEXT): { n: number; text: string } => ({
  n,
  text,
});

function label(value: unknown): unknown {
  return typeof value === 'object' && value !== null && 'n' in value
    ? value.n
    : value;
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from }, (_, index) => from + index);
}

function send(rpc: RpcPeer, messages: unknown[]): void {
  for (const message of messages) rpc.notify('seq', message);
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`);
    await sleep(5);
  }
}

function openGatesUntil(check: () => boolean, what: string): Promise<void> {
  return waitFor(() => {
    for (const open of gates.splice(0)) open();
    return check();
  }, what);
}

const gated = <T>(work: () => Promise<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    gates.push(() => {
      work().then(resolve, reject);
    });
  });
const gatedZlib: MessageCompressor = {
  deflate: (serialized) =>
    gated(() => zlibMessageCompressor.deflate(serialized)),
  inflate: (compressed, maxBytes) =>
    gated(() => zlibMessageCompressor.inflate(compressed, maxBytes)),
};
const slowZlib: MessageCompressor = {
  deflate: async (serialized) => {
    await sleep(60);
    return zlibMessageCompressor.deflate(serialized);
  },
  inflate: async (compressed, maxBytes) => {
    await sleep(60);
    return zlibMessageCompressor.inflate(compressed, maxBytes);
  },
};

describe('a Remote Control session across relay drops', () => {
  it('offers resume in an optional hello field that older versions can leave out', () => {
    const version = {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      appVersion: '1.0.0',
    };
    const transport = { resume: REMOTE_TRANSPORT_RESUME_VERSION };
    const host = { name: 'Host', platform: 'darwin', appVersion: '1.0.0' };
    expect(transport).toEqual({ resume: 1 });
    for (const offer of [{ version }, { version, transport }]) {
      expect(HelloParamsSchema.parse(offer)).toEqual(offer);
      expect(HelloResultSchema.parse({ ...host, ...offer })).toMatchObject(
        offer,
      );
    }
  });

  it.each([
    { who: 'both computers', drops: ['controller', 'host'] as const },
    { who: 'the controller', drops: ['controller'] as const },
    { who: 'the host', drops: ['host'] as const },
  ])(
    'loses and repeats nothing when $who drop, and keeps the same session',
    async ({ drops }) => {
      const env = pair();
      const link = await connect(env);
      const both = (numbers: number[]): void => {
        send(link.controllerRpc, numbers);
        send(link.hostRpc, numbers);
      };
      both(range(0, 50));
      for (const name of drops) env.relay.drop(env[name].id);
      both(range(50, 100));
      await env.relay.settle();
      expect(link.controllerSession.state).toBe('suspended');
      expect(link.hostSession.state).toBe('suspended');
      for (const name of drops) env.relay.connect(env[name].id);
      await waitFor(
        () => link.atHost.length >= 100 && link.atController.length >= 100,
        'every message',
      );
      await env.relay.settle();
      expect(link.atHost).toEqual(range(0, 100));
      expect(link.atController).toEqual(range(0, 100));
      expect(link.closes).toEqual(OPEN);
      expect(env.controller.endpoint.count('hello1')).toBe(1);
      await expect(link.controllerRpc.request('echo', 'after')).resolves.toBe(
        'after',
      );
    },
  );

  it('keeps large and small messages in order through a drop while they are being compressed', async () => {
    const env = pair({
      controller: { compressor: slowZlib },
      host: { compressor: slowZlib },
    });
    const link = await connect(env);
    const messages = [
      large(0),
      ...range(1, 600),
      large(600, 'x'.repeat(20_000)),
      large(601),
      602,
    ];
    send(link.controllerRpc, messages);
    send(link.hostRpc, messages);
    env.relay.drop(env.host.id);
    env.relay.drop(env.controller.id);
    await env.relay.settle();
    send(link.controllerRpc, [603]);
    send(link.hostRpc, [603]);
    env.relay.connect(env.controller.id);
    env.relay.connect(env.host.id);
    await waitFor(
      () => link.atHost.length >= 604 && link.atController.length >= 604,
      'every message',
    );
    await env.relay.settle();
    expect(link.atHost).toEqual(range(0, 604));
    expect(link.atController).toEqual(range(0, 604));
    expect(link.closes).toEqual(OPEN);
  });

  it('survives a repeated or late resume request, and refuses one after the session closed', async () => {
    const env = pair();
    const link = await connect(env);
    env.relay.announce(env.host.id);
    send(link.hostRpc, range(0, 20));
    await waitFor(() => link.atController.length >= 20, 'the stream');
    await sleep(400);
    await env.relay.settle();
    const stale = env.controller.endpoint.sent.find(
      (frame) => frame.type === 'resume1',
    );
    if (!stale) throw new Error('The controller did not ask to resume.');
    env.host.endpoint.deliver(env.controller.id, stale.bytes);
    await env.relay.settle();
    send(link.hostRpc, range(20, 30));
    await waitFor(() => link.atController.length >= 30, 'later messages');
    await env.relay.settle();
    expect(link.atController).toEqual(range(0, 30));
    expect(link.closes).toEqual(OPEN);

    link.controllerSession.close('closed');
    await waitFor(() => link.closes.host.length > 0, 'the host to close');
    const answers = env.host.endpoint.count('resume2');
    env.host.endpoint.deliver(env.controller.id, stale.bytes);
    await env.relay.settle();
    expect(env.host.endpoint.count('resume2')).toBe(answers);
  });

  it('delivers what the host sent before it ended a suspended session, even if the link drops again', async () => {
    const env = pair({ host: { compressor: slowZlib } });
    const link = await connect(env);
    env.relay.drop(env.controller.id);
    await env.relay.settle();
    send(link.hostRpc, [large(0), 'ended']);
    link.hostRpc.close();
    await waitFor(() => link.closes.host.length > 0, 'the host to close');
    env.host.endpoint.afterSend = (type): void => {
      if (type !== 'resume2') return;
      env.host.endpoint.afterSend = null;
      env.relay.drop(env.controller.id);
    };
    env.relay.connect(env.controller.id);
    await waitFor(
      () => env.host.endpoint.count('resume2') > 0,
      'the first resume',
    );
    await env.relay.settle();
    expect(link.closes.controller).toEqual([]);
    env.relay.connect(env.controller.id);
    await waitFor(() => link.closes.controller.length > 0, 'the ending');
    expect(link.atController).toEqual([0, 'ended']);
    expect(link.closes.controller).toEqual(['peer_closed']);
  });

  it('does not time out requests while the session is suspended', async () => {
    const env = pair();
    const link = await connect(env);
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    env.relay.drop(env.host.id);
    await env.relay.settle();
    const answer = link.controllerRpc.request('echo', 'held', {
      timeoutMs: 40,
    });
    const settled = Promise.allSettled([answer]);
    await jest.advanceTimersByTimeAsync(1_000);
    await env.relay.settle();
    env.relay.connect(env.host.id);
    await env.relay.settle();
    expect(await settled).toEqual([{ status: 'fulfilled', value: 'held' }]);
  });

  it.each(['queue-full', 'too-large'] as const)(
    'ends both sides instead of losing a message the relay refuses as %s',
    async (refusal) => {
      const env = pair();
      const link = await connect(env);
      env.host.endpoint.refuseDataAs = refusal;
      send(link.hostRpc, [1]);
      expect(link.closes.host).toEqual(['transport_error']);
      await waitFor(() => link.closes.controller.length > 0, 'the controller');
      expect(link.closes.controller).toEqual(['peer_closed']);
      expect(link.atController).toEqual([]);
    },
  );

  it('connects afresh after the host restarted', async () => {
    const env = pair();
    const link = await connect(env);
    env.host.manager.dispose();
    env.relay.drop(env.host.id);
    const { identity, endpoint } = env.host;
    const host = { ...env.host, ...openManager(endpoint, identity) };
    env.relay.connect(env.host.id);
    await waitFor(() => link.closes.controller.length > 0, 'the controller');
    expect(link.closes.controller).toEqual(['peer_closed']);
    const again = await connect({ ...env, host });
    await expect(again.controllerRpc.request('echo', 'new')).resolves.toBe(
      'new',
    );
  });

  it('ends at once on a drop when the other computer cannot resume', async () => {
    const env = pair();
    const link = await connect(env, false);
    env.relay.drop(env.host.id);
    await env.relay.settle();
    expect(link.closes).toEqual({
      controller: ['peer_offline'],
      host: ['peer_offline'],
    });
    expect(env.controller.endpoint.count('resume1')).toBe(0);
  });

  it('sends a 32 MiB upload, and can resume again once it has arrived', async () => {
    const env = pair();
    const link = await connect(env);
    const upload = link.controllerRpc.request('upload', randomBytes(32 * MIB), {
      timeoutMs: null,
    });
    await waitFor(() => !link.controllerSession.resumable, 'the full buffer');
    env.relay.announce(env.host.id);
    await expect(upload).resolves.toBe(32 * MIB);
    expect(env.relay.largestPayload).toBe(DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES);
    await waitFor(() => link.controllerSession.resumable, 'resume to re-arm');
    env.relay.drop(env.host.id);
    send(link.controllerRpc, range(0, 10));
    env.relay.connect(env.host.id);
    await waitFor(() => link.atHost.length >= 10, 'the resume');
    expect(link.atHost).toEqual(range(0, 10));
    expect(link.closes).toEqual(OPEN);
  }, 30_000);

  it('connects afresh when a drop loses more than can be sent again', async () => {
    const env = pair();
    const link = await connect(env);
    link.controllerRpc.notify('seq', randomBytes(20 * MIB));
    await waitFor(() => !link.controllerSession.resumable, 'the full buffer');
    expect(link.controllerSession.isClosed).toBe(false);
    env.relay.drop(env.controller.id);
    expect(link.closes.controller).toEqual(['peer_offline']);
    env.relay.connect(env.controller.id);
    await env.relay.settle();
    expect(link.hostSession.state).toBe('suspended');
    const again = await connect(env);
    expect(link.closes.host).toEqual(['peer_offline']);
    await expect(again.controllerRpc.request('echo', 'fresh')).resolves.toBe(
      'fresh',
    );
  });

  it('ends a suspended session that is given more than it can hold', async () => {
    const env = pair();
    const link = await connect(env);
    env.relay.drop(env.host.id);
    await env.relay.settle();
    link.controllerRpc.notify('seq', randomBytes(20 * MIB));
    await waitFor(() => link.closes.controller.length > 0, 'the close');
    expect(link.closes.controller).toEqual(['transport_error']);
  });

  it('refuses to resume a controller whose access was removed while it was away', async () => {
    let allowed = true;
    const env = pair({ host: { authorize: () => (allowed ? GRANT : null) } });
    const link = await connect(env);
    env.relay.drop(env.controller.id);
    await env.relay.settle();
    send(link.hostRpc, ['private']);
    allowed = false;
    env.relay.connect(env.controller.id);
    await waitFor(() => link.closes.controller.length > 0, 'the refusal');
    expect(link.closes).toEqual({
      controller: ['peer_closed'],
      host: ['revoked'],
    });
    expect(link.atController).toEqual([]);
  });
});

describe('large messages in a Remote Control session', () => {
  it('sends what it accepted before a close, and nothing after it', async () => {
    const env = pair({ controller: { compressor: slowZlib } });
    const link = await connect(env);
    send(link.controllerRpc, [large(0), 1]);
    expect(link.controllerSession.isEnding).toBe(false);
    link.controllerRpc.close();
    expect(link.controllerSession.isEnding).toBe(true);
    expect(link.controllerRpc.notify('seq', 2)).toBe(false);
    await waitFor(() => link.closes.host.length > 0, 'the host to close');
    expect(link.atHost).toEqual([0, 1]);
    expect(link.closes).toEqual({
      controller: ['closed'],
      host: ['peer_closed'],
    });
  });

  it.each(['open', 'already closing'])(
    'drops contents and pictures that have not left when access to an %s session is revoked, but sends small replies and the ending',
    async (state) => {
      const env = pair({
        host: {
          compressor: { ...zlibMessageCompressor, deflate: gatedZlib.deflate },
        },
      });
      const link = await connect(env);
      send(link.hostRpc, [large(0), 1]);
      const queued = link.hostSession.heldBytes;
      const ask = (method: string, params: string): Promise<unknown> =>
        link.controllerRpc
          .request(method, params)
          .catch((error: unknown): string => {
            expect(error).toMatchObject({
              name: 'RpcClosedError',
              reason: 'peer_closed',
            });
            return 'dropped';
          });
      const replies = Promise.all([
        ask('echo', 'before'),
        ask('picture', 'p'.repeat(200)),
        ask('echo', 'f'.repeat(40_000)),
        ask('echo', 'after'),
      ]);
      await waitFor(
        () =>
          link.servedAtHost.length === 4 &&
          link.hostSession.heldBytes > queued + 40_000,
        'the replies to queue',
      );
      if (state === 'already closing') link.hostRpc.close();
      link.hostSession.discardUnsent();
      send(link.hostRpc, ['ended']);
      link.hostRpc.close('revoked');
      await waitFor(() => link.closes.controller.length > 0, 'the close');
      await openGatesUntil(() => true, 'the compression');
      await env.relay.settle();
      expect(await replies).toEqual(['before', 'dropped', 'dropped', 'after']);
      expect(link.atController).toEqual(['ended']);
      expect(link.closes).toEqual({
        controller: ['peer_closed'],
        host: ['revoked'],
      });
    },
  );

  it('stops picture replies as soon as access is revoked, while the session goes on until its ending', async () => {
    const env = pair({ host: { compressor: gatedZlib } });
    const link = await connect(env);
    const ask = (method: string, params: string): Promise<unknown> =>
      link.controllerRpc
        .request(method, params)
        .catch((error: unknown): string => {
          expect(error).toMatchObject({
            name: 'RpcClosedError',
            reason: 'peer_closed',
          });
          return 'dropped';
        });
    expect(await ask('picture', 'shown')).toBe('shown');
    send(link.hostRpc, [large(0)]);
    const queued = link.hostSession.heldBytes;
    const picture = ask('picture', 'p'.repeat(200));
    const revoke = ask('echo', 'revoked: true');
    await waitFor(
      () =>
        link.servedAtHost.length === 3 &&
        link.hostSession.heldBytes > queued + 200,
      'the replies to queue',
    );
    link.hostSession.revokeRevocable();
    const later = ask('picture', 'q'.repeat(200));
    await openGatesUntil(() => link.atController.length > 0, 'the message');
    expect(await revoke).toBe('revoked: true');
    expect(await ask('echo', 'still served')).toBe('still served');
    expect(link.closes).toEqual(OPEN);
    link.hostRpc.close('revoked');
    expect(await Promise.all([picture, later])).toEqual(['dropped', 'dropped']);
    expect(link.closes.controller).toEqual(['peer_closed']);
  });

  it('hands over small messages still waiting when the app quits', async () => {
    const env = pair({ host: { compressor: gatedZlib } });
    const link = await connect(env);
    send(link.hostRpc, [large(0), large(1, 'm'.repeat(20_000)), 2]);
    env.host.manager.dispose();
    expect(link.closes.host).toEqual(['shutdown']);
    await waitFor(() => link.closes.controller.length > 0, 'the close');
    expect(link.atController).toEqual([1, 2]);
  });

  it('keeps messages up to 32 KiB on main and gives larger ones to the thread pool, both ways', async () => {
    function sized(bytes: number, n: number): { n: number; text: string } {
      const size = (payload: object): number =>
        serialize({ kind: 'event', name: 'seq', payload }).byteLength;
      const excess = size(large(n, 'y'.repeat(bytes))) - bytes;
      const value = large(n, 'y'.repeat(bytes - excess));
      expect(size(value)).toBe(bytes);
      return value;
    }
    const calls = { deflate: 0, inflate: 0 };
    const counting: MessageCompressor = {
      deflate: (serialized) => {
        calls.deflate += 1;
        return zlibMessageCompressor.deflate(serialized);
      },
      inflate: (compressed, maxBytes) => {
        calls.inflate += 1;
        return zlibMessageCompressor.inflate(compressed, maxBytes);
      },
    };
    const env = pair({
      controller: { compressor: counting },
      host: { compressor: counting },
    });
    const link = await connect(env);
    link.controllerRpc.notify('seq', sized(SYNC_CODEC_BYTES, 0));
    link.hostRpc.notify('seq', sized(SYNC_CODEC_BYTES, 0));
    await waitFor(
      () => link.atHost.length === 1 && link.atController.length === 1,
      'the messages at the bound',
    );
    expect(calls).toEqual({ deflate: 0, inflate: 0 });
    link.controllerRpc.notify('seq', sized(SYNC_CODEC_BYTES + 1, 1));
    link.hostRpc.notify('seq', sized(SYNC_CODEC_BYTES + 1, 1));
    await waitFor(
      () => link.atHost.length === 2 && link.atController.length === 2,
      'the messages past the bound',
    );
    expect(calls).toEqual({ deflate: 2, inflate: 2 });
    expect(link.atHost).toEqual([0, 1]);
    expect(link.atController).toEqual([0, 1]);
  });

  it('charges a running deflate even after its session closes', async () => {
    let finished = 0;
    const compressor: MessageCompressor = {
      ...gatedZlib,
      deflate: async (bytes): Promise<Buffer | null> => {
        const result = await gatedZlib.deflate(bytes);
        finished += 1;
        return result;
      },
    };
    const env = pair({ controller: { compressor, sendChainBytes: 20 * MIB } });
    const first = await connect(env);
    const second = await connect(env);
    const text = 'b'.repeat(7 * MIB);
    expect(first.controllerRpc.notify('seq', large(0, text))).toBe(true);
    expect(gates).toHaveLength(1);
    first.controllerSession.close('closed');
    expect(second.controllerRpc.notify('seq', large(0, text))).toBe(true);
    expect(second.controllerRpc.notify('seq', large(1, text))).toBe(false);
    expect(second.closes.controller).toEqual(['transport_error']);
    expect(gates).toHaveLength(2);
    await openGatesUntil(() => finished === 2, 'the closed sessions’ deflates');
    await env.relay.settle();
    expect(second.atHost).toEqual([]);
    const next = await connect(env);
    expect(next.controllerRpc.notify('seq', large(0, text))).toBe(true);
    expect(next.controllerRpc.notify('seq', large(1, text))).toBe(true);
    await openGatesUntil(() => next.atHost.length === 2, 'the next messages');
    expect(next.atHost).toEqual([0, 1]);
  });
  it('delivers nothing after a refused ack closes the session', async () => {
    const env = pair();
    const link = await connect(env);
    env.host.endpoint.refuseDataAs = 'queue-full';
    link.controllerRpc.notify('seq', {
      n: 0,
      bytes: new Uint8Array(randomBytes(2 * MIB)),
    });
    send(link.controllerRpc, [1]);
    await waitFor(() => link.closes.host.length > 0, 'the host close');
    await env.relay.settle();
    expect(link.closes.host).toEqual(['transport_error']);
    expect(link.atHost).toEqual([]);
  });
  it.each(['abort', 'before resume2', 'after resume2'])(
    'handles a queued inflate across reconnect with %s',
    async (phase) => {
      let inflated = false;
      const compressor: MessageCompressor = {
        ...gatedZlib,
        inflate: async (bytes, maxBytes): Promise<Buffer> => {
          const result = await gatedZlib.inflate(bytes, maxBytes);
          inflated = true;
          return result;
        },
      };
      const env = pair({ controller: { compressor, resumeRetryMs: 2_000 } });
      const link = await connect(env);
      const early = phase === 'before resume2';
      send(link.hostRpc, early ? [large(0)] : [large(0), 1]);
      await waitFor(() => gates.length > 0, 'inflate');
      await env.relay.settle();
      const finish = async (): Promise<void> => {
        await openGatesUntil(() => inflated, 'the queued inflate');
        await env.relay.settle();
      };
      const held = link.hostSession.heldBytes;
      expect(held).toBeGreaterThan(0);
      const { host, controller, relay } = env;
      relay.drop(controller.identity.deviceId);
      await relay.settle();
      host.endpoint.hold = 'resume2';
      relay.connect(controller.identity.deviceId);
      await waitFor(() => host.endpoint.held.length > 0, 'resume2');
      const reply = host.endpoint.held.shift();
      if (!reply) throw new Error('Missing resume2');
      if (phase === 'abort') {
        env.controller.endpoint.deliver(
          env.host.identity.deviceId,
          encodeEnvelope(
            'abort',
            link.controllerSession.sessionId,
            Buffer.from(JSON.stringify({ message: 'closed' })),
          ),
        );
        expect(link.closes.controller).toEqual(['peer_closed']);
        controller.endpoint.deliver(host.identity.deviceId, reply);
        await finish();
        expect(link.atController).toEqual([]);
        expect(link.closes.controller).toEqual(['peer_closed']);
        return;
      }
      if (early) {
        await finish();
        await waitFor(() => link.atController.length === 1, 'delivery');
        await new Promise((resolve) => setTimeout(resolve, 350));
        await relay.settle();
        expect(link.hostSession.heldBytes).toBeGreaterThan(0);
      }
      host.endpoint.hold = null;
      controller.endpoint.deliver(host.identity.deviceId, reply);
      await waitFor(() => link.controllerSession.state === 'active', 'resume');
      await relay.settle();
      if (!early) {
        expect(link.hostSession.heldBytes).toBe(held);
        expect(link.atController).toEqual([]);
        send(link.hostRpc, [2]);
        await finish();
      }
      await waitFor(
        () => link.hostSession.heldBytes === 0,
        'acks after delivery',
      );
      expect(link.atController).toEqual(early ? [0] : [0, 1, 2]);
      expect(link.closes).toEqual({ controller: [], host: [] });
    },
  );
  it('delivers at most one batch per turn while frames keep arriving', async () => {
    const env = pair({ host: { compressor: gatedZlib } });
    const link = await connect(env);
    link.controllerRpc.notify('seq', large(0));
    send(link.controllerRpc, range(1, 1_001));
    await waitFor(() => gates.length > 0, 'the host inflate');
    await env.relay.settle();
    env.controller.endpoint.hold = 'data';
    send(link.controllerRpc, range(1_001, 1_011));
    env.controller.endpoint.hold = null;
    const burst = env.controller.endpoint.held.splice(0);
    expect(burst.length).toBeGreaterThan(0);
    let delivered = 0;
    let firstTurn = -1;
    const stop = link.hostSession.onMessage(() => {
      delivered += 1;
      if (delivered === 1) {
        setImmediate(() => {
          firstTurn = link.atHost.length;
        });
      }
      if (delivered === 256) {
        queueMicrotask(() => {
          for (const frame of burst) {
            env.host.endpoint.deliver(env.controller.identity.deviceId, frame);
          }
        });
      }
    });
    try {
      await openGatesUntil(() => link.atHost.length >= 1_011, 'every message');
    } finally {
      stop();
    }
    expect(link.atHost).toEqual(range(0, 1_011));
    expect(firstTurn).toBe(256);
    expect(link.closes).toEqual({ controller: [], host: [] });
    expect(rejections).toEqual([]);
  });

  it('limits what all sessions together may hold unsent, without delaying small messages or ending the others', async () => {
    const env = pair({
      controller: {
        compressor: gatedZlib,
        sendChainBytes: 14 * MIB + 10 * 1024,
      },
    });
    const [first, second, small] = [
      await connect(env),
      await connect(env),
      await connect(env),
    ];
    const sevenMiB = 'b'.repeat(7 * MIB);
    send(first.controllerRpc, [large(0, sevenMiB), large(1, sevenMiB)]);
    expect(second.controllerRpc.notify('seq', large(0, sevenMiB))).toBe(false);
    expect(second.closes.controller).toEqual(['transport_error']);
    send(small.controllerRpc, [large(0, 'b'.repeat(20_000))]);
    send(small.hostRpc, [large(1, 'b'.repeat(20_000))]);
    await waitFor(
      () => small.atHost.length > 0 && small.atController.length > 0,
      'the small messages both ways',
    );
    expect(first.atHost).toEqual([]);
    await openGatesUntil(() => first.atHost.length >= 2, 'the large messages');
    expect(first.controllerRpc.notify('seq', large(2, sevenMiB))).toBe(true);
    await openGatesUntil(() => first.atHost.length >= 3, 'the next one');
    expect(first.atHost).toEqual([0, 1, 2]);
    expect(first.closes).toEqual(OPEN);
    expect(second.atHost).toEqual([]);
  });

  it('accepts a message exactly at the receive limit, and ends the session past it', async () => {
    const payload = { n: 0, bytes: new Uint8Array(randomBytes(100_000)) };
    const size = serialize({ kind: 'event', name: 'seq', payload }).byteLength;
    for (const [receiveChainBytes, received, closes] of [
      [size, [0], []],
      [size - 1, [], ['protocol_error']],
    ] as const) {
      const link = await connect(pair({ controller: { receiveChainBytes } }));
      send(link.hostRpc, [payload]);
      await waitFor(
        () => link.atController.length + link.closes.controller.length > 0,
        'the message or the close',
      );
      expect(link.atController).toEqual(received);
      expect(link.closes.controller).toEqual(closes);
    }
  });

  it('ends the session while a message is still arriving once its fragments and what waits pass the limit', async () => {
    const env = pair({
      controller: { compressor: gatedZlib, receiveChainBytes: 200_000 },
    });
    const link = await connect(env);
    const bytes = (size: number): Uint8Array =>
      new Uint8Array(randomBytes(size));
    send(link.hostRpc, [large(0), { n: 1, bytes: bytes(100_000) }]);
    await waitFor(() => gates.length > 0, 'the large message');
    await env.relay.settle();
    const before = env.host.endpoint.count('data');
    let arrived = 0;
    let arrivedAtClose = -1;
    env.controller.endpoint.onFrame(() => {
      arrived += 1;
    });
    link.controllerSession.onClose(() => {
      arrivedAtClose = arrived;
    });
    send(link.hostRpc, [{ n: 2, bytes: bytes(140_000) }]);
    await waitFor(() => link.closes.controller.length > 0, 'the close');
    const fragments = env.host.endpoint.count('data') - before;
    expect(link.closes.controller).toEqual(['protocol_error']);
    expect(arrivedAtClose).toBeLessThan(fragments - 1);
    expect(link.atController).toEqual([]);
  });

  it('ends a session that floods it with tiny messages behind a large one', async () => {
    const env = pair({
      controller: { compressor: gatedZlib, receiveChainBytes: 16 * 1024 },
    });
    const link = await connect(env);
    send(link.hostRpc, [large(0), ...range(1, 40)]);
    await waitFor(() => link.closes.controller.length > 0, 'the close');
    expect(link.closes.controller).toEqual(['protocol_error']);
    expect(link.atController).toEqual([]);
  });

  it('ends the session on a corrupt message and delivers nothing behind it', async () => {
    const env = pair({
      controller: {
        compressor: {
          deflate: zlibMessageCompressor.deflate,
          inflate: () => gated(() => Promise.reject(new Error('corrupt'))),
        },
      },
    });
    const link = await connect(env);
    send(link.hostRpc, [large(0), ...range(1, 5)]);
    await waitFor(() => gates.length > 0, 'the large message');
    await env.relay.settle();
    await openGatesUntil(
      () => link.closes.controller.length > 0,
      'the session to close',
    );
    await env.relay.settle();
    expect(link.closes.controller).toEqual(['protocol_error']);
    expect(link.atController).toEqual([]);
  });

  it.each<{
    ending: string;
    resume?: boolean;
    end: (
      env: ReturnType<typeof pair>,
      link: Awaited<ReturnType<typeof connect>>,
    ) => void;
    reason: SessionCloseReason;
  }>([
    {
      ending: 'the other computer aborts it',
      end: (_env, link): void => link.hostSession.close('closed'),
      reason: 'peer_closed',
    },
    {
      ending: 'this computer closes it',
      end: (_env, link): void => link.controllerRpc.close(),
      reason: 'closed',
    },
    {
      ending: 'the other computer stays away past the deadline',
      end: (env): void => env.relay.drop(env.host.id),
      reason: 'peer_offline',
    },
    {
      ending: 'the link drops and it cannot resume',
      resume: false,
      end: (env): void => env.relay.drop(env.controller.id),
      reason: 'peer_offline',
    },
  ])(
    'delivers nothing still being unpacked once $ending',
    async ({ resume, end, reason }) => {
      const env = pair({ controller: { compressor: gatedZlib } });
      const link = await connect(env, resume);
      send(link.hostRpc, [large(0), 1]);
      await waitFor(() => gates.length > 0, 'the large message');
      await env.relay.settle();
      end(env, link);
      await waitFor(() => link.closes.controller.length > 0, 'the end');
      expect(link.closes.controller).toEqual([reason]);
      await openGatesUntil(() => true, 'the unpacking');
      await sleep(50);
      await env.relay.settle();
      expect(link.atController).toEqual([]);
    },
  );

  it('ends pairing at once when the other computer goes offline, leaving no prompt to approve', async () => {
    const env = pair({ controller: { compressor: gatedZlib } });
    const session = await env.controller.manager.connect({
      peerDeviceId: env.host.id,
      purpose: 'pair',
      pinnedPeerPublicKey: null,
    });
    await env.relay.settle();
    const delivered: unknown[] = [];
    const closes: SessionCloseReason[] = [];
    session.onMessage((value) => delivered.push(value));
    session.onClose((reason) => closes.push(reason));
    env.host.incoming.at(-1)?.sendMessage({ text: 'z'.repeat(4 * MIB) });
    await waitFor(() => gates.length > 0, 'the large message');
    env.relay.drop(env.controller.id);
    expect(closes).toEqual(['peer_offline']);
    await openGatesUntil(() => true, 'the unpacking');
    await sleep(50);
    expect(delivered).toEqual([]);
  });

  it.each([true, false])(
    'still delivers an ending behind a large message when the controller keeps sending (resume negotiated: %s)',
    async (resume) => {
      const env = pair({ controller: { compressor: gatedZlib } });
      const link = await connect(env);
      send(link.hostRpc, [large(0)]);
      await waitFor(() => gates.length > 0, 'the large message');
      link.hostSession.setResumeNegotiated(resume);
      link.hostSession.discardUnsent();
      send(link.hostRpc, ['ended']);
      link.hostRpc.close('revoked');
      send(link.controllerRpc, [99]);
      if (resume) env.relay.announce(env.host.id);
      await env.relay.settle();
      expect(link.closes).toEqual({ controller: [], host: ['revoked'] });
      await openGatesUntil(
        () => link.closes.controller.length > 0,
        'the ending',
      );
      expect(link.atController).toEqual([0, 'ended']);
      expect(link.closes.controller).toEqual(['peer_closed']);
      expect(link.atHost).toEqual([]);
    },
  );

  it('never acknowledges what arrives after it stopped delivering, so the sender keeps it and sends it again', async () => {
    const env = pair({ host: { compressor: gatedZlib } });
    const link = await connect(env);
    send(link.hostRpc, [0, large(1)]);
    await waitFor(() => gates.length > 0, 'the large message');
    link.hostRpc.close();
    const before = env.controller.endpoint.sent.length;
    send(link.controllerRpc, [8, 9]);
    const unread = env.controller.endpoint.sent.slice(before);
    const held = link.controllerSession.heldBytes;
    expect(unread.map((frame) => frame.type)).toEqual(['data', 'data']);
    await sleep(350);
    await env.relay.settle();
    expect(link.controllerSession.heldBytes).toBeGreaterThanOrEqual(held);
    env.relay.drop(env.controller.id);
    await env.relay.settle();
    const dropped = env.controller.endpoint.sent.length;
    env.relay.connect(env.controller.id);
    await waitFor(
      () => link.controllerSession.state === 'active',
      'the session to resume',
    );
    expect(env.controller.endpoint.sent.slice(dropped)).toEqual(
      expect.arrayContaining(unread),
    );
    await openGatesUntil(() => link.closes.controller.length > 0, 'the end');
    expect(link.atController).toEqual([0, 1]);
    expect(link.atHost).toEqual([]);
  });

  it('delivers everything waiting behind a large message once it is unpacked, through a drop, with nothing more to push it', async () => {
    const env = pair({ controller: { compressor: gatedZlib } });
    const link = await connect(env);
    send(link.hostRpc, [large(0), ...range(1, 2_000)]);
    await waitFor(() => gates.length > 0, 'the large message');
    await env.relay.settle();
    env.relay.drop(env.controller.id);
    await env.relay.settle();
    env.relay.connect(env.controller.id);
    await waitFor(
      () => link.controllerSession.state === 'active',
      'the session to resume',
    );
    send(link.hostRpc, [2_000]);
    await env.relay.settle();
    expect(link.atController).toEqual([]);
    await openGatesUntil(
      () => link.atController.length >= 2_001,
      'every message',
    );
    await env.relay.settle();
    expect(link.atController).toEqual(range(0, 2_001));
    expect(link.closes).toEqual(OPEN);
  });

  it('goes on unpacking for other sessions when one that was waiting closes', async () => {
    const env = pair({ controller: { compressor: gatedZlib } });
    const [first, second, third] = [
      await connect(env),
      await connect(env),
      await connect(env),
    ];
    for (const link of [first, second, third])
      send(link.hostRpc, [large(0), 1]);
    await waitFor(() => gates.length > 0, 'the first large message');
    await env.relay.settle();
    second.controllerSession.close('closed');
    await openGatesUntil(
      () => first.atController.length >= 2 && third.atController.length >= 2,
      'the first and third sessions',
    );
    expect(first.atController).toEqual([0, 1]);
    expect(second.atController).toEqual([]);
    expect(third.atController).toEqual([0, 1]);
  });
});

interface SocketConnection {
  handlers: RelaySocketHandlers;
  device: DeviceRelayDeviceInfo | null;
  openedAt: number;
  open: boolean;
}

class SocketRelay {
  private readonly registered = new Map<string, SocketConnection>();
  readonly closedAges: number[] = [];
  readonly offered: string[] = [];
  readonly refused = new Set<string>();
  bufferedAmount = 0;
  up = true;
  closeAfterReadyMs: number | null = null;

  constructor(private readonly maxConnectionAgeMs?: number) {}

  readonly createSocket: RelaySocketFactory = (_url, protocols, handlers) => {
    const token = deviceRelayTokenFromSubprotocols(protocols) ?? '';
    this.offered.push(token);
    const connection: SocketConnection = {
      handlers,
      device: null,
      openedAt: Date.now(),
      open: true,
    };
    setImmediate(() => {
      if (!connection.open) return;
      if (!this.up) this.end(connection, 1006);
      else if (this.refused.has(token))
        this.end(connection, DEVICE_RELAY_CLOSE_CODES.unauthorized);
      else handlers.onOpen();
    });
    const getBufferedAmount = (): number => this.bufferedAmount;
    return {
      get bufferedAmount(): number {
        return getBufferedAmount();
      },
      transmit: (data): void => this.receive(connection, data),
      close: (): void => {
        this.closedAges.push(Date.now() - connection.openedAt);
        this.end(connection, 1000);
      },
    };
  };

  stop(): void {
    this.up = false;
    for (const connection of Array.from(this.registered.values()))
      this.end(connection, DEVICE_RELAY_CLOSE_CODES.shuttingDown);
  }

  async settle(): Promise<void> {
    for (let round = 0; round < 50; round += 1) await nextTurn();
  }

  private receive(
    connection: SocketConnection,
    data: string | Uint8Array<ArrayBuffer>,
  ): void {
    if (!connection.open) return;
    if (typeof data === 'string') {
      const message = parseDeviceRelayClientMessage(data);
      if (message?.type === 'ping')
        this.text(connection, { type: 'pong', sentAt: message.sentAt });
      if (message?.type !== 'hello') return;
      const { device } = message;
      connection.device = device;
      const others = Array.from(this.registered.values());
      this.registered.set(device.deviceId, connection);
      this.text(connection, {
        type: 'ready',
        deviceId: device.deviceId,
        peers: others.flatMap((other) => (other.device ? [other.device] : [])),
        maxConnectionAgeMs: this.maxConnectionAgeMs,
      });
      for (const other of others)
        this.text(other, { type: 'peer.online', peer: device });
      if (this.closeAfterReadyMs !== null)
        setTimeout(() => this.end(connection, 1006), this.closeAfterReadyMs);
      return;
    }
    const frame = decodeDeviceRelayDataFrame(data);
    const from = connection.device;
    const target = frame && this.registered.get(frame.deviceId);
    if (!target || !from) return;
    const forwarded = encodeDeviceRelayDataFrame(from.deviceId, frame.payload);
    setImmediate(() => {
      if (target.open) target.handlers.onBinary(forwarded);
    });
  }

  private end(connection: SocketConnection, code: number): void {
    if (!connection.open) return;
    connection.open = false;
    const deviceId = connection.device?.deviceId ?? '';
    if (this.registered.get(deviceId) === connection) {
      this.registered.delete(deviceId);
      for (const other of this.registered.values())
        this.text(other, { type: 'peer.offline', deviceId });
    }
    setImmediate(() => connection.handlers.onClose(code, '', code !== 1006));
  }

  private text(
    connection: SocketConnection,
    message: DeviceRelayServerMessage,
  ): void {
    setImmediate(() => {
      if (connection.open) connection.handlers.onText(JSON.stringify(message));
    });
  }
}

const relayToken = (
  token = 'token',
  lifetimeMs = 600_000,
): Promise<DeviceRelayTokenResponse> =>
  Promise.resolve({
    token,
    relayUrl: 'wss://relay.test',
    expiresAt: new Date(Date.now() + lifetimeMs).toISOString(),
  });

describe('a computer’s connection to the relay', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
  });

  function startClient(
    relay: SocketRelay,
    more?: Partial<RelayClientOptions>,
  ): {
    manager: RemoteSessionManager;
    incoming: SecureSession[];
    identity: DeviceKeyPair;
    client: RelayClient;
    diagnostics: RelayClientDiagnostic[];
  } {
    const identity = generateDeviceKeyPair();
    const diagnostics: RelayClientDiagnostic[] = [];
    const client = new RelayClient({
      fetchToken: (): Promise<DeviceRelayTokenResponse> => relayToken(),
      deviceInfo: (): {
        deviceId: string;
        name: string;
        platform: 'darwin';
        appVersion: string;
        publicKey: string;
        acceptsRemoteControl: true;
      } => ({
        deviceId: identity.deviceId,
        name: 'Computer',
        platform: 'darwin',
        appVersion: '1.0.0',
        publicKey: identity.publicKey,
        acceptsRemoteControl: true,
      }),
      createSocket: relay.createSocket,
      onDiagnostic: (diagnostic): void => {
        diagnostics.push(diagnostic);
      },
      minConnectionAgeMs: 0,
      minReconnectDelayMs: 100,
      maxReconnectDelayMs: 400,
      ...more,
    });
    clients.push(client);
    client.start();
    return {
      identity,
      client,
      diagnostics,
      ...openManager(client, identity),
    };
  }

  async function advance(relay: SocketRelay, ms: number): Promise<void> {
    for (let elapsed = 0; elapsed < ms; elapsed += 10) {
      await jest.advanceTimersByTimeAsync(10);
      await nextTurn();
    }
    await relay.settle();
  }

  async function advanceUntil(
    relay: SocketRelay,
    check: () => boolean,
    what: string,
  ): Promise<void> {
    const deadline = Date.now() + 60_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`);
      await advance(relay, 10);
    }
  }

  const ready = (relay: SocketRelay, client: RelayClient): Promise<void> =>
    advanceUntil(relay, () => client.connectionStatus === 'connected', 'ready');

  async function restart(
    relay: SocketRelay,
    client: RelayClient,
  ): Promise<void> {
    const before = relay.offered.length;
    relay.stop();
    await advanceUntil(
      relay,
      () => relay.offered.length >= before + 4,
      'four connects while the relay is down',
    );
    relay.up = true;
    await ready(relay, client);
  }

  it.each([
    { failure: 'disconnected', code: 'external.offline' },
    { failure: 'queue-full', code: 'app.unexpected' },
  ])(
    'reports a call it cannot send because it is $failure as $code',
    async ({ failure, code }) => {
      const relay = new SocketRelay();
      const { client, manager } = startClient(relay, { maxQueuedBytes: 1 });
      const peer = generateDeviceKeyPair();
      await ready(relay, client);
      if (failure === 'disconnected') client.stop();
      else relay.bufferedAmount = 16 * MIB;
      await expect(
        manager
          .connect({
            peerDeviceId: peer.deviceId,
            purpose: 'control',
            pinnedPeerPublicKey: peer.publicKey,
          })
          .catch((error: unknown) => toAppError(error)),
      ).resolves.toMatchObject({ code });
      const frame = Buffer.from('test');
      expect(client.sendFrame(peer.deviceId, frame)).toBe(false);
      expect(
        client.sendFrame(peer.deviceId, frame, { includeFailureReason: true }),
      ).toBe(failure);
    },
  );

  it('reconnects before the relay’s maximum connection age, losing no messages, and shows no computer online without a connection', async () => {
    const relay = new SocketRelay(2_000);
    const controller = startClient(relay);
    const host = startClient(relay);
    await ready(relay, controller.client);
    await ready(relay, host.client);
    const link = await connect({ relay, controller, host });
    let sent = 0;
    while (relay.closedAges.length < 2 || sent < 100) {
      send(link.controllerRpc, [sent]);
      send(link.hostRpc, [sent]);
      sent += 1;
      await advance(relay, 10);
      if (sent > 1_000) throw new Error('The computers never reconnected.');
    }
    await advanceUntil(
      relay,
      () => link.atHost.length >= sent && link.atController.length >= sent,
      'every message',
    );
    expect(link.atHost).toEqual(range(0, sent));
    expect(link.atController).toEqual(range(0, sent));
    expect(link.closes).toEqual(OPEN);
    expect(host.incoming).toEqual([link.hostSession]);
    for (const age of relay.closedAges) {
      expect(age).toBeGreaterThanOrEqual(1_900);
      expect(age).toBeLessThan(2_000);
    }
    expect(controller.client.peers).toHaveLength(1);
    relay.stop();
    await relay.settle();
    expect(controller.client.peers).toEqual([]);
    expect(link.controllerSession.state).toBe('suspended');
  });

  it('reconnects after every relay restart, with a new token after repeated failures', async () => {
    const relay = new SocketRelay();
    let fetches = 0;
    const { client } = startClient(relay, {
      fetchToken: () => relayToken(`token-${String((fetches += 1))}`),
    });
    await ready(relay, client);
    for (const token of ['token-2', 'token-3', 'token-4']) {
      await restart(relay, client);
      expect(relay.offered.at(-1)).toBe(token);
    }
  });

  it('backs off when connections keep closing early, and starts over after one lasts', async () => {
    const relay = new SocketRelay();
    relay.closeAfterReadyMs = 1_000;
    const { diagnostics } = startClient(relay);
    const attempts = (): number[] =>
      diagnostics.flatMap((diagnostic) =>
        diagnostic.type === 'connected' ? [diagnostic.attempt] : [],
      );
    await advanceUntil(relay, () => attempts().length >= 5, 'five connections');
    expect(attempts()).toEqual([0, 1, 2, 3, 4]);
    relay.closeAfterReadyMs = 31_000;
    await advanceUntil(relay, () => attempts().length >= 6, 'a lasting one');
    await advance(relay, 31_000);
    await advanceUntil(relay, () => attempts().length >= 7, 'the one after');
    expect(attempts().at(-1)).toBe(1);
  });

  it('keeps using an unexpired token while the token service is down, and reports why without its address', async () => {
    const relay = new SocketRelay();
    const error = {
      code: 'http-error',
      status: 503,
      serverCode: 'device_relay_not_configured',
    };
    let serviceUp = true;
    const { client, diagnostics } = startClient(relay, {
      fetchToken: () =>
        serviceUp
          ? relayToken('cached')
          : Promise.reject(
              Object.assign(new Error('https://cloud.test/api refused'), error),
            ),
    });
    await ready(relay, client);
    serviceUp = false;
    await restart(relay, client);
    await restart(relay, client);
    expect(new Set(relay.offered)).toEqual(new Set(['cached']));
    expect(
      diagnostics.find((diagnostic) => diagnostic.type === 'token_failed'),
    ).toMatchObject({ usedCachedToken: true, error });
    expect(JSON.stringify(diagnostics)).not.toContain('cloud.test');
  });

  it.each([
    { why: 'the relay refused', status: null, refusedByRelay: true },
    { why: 'expired', status: null, lifetimeMs: 5_000 },
    { why: 'the token service answers 401 for', status: 401 },
    { why: 'the token service answers 403 for', status: 403 },
  ])(
    'never offers a token again that $why, and connects once it gets a new one',
    async ({ status, refusedByRelay, lifetimeMs }) => {
      const relay = new SocketRelay();
      let issued: string | null = 'old';
      const { client, diagnostics } = startClient(relay, {
        fetchToken: () =>
          issued
            ? relayToken(issued, lifetimeMs)
            : Promise.reject(
                Object.assign(new Error('Refused.'), {
                  code: 'http-error',
                  status,
                }),
              ),
      });
      await ready(relay, client);
      issued = null;
      if (refusedByRelay) relay.refused.add('old');
      relay.stop();
      if (refusedByRelay) relay.up = true;
      await advance(relay, 6_000);
      relay.up = true;
      const offered = relay.offered.length;
      await advance(relay, 10_000);
      expect(relay.offered).toHaveLength(offered);
      expect(client.connectionStatus).not.toBe('connected');
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          type: 'token_failed',
          usedCachedToken: false,
        }),
      );
      issued = 'new';
      await ready(relay, client);
      expect(relay.offered.slice(offered)).toEqual(['new']);
    },
  );
});

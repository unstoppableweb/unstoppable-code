import { toAppError } from '@canopy/protocol/app-errors';
import { randomBytes } from 'node:crypto';
import * as zlib from 'node:zlib';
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
import { serialize } from 'node:v8';
import {
  SYNC_CODEC_BYTES,
  zlibMessageCompressor,
  type MessageCompressor,
} from '../message-codec';
import {
  RelayClient,
  type RelayClientDiagnostic,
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
  type SessionState,
} from '../session-manager';

jest.mock('node:zlib', () => {
  const actual = jest.requireActual<typeof zlib>('node:zlib');
  return { ...actual, inflateRawSync: jest.fn(actual.inflateRawSync) };
});

type Listener = (peer: string) => void;

class TestRelay {
  readonly endpoints = new Map<string, TestEndpoint>();
  private readonly links = new Map<string, number>();
  private queue: Promise<void> = Promise.resolve();
  largestPayload = 0;

  endpoint(deviceId: string): TestEndpoint {
    const endpoint = new TestEndpoint(deviceId, this);
    this.endpoints.set(deviceId, endpoint);
    return endpoint;
  }

  isConnected(deviceId: string): boolean {
    return (this.links.get(deviceId) ?? 0) > 0;
  }

  connect(deviceId: string): void {
    const link = Math.abs(this.links.get(deviceId) ?? 0) + 1;
    this.links.set(deviceId, link);
    const self = this.endpoints.get(deviceId);
    for (const [peer, endpoint] of this.endpoints) {
      if (peer === deviceId || !this.isConnected(peer)) continue;
      this.later(() => self?.emitOnline(peer));
      this.later(() => endpoint.emitOnline(deviceId));
    }
  }

  announce(deviceId: string): void {
    for (const [peer, endpoint] of this.endpoints) {
      if (peer !== deviceId && this.isConnected(peer)) {
        this.later(() => endpoint.emitOnline(deviceId));
      }
    }
  }

  drop(deviceId: string): void {
    this.links.set(deviceId, -Math.abs(this.links.get(deviceId) ?? 0));
    const self = this.endpoints.get(deviceId);
    for (const [peer, endpoint] of this.endpoints) {
      if (peer === deviceId) continue;
      self?.emitOffline(peer);
      if (this.isConnected(peer))
        this.later(() => endpoint.emitOffline(deviceId));
    }
  }

  send(from: string, to: string, payload: Buffer): boolean {
    if (!this.isConnected(from)) return false;
    this.largestPayload = Math.max(this.largestPayload, payload.byteLength);
    if (!this.isConnected(to)) {
      this.later(() => this.endpoints.get(from)?.emitUndeliverable(to));
      return true;
    }
    const source = this.links.get(from),
      target = this.links.get(to);
    this.later(() => {
      if (source === this.links.get(from) && target === this.links.get(to))
        this.endpoints.get(to)?.deliver(from, payload);
    });
    return true;
  }

  private later(run: () => void): void {
    this.queue = this.queue.then(
      () =>
        new Promise<void>((resolve) => {
          setImmediate(() => {
            run();
            resolve();
          });
        }),
    );
  }

  async settle(): Promise<void> {
    for (let round = 0; round < 50; round += 1) {
      await this.queue;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

class TestEndpoint implements RelayTransport {
  private readonly frames = new Set<(peer: string, payload: Buffer) => void>();
  private readonly offline = new Set<Listener>();
  private readonly online = new Set<Listener>();
  private readonly undeliverable = new Set<Listener>();
  readonly sentTypes: string[] = [];
  refuseData = 0;
  refuseDataAs: RelayFrameSendFailure = 'queue-full';
  afterSend: ((type: string | undefined) => void) | null = null;
  readonly sentResume1: Buffer[] = [];
  holdResume2 = false;
  readonly heldResume2: Buffer[] = [];
  holdData = false;
  readonly heldData: Buffer[] = [];

  constructor(
    readonly deviceId: string,
    private readonly relay: TestRelay,
  ) {}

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
    if (type === 'data' && this.refuseData > 0) {
      this.refuseData -= 1;
      return options?.includeFailureReason ? this.refuseDataAs : false;
    }
    if (type === 'data' && this.holdData) {
      this.heldData.push(bytes);
      return true;
    }
    if (type) this.sentTypes.push(type);
    if (type === 'resume1') this.sentResume1.push(bytes);
    if (type === 'resume2' && this.holdResume2) {
      this.heldResume2.push(bytes);
      return true;
    }
    const sent = this.relay.send(this.deviceId, peer, bytes);
    this.afterSend?.(type);
    return sent;
  }

  onFrame(listener: (peer: string, payload: Buffer) => void): () => void {
    this.frames.add(listener);
    return () => this.frames.delete(listener);
  }

  onPeerOffline(listener: Listener): () => void {
    this.offline.add(listener);
    return () => this.offline.delete(listener);
  }

  onPeerOnline(listener: Listener): () => void {
    this.online.add(listener);
    return () => this.online.delete(listener);
  }

  onUndeliverable(listener: Listener): () => void {
    this.undeliverable.add(listener);
    return () => this.undeliverable.delete(listener);
  }

  deliver(from: string, payload: Buffer): void {
    for (const listener of Array.from(this.frames)) listener(from, payload);
  }

  emitOffline(peer: string): void {
    for (const listener of Array.from(this.offline)) listener(peer);
  }

  emitOnline(peer: string): void {
    for (const listener of Array.from(this.online)) listener(peer);
  }

  emitUndeliverable(peer: string): void {
    for (const listener of Array.from(this.undeliverable)) listener(peer);
  }

  count(type: string): number {
    return this.sentTypes.filter((sent) => sent === type).length;
  }
}

const GRANT: SessionGrant = {
  kind: 'desktop',
  kindAuthenticated: true,
  rootDeviceId: null,
  expiresAt: null,
};

interface Side {
  identity: DeviceKeyPair;
  endpoint: TestEndpoint;
  manager: RemoteSessionManager;
  incoming: SecureSession[];
  allowed: boolean;
}

interface Pair {
  relay: TestRelay;
  controller: Side;
  host: Side;
}

const managers: RemoteSessionManager[] = [];
const peers: RpcPeer[] = [];

afterEach(() => {
  jest.useRealTimers();
  for (const peer of peers.splice(0)) peer.close();
  for (const manager of managers.splice(0)) manager.dispose();
});

interface Limits {
  sendChainBytes?: number;
  receiveChainBytes?: number;
  resumeRetryMs?: number;
}
function side(
  relay: TestRelay,
  identity: DeviceKeyPair,
  compressor?: MessageCompressor,
  chains: Limits = {},
): Side {
  const endpoint = relay.endpoint(identity.deviceId);
  const created: Side = {
    identity,
    endpoint,
    incoming: [],
    allowed: true,
    manager: new RemoteSessionManager({
      transport: endpoint,
      identity: () => identity,
      authorize: () => (created.allowed ? GRANT : null),
      onIncomingSession: (session) => created.incoming.push(session),
      resumeDeadlineMs: { initiator: 1_500, responder: 2_000 },
      resumeRetryMs: 50,
      ...(compressor ? { compressor } : {}),
      ...chains,
    }),
  };
  managers.push(created.manager);
  return created;
}

function pair({
  controller: local,
  host: remote,
  ...limits
}: Limits & {
  controller?: MessageCompressor;
  host?: MessageCompressor;
} = {}): Pair {
  const relay = new TestRelay();
  const controller = side(relay, generateDeviceKeyPair(), local, limits);
  const host = side(relay, generateDeviceKeyPair(), remote);
  relay.connect(controller.identity.deviceId);
  relay.connect(host.identity.deviceId);
  return { relay, controller, host };
}

interface Connected {
  controllerSession: SecureSession;
  hostSession: SecureSession;
  controllerRpc: RpcPeer;
  hostRpc: RpcPeer;
  atController: unknown[];
  atHost: unknown[];
  servedAtHost: string[];
  controllerStates: SessionState[];
  closes: { controller: SessionCloseReason[]; host: SessionCloseReason[] };
}

interface Ends {
  relay: { settle(): Promise<void> };
  controller: { manager: RemoteSessionManager };
  host: { identity: DeviceKeyPair; incoming: SecureSession[] };
}

async function connect(
  env: Ends,
  { resume = true }: { resume?: boolean } = {},
): Promise<Connected> {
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
    onRequest: (): Promise<unknown> => Promise.resolve(null),
    onEvent: (name, payload): void => {
      if (name === 'seq') atController.push(payload);
    },
  });
  const hostRpc = new RpcPeer(hostSession, {
    onRequest: (method, params): Promise<unknown> => {
      servedAtHost.push(method);
      if (method === 'upload' && params instanceof Uint8Array) {
        return Promise.resolve(params.byteLength);
      }
      if (method === 'picture')
        return Promise.resolve(new RpcDiscardableReply(params));
      return Promise.resolve(params);
    },
    onEvent: (name, payload): void => {
      if (name === 'seq') atHost.push(payload);
    },
  });
  peers.push(controllerRpc, hostRpc);
  const controllerStates: SessionState[] = [];
  controllerSession.onStateChange((state) => controllerStates.push(state));
  const closes: Connected['closes'] = { controller: [], host: [] };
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
    controllerStates,
    closes,
  };
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from }, (_, index) => from + index);
}

async function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

async function openGatesUntil(
  gates: Array<() => void>,
  check: () => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${label}`);
    for (const open of gates.splice(0)) open();
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function send(rpc: RpcPeer, numbers: number[]): void {
  for (const number of numbers) rpc.notify('seq', number);
}

describe('session resume negotiation', () => {
  it('is an optional hello field that older peers strip and the version ignores', () => {
    const version = {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      appVersion: '1.0.0',
    };
    const offer = {
      version,
      transport: { resume: REMOTE_TRANSPORT_RESUME_VERSION },
    };
    expect(HelloParamsSchema.parse(offer)).toEqual(offer);
    expect(HelloParamsSchema.parse({ version })).toEqual({ version });
    const answer = HelloResultSchema.parse({
      name: 'Host',
      platform: 'darwin',
      appVersion: '1.0.0',
      version,
      transport: { resume: REMOTE_TRANSPORT_RESUME_VERSION },
    });
    expect(answer.transport).toEqual({ resume: 1 });
    expect(REMOTE_TRANSPORT_RESUME_VERSION).toBe(1);
  });
});

describe('session resume across relay drops', () => {
  it.each(['both peers', 'each side in turn'])(
    'resumes without loss, duplication or a second handshake after dropping %s',
    async (mode) => {
      const env = pair();
      const link = await connect(env);
      const both = mode === 'both peers';
      const ids = [
        env.controller.identity.deviceId,
        env.host.identity.deviceId,
      ];
      const groups = both ? [ids] : ids.reverse().map((id) => [id]);
      const batch = both ? 50 : 30;
      for (const group of groups) {
        const controller = group.includes(env.controller.identity.deviceId);
        const host = group.includes(env.host.identity.deviceId);
        const fill = (start: number): void => {
          const messages = range(start, start + batch);
          if (controller) send(link.controllerRpc, messages);
          if (host) send(link.hostRpc, messages);
        };
        fill(0);
        for (const id of group) env.relay.drop(id);
        fill(batch);
        await env.relay.settle();
        if (controller) expect(link.atHost.length).toBeLessThan(batch * 2);
        if (host) expect(link.atController.length).toBeLessThan(batch * 2);
        for (const id of group.reverse()) env.relay.connect(id);
        await waitFor(
          () =>
            (!controller || link.atHost.length >= batch * 2) &&
            (!host || link.atController.length >= batch * 2),
          'resumed delivery',
        );
        await env.relay.settle();
      }
      expect(link.controllerStates).toContain('resuming');
      expect(link.controllerStates.at(-1)).toBe('active');
      expect(link.atHost).toEqual(range(0, batch * 2));
      expect(link.atController).toEqual(range(0, batch * 2));
      expect(link.closes).toEqual({ controller: [], host: [] });
      expect(env.controller.endpoint.count('hello1')).toBe(1);
      expect(env.controller.endpoint.count('resume1')).toBeGreaterThan(0);
      expect(env.host.endpoint.count('resume2')).toBeGreaterThan(0);
      await expect(link.controllerRpc.request('echo', 'after')).resolves.toBe(
        'after',
      );
    },
  );
  it.each(['unacknowledged', 'already acknowledged'])(
    'drops duplicates when resuming live data that is %s',
    async (phase) => {
      const env = pair();
      const link = await connect(env);
      env.relay.announce(env.host.identity.deviceId);
      const stale = phase === 'already acknowledged';
      if (stale) await env.relay.settle();
      send(link.hostRpc, range(0, 40));
      await waitFor(() => link.atController.length >= 40, 'stream');
      await env.relay.settle();
      const retry = env.controller.endpoint.sentResume1.at(-1);
      if (!retry) throw new Error('No resume request');
      if (stale) {
        await new Promise<void>((resolve) => setTimeout(resolve, 400));
        await env.relay.settle();
        env.host.endpoint.deliver(env.controller.identity.deviceId, retry);
        await env.relay.settle();
      }
      send(link.hostRpc, range(40, 50));
      await waitFor(() => link.atController.length === 50, 'later messages');
      await env.relay.settle();
      expect(link.controllerStates.at(-1)).toBe('active');
      expect(link.atController).toEqual(range(0, 50));
      expect(link.closes).toEqual({ controller: [], host: [] });
    },
  );
  it('keeps an overflowed host session open when the relay re-announces the host', async () => {
    const env = pair();
    const link = await connect(env);
    link.hostRpc.notify('big', randomBytes(20 * 1024 * 1024));
    await waitFor(() => !link.hostSession.resumable, 'the buffer to overflow');
    env.relay.announce(env.host.identity.deviceId);
    send(link.hostRpc, range(0, 5));
    await waitFor(() => link.atController.length === 5, 'the stream');
    await env.relay.settle();
    expect(env.controller.endpoint.count('resume1')).toBeGreaterThan(0);
    expect(link.atController).toEqual(range(0, 5));
    expect(link.closes).toEqual({ controller: [], host: [] });
  });

  it('keeps a held ending until it arrives, when the link drops again mid-delivery', async () => {
    const env = pair();
    const link = await connect(env);
    const controllerId = env.controller.identity.deviceId;
    env.relay.drop(controllerId);
    await env.relay.settle();
    link.hostRpc.notify('seq', 'ended');
    link.hostRpc.close('revoked');
    expect(link.closes.host).toEqual(['revoked']);
    env.host.endpoint.afterSend = (type): void => {
      if (type !== 'resume2') return;
      env.host.endpoint.afterSend = null;
      env.relay.drop(controllerId);
    };
    env.relay.connect(controllerId);
    await waitFor(
      () => env.host.endpoint.count('resume2') > 0,
      'the first resume',
    );
    await env.relay.settle();
    expect(link.closes.controller).toEqual([]);
    env.relay.connect(controllerId);
    await waitFor(
      () => link.closes.controller.length > 0,
      'the ending on the second resume',
    );
    expect(link.atController).toEqual(['ended']);
    expect(link.closes.controller).toEqual(['peer_closed']);
  });

  it('holds request deadlines while suspended', async () => {
    const env = pair();
    const link = await connect(env);
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    env.relay.drop(env.host.identity.deviceId);
    await env.relay.settle();
    expect(link.controllerSession.state).toBe('suspended');
    const answer = link.controllerRpc.request('echo', 'held', {
      timeoutMs: 40,
    });
    const settled = jest.fn();
    void answer.then(settled, settled);
    await jest.advanceTimersByTimeAsync(1_000);
    await env.relay.settle();
    expect(env.controller.endpoint.count('resume1')).toBeGreaterThan(1);
    expect(settled).not.toHaveBeenCalled();
    env.relay.connect(env.host.identity.deviceId);
    await env.relay.settle();
    await expect(answer).resolves.toBe('held');
  });

  it('closes a host session whose relay queue refuses a frame, so the controller falls back', async () => {
    const env = pair();
    const link = await connect(env);
    env.host.endpoint.refuseData = 1;
    link.hostRpc.notify('seq', 1);
    expect(link.closes.host).toEqual(['transport_error']);
    await waitFor(
      () => link.closes.controller.length > 0,
      'the controller to learn of it',
    );
    expect(link.closes.controller).toEqual(['peer_closed']);
  });

  it('closes a session whose frame the relay can never take, instead of resuming to send it again', async () => {
    const env = pair();
    const link = await connect(env);
    env.controller.endpoint.refuseData = 1;
    env.controller.endpoint.refuseDataAs = 'too-large';
    link.controllerRpc.notify('seq', 1);
    expect(link.closes.controller).toEqual(['transport_error']);
    await env.relay.settle();
    expect(env.controller.endpoint.count('resume1')).toBe(0);
  });

  it('falls back to a new handshake when the host restarted', async () => {
    const env = pair();
    const link = await connect(env);
    env.host.manager.dispose();
    env.relay.drop(env.host.identity.deviceId);
    env.host = side(env.relay, env.host.identity);
    env.relay.connect(env.host.identity.deviceId);
    await waitFor(
      () => link.closes.controller.length > 0,
      'the controller to learn the session is gone',
    );
    expect(link.closes.controller).toEqual(['peer_closed']);
    const again = await connect(env);
    await expect(again.controllerRpc.request('echo', 'new')).resolves.toBe(
      'new',
    );
    expect(env.controller.endpoint.count('hello1')).toBe(2);
  });

  it('sends a 32 MiB upload over a healthy link, and re-arms resume once acks catch up', async () => {
    const env = pair();
    const link = await connect(env);
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const bytes = randomBytes(32 * 1024 * 1024);
    const upload = link.controllerRpc.request('upload', bytes, {
      timeoutMs: null,
    });
    const overflowBy = Date.now() + 10_000;
    while (link.controllerSession.resumable) {
      if (Date.now() > overflowBy)
        throw new Error('The buffer never overflowed.');
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await expect(upload).resolves.toBe(bytes.byteLength);
    expect(env.relay.largestPayload).toBe(DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES);
    const pending: Array<() => boolean> = [];
    const sendFrame = env.host.endpoint.sendFrame.bind(env.host.endpoint);
    const held = jest
      .spyOn(env.host.endpoint, 'sendFrame')
      .mockImplementation((peer, payload) => {
        pending.push(() => sendFrame(peer, payload));
        return true;
      });
    const lost = jest
      .spyOn(env.controller.endpoint, 'sendFrame')
      .mockReturnValue(true);
    await jest.advanceTimersByTimeAsync(250);
    await env.relay.settle();
    expect(pending.length).toBeGreaterThan(0);
    expect(lost).toHaveBeenCalled();
    held.mockRestore();
    lost.mockRestore();
    for (const send of pending) send();
    await env.relay.settle();
    jest.useRealTimers();
    await waitFor(
      () => link.controllerSession.resumable,
      'acks to cover everything sent',
      15_000,
    );
    send(link.controllerRpc, range(0, 10));
    env.relay.drop(env.host.identity.deviceId);
    env.relay.connect(env.host.identity.deviceId);
    await waitFor(() => link.atHost.length === 10, 'resume after re-arming');
    expect(link.atHost).toEqual(range(0, 10));
    expect(link.closes).toEqual({ controller: [], host: [] });
  }, 20_000);

  it('falls back when the link drops while the resend buffer is overflowed', async () => {
    const env = pair();
    const link = await connect(env);
    link.controllerRpc.notify('big', randomBytes(20 * 1024 * 1024));
    await waitFor(
      () => !link.controllerSession.resumable,
      'the buffer to overflow',
    );
    env.relay.drop(env.controller.identity.deviceId);
    expect(link.closes.controller).toEqual(['peer_offline']);
    await env.relay.settle();
    env.relay.connect(env.controller.identity.deviceId);
    await env.relay.settle();
    expect(link.hostSession.state).toBe('suspended');
    const again = await connect(env);
    expect(link.closes.host).toEqual(['peer_offline']);
    await expect(again.controllerRpc.request('echo', 'fresh')).resolves.toBe(
      'fresh',
    );
  });

  it('closes and falls back when sends while suspended pass the cap', async () => {
    const env = pair();
    const link = await connect(env);
    env.relay.drop(env.host.identity.deviceId);
    await env.relay.settle();
    expect(link.controllerSession.state).toBe('suspended');
    link.controllerRpc.notify('big', randomBytes(20 * 1024 * 1024));
    await waitFor(() => link.closes.controller.length > 0, 'the close');
    expect(link.closes.controller).toEqual(['transport_error']);
  });

  it('refuses a resume after the controller was revoked while suspended', async () => {
    const env = pair();
    const link = await connect(env);
    env.relay.drop(env.controller.identity.deviceId);
    await env.relay.settle();
    env.host.allowed = false;
    env.relay.connect(env.controller.identity.deviceId);
    await waitFor(
      () => link.closes.controller.length > 0,
      'the controller to be refused',
    );
    expect(link.closes.host).toEqual(['revoked']);
    expect(link.closes.controller).toEqual(['peer_closed']);
  });
});

interface SocketConnection {
  handlers: RelaySocketHandlers;
  device: DeviceRelayDeviceInfo | null;
  openedAt: number;
  open: boolean;
}

class SocketRelay {
  closeAfterReadyMs: number | null = null;
  readonly diagnostics: RelayClientDiagnostic[] = [];
  up = true;
  readonly refused = new Set<string>();
  readonly offered: string[] = [];
  stop(): void {
    this.up = false;
    for (const connection of this.registered.values()) {
      connection.open = false;
      setImmediate(() =>
        connection.handlers.onClose(
          DEVICE_RELAY_CLOSE_CODES.shuttingDown,
          '',
          true,
        ),
      );
    }
    this.registered.clear();
  }
  private readonly registered = new Map<string, SocketConnection>();
  private readonly hellos = new Map<string, number>();
  readonly clientClosedAges: number[] = [];
  bufferedAmount = 0;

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
      if (!this.up) handlers.onClose(1006, '', false);
      else if (this.refused.has(token))
        handlers.onClose(
          DEVICE_RELAY_CLOSE_CODES.unauthorized,
          'unauthorized',
          true,
        );
      else handlers.onOpen();
    });
    const getBufferedAmount = (): number => this.bufferedAmount;
    return {
      get bufferedAmount(): number {
        return getBufferedAmount();
      },
      transmit: (data): void => this.receive(connection, data),
      close: (): void => this.close(connection),
    };
  };

  connections(deviceId: string): number {
    return this.hellos.get(deviceId) ?? 0;
  }

  async settle(): Promise<void> {
    for (let round = 0; round < 50; round += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  private receive(
    connection: SocketConnection,
    data: string | Uint8Array<ArrayBuffer>,
  ): void {
    if (!connection.open) return;
    if (typeof data === 'string') {
      const message = parseDeviceRelayClientMessage(data);
      if (message?.type === 'ping') {
        this.text(connection, { type: 'pong', sentAt: message.sentAt });
      }
      if (message?.type !== 'hello') return;
      const device = message.device;
      connection.device = device;
      const others = Array.from(this.registered.values());
      this.registered.set(device.deviceId, connection);
      this.hellos.set(device.deviceId, this.connections(device.deviceId) + 1);
      this.text(connection, {
        type: 'ready',
        deviceId: device.deviceId,
        peers: others.flatMap((other) => (other.device ? [other.device] : [])),
        ...(this.maxConnectionAgeMs
          ? { maxConnectionAgeMs: this.maxConnectionAgeMs }
          : {}),
      });
      for (const other of others) {
        this.text(other, { type: 'peer.online', peer: device });
      }
      return;
    }
    const frame = decodeDeviceRelayDataFrame(data);
    const from = connection.device;
    if (!frame || !from) return;
    const target = this.registered.get(frame.deviceId);
    if (!target) {
      this.text(connection, {
        type: 'undeliverable',
        deviceId: frame.deviceId,
      });
      return;
    }
    const forwarded = encodeDeviceRelayDataFrame(from.deviceId, frame.payload);
    setImmediate(() => {
      if (target.open) target.handlers.onBinary(forwarded);
    });
  }

  private close(connection: SocketConnection): void {
    if (!connection.open) return;
    connection.open = false;
    this.clientClosedAges.push(Date.now() - connection.openedAt);
    const deviceId = connection.device?.deviceId;
    if (
      deviceId !== undefined &&
      this.registered.get(deviceId) === connection
    ) {
      this.registered.delete(deviceId);
      for (const other of this.registered.values()) {
        this.text(other, { type: 'peer.offline', deviceId });
      }
    }
    setImmediate(() => connection.handlers.onClose(1000, '', true));
  }

  private text(
    connection: SocketConnection,
    message: DeviceRelayServerMessage,
  ): void {
    setImmediate(() => {
      if (!connection.open) return;
      connection.handlers.onText(JSON.stringify(message));
      if (message.type !== 'ready' || this.closeAfterReadyMs === null) return;
      setTimeout(() => {
        if (
          !connection.open ||
          this.registered.get(message.deviceId) !== connection
        )
          return;
        this.registered.delete(message.deviceId);
        connection.open = false;
        connection.handlers.onClose(1006, '', false);
      }, this.closeAfterReadyMs);
    });
  }
}

describe('ordered compression off main', () => {
  const LARGE_TEXT = 'a line of build output for the transcript page\n'.repeat(
    40_000,
  );

  function large(n: number): { n: number; text: string } {
    return { n, text: `${n}:${LARGE_TEXT}` };
  }

  function order(values: unknown[]): number[] {
    return values.map((value) =>
      typeof value === 'number'
        ? value
        : typeof value === 'object' &&
            value !== null &&
            'n' in value &&
            typeof value.n === 'number'
          ? value.n
          : -1,
    );
  }

  function slowZlib(delayMs: number): MessageCompressor {
    const wait = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, delayMs));
    return {
      deflate: async (serialized) => {
        await wait();
        return zlibMessageCompressor.deflate(serialized);
      },
      inflate: async (compressed, maxBytes) => {
        await wait();
        return zlibMessageCompressor.inflate(compressed, maxBytes);
      },
    };
  }

  const allGates: Array<Array<() => void>> = [];
  const allPending: Array<Promise<unknown>> = [];
  afterEach(async () => {
    for (const gates of allGates.splice(0)) {
      for (const open of gates.splice(0)) open();
    }
    if (allPending.length > 0) {
      await Promise.allSettled(allPending.splice(0));
    }
  });

  it('keeps order across a drop and resume while a large message is still deflating', async () => {
    const env = pair({ controller: slowZlib(60), host: slowZlib(60) });
    const link = await connect(env);
    link.controllerRpc.notify('seq', large(0));
    send(link.controllerRpc, range(1, 4));
    link.hostRpc.notify('seq', large(0));
    send(link.hostRpc, range(1, 4));
    env.relay.drop(env.host.identity.deviceId);
    env.relay.drop(env.controller.identity.deviceId);
    await env.relay.settle();
    send(link.controllerRpc, range(4, 6));
    send(link.hostRpc, range(4, 6));
    env.relay.connect(env.controller.identity.deviceId);
    env.relay.connect(env.host.identity.deviceId);
    await waitFor(
      () => link.atHost.length >= 6 && link.atController.length >= 6,
      'the resumed sessions',
    );
    await env.relay.settle();
    expect(order(link.atHost)).toEqual(range(0, 6));
    expect(order(link.atController)).toEqual(range(0, 6));
    expect(link.closes).toEqual({ controller: [], host: [] });
  });

  it('still sends what it accepted before an RPC close, in order and ahead of the close', async () => {
    const env = pair({ controller: slowZlib(200) });
    const link = await connect(env);
    link.controllerRpc.notify('seq', large(0));
    link.controllerRpc.notify('seq', 1);
    link.controllerRpc.close();
    expect(link.controllerRpc.notify('seq', 2)).toBe(false);
    await waitFor(() => link.closes.host.length > 0, 'the host to close');
    expect(link.closes.controller).toEqual(['closed']);
    expect(order(link.atHost)).toEqual([0, 1]);
    expect(link.closes.host).toEqual(['peer_closed']);
  });

  async function queuedReplies(): Promise<Connected> {
    const env = pair({
      host: {
        deflate: slowZlib(300).deflate,
        inflate: zlibMessageCompressor.inflate,
      },
    });
    const link = await connect(env);
    link.hostRpc.notify('seq', large(0));
    return link;
  }

  it.each(['picture', 'large echo'])(
    'discards the unsealed %s at revocation but delivers ordinary replies and the ending',
    async (kind) => {
      const link = await queuedReplies();
      link.hostRpc.notify('seq', 99);
      const queued = link.hostSession.heldBytes;
      const picture = kind === 'picture';
      const size = picture ? 200 : 40000;
      const before = link.controllerRpc.request('echo', 'revoked: true');
      const dropped = link.controllerRpc.request(
        picture ? 'picture' : 'echo',
        'p'.repeat(size),
      );
      const rejected = expect(dropped).rejects.toThrow();
      const after = link.controllerRpc.request('echo', 'after');
      await waitFor(
        () =>
          link.servedAtHost.length === 3 &&
          link.hostSession.heldBytes > queued + size,
        'queued replies',
      );
      link.hostSession.discardUnsent();
      link.hostRpc.notify('seq', 1);
      link.hostRpc.close('revoked');
      await expect(before).resolves.toBe('revoked: true');
      await expect(after).resolves.toBe('after');
      await rejected;
      await waitFor(() => link.closes.controller.length > 0, 'close');
      expect(order(link.atController)).toEqual([1]);
      expect(link.closes.controller).toEqual(['peer_closed']);
    },
  );
  it('stops picture replies at a revocation that defers its ending, while other replies and messages still go (PM 262, CAN-8364)', async () => {
    const link = await queuedReplies();
    const queued = link.hostSession.heldBytes;
    const before = link.controllerRpc.request('echo', 'kept: before');
    const picture = link.controllerRpc.request('picture', 'p'.repeat(200));
    const revoke = link.controllerRpc.request('echo', 'revoked: true');
    await waitFor(
      () =>
        link.servedAtHost.join() === 'echo,picture,echo' &&
        link.hostSession.heldBytes > queued + 200,
      'the replies to queue',
    );
    link.hostSession.revokeRevocable();
    await expect(before).resolves.toBe('kept: before');
    await expect(revoke).resolves.toBe('revoked: true');
    const later = link.controllerRpc.request('picture', 'q'.repeat(200));
    link.hostRpc.notify('seq', 1);
    await expect(
      link.controllerRpc.request('echo', 'still served'),
    ).resolves.toBe('still served');
    const unanswered = Symbol('unanswered');
    const settle = (request: Promise<unknown>): Promise<unknown> =>
      Promise.race([
        request.catch(() => 'rejected'),
        new Promise((resolve) => setTimeout(() => resolve(unanswered), 300)),
      ]);
    expect(await settle(picture)).toBe(unanswered);
    expect(await settle(later)).toBe(unanswered);
    expect(order(link.atController)).toEqual([0, 1]);
    expect(link.closes.host).toEqual([]);
    link.hostSession.discardUnsent();
    link.hostRpc.notify('seq', 2);
    link.hostRpc.close('revoked');
    await waitFor(() => link.closes.controller.length > 0, 'the close');
    await expect(picture).rejects.toThrow();
    await expect(later).rejects.toThrow();
    expect(order(link.atController)).toEqual([0, 1, 2]);
  });

  it('sends a picture reply like any other when nothing is revoked (PM 262, CAN-8364)', async () => {
    const env = pair();
    const link = await connect(env);
    await expect(
      link.controllerRpc.request('picture', 'p'.repeat(200)),
    ).resolves.toBe('p'.repeat(200));
  });

  it('lets an explicit end replace a close still waiting for a deflate', async () => {
    const link = await queuedReplies();
    link.hostRpc.close();
    link.hostSession.discardUnsent();
    expect(link.hostRpc.notify('seq', 1)).toBe(true);
    link.hostRpc.close('revoked');
    await waitFor(() => link.closes.controller.length > 0, 'the close');
    expect(order(link.atController)).toEqual([1]);
    expect(link.closes.host).toEqual(['revoked']);
  });

  it('hands over what is still queued when the session manager shuts down, deflated', async () => {
    const env = pair({ host: slowZlib(200) });
    const link = await connect(env);
    link.hostRpc.notify('seq', large(0));
    link.hostRpc.notify('seq', { n: 1, text: 'm'.repeat(20_000) });
    link.hostRpc.notify('seq', 2);
    const sent: number[] = [];
    const sendFrame = env.host.endpoint.sendFrame.bind(env.host.endpoint);
    jest
      .spyOn(env.host.endpoint, 'sendFrame')
      .mockImplementation((peer, payload) => {
        sent.push(payload.byteLength);
        return sendFrame(peer, payload);
      });
    env.host.manager.dispose();
    expect(link.closes.host).toEqual(['shutdown']);
    expect(sent.reduce((total, bytes) => total + bytes, 0)).toBeLessThan(
      64 * 1024,
    );
    await waitFor(() => link.closes.controller.length > 0, 'the close');
    expect(order(link.atController)).toEqual([1, 2]);
    expect(link.closes.controller).toEqual(['peer_closed']);
  });

  function gatedZlib(): {
    compressor: MessageCompressor;
    gates: Array<() => void>;
    stats: { running: number; most: number };
  } {
    const gates: Array<() => void> = [];
    allGates.push(gates);
    const stats = { running: 0, most: 0 };
    const gated = <T>(work: () => Promise<T>): Promise<T> => {
      stats.running += 1;
      stats.most = Math.max(stats.most, stats.running);
      const pending = new Promise<T>((resolve, reject) => {
        gates.push(() => {
          work().then(resolve, reject);
        });
      }).finally(() => {
        stats.running -= 1;
      });
      allPending.push(pending);
      return pending;
    };
    return {
      gates,
      stats,
      compressor: {
        deflate: (serialized) =>
          gated(() => zlibMessageCompressor.deflate(serialized)),
        inflate: (compressed, maxBytes) =>
          gated(() => zlibMessageCompressor.inflate(compressed, maxBytes)),
      },
    };
  }

  async function gatedSession(
    side: 'host' | 'controller',
    limits: Limits = {},
    resume = true,
  ): Promise<{
    env: Pair;
    link: Connected;
    gate: ReturnType<typeof gatedZlib>;
  }> {
    const gate = gatedZlib();
    const env = pair({ [side]: gate.compressor, ...limits });
    return { env, link: await connect(env, { resume }), gate };
  }

  async function inflating(
    side: 'host' | 'controller',
    limits: Limits = {},
    resume = true,
    tail = [1],
  ): ReturnType<typeof gatedSession> {
    const state = await gatedSession(side, limits, resume);
    const { env, gate, link } = state;
    const rpc = side === 'controller' ? link.hostRpc : link.controllerRpc;
    rpc.notify('seq', large(0));
    send(rpc, tail);
    await waitFor(() => gate.gates.length > 0, 'inflate');
    await env.relay.settle();
    return state;
  }
  async function finishInflate(
    env: Pair,
    gate: ReturnType<typeof gatedZlib>,
  ): Promise<void> {
    for (const release of gate.gates.splice(0)) release();
    await Promise.allSettled(allPending);
    await env.relay.settle();
  }
  const MIB = 1024 * 1024;
  const SEVEN_MIB = 'b'.repeat(7 * MIB);

  it('counts messages still deflating as held, and runs one deflate per session at a time', async () => {
    const {
      link,
      gate: { gates, stats },
    } = await gatedSession('controller');
    link.controllerRpc.notify('seq', { n: 0, text: SEVEN_MIB });
    link.controllerRpc.notify('seq', 1);
    link.controllerRpc.notify('seq', { n: 2, text: SEVEN_MIB });
    send(link.controllerRpc, [3]);
    expect(link.controllerSession.heldBytes).toBeGreaterThan(14 * MIB);
    expect(gates).toHaveLength(1);
    await openGatesUntil(gates, () => link.atHost.length >= 4, 'every message');
    expect(order(link.atHost)).toEqual(range(0, 4));
    expect(stats.most).toBe(1);
    expect(link.closes).toEqual({ controller: [], host: [] });
  });

  it.each(['same session', 'other session', 'closed session'])(
    'charges a running deflate to the send cap in the %s',
    async (scenario) => {
      const {
        env,
        link: first,
        gate: { gates, stats },
      } = await gatedSession('controller', { sendChainBytes: 20 * MIB });
      const same = scenario === 'same session',
        closed = scenario === 'closed session';
      const second = same ? first : await connect(env);
      const queue = (link: Connected, n: number): boolean =>
        link.controllerRpc.notify('seq', { n, text: SEVEN_MIB });
      expect(queue(first, 0)).toBe(true);
      if (closed) {
        expect(gates).toHaveLength(1);
        first.controllerSession.close('closed');
      }
      expect(closed ? queue(second, 0) : queue(first, 1)).toBe(true);
      expect(queue(second, closed ? 1 : same ? 2 : 0)).toBe(false);
      expect(second.closes.controller).toEqual(['transport_error']);
      if (closed) expect(gates).toHaveLength(2);
      if (!same && !closed) {
        await openGatesUntil(
          gates,
          () => first.atHost.length >= 2,
          'first session',
        );
        expect(queue(first, 2)).toBe(true);
        await openGatesUntil(
          gates,
          () => first.atHost.length >= 3,
          'after release',
        );
        expect(order(first.atHost)).toEqual([0, 1, 2]);
        expect(first.closes.controller).toEqual([]);
        return;
      }
      for (const open of gates.splice(0)) open();
      await waitFor(
        () => stats.running === 0 && (closed || second.closes.host.length > 0),
        'deflates and close',
      );
      await env.relay.settle();
      expect(second.atHost).toEqual([]);
      if (closed) {
        const third = await connect(env);
        expect(queue(third, 0) && queue(third, 1)).toBe(true);
        await openGatesUntil(
          gates,
          () => third.atHost.length >= 2,
          'third session',
        );
        expect(order(third.atHost)).toEqual([0, 1]);
      }
    },
  );
  it('still sends a small message at once when other sessions fill the send limit', async () => {
    const { compressor, gates } = gatedZlib();
    const env = pair({
      controller: compressor,
      sendChainBytes: 7 * MIB + 10 * 1024,
    });
    const first = await connect(env);
    const second = await connect(env);
    first.controllerRpc.notify('seq', sized(7 * MIB, 0));
    expect(gates).toHaveLength(1);
    expect(second.controllerRpc.notify('seq', sized(20_000, 0))).toBe(true);
    await waitFor(() => second.atHost.length === 1, 'the small message');
    expect(second.closes.controller).toEqual([]);
    await openGatesUntil(gates, () => first.atHost.length === 1, 'the large');
    expect(first.closes.controller).toEqual([]);
  });

  it('seals an ending at once after a revocation empties a batched send chain', async () => {
    const { env, link, gate: host } = await gatedSession('host');
    link.hostRpc.notify('seq', large(0));
    send(link.hostRpc, range(1, 1_000));
    await waitFor(() => host.gates.length > 0, 'the host deflate');
    let frames = 0;
    let endingSealedAtOnce: boolean | null = null;
    env.host.endpoint.afterSend = (type): void => {
      if (type !== 'data') return;
      frames += 1;
      if (frames !== 1) return;
      queueMicrotask(() => {
        link.hostSession.discardUnsent();
        const before = frames;
        link.hostRpc.notify('seq', 5_000);
        endingSealedAtOnce = frames > before;
      });
    };
    for (const open of host.gates.splice(0)) open();
    await waitFor(() => endingSealedAtOnce !== null, 'the ending');
    env.host.endpoint.afterSend = null;
    expect(endingSealedAtOnce).toBe(true);
    await waitFor(
      () => order(link.atController).includes(5_000),
      'the ending to arrive',
    );
    const received = order(link.atController);
    expect(received.at(-1)).toBe(5_000);
    expect(received.length).toBeLessThan(1_001);
  });

  function sized(bytes: number, n: number): { n: number; text: string } {
    let length = bytes;
    for (;;) {
      const payload = { n, text: 'y'.repeat(length) };
      const actual = serialize({
        kind: 'event',
        name: 'seq',
        payload,
      }).byteLength;
      if (actual === bytes) return payload;
      length += bytes - actual;
    }
  }

  it('deflates and inflates messages up to 32 KiB on main, so a stalled thread pool delays none of them', async () => {
    const stalled: MessageCompressor = {
      deflate: () => new Promise<Buffer | null>(() => undefined),
      inflate: () => new Promise<Buffer>(() => undefined),
    };
    const env = pair({ controller: stalled, host: stalled });
    const link = await connect(env);
    for (let n = 0; n < 5; n += 1) {
      link.controllerRpc.notify('seq', { n, text: `${n}`.repeat(20_000) });
      link.hostRpc.notify('seq', { n, text: `${n}`.repeat(20_000) });
    }
    await waitFor(
      () => link.atHost.length === 5 && link.atController.length === 5,
      'every message',
    );
    expect(order(link.atHost)).toEqual(range(0, 5));
    expect(order(link.atController)).toEqual(range(0, 5));
  });

  it('keeps messages up to 32 KiB on main and gives larger ones to the thread pool, both ways', async () => {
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
    const env = pair({ controller: counting, host: counting });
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
    expect(order(link.atHost)).toEqual([0, 1]);
    expect(order(link.atController)).toEqual([0, 1]);
  });

  it('still reads acks while an RPC close waits for a deflate', async () => {
    const {
      link,
      gate: { gates },
    } = await gatedSession('host');
    send(link.hostRpc, range(0, 20));
    link.hostRpc.notify('seq', large(20));
    link.hostRpc.close();
    const held = link.hostSession.heldBytes;
    await waitFor(
      () => link.hostSession.heldBytes < held,
      'the ack to free held frames',
    );
    for (const open of gates.splice(0)) open();
    await waitFor(() => link.closes.controller.length > 0, 'the close');
    expect(order(link.atController)).toEqual(range(0, 21));
    expect(link.closes.host).toEqual(['closed']);
  });

  describe('compression backlogs', () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    beforeEach(() => {
      rejections.length = 0;
      process.on('unhandledRejection', onRejection);
    });
    afterEach(() => {
      process.off('unhandledRejection', onRejection);
    });

    it.each(['deflate', 'inflate'])(
      'delivers the full backlog in order after one %s',
      async (direction) => {
        const { env, link, gate } = await gatedSession('host');
        const sending = direction === 'deflate';
        const rpc = sending ? link.hostRpc : link.controllerRpc;
        const received = sending ? link.atController : link.atHost;
        let stop: (() => void) | undefined;
        try {
          rpc.notify('seq', large(0));
          send(rpc, range(1, 2_001));
          await waitFor(() => gate.gates.length > 0, 'compression');
          if (!sending) await env.relay.settle();
          let firstTurn = -1;
          if (sending) {
            let frames = 0;
            env.host.endpoint.afterSend = (type): void => {
              if (type !== 'data') return;
              frames += 1;
              if (frames === 1)
                setImmediate(() => {
                  firstTurn = frames;
                });
            };
          } else {
            stop = link.hostSession.onMessage(() => {
              if (firstTurn !== -1) return;
              firstTurn = 0;
              setImmediate(() => {
                firstTurn = received.length;
              });
            });
          }
          await openGatesUntil(
            gate.gates,
            () => received.length >= 2_001,
            'backlog',
          );
          expect(order(received)).toEqual(range(0, 2_001));
          expect(firstTurn).toBeGreaterThan(0);
          expect(firstTurn).toBeLessThan(2_001);
          expect(link.closes).toEqual({ controller: [], host: [] });
          expect(rejections).toEqual([]);
        } finally {
          env.host.endpoint.afterSend = null;
          stop?.();
        }
      },
    );

    it('delivers at most one batch per turn while frames keep arriving', async () => {
      const { env, link, gate: host } = await gatedSession('host');
      link.controllerRpc.notify('seq', large(0));
      send(link.controllerRpc, range(1, 1_001));
      await waitFor(() => host.gates.length > 0, 'the host inflate');
      await env.relay.settle();
      env.controller.endpoint.holdData = true;
      send(link.controllerRpc, range(1_001, 1_011));
      env.controller.endpoint.holdData = false;
      const burst = env.controller.endpoint.heldData.splice(0);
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
              env.host.endpoint.deliver(
                env.controller.identity.deviceId,
                frame,
              );
            }
          });
        }
      });
      await openGatesUntil(
        host.gates,
        () => link.atHost.length >= 1_011,
        'every message',
      );
      stop();
      expect(order(link.atHost)).toEqual(range(0, 1_011));
      expect(firstTurn).toBe(256);
      expect(link.closes).toEqual({ controller: [], host: [] });
      expect(rejections).toEqual([]);
    });

    it('tries a message that is small on the wire once on main, then inflates it on the thread pool', async () => {
      const {
        env,
        link,
        gate: { gates },
      } = await gatedSession('controller');
      const probes = jest.mocked(zlib.inflateRawSync);
      probes.mockClear();
      link.hostRpc.notify('seq', { n: 0, text: 'z'.repeat(4 * MIB) });
      send(link.hostRpc, range(1, 40));
      await waitFor(() => gates.length > 0, 'the inflate');
      await env.relay.settle();
      expect(probes).toHaveBeenCalledTimes(1);
      expect(gates).toHaveLength(1);
      await openGatesUntil(
        gates,
        () => link.atController.length >= 40,
        'every message',
      );
      expect(order(link.atController)).toEqual(range(0, 40));
      expect(probes).toHaveBeenCalledTimes(1);
      expect(rejections).toEqual([]);
    });
  });

  it('accepts a message exactly at the receive limit, and ends the session one byte past it', async () => {
    const payload = { n: 0, bytes: new Uint8Array(randomBytes(100_000)) };
    const size = serialize({ kind: 'event', name: 'seq', payload }).byteLength;
    const at = pair({ receiveChainBytes: size });
    const atLink = await connect(at);
    atLink.hostRpc.notify('seq', payload);
    await waitFor(() => atLink.atController.length === 1, 'the message');
    expect(atLink.closes.controller).toEqual([]);
    const past = pair({ receiveChainBytes: size - 1 });
    const pastLink = await connect(past);
    pastLink.hostRpc.notify('seq', payload);
    await waitFor(() => pastLink.closes.controller.length > 0, 'the close');
    expect(pastLink.closes.controller).toEqual(['protocol_error']);
    expect(pastLink.atController).toEqual([]);
  });

  it.each(['fragments', 'tiny messages'])(
    'charges %s behind an inflate to the receive cap',
    async (mode) => {
      const fragmented = mode === 'fragments';
      const { env, link, gate } = await inflating(
        'controller',
        { receiveChainBytes: fragmented ? 100000 : 16 * 1024 },
        true,
        [],
      );
      if (fragmented) {
        env.host.endpoint.holdData = true;
        link.hostRpc.notify(
          'seq',
          { n: 1, bytes: new Uint8Array(randomBytes(140_000)) },
          { compress: false },
        );
        env.host.endpoint.holdData = false;
        const fragments = env.host.endpoint.heldData.splice(0);
        expect(fragments.length).toBeGreaterThanOrEqual(3);
        for (const fragment of fragments.slice(0, -1)) {
          env.controller.endpoint.deliver(env.host.identity.deviceId, fragment);
        }
      } else {
        send(link.hostRpc, range(1, 40));
        await waitFor(
          () => link.closes.controller.length > 0,
          'the immediate budget close',
        );
      }
      expect(link.closes.controller).toEqual(['protocol_error']);
      await finishInflate(env, gate);
      expect(link.atController).toEqual([]);
    },
  );
  it('ends the session on a failed inflate and delivers nothing queued behind it', async () => {
    const failInflates: Array<(error: Error) => void> = [];
    const failing: MessageCompressor = {
      deflate: (serialized) => zlibMessageCompressor.deflate(serialized),
      inflate: () =>
        new Promise<Buffer>((_resolve, reject) => {
          failInflates.push(reject);
        }),
    };
    const env = pair({ controller: failing });
    const link = await connect(env);
    link.hostRpc.notify('seq', large(0));
    send(link.hostRpc, range(1, 5));
    await waitFor(() => failInflates.length > 0, 'the inflate to start');
    await env.relay.settle();
    expect(link.closes.controller).toEqual([]);
    for (const reject of failInflates.splice(0)) {
      reject(new Error('corrupt deflate'));
    }
    await waitFor(() => link.closes.controller.length > 0, 'the close');
    await env.relay.settle();
    expect(link.closes.controller).toEqual(['protocol_error']);
    expect(link.atController).toEqual([]);
  });

  it('ends a pairing session at once when its peer goes offline, leaving no approvable prompt', async () => {
    const { compressor, gates } = gatedZlib();
    const env = pair({ controller: compressor });
    const controllerSession = await env.controller.manager.connect({
      peerDeviceId: env.host.identity.deviceId,
      purpose: 'pair',
      pinnedPeerPublicKey: null,
    });
    await env.relay.settle();
    const hostSession = env.host.incoming.at(-1);
    if (!hostSession) throw new Error('The host did not accept the session.');
    const delivered: unknown[] = [];
    const closes: SessionCloseReason[] = [];
    controllerSession.onMessage((value) => delivered.push(value));
    controllerSession.onClose((reason) => closes.push(reason));
    hostSession.sendMessage({ text: 'z'.repeat(4 * MIB) });
    await waitFor(() => gates.length > 0, 'the inflate');
    env.relay.drop(env.controller.identity.deviceId);
    expect(closes).toEqual(['peer_offline']);
    for (const open of gates.splice(0)) open();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(delivered).toEqual([]);
  });

  it('ends immediately on peer abort, drops inflating messages unacknowledged, and refuses later resume', async () => {
    const { env, link, gate: host } = await gatedSession('host');
    env.relay.announce(env.host.identity.deviceId);
    await env.relay.settle();
    const resume1 = env.controller.endpoint.sentResume1.at(-1);
    if (!resume1) throw new Error('The controller did not ask to resume.');
    link.controllerRpc.notify('seq', large(0));
    send(link.controllerRpc, [1]);
    await waitFor(() => host.gates.length > 0, 'the host inflate');
    await env.relay.settle();
    await new Promise((resolve) => setTimeout(resolve, 350));
    await env.relay.settle();
    expect(link.controllerSession.heldBytes).toBeGreaterThan(0);
    link.controllerSession.close('closed');
    await waitFor(() => link.closes.host.length > 0, 'the host close');
    expect(link.closes.host).toEqual(['peer_closed']);
    const resume2Before = env.host.endpoint.count('resume2');
    env.host.endpoint.deliver(env.controller.identity.deviceId, resume1);
    await env.relay.settle();
    expect(env.host.endpoint.count('resume2')).toBe(resume2Before);
    await finishInflate(env, host);
    expect(link.atHost).toEqual([]);
  });

  it.each(['before resume2', 'after resume2', 'abort'])(
    'handles a queued inflate across reconnect with %s',
    async (phase) => {
      const early = phase === 'before resume2';
      const { env, link, gate } = await inflating(
        'controller',
        { resumeRetryMs: 2000 },
        true,
        early ? [] : [1],
      );
      const held = link.hostSession.heldBytes;
      expect(held).toBeGreaterThan(0);
      const { host, controller, relay } = env;
      relay.drop(controller.identity.deviceId);
      await relay.settle();
      host.endpoint.holdResume2 = true;
      relay.connect(controller.identity.deviceId);
      await waitFor(() => host.endpoint.heldResume2.length > 0, 'resume2');
      const reply = host.endpoint.heldResume2.shift();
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
        await finishInflate(env, gate);
        expect(link.atController).toEqual([]);
        expect(link.closes.controller).toEqual(['peer_closed']);
        return;
      }
      if (early) {
        await finishInflate(env, gate);
        await waitFor(() => link.atController.length === 1, 'delivery');
        await new Promise((resolve) => setTimeout(resolve, 350));
        await relay.settle();
        expect(link.hostSession.heldBytes).toBeGreaterThan(0);
      }
      host.endpoint.holdResume2 = false;
      controller.endpoint.deliver(host.identity.deviceId, reply);
      await waitFor(() => link.controllerSession.state === 'active', 'resume');
      await relay.settle();
      if (!early) {
        expect(link.hostSession.heldBytes).toBe(held);
        expect(link.atController).toEqual([]);
        send(link.hostRpc, [2]);
        await finishInflate(env, gate);
      }
      await waitFor(
        () => link.hostSession.heldBytes === 0,
        'acks after delivery',
      );
      expect(order(link.atController)).toEqual(early ? [0] : [0, 1, 2]);
      expect(link.closes).toEqual({ controller: [], host: [] });
    },
  );

  it('closes immediately at the resume deadline while a message is inflating, dropping it unacknowledged', async () => {
    const { env, link, gate: controller } = await gatedSession('controller');
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    link.hostRpc.notify('seq', large(0));
    send(link.hostRpc, [1]);
    while (controller.gates.length === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await env.relay.settle();
    env.relay.drop(env.host.identity.deviceId);
    await env.relay.settle();
    await jest.advanceTimersByTimeAsync(1_600);
    expect(link.closes.controller).toEqual(['peer_offline']);
    expect(link.hostSession.heldBytes).toBeGreaterThan(0);
    await finishInflate(env, controller);
    expect(link.atController).toEqual([]);
  });

  it.each(['replacement handshake', 'no resume', 'local close'])(
    'discards an unfinished inflate on %s',
    async (reason) => {
      const offline = reason === 'no resume';
      const { env, link, gate } = await inflating(
        offline ? 'controller' : 'host',
        {},
        !offline,
      );
      if (reason === 'local close') {
        link.hostRpc.close('closed');
        expect(link.closes.host).toEqual(['closed']);
      } else {
        env.relay.drop(env.controller.identity.deviceId);
        if (offline) expect(link.closes.controller).toEqual(['peer_offline']);
        else {
          await env.relay.settle();
          expect(link.hostSession.state).toBe('suspended');
          link.controllerSession.close('closed');
          env.relay.connect(env.controller.identity.deviceId);
          await env.relay.settle();
          expect(link.hostSession.state).toBe('suspended');
          const again = await connect(env);
          expect(link.closes.host).toEqual(['peer_offline']);
          await expect(
            again.controllerRpc.request('echo', 'fresh'),
          ).resolves.toBe('fresh');
        }
      }
      await finishInflate(env, gate);
      expect(offline ? link.atController : link.atHost).toEqual([]);
      if (offline) {
        expect(link.closes.host).toEqual(['peer_offline']);
        expect(env.controller.endpoint.count('resume1')).toBe(0);
      }
    },
  );
  it('delivers nothing after a refused ack closes the session', async () => {
    const env = pair();
    const link = await connect(env);
    env.host.endpoint.refuseData = 1;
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

  it('runs one inflate at a time across sessions and releases the gate when a waiting session closes', async () => {
    const { compressor, gates, stats } = gatedZlib();
    const env = pair({ controller: compressor });
    const first = await connect(env);
    const second = await connect(env);
    const third = await connect(env);
    first.hostRpc.notify('seq', large(0));
    await waitFor(() => gates.length === 1, 'first inflate starts');
    second.hostRpc.notify('seq', large(0));
    third.hostRpc.notify('seq', large(0));
    first.hostRpc.notify('seq', 1);
    third.hostRpc.notify('seq', 1);
    await env.relay.settle();
    second.controllerSession.close('closed');
    await openGatesUntil(
      gates,
      () => first.atController.length >= 2 && third.atController.length >= 2,
      'first and third sessions',
    );
    expect(order(first.atController)).toEqual([0, 1]);
    expect(second.atController).toEqual([]);
    expect(order(third.atController)).toEqual([0, 1]);
    expect(stats.most).toBe(1);
  });

  it('keeps a lingering host holding frames when the controller reconnects while inflating', async () => {
    const { env, link, gate: controller } = await gatedSession('controller');
    env.relay.drop(env.controller.identity.deviceId);
    await env.relay.settle();
    link.hostRpc.notify('seq', large(0));
    link.hostRpc.notify('seq', 1);
    link.hostRpc.close();
    await waitFor(() => link.closes.host.length > 0, 'the host to linger');
    expect(link.hostSession.isLingering).toBe(true);
    expect(link.closes.host).toEqual(['closed']);
    env.relay.connect(env.controller.identity.deviceId);
    await waitFor(() => controller.gates.length > 0, 'the controller inflate');
    await env.relay.settle();
    env.relay.drop(env.controller.identity.deviceId);
    await env.relay.settle();
    env.relay.connect(env.controller.identity.deviceId);
    await env.relay.settle();
    expect(link.hostSession.isLingering).toBe(true);
    expect(link.hostSession.heldBytes).toBeGreaterThan(0);
    await openGatesUntil(
      controller.gates,
      () => link.closes.controller.length > 0,
      'the controller to deliver and close',
    );
    expect(order(link.atController)).toEqual([0, 1]);
    expect(link.closes.controller).toEqual(['peer_closed']);
  });

  it.each(['data', 'resume1', 'preview revocation'])(
    'delivers only the queued ending across %s during inflate',
    async (frame) => {
      const preview = frame === 'preview revocation';
      const { env, link, gate } = await inflating(
        'controller',
        {},
        true,
        preview ? [] : [1],
      );
      const abortsBefore = env.host.endpoint.count('abort');
      if (preview) {
        link.hostSession.setResumeNegotiated(false);
        link.hostSession.discardUnsent();
        link.hostRpc.notify('seq', 1);
      }
      link.hostRpc.close('revoked');
      expect(link.closes.host).toEqual(['revoked']);
      if (preview) expect(link.hostSession.isLingering).toBe(false);
      if (frame === 'data') link.controllerRpc.notify('seq', 99);
      if (frame === 'resume1') env.relay.announce(env.host.identity.deviceId);
      await env.relay.settle();
      expect(env.host.endpoint.count('abort')).toBe(abortsBefore);
      expect(link.closes.controller).toEqual([]);
      await openGatesUntil(
        gate.gates,
        () => link.closes.controller.length > 0,
        'ending',
      );
      expect(order(link.atController)).toEqual([0, 1]);
      expect(link.closes.controller).toEqual(['peer_closed']);
    },
  );
  it('never advances or sends an ack for frames received after closeAfterDelivery ends delivery', async () => {
    const { env, link, gate: host } = await gatedSession('host');
    link.hostRpc.notify('seq', large(0));
    await waitFor(() => host.gates.length > 0, 'the host deflate');
    const beforeCounter = link.hostSession.nextReceiveCounter;
    expect(link.hostSession.isEnding).toBe(false);
    link.hostRpc.close('closed');
    expect(link.hostSession.isClosed).toBe(false);
    expect(link.hostSession.isEnding).toBe(true);
    send(link.controllerRpc, [1, 2]);
    await env.relay.settle();
    const heldAtController = link.controllerSession.heldBytes;
    expect(heldAtController).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 350));
    await env.relay.settle();
    expect(link.hostSession.nextReceiveCounter).toBe(beforeCounter);
    expect(link.controllerSession.heldBytes).toBe(heldAtController);
    expect(link.atHost).toEqual([]);
    for (const open of host.gates.splice(0)) open();
    await waitFor(
      () => link.closes.controller.length > 0,
      'both sides to close',
    );
    expect(link.hostSession.isEnding).toBe(true);
  });
});

function tokenResponse(
  token: string,
  lifetimeMs = 600_000,
): DeviceRelayTokenResponse {
  return {
    token,
    relayUrl: 'wss://relay.test',
    expiresAt: new Date(Date.now() + lifetimeMs).toISOString(),
  };
}

const clients: RelayClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.stop();
});
function deviceInfo(
  identity: DeviceKeyPair,
  name = 'Controller',
): DeviceRelayDeviceInfo {
  return {
    deviceId: identity.deviceId,
    name,
    platform: 'darwin',
    appVersion: '1.0.0',
    publicKey: identity.publicKey,
    acceptsRemoteControl: true,
  };
}
async function advanceUntil(
  check: () => boolean,
  label: string,
  relay?: SocketRelay,
): Promise<void> {
  const deadline = Date.now() + (relay ? 4000 : 30000);
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error('Timed out waiting for ' + label);
    await jest.advanceTimersByTimeAsync(relay ? 5 : 10);
    if (relay) await relay.settle();
  }
}

describe('socket-backed relay sessions', () => {
  function rotatingSide(
    relay: SocketRelay,
    identity: DeviceKeyPair,
    name: string,
    maxQueuedBytes?: number,
  ): Ends['host'] & { manager: RemoteSessionManager; client: RelayClient } {
    const client = new RelayClient({
      fetchToken: (): Promise<DeviceRelayTokenResponse> =>
        Promise.resolve(tokenResponse('token')),
      deviceInfo: (): DeviceRelayDeviceInfo => deviceInfo(identity, name),
      createSocket: relay.createSocket,
      onDiagnostic: (diagnostic): void => {
        relay.diagnostics.push(diagnostic);
      },
      minConnectionAgeMs: 0,
      maxQueuedBytes,
    });
    clients.push(client);
    const incoming: SecureSession[] = [];
    const manager = new RemoteSessionManager({
      transport: client,
      identity: (): DeviceKeyPair => identity,
      authorize: (): SessionGrant => GRANT,
      onIncomingSession: (session): void => {
        incoming.push(session);
      },
      resumeDeadlineMs: { initiator: 1_500, responder: 2_000 },
      resumeRetryMs: 50,
    });
    managers.push(manager);
    client.start();
    return { identity, manager, incoming, client };
  }

  it.each([
    { reason: 'disconnected', code: 'external.offline' },
    { reason: 'queue-full', code: 'app.unexpected' },
  ])(
    'classifies a $reason relay send during remote-control:invoke',
    async ({ reason, code }) => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      const relay = new SocketRelay(600_000);
      const controller = rotatingSide(
        relay,
        generateDeviceKeyPair(),
        'Controller',
        1,
      );
      const peer = generateDeviceKeyPair();
      await advanceUntil(
        () => controller.client.connectionStatus === 'connected',
        'controller ready',
        relay,
      );

      if (reason === 'disconnected') {
        controller.client.stop();
      } else {
        relay.bufferedAmount = 16 * 1024 * 1024;
      }

      await expect(
        controller.manager
          .connect({
            peerDeviceId: peer.deviceId,
            purpose: 'control',
            pinnedPeerPublicKey: peer.publicKey,
          })
          .catch((error: unknown) => toAppError(error)),
      ).resolves.toMatchObject({ code });
      expect(
        controller.client.sendFrame(peer.deviceId, Buffer.from('test')),
      ).toBe(false);
      expect(
        controller.client.sendFrame(peer.deviceId, Buffer.from('test'), {
          includeFailureReason: true,
        }),
      ).toBe(reason);
    },
  );

  it('reconnects before the advertised maximum age, and sessions resume with no loss', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const maxConnectionAgeMs = 2_000;
    const relay = new SocketRelay(maxConnectionAgeMs);
    const controller = rotatingSide(
      relay,
      generateDeviceKeyPair(),
      'Controller',
    );
    const host = rotatingSide(relay, generateDeviceKeyPair(), 'Host');
    await advanceUntil(
      () =>
        relay.connections(controller.identity.deviceId) === 1 &&
        relay.connections(host.identity.deviceId) === 1,
      'both devices on the relay',
      relay,
    );
    await relay.settle();
    const link = await connect({ relay, controller, host });
    let sent = 0;
    const pump = setInterval(() => {
      send(link.controllerRpc, [sent]);
      send(link.hostRpc, [sent]);
      sent += 1;
    }, 10);
    try {
      await advanceUntil(
        () =>
          relay.connections(controller.identity.deviceId) === 2 &&
          relay.connections(host.identity.deviceId) === 2,
        'both devices to rotate',
        relay,
      );
      await advanceUntil(
        () =>
          link.controllerSession.state === 'active' &&
          link.hostSession.state === 'active',
        'both sessions to resume',
        relay,
      );
    } finally {
      clearInterval(pump);
    }
    await advanceUntil(
      () => link.atHost.length === sent && link.atController.length === sent,
      'every message after the rotation',
      relay,
    );
    await relay.settle();
    expect(link.atHost).toEqual(range(0, sent));
    expect(link.atController).toEqual(range(0, sent));
    expect(link.closes).toEqual({ controller: [], host: [] });
    expect(controller.incoming).toEqual([]);
    expect(host.incoming).toEqual([link.hostSession]);
    expect(link.controllerStates).toContain('suspended');
    expect(link.controllerStates.at(-1)).toBe('active');
    expect(
      relay.diagnostics.flatMap((event) =>
        event.type === 'closed' ? [[event.cause, event.phase]] : [],
      ),
    ).toEqual([
      ['rotation', 'ready'],
      ['rotation', 'ready'],
    ]);
    expect(relay.clientClosedAges).toHaveLength(2);
    for (const age of relay.clientClosedAges) {
      expect(age).toBeGreaterThanOrEqual(maxConnectionAgeMs * 0.95);
      expect(age).toBeLessThan(maxConnectionAgeMs);
    }
    await expect(link.controllerRpc.request('echo', 'after')).resolves.toBe(
      'after',
    );
  });
});

describe('relay client reconnects across relay restarts (CAN-8048)', () => {
  function startClient(
    relay: SocketRelay,
    fetchToken: () => Promise<DeviceRelayTokenResponse>,
  ): { client: RelayClient; diagnostics: RelayClientDiagnostic[] } {
    const diagnostics: RelayClientDiagnostic[] = [];
    const identity = generateDeviceKeyPair();
    const client = new RelayClient({
      fetchToken,
      deviceInfo: (): DeviceRelayDeviceInfo => deviceInfo(identity),
      createSocket: relay.createSocket,
      onDiagnostic: (diagnostic): void => {
        diagnostics.push(diagnostic);
      },
      minReconnectDelayMs: 100,
      maxReconnectDelayMs: 400,
    });
    clients.push(client);
    client.start();
    return { client, diagnostics };
  }

  async function advanceBy(ms: number): Promise<void> {
    for (let elapsed = 0; elapsed < ms; elapsed += 10) {
      await jest.advanceTimersByTimeAsync(10);
    }
  }

  async function restart(
    relay: SocketRelay,
    client: RelayClient,
  ): Promise<void> {
    const offeredBefore = relay.offered.length;
    relay.stop();
    await advanceUntil(
      () => relay.offered.length >= offeredBefore + 4,
      'four connects while the relay is down',
    );
    relay.up = true;
    await advanceUntil(
      () => client.connectionStatus === 'connected',
      'reconnected after the restart',
    );
  }

  it('reconnects after each of three restarts, refreshing its token after three failed connects', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const relay = new SocketRelay();
    let fetches = 0;
    const { client } = startClient(relay, () => {
      fetches += 1;
      return Promise.resolve(tokenResponse(`token-${String(fetches)}`));
    });
    await advanceUntil(() => client.connectionStatus === 'connected', 'ready');
    for (let round = 1; round <= 3; round += 1) {
      await restart(relay, client);
      expect(fetches).toBe(round + 1);
    }
    expect(relay.offered.at(-1)).toBe('token-4');
  });

  it('backs off a connection the relay keeps closing soon after ready, and starts over once one stays up (CAN-10429)', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const relay = new SocketRelay();
    relay.closeAfterReadyMs = 1_000;
    const { diagnostics } = startClient(relay, () =>
      Promise.resolve(tokenResponse('token')),
    );
    const connected = (): number[] =>
      diagnostics.flatMap((diagnostic) =>
        diagnostic.type === 'connected' ? [diagnostic.attempt] : [],
      );
    await advanceUntil(() => connected().length >= 5, 'five connections');
    expect(connected().slice(0, 5)).toEqual([0, 1, 2, 3, 4]);
    relay.closeAfterReadyMs = 31_000;
    const before = connected().length;
    await advanceUntil(
      () => connected().length > before,
      'the connection that stays up',
    );
    await advanceBy(31_000);
    await advanceUntil(
      () => connected().length > before + 1,
      'the connection after it',
    );
    expect(connected().at(-1)).toBe(1);
  });

  it.each(['503', 'relay refusal', '401', '403', 'expired'])(
    'limits cached token reuse after %s',
    async (failure) => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      const relay = new SocketRelay();
      const refused = failure === 'relay refusal';
      const expired = failure === 'expired';
      let issued = 'cached';
      const error = new Error('https://cloud.test/api refused');
      if (!refused && !expired)
        Object.assign(error, {
          code: 'http-error',
          status: Number(failure),
          ...(failure === '503'
            ? { serverCode: 'device_relay_not_configured' }
            : {}),
        });
      const { client, diagnostics } = startClient(relay, () =>
        issued
          ? Promise.resolve(tokenResponse(issued, expired ? 5000 : 600000))
          : Promise.reject(error),
      );
      const ready = (): Promise<void> =>
        advanceUntil(() => client.connectionStatus === 'connected', 'ready');
      await ready();
      issued = '';
      if (failure === '503') {
        for (let round = 0; round < 2; round += 1) {
          await restart(relay, client);
          expect(relay.offered.at(-1)).toBe('cached');
        }
        const failed = diagnostics.filter(
          (diagnostic) => diagnostic.type === 'token_failed',
        );
        expect(failed.length).toBeGreaterThan(0);
        for (const diagnostic of failed) {
          expect(diagnostic).toMatchObject({
            usedCachedToken: true,
            error: {
              status: 503,
              code: 'http-error',
              serverCode: 'device_relay_not_configured',
            },
          });
          expect(JSON.stringify(diagnostic)).not.toContain('cloud.test');
        }
        return;
      }
      if (refused) relay.refused.add('cached');
      relay.stop();
      if (refused) {
        relay.up = true;
        await advanceUntil(
          () => relay.offered.filter((t) => t === 'cached').length >= 2,
          'relay refusal',
        );
      } else if (expired) await advanceBy(6000);
      else
        await advanceUntil(
          () => diagnostics.some((d) => d.type === 'token_failed'),
          'refused refresh',
        );
      relay.up = true;
      const offers = relay.offered.length;
      await advanceBy(10000);
      expect(relay.offered).toHaveLength(offers);
      expect(client.connectionStatus).not.toBe('connected');
      if (refused) {
        issued = 'fresh';
        await ready();
        expect(relay.offered.slice(offers)).toEqual(['fresh']);
      } else {
        const failures = diagnostics.filter((d) => d.type === 'token_failed');
        expect(failures.some((d) => !d.usedCachedToken)).toBe(true);
        if (!expired)
          expect(failures.every((d) => !d.usedCachedToken)).toBe(true);
      }
    },
  );
});

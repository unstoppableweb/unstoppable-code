import {
  DeviceRelayLiveShareTokenClaimsSchema,
  type DeviceRelayDeviceInfo,
  type DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import type { LiveShareViewerStatus } from '@canopy/protocol/live-share';
import {
  LIVE_SHARE_HELLO_FEATURES,
  LIVE_SHARE_SESSION_ERROR_CODES,
  LIVE_SHARE_SESSION_EVENTS,
  LIVE_SHARE_SESSION_METHODS,
  LiveShareEndedEventSchema,
  LiveShareFrameEventSchema,
  LiveShareHelloResultSchema,
  type LiveShareHelloResult,
} from '@canopy/protocol/remote-control';
import { TUNNEL_INITIAL_WINDOW_BYTES } from '@canopy/protocol/remote-control';
import type { DeviceKeyPair } from '../crypto/device-key';
import { HandshakeError } from '../crypto/handshake';
import type {
  RelayClientOptions,
  RemoteRelay,
} from '../transport/relay-client';
import { RpcPeer, RpcRemoteError } from '../transport/rpc-peer';
import {
  RemoteSessionManager,
  type SecureSession,
} from '../transport/session-manager';
import { TunnelStreamMux } from '@canopy/core-runtime/node/loopback-tunnel';
import { LIVE_SHARE_TUNNEL_MAX_STREAMS } from './host-transport';

const RETRY_FIRST_MS = 2_000;
const RETRY_MAX_MS = 60_000;
const STABLE_SESSION_MS = 30_000;
export const LIVE_SHARE_HELLO_REFRESH_MS = 30_000;

export class LiveShareTokenMismatchError extends Error {
  constructor() {
    super('The live share connection could not be verified.');
    this.name = 'LiveShareTokenMismatchError';
  }
}

export function verifyLiveShareToken(
  response: DeviceRelayTokenResponse,
  expected: { grantId: string; hostDeviceId: string; deviceId: string },
): void {
  const [encoded] = response.token.split('.');
  let claims: unknown;
  try {
    claims = JSON.parse(
      Buffer.from(encoded ?? '', 'base64url').toString('utf8'),
    );
  } catch {
    throw new LiveShareTokenMismatchError();
  }
  const parsed = DeviceRelayLiveShareTokenClaimsSchema.safeParse(claims);
  if (
    !parsed.success ||
    parsed.data.liveShare.grantId !== expected.grantId ||
    parsed.data.liveShare.hostDeviceId !== expected.hostDeviceId ||
    parsed.data.deviceId !== expected.deviceId
  )
    throw new LiveShareTokenMismatchError();
}

export interface LiveShareViewerConnectionOptions {
  readonly grantId: string;
  readonly hostDeviceId: string;
  readonly identity: DeviceKeyPair;
  readonly deviceInfo: () => DeviceRelayDeviceInfo;
  readonly fetchToken: () => Promise<DeviceRelayTokenResponse>;
  readonly isRemoval: (error: unknown) => boolean;
  readonly createRelay: (options: RelayClientOptions) => RemoteRelay;
  readonly onStatus: (
    status: LiveShareViewerStatus,
    hello?: LiveShareHelloResult,
  ) => void;
  readonly onOwnerOnline: (online: boolean) => void;
  readonly onTokenRefused?: () => void;
  readonly onFrame: (subscriptionId: string, frame: unknown) => void;
  readonly helloFeatures?: readonly string[];
  readonly onTunnelsChange?: () => void;
}

export const LIVE_SHARE_VIEWER_HELLO_FEATURES: readonly string[] = [
  LIVE_SHARE_HELLO_FEATURES.entryName,
  LIVE_SHARE_HELLO_FEATURES.identity,
  LIVE_SHARE_HELLO_FEATURES.serves,
  LIVE_SHARE_HELLO_FEATURES.layout,
  LIVE_SHARE_HELLO_FEATURES.tunnel,
  LIVE_SHARE_HELLO_FEATURES.byteRange,
  LIVE_SHARE_HELLO_FEATURES.room,
  LIVE_SHARE_HELLO_FEATURES.context,
];

export class LiveShareViewerConnection {
  private readonly relay: RemoteRelay;
  private readonly sessions: RemoteSessionManager;
  private peer: RpcPeer | null = null;
  private wanted = false;
  private connecting = false;
  private refused = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs = RETRY_FIRST_MS;
  private connectedAt = 0;
  private removed = false;
  private hostListed = false;
  private refusedByHost = false;
  private reportedOnline: boolean | null = null;
  private disposed = false;
  private everConnected = false;
  private helloTimer: ReturnType<typeof setInterval> | null = null;
  private lastHello: string | null = null;
  private readonly subscriptions = new Map<
    string,
    { operation: string; params: Record<string, unknown> }
  >();
  private served: ReadonlySet<string> = new Set();
  private following: boolean | null = null;
  private tunnelMux: TunnelStreamMux | null = null;

  constructor(private readonly options: LiveShareViewerConnectionOptions) {
    const { grantId, hostDeviceId, identity } = options;
    this.relay = options.createRelay({
      fetchToken: async () => {
        let response: DeviceRelayTokenResponse;
        try {
          response = await options.fetchToken();
        } catch (error) {
          if (options.isRemoval(error)) this.markTokenRefused();
          throw error;
        }
        verifyLiveShareToken(response, {
          grantId,
          hostDeviceId,
          deviceId: identity.deviceId,
        });
        return response;
      },
      deviceInfo: options.deviceInfo,
      onPeersChange: (peers) => {
        const online = peers.some((peer) => peer.deviceId === hostDeviceId);
        if (online && !this.hostListed) this.refusedByHost = false;
        this.hostListed = online;
        this.reportOnline();
        if (online) this.maybeConnect();
        else if (this.wanted && !this.removed)
          options.onStatus(this.everConnected ? 'reconnecting' : 'offline');
      },
    });
    this.sessions = new RemoteSessionManager({
      transport: this.relay,
      identity: (): DeviceKeyPair => identity,
      authorize: (): null => null,
      onIncomingSession: (session): void => session.close('revoked'),
    });
  }

  start(): void {
    this.relay.start();
  }

  open(): void {
    this.wanted = true;
    if (this.removed) {
      this.options.onStatus('removed');
      return;
    }
    this.options.onStatus(this.peer ? 'connected' : 'connecting');
    this.maybeConnect();
  }

  close(): void {
    this.wanted = false;
    this.stopHelloRefresh();
    this.subscriptions.clear();
    this.following = null;
    this.dropTunnels();
    this.peer?.close('closed');
    this.peer = null;
  }

  serves(): ReadonlySet<string> {
    return this.peer ? this.served : new Set();
  }

  async follow(following: boolean): Promise<void> {
    this.following = following;
    const peer = this.peer;
    if (peer) await this.sendFollow(peer);
  }

  tunnels(): TunnelStreamMux | null {
    return this.tunnelMux;
  }

  private async sendFollow(peer: RpcPeer): Promise<void> {
    if (
      this.following === null ||
      !this.served.has(LIVE_SHARE_HELLO_FEATURES.layout)
    )
      return;
    await peer.request(LIVE_SHARE_SESSION_METHODS.follow, {
      following: this.following,
    });
  }

  private dropTunnels(): void {
    if (!this.tunnelMux) return;
    this.tunnelMux.close();
    this.tunnelMux = null;
    this.options.onTunnelsChange?.();
  }

  private openTunnels(peer: RpcPeer, session: SecureSession): void {
    this.dropTunnels();
    if (!this.served.has(LIVE_SHARE_HELLO_FEATURES.tunnel)) return;
    this.tunnelMux = new TunnelStreamMux({
      role: 'controller',
      transport: {
        notify: (name, payload, options): boolean =>
          peer.notify(name, payload, options),
        request: (method, params, options): Promise<unknown> =>
          peer.request(method, params, options),
        heldBytes: (): number => session.heldBytes,
        onHeldBytesReleased: (listener): (() => void) =>
          session.onHeldBytesReleased(listener),
      },
      initialWindowBytes: TUNNEL_INITIAL_WINDOW_BYTES,
      maxStreams: LIVE_SHARE_TUNNEL_MAX_STREAMS,
    });
    this.options.onTunnelsChange?.();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearRetry();
    this.close();
    this.sessions.dispose();
    this.relay.stop();
  }

  async call(
    operation: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const peer = this.peer;
    if (!peer) throw new Error('offline');
    return peer.request(LIVE_SHARE_SESSION_METHODS.call, {
      operation,
      version: 1,
      params,
    });
  }

  async subscribe(
    subscriptionId: string,
    operation: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    this.subscriptions.set(subscriptionId, { operation, params });
    if (this.peer) await this.sendSubscribe(this.peer, subscriptionId);
  }

  async unsubscribe(subscriptionId: string): Promise<void> {
    this.subscriptions.delete(subscriptionId);
    await this.peer
      ?.request(LIVE_SHARE_SESSION_METHODS.unsubscribe, { subscriptionId })
      .catch(() => undefined);
  }

  private reportOnline(): void {
    const online =
      this.hostListed && !this.refusedByHost && !this.refused && !this.removed;
    if (this.reportedOnline === online) return;
    this.reportedOnline = online;
    this.options.onOwnerOnline(online);
  }

  tokenRefused(): boolean {
    return this.refused;
  }

  private markTokenRefused(): void {
    if (this.refused) return;
    this.refused = true;
    this.reportOnline();
    this.options.onTokenRefused?.();
    this.clearRetry();
    this.peer?.close('closed');
    this.peer = null;
    setImmediate(() => this.relay.stop());
    if (this.wanted && !this.removed) this.options.onStatus('offline');
  }

  private markRemoved(): void {
    if (this.removed) return;
    this.removed = true;
    this.reportOnline();
    this.peer?.close('revoked');
    this.peer = null;
    this.options.onStatus('removed');
  }

  private async sendSubscribe(
    peer: RpcPeer,
    subscriptionId: string,
  ): Promise<void> {
    const entry = this.subscriptions.get(subscriptionId);
    if (!entry) return;
    await peer.request(LIVE_SHARE_SESSION_METHODS.subscribe, {
      subscriptionId,
      operation: entry.operation,
      version: 1,
      params: entry.params,
    });
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.disposed) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.maybeConnect();
    }, this.retryDelayMs);
    this.retryTimer.unref?.();
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, RETRY_MAX_MS);
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private maybeConnect(): void {
    if (!this.wanted || this.removed || this.peer || this.connecting) return;
    if (
      !this.relay.peers.some(
        (peer) => peer.deviceId === this.options.hostDeviceId,
      )
    )
      return;
    this.connecting = true;
    void this.connect().finally(() => {
      this.connecting = false;
    });
  }

  private async connect(): Promise<void> {
    let session: SecureSession;
    try {
      session = await this.sessions.connect({
        peerDeviceId: this.options.hostDeviceId,
        purpose: 'control',
        pinnedPeerPublicKey: null,
      });
    } catch (error) {
      if (
        error instanceof HandshakeError &&
        error.code === 'unauthorized_peer'
      ) {
        this.refusedByHost = true;
        this.reportOnline();
      }
      if (this.wanted && !this.removed) {
        this.options.onStatus(this.everConnected ? 'reconnecting' : 'offline');
        this.scheduleRetry();
      }
      return;
    }
    const peer = new RpcPeer(session, {
      onRequest: (): Promise<unknown> =>
        Promise.reject(new Error('Viewers serve nothing.')),
      onEvent: (name, payload): void => this.handleEvent(name, payload),
    });
    peer.onClose(() => {
      if (this.peer !== peer) return;
      this.peer = null;
      this.dropTunnels();
      this.stopHelloRefresh();
      if (this.wanted && !this.removed) {
        this.options.onStatus('reconnecting');
        if (Date.now() - this.connectedAt < STABLE_SESSION_MS) {
          this.scheduleRetry();
          return;
        }
        this.retryDelayMs = RETRY_FIRST_MS;
        this.maybeConnect();
      }
    });
    let hello: LiveShareHelloResult;
    try {
      hello = await this.hello(peer);
    } catch (error) {
      peer.close('closed');
      if (
        error instanceof RpcRemoteError &&
        error.code === LIVE_SHARE_SESSION_ERROR_CODES.notAdmitted
      )
        this.markRemoved();
      else if (this.wanted && !this.removed) this.scheduleRetry();
      return;
    }
    if (!this.wanted || this.removed) {
      peer.close('closed');
      return;
    }
    this.peer = peer;
    this.refusedByHost = false;
    this.reportOnline();
    this.served = new Set(hello.serves ?? []);
    this.everConnected = true;
    this.connectedAt = Date.now();
    this.clearRetry();
    this.openTunnels(peer, session);
    this.lastHello = JSON.stringify(hello);
    this.options.onStatus('connected', hello);
    this.startHelloRefresh(peer);
    for (const subscriptionId of Array.from(this.subscriptions.keys()))
      await this.sendSubscribe(peer, subscriptionId).catch(() => undefined);
    await this.sendFollow(peer).catch(() => undefined);
  }

  private async hello(peer: RpcPeer): Promise<LiveShareHelloResult> {
    return LiveShareHelloResultSchema.parse(
      await peer.request(LIVE_SHARE_SESSION_METHODS.hello, {
        features: [
          ...(this.options.helloFeatures ?? LIVE_SHARE_VIEWER_HELLO_FEATURES),
        ],
      }),
    );
  }

  private startHelloRefresh(peer: RpcPeer): void {
    this.stopHelloRefresh();
    this.helloTimer = setInterval(() => {
      if (this.peer !== peer) {
        this.stopHelloRefresh();
        return;
      }
      void this.hello(peer).then(
        (hello) => {
          const seen = JSON.stringify(hello);
          if (this.peer !== peer || seen === this.lastHello) return;
          this.lastHello = seen;
          this.options.onStatus('connected', hello);
        },
        () => undefined,
      );
    }, LIVE_SHARE_HELLO_REFRESH_MS);
    this.helloTimer.unref?.();
  }

  private stopHelloRefresh(): void {
    if (this.helloTimer) clearInterval(this.helloTimer);
    this.helloTimer = null;
  }

  private handleEvent(name: string, payload: unknown): void {
    if (this.tunnelMux?.handleEvent(name, payload)) return;
    if (name === LIVE_SHARE_SESSION_EVENTS.frame) {
      const event = LiveShareFrameEventSchema.safeParse(payload);
      if (event.success)
        this.options.onFrame(event.data.subscriptionId, event.data.frame);
      return;
    }
    if (name === LIVE_SHARE_SESSION_EVENTS.ended) {
      const event = LiveShareEndedEventSchema.safeParse(payload);
      if (event.success && event.data.reason === 'removed') this.markRemoved();
    }
  }
}

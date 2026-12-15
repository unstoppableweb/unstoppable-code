import {
  DeviceRelayLiveShareTokenClaimsSchema,
  type DeviceRelayDeviceInfo,
  type DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import type { LiveShareViewerStatus } from '@canopy/protocol/live-share';
import {
  LIVE_SHARE_SESSION_ERROR_CODES,
  LIVE_SHARE_SESSION_EVENTS,
  LIVE_SHARE_SESSION_METHODS,
  LiveShareEndedEventSchema,
  LiveShareFrameEventSchema,
  LiveShareHelloResultSchema,
  type LiveShareHelloResult,
} from '@canopy/protocol/remote-control';
import type { DeviceKeyPair } from '../crypto/device-key';
import type {
  RelayClientOptions,
  RemoteRelay,
} from '../transport/relay-client';
import { RpcPeer, RpcRemoteError } from '../transport/rpc-peer';
import {
  RemoteSessionManager,
  type SecureSession,
} from '../transport/session-manager';

/*
 * A viewer's connection to one live share (CAN-10120): its own relay socket
 * on a live-share token for one grant, reaching only the host device the
 * grant names, and one secure session to that host. The host is verified by
 * its key: the handshake refuses a responder whose key does not derive the
 * grant's host device ID. Nothing here is a paired computer or a controller.
 */

/** The first retry after a refused handshake, doubling up to a minute. */
const RETRY_FIRST_MS = 2_000;
const RETRY_MAX_MS = 60_000;
/**
 * A session that lasted less than this before closing counts as a failed
 * attempt: the next one waits, so a stream that fails each time it opens
 * can't spin the two computers.
 */
const STABLE_SESSION_MS = 30_000;

export class LiveShareTokenMismatchError extends Error {
  constructor() {
    super('The live share connection could not be verified.');
    this.name = 'LiveShareTokenMismatchError';
  }
}

/**
 * The minted token's claims, checked before connecting: version 2 and this
 * grant, host and device. A web that predates live share mints an ordinary
 * token, which this refuses (docs/live-share.md).
 */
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
  /** Mints a live-share token for this grant; rejects when refused. */
  readonly fetchToken: () => Promise<DeviceRelayTokenResponse>;
  /** Whether a token refusal means the grant is gone. */
  readonly isRemoval: (error: unknown) => boolean;
  readonly createRelay: (options: RelayClientOptions) => RemoteRelay;
  readonly onStatus: (
    status: LiveShareViewerStatus,
    hello?: LiveShareHelloResult,
  ) => void;
  readonly onOwnerOnline: (online: boolean) => void;
  readonly onFrame: (subscriptionId: string, frame: unknown) => void;
}

export class LiveShareViewerConnection {
  private readonly relay: RemoteRelay;
  private readonly sessions: RemoteSessionManager;
  private peer: RpcPeer | null = null;
  private wanted = false;
  private connecting = false;
  private refused = false;
  /** A retry after a refused or failed handshake, while still wanted. */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs = RETRY_FIRST_MS;
  private connectedAt = 0;
  private removed = false;
  private disposed = false;
  private everConnected = false;
  private readonly subscriptions = new Map<
    string,
    { operation: string; params: Record<string, unknown> }
  >();

  constructor(private readonly options: LiveShareViewerConnectionOptions) {
    const { grantId, hostDeviceId, identity } = options;
    this.relay = options.createRelay({
      fetchToken: async () => {
        let response: DeviceRelayTokenResponse;
        try {
          response = await options.fetchToken();
        } catch (error) {
          // The token route refuses both a removed grant and an owner whose
          // live share is off: not proof of removal. Stop asking; the
          // "Shared with you" list decides (a share gone from it is removed).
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
        options.onOwnerOnline(online);
        if (online) this.maybeConnect();
        else if (this.wanted && !this.removed)
          options.onStatus(this.everConnected ? 'reconnecting' : 'offline');
      },
    });
    this.sessions = new RemoteSessionManager({
      transport: this.relay,
      identity: (): DeviceKeyPair => identity,
      // A viewer never serves anything: every incoming handshake is refused.
      authorize: (): null => null,
      onIncomingSession: (session): void => session.close('revoked'),
    });
  }

  start(): void {
    this.relay.start();
  }

  /** Watch the share: connect now, and again after every drop. */
  open(): void {
    this.wanted = true;
    if (this.removed) {
      this.options.onStatus('removed');
      return;
    }
    this.options.onStatus(this.peer ? 'connected' : 'connecting');
    this.maybeConnect();
  }

  /** Stop watching; presence for the sidebar dot stays. */
  close(): void {
    this.wanted = false;
    this.subscriptions.clear();
    this.peer?.close('closed');
    this.peer = null;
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

  /** Whether the relay refused this grant a token; the owner decides next. */
  tokenRefused(): boolean {
    return this.refused;
  }

  private markTokenRefused(): void {
    if (this.refused) return;
    this.refused = true;
    this.clearRetry();
    this.peer?.close('closed');
    this.peer = null;
    // Asynchronously: this runs inside the relay's own token fetch.
    setImmediate(() => this.relay.stop());
    if (this.wanted && !this.removed) this.options.onStatus('offline');
  }

  private markRemoved(): void {
    if (this.removed) return;
    this.removed = true;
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
    } catch {
      // Refused (the host paused, or no longer admits this grant) or
      // unreachable: try again later while the view is open. A removed
      // grant stops at its token: the relay refuses to mint one.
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
      hello = LiveShareHelloResultSchema.parse(
        await peer.request(LIVE_SHARE_SESSION_METHODS.hello, {}),
      );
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
    this.everConnected = true;
    this.connectedAt = Date.now();
    this.clearRetry();
    this.options.onStatus('connected', hello);
    for (const subscriptionId of Array.from(this.subscriptions.keys()))
      await this.sendSubscribe(peer, subscriptionId).catch(() => undefined);
  }

  private handleEvent(name: string, payload: unknown): void {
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

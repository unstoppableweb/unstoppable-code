import {
  DEVICE_RELAY_CLOSE_CODES,
  DEVICE_RELAY_CONNECT_PATH,
  DEVICE_RELAY_ERROR_CODES,
  DEVICE_RELAY_LIVE_SHARE_DATA_FRAME_KIND,
  DEVICE_RELAY_LIVE_SHARE_MAX_PAYLOAD_BYTES,
  DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES,
  DEVICE_RELAY_SHUTDOWN_REASON,
  decodeDeviceRelayDataFrame,
  decodeDeviceRelayLiveShareDataFrame,
  encodeDeviceRelayLiveShareDataFrame,
  deviceRelaySubprotocols,
  encodeDeviceRelayDataFrame,
  parseDeviceRelayServerMessage,
  type DeviceRelayClientMessage,
  type DeviceRelayDeviceInfo,
  type DeviceRelayErrorCode,
  type DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import { MAX_MESSAGE_BYTES } from './message-codec';
import {
  SEND_BACKLOG_BYTES,
  type RelayFrameSendFailure,
  type RelayFrameSendOptions,
  type RelayTransport,
} from './session-manager';

export interface RemoteRelay extends RelayTransport {
  readonly connectionStatus: RelayConnectionStatus;
  readonly peers: ReadonlyArray<DeviceRelayDeviceInfo>;
  readonly features: ReadonlyArray<string>;
  readonly queuedBytes?: number;
  start(): void;
  stop(): void;
  announce(): void;
  reconnectNow(): void;
  onLiveShareFrame?(listener: (frame: LiveShareRelayFrame) => void): () => void;
  onLiveSharePresence?(
    listener: (event: LiveShareRelayPresence) => void,
  ): () => void;
  sendLiveShareFrame?(
    grantId: string,
    viewerDeviceId: string,
    payload: Uint8Array,
  ): true | RelayFrameSendFailure;
}

export interface LiveShareRelayFrame {
  grantId: string;
  viewerDeviceId: string;
  payload: Buffer;
}

export type LiveShareRelayPresence =
  | {
      type: 'online';
      grantId: string;
      userId: string;
      peer: DeviceRelayDeviceInfo;
    }
  | { type: 'offline'; grantId: string; viewerDeviceId: string }
  | { type: 'undeliverable'; grantId: string; viewerDeviceId: string };

export interface RelaySocket {
  readonly bufferedAmount: number;
  transmit(data: string | Uint8Array<ArrayBuffer>): void;
  close(): void;
}

export interface RelaySocketHandlers {
  onOpen(): void;
  onText(text: string): void;
  onBinary(bytes: Uint8Array): void;
  onClose(code: number, reason: string, wasClean: boolean): void;
}

export type RelaySocketFactory = (
  url: string,
  protocols: string[],
  handlers: RelaySocketHandlers,
) => RelaySocket;

export const createWebSocketRelaySocket: RelaySocketFactory = (
  url,
  protocols,
  handlers,
) => {
  const socket = new WebSocket(url, protocols);
  socket.binaryType = 'arraybuffer';
  socket.addEventListener('open', () => handlers.onOpen());
  socket.addEventListener('message', (event: MessageEvent<unknown>) => {
    const { data } = event;
    if (typeof data === 'string') {
      handlers.onText(data);
    } else if (data instanceof ArrayBuffer) {
      handlers.onBinary(new Uint8Array(data));
    }
  });
  socket.addEventListener('close', (event) =>
    handlers.onClose(event.code, event.reason, event.wasClean),
  );
  socket.addEventListener('error', () => {});
  return {
    get bufferedAmount(): number {
      return socket.bufferedAmount;
    },
    transmit: (data) => socket.send(data),
    close: () => socket.close(),
  };
};

export type RelayConnectionStatus =
  | 'stopped'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'unavailable';

export type RelayCloseCause =
  | 'socket'
  | 'missed_pings'
  | 'ready_timeout'
  | 'reconnect_now'
  | 'rotation'
  | 'stopped';

export type RelayConnectionPhase = 'connecting' | 'open' | 'ready';

export type RelayClientDiagnostic =
  | {
      type: 'closed';
      cause: RelayCloseCause;
      code: number | null;
      wasClean: boolean | null;
      reasonKnown: boolean;
      phase: RelayConnectionPhase;
      ageMs: number | null;
      attempt: number;
    }
  | {
      type: 'connected';
      attempt: number;
      downMs: number | null;
      tokenMs: number;
      tokenReused: boolean;
      readyMs: number;
    }
  | {
      type: 'token_failed';
      attempt: number;
      tokenMs: number;
      error: RelayTokenFailure;
      usedCachedToken: boolean;
    };

export interface RelayTokenFailure {
  status: number | null;
  code: string | null;
  serverCode: string | null;
}

const MACHINE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

function machineCode(value: unknown): string | null {
  return typeof value === 'string' && MACHINE_CODE.test(value) ? value : null;
}

function tokenFailure(error: unknown): RelayTokenFailure {
  if (typeof error !== 'object' || error === null) {
    return { status: null, code: null, serverCode: null };
  }
  const status =
    'status' in error && typeof error.status === 'number' ? error.status : null;
  return {
    status,
    code: 'code' in error ? machineCode(error.code) : null,
    serverCode: 'serverCode' in error ? machineCode(error.serverCode) : null,
  };
}

const KNOWN_CLOSE_REASONS: ReadonlySet<string> = new Set([
  ...DEVICE_RELAY_ERROR_CODES,
  DEVICE_RELAY_SHUTDOWN_REASON,
]);

interface RelaySocketClose {
  cause: RelayCloseCause;
  code?: number;
  reason?: string;
  wasClean?: boolean;
}

export interface RelayClientOptions {
  fetchToken: () => Promise<DeviceRelayTokenResponse>;
  deviceInfo: () => DeviceRelayDeviceInfo;
  features?: () => readonly string[];
  createSocket?: RelaySocketFactory;
  onStatusChange?: (status: RelayConnectionStatus, detail?: string) => void;
  onPeersChange?: (peers: ReadonlyArray<DeviceRelayDeviceInfo>) => void;
  onDiagnostic?: (diagnostic: RelayClientDiagnostic) => void;
  minReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  maxQueuedBytes?: number;
  minConnectionAgeMs?: number;
}

const SOCKET_HIGH_WATER_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_QUEUED_BYTES = MAX_MESSAGE_BYTES + SEND_BACKLOG_BYTES;
const DRAIN_POLL_MS = 10;
const DEFAULT_PING_INTERVAL_MS = 10_000;
const READY_TIMEOUT_MS = 15_000;
const DEFAULT_MIN_RECONNECT_DELAY_MS = 500;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const RECONNECT_BACKOFF_FACTOR = 1.5;
const MIN_JITTERED_DELAY_MS = 100;
const UNAVAILABLE_AFTER_DOWN_MS = 90_000;
const ATTEMPTS_BEFORE_UNAVAILABLE = 5;
const STABLE_CONNECTION_MS = 30_000;
const SHUTDOWN_RETRY_MIN_MS = 500;
const SHUTDOWN_RETRY_MAX_MS = 3_000;
const LONG_LIVED_SOCKET_MS = 55 * 60_000;
const ABNORMAL_CLOSE_CODE = 1006;
const TOKEN_REUSE_MIN_REMAINING_MS = 2 * 60_000;
const TOKEN_FAILURES_BEFORE_REFRESH = 3;

function reconnectDelayMs(attempt: number, min: number, max: number): number {
  const base = Math.min(max, min * RECONNECT_BACKOFF_FACTOR ** attempt);
  return Math.max(MIN_JITTERED_DELAY_MS, Math.random() * base);
}

function contestedDelayMs(max: number): number {
  return max / 2 + Math.random() * (max / 2);
}

function shutdownRetryDelayMs(): number {
  return (
    SHUTDOWN_RETRY_MIN_MS +
    Math.random() * (SHUTDOWN_RETRY_MAX_MS - SHUTDOWN_RETRY_MIN_MS)
  );
}

type ReconnectPolicy =
  | 'shutdown'
  | 'unauthorized'
  | 'expired_socket'
  | 'backoff';

const DEFAULT_MAX_CONNECTION_AGE_MS = 86_400_000;
const DEFAULT_MIN_CONNECTION_AGE_MS = 60_000;
const MAX_ROTATION_LEAD_MS = 15 * 60_000;
const ROTATION_LEAD_FRACTION = 0.05;
const ROTATION_RETRY_MS = 1_000;

function rotationAgeMs(maxConnectionAgeMs: number): number {
  const lead =
    (0.5 + Math.random() * 0.5) *
    Math.min(MAX_ROTATION_LEAD_MS, ROTATION_LEAD_FRACTION * maxConnectionAgeMs);
  return maxConnectionAgeMs - lead;
}
const MISSED_PINGS_BEFORE_RECONNECT = 3;

function relayConnectUrl(relayUrl: string): string {
  const url = new URL(relayUrl);
  url.pathname = DEVICE_RELAY_CONNECT_PATH;
  return url.toString();
}

export class RelayClient implements RelayTransport {
  private socket: RelaySocket | null = null;
  private status: RelayConnectionStatus = 'stopped';
  private readonly peerMap = new Map<string, DeviceRelayDeviceInfo>();
  private relayFeatures: ReadonlyArray<string> = [];
  private readonly frameListeners = new Set<
    (peerDeviceId: string, payload: Buffer) => void
  >();
  private readonly offlineListeners = new Set<(peerDeviceId: string) => void>();
  private readonly onlineListeners = new Set<(peerDeviceId: string) => void>();
  private readonly undeliverableListeners = new Set<
    (peerDeviceId: string) => void
  >();
  private readonly liveShareFrameListeners = new Set<
    (frame: LiveShareRelayFrame) => void
  >();
  private readonly liveSharePresenceListeners = new Set<
    (event: LiveShareRelayPresence) => void
  >();
  private readonly liveShareViewers = new Map<
    string,
    { grantId: string; deviceId: string }
  >();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private rotationTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly outbound: Uint8Array<ArrayBuffer>[] = [];
  private outboundBytes = 0;
  private attempt = 0;
  private generation = 0;
  private authenticated = false;
  private contested = false;
  private lastInboundAt = 0;
  private socketCreatedAt: number | null = null;
  private socketOpenedAt: number | null = null;
  private readyAt: number | null = null;
  private tokenMs = 0;
  private tokenReused = false;
  private lostReadyAt: number | null = null;
  private startedAt = 0;
  private cachedToken: {
    response: DeviceRelayTokenResponse;
    expiresAt: number;
  } | null = null;
  private cachedTokenFailures = 0;

  constructor(private readonly options: RelayClientOptions) {}

  get connectionStatus(): RelayConnectionStatus {
    return this.status;
  }

  get peers(): ReadonlyArray<DeviceRelayDeviceInfo> {
    return Array.from(this.peerMap.values());
  }

  get features(): ReadonlyArray<string> {
    return this.relayFeatures;
  }

  get queuedBytes(): number {
    return this.outboundBytes + (this.socket?.bufferedAmount ?? 0);
  }

  start(): void {
    if (this.status !== 'stopped') return;
    this.startedAt = Date.now();
    this.setStatus('connecting');
    void this.connect();
  }

  stop(): void {
    this.generation += 1;
    this.noteClosed({ cause: 'stopped' });
    this.lostReadyAt = null;
    this.forgetToken();
    this.clearTimers();
    this.closeSocket();
    this.dropPeers();
    this.attempt = 0;
    this.setStatus('stopped');
  }

  reconnectNow(): void {
    this.restart('reconnect_now');
  }

  private restart(cause: RelayCloseCause): void {
    if (this.status === 'stopped') return;
    this.generation += 1;
    this.noteClosed({ cause });
    this.clearTimers();
    this.closeSocket();
    this.dropPeers();
    this.attempt = 0;
    this.setStatus('connecting');
    void this.connect();
  }

  announce(): void {
    if (!this.authenticated) return;
    this.sendControl({
      type: 'device.update',
      device: this.options.deviceInfo(),
      ...this.featuresField(),
    });
  }

  private featuresField(): { features?: string[] } {
    const features = this.options.features?.() ?? [];
    return features.length > 0 ? { features: [...features] } : {};
  }

  sendFrame(
    peerDeviceId: string,
    payload: Uint8Array,
    options: RelayFrameSendOptions,
  ): true | RelayFrameSendFailure;
  sendFrame(peerDeviceId: string, payload: Uint8Array): boolean;
  sendFrame(
    peerDeviceId: string,
    payload: Uint8Array,
    options?: RelayFrameSendOptions,
  ): boolean | RelayFrameSendFailure {
    if (payload.byteLength > DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES)
      return options?.includeFailureReason ? 'too-large' : false;
    const socket = this.socket;
    if (!socket || !this.authenticated)
      return options?.includeFailureReason ? 'disconnected' : false;
    const frame = encodeDeviceRelayDataFrame(peerDeviceId, payload);
    if (
      this.outbound.length === 0 &&
      socket.bufferedAmount <= SOCKET_HIGH_WATER_BYTES
    ) {
      socket.transmit(frame);
      return true;
    }
    const maxQueued = this.options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
    if (this.outboundBytes + frame.byteLength > maxQueued)
      return options?.includeFailureReason ? 'queue-full' : false;
    this.outbound.push(frame);
    this.outboundBytes += frame.byteLength;
    this.scheduleDrain();
    return true;
  }

  sendLiveShareFrame(
    grantId: string,
    viewerDeviceId: string,
    payload: Uint8Array,
  ): true | RelayFrameSendFailure {
    if (payload.byteLength > DEVICE_RELAY_LIVE_SHARE_MAX_PAYLOAD_BYTES)
      return 'too-large';
    const socket = this.socket;
    if (!socket || !this.authenticated) return 'disconnected';
    const frame = encodeDeviceRelayLiveShareDataFrame(
      grantId,
      viewerDeviceId,
      payload,
    );
    if (
      this.outbound.length === 0 &&
      socket.bufferedAmount <= SOCKET_HIGH_WATER_BYTES
    ) {
      socket.transmit(frame);
      return true;
    }
    const maxQueued = this.options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
    if (this.outboundBytes + frame.byteLength > maxQueued) return 'queue-full';
    this.outbound.push(frame);
    this.outboundBytes += frame.byteLength;
    this.scheduleDrain();
    return true;
  }

  onLiveShareFrame(listener: (frame: LiveShareRelayFrame) => void): () => void {
    this.liveShareFrameListeners.add(listener);
    return () => this.liveShareFrameListeners.delete(listener);
  }

  onLiveSharePresence(
    listener: (event: LiveShareRelayPresence) => void,
  ): () => void {
    this.liveSharePresenceListeners.add(listener);
    return () => this.liveSharePresenceListeners.delete(listener);
  }

  private emitLiveSharePresence(event: LiveShareRelayPresence): void {
    if (event.type === 'online') {
      this.liveShareViewers.set(`${event.grantId}\0${event.peer.deviceId}`, {
        grantId: event.grantId,
        deviceId: event.peer.deviceId,
      });
    } else if (event.type === 'offline') {
      this.liveShareViewers.delete(`${event.grantId}\0${event.viewerDeviceId}`);
    }
    for (const listener of Array.from(this.liveSharePresenceListeners))
      listener(event);
  }

  private scheduleDrain(): void {
    if (this.drainTimer) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      this.drain();
    }, DRAIN_POLL_MS);
    this.drainTimer.unref?.();
  }

  private drain(): void {
    const socket = this.socket;
    if (!socket || !this.authenticated) {
      this.clearOutbound();
      return;
    }
    while (
      this.outbound.length > 0 &&
      socket.bufferedAmount <= SOCKET_HIGH_WATER_BYTES
    ) {
      const frame = this.outbound.shift();
      if (frame === undefined) break;
      this.outboundBytes -= frame.byteLength;
      socket.transmit(frame);
    }
    if (this.outbound.length > 0) this.scheduleDrain();
  }

  private clearOutbound(): void {
    this.outbound.length = 0;
    this.outboundBytes = 0;
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = null;
  }

  onFrame(
    listener: (peerDeviceId: string, payload: Buffer) => void,
  ): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  onPeerOffline(listener: (peerDeviceId: string) => void): () => void {
    this.offlineListeners.add(listener);
    return () => this.offlineListeners.delete(listener);
  }

  onPeerOnline(listener: (peerDeviceId: string) => void): () => void {
    this.onlineListeners.add(listener);
    return () => this.onlineListeners.delete(listener);
  }

  onUndeliverable(listener: (peerDeviceId: string) => void): () => void {
    this.undeliverableListeners.add(listener);
    return () => this.undeliverableListeners.delete(listener);
  }

  private setStatus(status: RelayConnectionStatus, detail?: string): void {
    if (this.status === status && detail === undefined) return;
    this.status = status;
    this.options.onStatusChange?.(status, detail);
  }

  private reusableToken(): DeviceRelayTokenResponse | null {
    const cached = this.unexpiredToken();
    if (
      cached === null ||
      this.cachedTokenFailures >= TOKEN_FAILURES_BEFORE_REFRESH ||
      cached.expiresAt - Date.now() < TOKEN_REUSE_MIN_REMAINING_MS
    ) {
      return null;
    }
    return cached.response;
  }

  private unexpiredToken(): {
    response: DeviceRelayTokenResponse;
    expiresAt: number;
  } | null {
    const cached = this.cachedToken;
    if (cached === null) return null;
    if (cached.expiresAt <= Date.now()) {
      this.forgetToken();
      return null;
    }
    return cached;
  }

  private rememberToken(response: DeviceRelayTokenResponse): void {
    const expiresAt = Date.parse(response.expiresAt);
    this.cachedToken = Number.isFinite(expiresAt)
      ? { response, expiresAt }
      : null;
    this.cachedTokenFailures = 0;
  }

  private forgetToken(): void {
    this.cachedToken = null;
    this.cachedTokenFailures = 0;
  }

  private async connect(): Promise<void> {
    const generation = this.generation;
    let token = this.reusableToken();
    this.tokenReused = token !== null;
    if (token === null) {
      const tokenStartedAt = Date.now();
      let usedCachedToken = false;
      try {
        token = await this.options.fetchToken();
      } catch (error) {
        if (generation !== this.generation) return;
        const failure = tokenFailure(error);
        if (failure.status === 401 || failure.status === 403) {
          this.forgetToken();
        }
        const cached = this.unexpiredToken();
        this.emitDiagnostic({
          type: 'token_failed',
          attempt: this.attempt,
          tokenMs: Date.now() - tokenStartedAt,
          error: failure,
          usedCachedToken: cached !== null,
        });
        if (cached === null) {
          this.scheduleReconnect('backoff', {
            detail:
              error instanceof Error ? error.message : 'Relay is unavailable.',
          });
          return;
        }
        token = cached.response;
        usedCachedToken = true;
      }
      if (generation !== this.generation) return;
      this.tokenMs = Date.now() - tokenStartedAt;
      if (usedCachedToken) this.tokenReused = true;
      else this.rememberToken(token);
    } else {
      this.tokenMs = 0;
    }
    const createSocket =
      this.options.createSocket ?? createWebSocketRelaySocket;
    this.authenticated = false;
    this.socketCreatedAt = Date.now();
    this.socketOpenedAt = null;
    this.readyAt = null;
    try {
      this.startReadyTimer(generation);
      this.socket = createSocket(
        relayConnectUrl(token.relayUrl),
        deviceRelaySubprotocols(token.token),
        {
          onOpen: () => {
            if (generation !== this.generation) return;
            this.lastInboundAt = Date.now();
            this.socketOpenedAt = this.lastInboundAt;
            this.startReadyTimer(generation);
            this.sendControl({
              type: 'hello',
              device: this.options.deviceInfo(),
              ...this.featuresField(),
            });
          },
          onText: (text) => {
            if (generation === this.generation) this.handleText(text);
          },
          onBinary: (bytes) => {
            if (generation === this.generation) this.handleBinary(bytes);
          },
          onClose: (code, reason, wasClean) => {
            if (generation !== this.generation) return;
            this.handleSocketClosed({
              cause: 'socket',
              code,
              reason,
              wasClean,
            });
          },
        },
      );
    } catch (error) {
      this.clearReadyTimer();
      this.socketCreatedAt = null;
      this.scheduleReconnect('backoff', {
        detail:
          error instanceof Error ? error.message : 'Relay connection failed.',
        tokenFailed: true,
      });
    }
  }

  private sendControl(message: DeviceRelayClientMessage): void {
    this.socket?.transmit(JSON.stringify(message));
  }

  private handleText(text: string): void {
    this.lastInboundAt = Date.now();
    const message = parseDeviceRelayServerMessage(text);
    if (message === null) return;
    switch (message.type) {
      case 'ready': {
        this.clearReadyTimer();
        this.authenticated = true;
        const readyAt = Date.now();
        this.readyAt = readyAt;
        this.emitDiagnostic({
          type: 'connected',
          attempt: this.attempt,
          downMs: this.lostReadyAt === null ? null : readyAt - this.lostReadyAt,
          tokenMs: this.tokenMs,
          tokenReused: this.tokenReused,
          readyMs: readyAt - (this.socketCreatedAt ?? readyAt),
        });
        this.lostReadyAt = null;
        this.cachedTokenFailures = 0;
        this.contested = false;
        this.relayFeatures = message.features ?? [];
        this.peerMap.clear();
        for (const peer of message.peers) this.peerMap.set(peer.deviceId, peer);
        this.startPing();
        this.startRotationTimer(
          message.maxConnectionAgeMs ?? DEFAULT_MAX_CONNECTION_AGE_MS,
        );
        this.setStatus('connected');
        this.options.onPeersChange?.(this.peers);
        for (const peer of message.peers) this.announceOnline(peer.deviceId);
        return;
      }
      case 'peer.online':
        this.peerMap.set(message.peer.deviceId, message.peer);
        this.options.onPeersChange?.(this.peers);
        this.announceOnline(message.peer.deviceId);
        return;
      case 'peer.offline':
        this.removePeer(message.deviceId);
        return;
      case 'undeliverable':
        for (const listener of Array.from(this.undeliverableListeners)) {
          listener(message.deviceId);
        }
        return;
      case 'live-share.peer.online':
        this.emitLiveSharePresence({
          type: 'online',
          grantId: message.grantId,
          userId: message.userId,
          peer: message.peer,
        });
        return;
      case 'live-share.peer.offline':
        this.emitLiveSharePresence({
          type: 'offline',
          grantId: message.grantId,
          viewerDeviceId: message.deviceId,
        });
        return;
      case 'live-share.undeliverable':
        this.emitLiveSharePresence({
          type: 'undeliverable',
          grantId: message.grantId,
          viewerDeviceId: message.deviceId,
        });
        return;
      case 'pong':
        return;
      case 'error':
        this.handleRelayError(message.code, message.message);
        return;
    }
  }

  private handleRelayError(code: DeviceRelayErrorCode, message: string): void {
    if (code === 'rate_limited' || code === 'invalid_message') return;
    if (code === 'replaced' || code === 'too_many_devices') {
      this.contested = true;
    }
    this.setStatus('reconnecting', message);
  }

  private handleBinary(bytes: Uint8Array): void {
    this.lastInboundAt = Date.now();
    if (!this.authenticated) return;
    if (bytes[0] === DEVICE_RELAY_LIVE_SHARE_DATA_FRAME_KIND) {
      const live = decodeDeviceRelayLiveShareDataFrame(bytes);
      if (live === null) return;
      const payload = Buffer.from(
        live.payload.buffer,
        live.payload.byteOffset,
        live.payload.byteLength,
      );
      for (const listener of Array.from(this.liveShareFrameListeners))
        listener({
          grantId: live.grantId,
          viewerDeviceId: live.deviceId,
          payload,
        });
      return;
    }
    const frame = decodeDeviceRelayDataFrame(bytes);
    if (frame === null) return;
    const payload = Buffer.from(
      frame.payload.buffer,
      frame.payload.byteOffset,
      frame.payload.byteLength,
    );
    for (const listener of Array.from(this.frameListeners)) {
      listener(frame.deviceId, payload);
    }
  }

  private announceOnline(deviceId: string): void {
    for (const listener of Array.from(this.onlineListeners)) listener(deviceId);
  }

  private removePeer(deviceId: string): void {
    if (!this.peerMap.delete(deviceId)) return;
    for (const listener of Array.from(this.offlineListeners))
      listener(deviceId);
    this.options.onPeersChange?.(this.peers);
  }

  private handleSocketClosed(close: RelaySocketClose): void {
    if (
      this.readyAt !== null &&
      Date.now() - this.readyAt >= STABLE_CONNECTION_MS
    )
      this.attempt = 0;
    const policy = this.reconnectPolicy(close);
    const tokenFailed = this.readyAt === null;
    this.noteClosed(close);
    this.clearReadyTimer();
    this.clearRotationTimer();
    this.clearOutbound();
    this.socket = null;
    this.authenticated = false;
    this.relayFeatures = [];
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.dropPeers();
    this.scheduleReconnect(policy, { tokenFailed });
  }

  private reconnectPolicy(close: RelaySocketClose): ReconnectPolicy {
    if (close.cause !== 'socket') return 'backoff';
    switch (close.code) {
      case DEVICE_RELAY_CLOSE_CODES.shuttingDown:
        return 'shutdown';
      case DEVICE_RELAY_CLOSE_CODES.unauthorized:
        return 'unauthorized';
      case ABNORMAL_CLOSE_CODE:
        return this.readyAt !== null &&
          this.socketOpenedAt !== null &&
          Date.now() - this.socketOpenedAt >= LONG_LIVED_SOCKET_MS
          ? 'expired_socket'
          : 'backoff';
      default:
        return 'backoff';
    }
  }

  private noteClosed(close: RelaySocketClose): void {
    const createdAt = this.socketCreatedAt;
    if (createdAt === null) return;
    const now = Date.now();
    const phase: RelayConnectionPhase =
      this.readyAt !== null
        ? 'ready'
        : this.socketOpenedAt !== null
          ? 'open'
          : 'connecting';
    if (phase === 'ready') this.lostReadyAt = now;
    this.emitDiagnostic({
      type: 'closed',
      cause: close.cause,
      code: close.code ?? null,
      wasClean: close.wasClean ?? null,
      reasonKnown:
        close.reason !== undefined && KNOWN_CLOSE_REASONS.has(close.reason),
      phase,
      ageMs: this.socketOpenedAt === null ? null : now - this.socketOpenedAt,
      attempt: this.attempt,
    });
    this.socketCreatedAt = null;
    this.socketOpenedAt = null;
    this.readyAt = null;
  }

  private emitDiagnostic(diagnostic: RelayClientDiagnostic): void {
    try {
      this.options.onDiagnostic?.(diagnostic);
    } catch {}
  }

  private dropPeers(): void {
    for (const deviceId of Array.from(this.peerMap.keys()))
      this.removePeer(deviceId);
    for (const viewer of Array.from(this.liveShareViewers.values()))
      this.emitLiveSharePresence({
        type: 'offline',
        grantId: viewer.grantId,
        viewerDeviceId: viewer.deviceId,
      });
    this.liveShareViewers.clear();
  }

  private scheduleReconnect(
    policy: ReconnectPolicy,
    options: { detail?: string; tokenFailed?: boolean } = {},
  ): void {
    if (this.status === 'stopped') return;
    this.closeSocket();
    if (options.tokenFailed === true && this.cachedToken !== null) {
      this.cachedTokenFailures += 1;
    }
    if (policy === 'unauthorized') this.forgetToken();
    const min =
      this.options.minReconnectDelayMs ?? DEFAULT_MIN_RECONNECT_DELAY_MS;
    const max =
      this.options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    let delay: number;
    if (this.contested) {
      delay = contestedDelayMs(max);
      this.attempt += 1;
    } else if (policy === 'shutdown') {
      this.attempt = 0;
      delay = shutdownRetryDelayMs();
    } else if (policy === 'expired_socket') {
      delay = 0;
      this.attempt += 1;
    } else {
      delay = reconnectDelayMs(this.attempt, min, max);
      this.attempt += 1;
    }
    this.setStatus(
      this.relayUnavailable() ? 'unavailable' : 'reconnecting',
      options.detail,
    );
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private relayUnavailable(): boolean {
    const downSince = this.lostReadyAt ?? this.startedAt;
    return (
      this.attempt >= ATTEMPTS_BEFORE_UNAVAILABLE &&
      Date.now() - downSince > UNAVAILABLE_AFTER_DOWN_MS
    );
  }

  private startPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (
        Date.now() - this.lastInboundAt >
        DEFAULT_PING_INTERVAL_MS * MISSED_PINGS_BEFORE_RECONNECT
      ) {
        this.generation += 1;
        this.closeSocket();
        this.handleSocketClosed({ cause: 'missed_pings' });
        return;
      }
      this.sendControl({ type: 'ping', sentAt: Date.now() });
    }, DEFAULT_PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }

  private startRotationTimer(advertisedMaxAgeMs: number): void {
    this.clearRotationTimer();
    const maxConnectionAgeMs = Math.max(
      advertisedMaxAgeMs,
      this.options.minConnectionAgeMs ?? DEFAULT_MIN_CONNECTION_AGE_MS,
    );
    const openedAt = this.socketOpenedAt ?? Date.now();
    const rotateAt = openedAt + rotationAgeMs(maxConnectionAgeMs);
    this.scheduleRotation(this.generation, Math.max(0, rotateAt - Date.now()));
  }

  private scheduleRotation(generation: number, delayMs: number): void {
    this.rotationTimer = setTimeout(() => {
      this.rotationTimer = null;
      if (generation !== this.generation || !this.authenticated) return;
      if (this.outbound.length > 0 || (this.socket?.bufferedAmount ?? 0) > 0) {
        this.scheduleRotation(generation, ROTATION_RETRY_MS);
        return;
      }
      this.restart('rotation');
    }, delayMs);
    this.rotationTimer.unref?.();
  }

  private clearRotationTimer(): void {
    if (this.rotationTimer) clearTimeout(this.rotationTimer);
    this.rotationTimer = null;
  }

  private startReadyTimer(generation: number): void {
    this.clearReadyTimer();
    this.readyTimer = setTimeout(() => {
      this.readyTimer = null;
      if (generation !== this.generation || this.authenticated) return;
      this.generation += 1;
      this.closeSocket();
      this.handleSocketClosed({ cause: 'ready_timeout' });
    }, READY_TIMEOUT_MS);
    this.readyTimer.unref?.();
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = null;
  }

  private clearTimers(): void {
    this.clearReadyTimer();
    this.clearRotationTimer();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.clearOutbound();
    this.authenticated = false;
    this.relayFeatures = [];
    if (!socket) return;
    try {
      socket.close();
    } catch {}
  }
}

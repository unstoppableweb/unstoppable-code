import {
  decodeLiveArtifactDataFrame,
  encodeLiveArtifactDataFrame,
  LIVE_ARTIFACT_CLOSE_REASONS,
  LIVE_ARTIFACT_CONNECTOR_SUBPROTOCOL,
  LiveArtifactGatewayMessageSchema,
  type LiveArtifactCloseReason,
  type LiveArtifactDesktopMessage,
  type LiveArtifactGatewayMessage,
} from '@canopy/protocol/live-artifacts';
import {
  REMOTE_EVENTS,
  TunnelCreditParamsSchema,
  TunnelDataParamsSchema,
  TunnelEndParamsSchema,
  TunnelResetParamsSchema,
} from '@canopy/protocol/remote-control';
import {
  TunnelStreamMux,
  type TunnelOpenHandler,
  type TunnelTransport,
} from '../loopback-tunnel';

export interface LiveArtifactSocket {
  readonly bufferedAmount: number;
  sendText(text: string): void;
  sendBinary(bytes: Uint8Array): void;
  close(code: number, reason: string): void;
}

export interface LiveArtifactSocketHandlers {
  onOpen(): void;
  onText(text: string): void;
  onBinary(bytes: Uint8Array): void;
  onClose(code: number): void;
}

export type LiveArtifactSocketFactory = (
  target: { readonly url: string; readonly token: string },
  handlers: LiveArtifactSocketHandlers,
) => LiveArtifactSocket;

function nodeWebSocket(
  url: string,
  init: { protocols: string[]; headers: Record<string, string> },
): WebSocket {
  const socket: unknown = Reflect.construct(WebSocket, [url, init]);
  if (!(socket instanceof WebSocket))
    throw new Error('WebSocket construction failed.');
  return socket;
}

export const createLiveArtifactWebSocket: LiveArtifactSocketFactory = (
  target,
  handlers,
) => {
  if (!target.url.startsWith('wss://'))
    throw new Error('A live artifact connects only over wss.');
  const socket = nodeWebSocket(target.url, {
    protocols: [LIVE_ARTIFACT_CONNECTOR_SUBPROTOCOL],
    headers: { Authorization: `Bearer ${target.token}` },
  });
  socket.binaryType = 'arraybuffer';
  socket.addEventListener('open', () => handlers.onOpen());
  socket.addEventListener('message', (event: MessageEvent<unknown>) => {
    const { data } = event;
    if (typeof data === 'string') handlers.onText(data);
    else if (data instanceof ArrayBuffer)
      handlers.onBinary(new Uint8Array(data));
  });
  socket.addEventListener('close', (event) => handlers.onClose(event.code));
  socket.addEventListener('error', () => {});
  return {
    get bufferedAmount(): number {
      return socket.bufferedAmount;
    },
    sendText: (text) => socket.send(text),
    sendBinary: (bytes) => {
      const { buffer } = bytes;
      socket.send(
        buffer instanceof ArrayBuffer
          ? new Uint8Array(buffer, bytes.byteOffset, bytes.byteLength)
          : new Uint8Array(bytes),
      );
    },
    close: (code, reason) => socket.close(code, reason),
  };
};

export type LiveArtifactConnectionEnd =
  | { readonly kind: 'gateway'; readonly reason: LiveArtifactCloseReason }
  | { readonly kind: 'dropped' }
  | { readonly kind: 'protocol' }
  | { readonly kind: 'stopped' };

export interface LiveArtifactHello {
  readonly connectionId: string;
  readonly tokenExpiresAt: string;
}

export interface LiveArtifactGatewayConnectionOptions {
  readonly url: string;
  readonly token: string;
  readonly socketFactory: LiveArtifactSocketFactory;
  readonly open: TunnelOpenHandler;
  readonly port: () => number;
  readonly onHello: (hello: LiveArtifactHello) => void;
  readonly onRenewed: (tokenExpiresAt: string) => void;
  readonly onEnd: (end: LiveArtifactConnectionEnd) => void;
  readonly renewTimeoutMs?: number;
}

const HELLO_TIMEOUT_MS = 15_000;
const DEFAULT_RENEW_TIMEOUT_MS = 30_000;
const HELD_POLL_MS = 25;
const CLOSE_PROTOCOL = LIVE_ARTIFACT_CLOSE_REASONS.protocol;
const CLOSE_NORMAL = 1000;

const CLOSE_REASONS: readonly LiveArtifactCloseReason[] = [
  'revoked',
  'replaced',
  'tokenExpired',
  'budgetExceeded',
  'protocol',
  'shutdown',
];
const REASON_BY_CODE = new Map<number, LiveArtifactCloseReason>(
  CLOSE_REASONS.map((reason) => [LIVE_ARTIFACT_CLOSE_REASONS[reason], reason]),
);

export class LiveArtifactGatewayConnection {
  private readonly socket: LiveArtifactSocket;
  private mux: TunnelStreamMux | null = null;
  private helloTimer: ReturnType<typeof setTimeout> | null = null;
  private heldTimer: ReturnType<typeof setInterval> | null = null;
  private renewTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly heldListeners = new Set<() => void>();
  private closingReason: LiveArtifactCloseReason | null = null;
  private ending: LiveArtifactConnectionEnd | null = null;
  private ended = false;
  private socketOpen = false;

  constructor(private readonly options: LiveArtifactGatewayConnectionOptions) {
    this.socket = options.socketFactory(
      { url: options.url, token: options.token },
      {
        onOpen: () => this.opened(),
        onText: (text) => this.text(text),
        onBinary: (bytes) => this.binary(bytes),
        onClose: (code) => this.socketClosed(code),
      },
    );
    this.helloTimer = setTimeout(
      () => this.finish({ kind: 'protocol' }, CLOSE_PROTOCOL),
      HELLO_TIMEOUT_MS,
    );
    this.helloTimer.unref?.();
  }

  get serving(): boolean {
    return this.mux !== null && !this.ended && this.ending === null;
  }

  get streamCount(): number {
    return this.mux?.streamCount ?? 0;
  }

  renew(token: string): boolean {
    if (!this.serving) return false;
    if (!this.send({ type: 'renew', token })) return false;
    if (this.renewTimer === null) {
      this.renewTimer = setTimeout(
        () => this.finish({ kind: 'dropped' }, CLOSE_NORMAL),
        this.options.renewTimeoutMs ?? DEFAULT_RENEW_TIMEOUT_MS,
      );
      this.renewTimer.unref?.();
    }
    return true;
  }

  close(): void {
    this.finish({ kind: 'stopped' }, CLOSE_NORMAL);
  }

  private opened(): void {
    this.socketOpen = true;
  }

  private text(text: string): void {
    if (this.ended || this.ending !== null) return;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.finish({ kind: 'protocol' }, CLOSE_PROTOCOL);
      return;
    }
    const parsed = LiveArtifactGatewayMessageSchema.safeParse(json);
    if (!parsed.success) {
      this.finish({ kind: 'protocol' }, CLOSE_PROTOCOL);
      return;
    }
    this.message(parsed.data);
  }

  private message(message: LiveArtifactGatewayMessage): void {
    if (message.type === 'closing') {
      this.closingReason = message.reason;
      return;
    }
    if (message.type === 'hello') {
      if (this.mux !== null) {
        this.finish({ kind: 'protocol' }, CLOSE_PROTOCOL);
        return;
      }
      if (this.helloTimer !== null) clearTimeout(this.helloTimer);
      this.helloTimer = null;
      this.mux = new TunnelStreamMux({
        role: 'host',
        transport: this.transport(),
        open: this.options.open,
        initialWindowBytes: message.initialWindowBytes,
        sessionWindowBytes: message.connectionWindowBytes,
        maxStreams: message.maxStreams,
      });
      this.options.onHello({
        connectionId: message.connectionId,
        tokenExpiresAt: message.tokenExpiresAt,
      });
      return;
    }
    const mux = this.mux;
    if (mux === null) {
      this.finish({ kind: 'protocol' }, CLOSE_PROTOCOL);
      return;
    }
    switch (message.type) {
      case 'open':
        void this.serveOpen(mux, message.streamId);
        return;
      case 'credit':
        mux.handleEvent(REMOTE_EVENTS.tunnelCredit, {
          streamId: message.streamId,
          bytes: message.bytes,
        });
        return;
      case 'end':
        mux.handleEvent(REMOTE_EVENTS.tunnelEnd, {
          streamId: message.streamId,
        });
        return;
      case 'reset':
        mux.handleEvent(REMOTE_EVENTS.tunnelReset, {
          streamId: message.streamId,
          code: message.code,
        });
        return;
      case 'renewed':
        if (this.renewTimer !== null) clearTimeout(this.renewTimer);
        this.renewTimer = null;
        this.options.onRenewed(message.tokenExpiresAt);
        return;
    }
  }

  private async serveOpen(
    mux: TunnelStreamMux,
    streamId: number,
  ): Promise<void> {
    let result: Awaited<ReturnType<TunnelStreamMux['serveOpen']>>;
    try {
      result = await mux.serveOpen({
        streamId,
        host: 'localhost',
        port: this.options.port(),
        class: 'loopback',
      });
    } catch {
      this.finish({ kind: 'protocol' }, CLOSE_PROTOCOL);
      return;
    }
    this.send({ type: 'opened', streamId, result });
  }

  private binary(bytes: Uint8Array): void {
    if (this.ended || this.ending !== null) return;
    const frame = decodeLiveArtifactDataFrame(bytes);
    if (frame === null || this.mux === null) {
      this.finish({ kind: 'protocol' }, CLOSE_PROTOCOL);
      return;
    }
    this.mux.handleEvent(REMOTE_EVENTS.tunnelData, {
      streamId: frame.streamId,
      bytes: frame.bytes,
    });
  }

  private transport(): TunnelTransport {
    return {
      notify: (name, payload) => this.notify(name, payload),
      request: () =>
        Promise.reject(new Error('The desktop never opens a live stream.')),
      heldBytes: () => this.socket.bufferedAmount,
      onHeldBytesReleased: (listener) => {
        this.heldListeners.add(listener);
        return () => {
          this.heldListeners.delete(listener);
        };
      },
    };
  }

  private notify(name: string, payload: unknown): boolean {
    if (this.ended || this.ending !== null) return false;
    switch (name) {
      case REMOTE_EVENTS.tunnelData: {
        const data = TunnelDataParamsSchema.safeParse(payload);
        if (!data.success) return false;
        try {
          this.socket.sendBinary(
            encodeLiveArtifactDataFrame(data.data.streamId, data.data.bytes),
          );
        } catch {
          return false;
        }
        this.watchHeld();
        return true;
      }
      case REMOTE_EVENTS.tunnelCredit: {
        const credit = TunnelCreditParamsSchema.safeParse(payload);
        return (
          credit.success &&
          this.send({
            type: 'credit',
            streamId: credit.data.streamId,
            bytes: credit.data.bytes,
          })
        );
      }
      case REMOTE_EVENTS.tunnelEnd: {
        const end = TunnelEndParamsSchema.safeParse(payload);
        return (
          end.success && this.send({ type: 'end', streamId: end.data.streamId })
        );
      }
      case REMOTE_EVENTS.tunnelReset: {
        const reset = TunnelResetParamsSchema.safeParse(payload);
        return (
          reset.success &&
          this.send({
            type: 'reset',
            streamId: reset.data.streamId,
            code: reset.data.code,
          })
        );
      }
      default:
        return false;
    }
  }

  private send(message: LiveArtifactDesktopMessage): boolean {
    if (this.ended || this.ending !== null || !this.socketOpen) return false;
    try {
      this.socket.sendText(JSON.stringify(message));
    } catch {
      return false;
    }
    this.watchHeld();
    return true;
  }

  private watchHeld(): void {
    if (this.heldTimer !== null || this.socket.bufferedAmount === 0) return;
    this.heldTimer = setInterval(() => {
      const drained = this.socket.bufferedAmount === 0;
      for (const held of Array.from(this.heldListeners)) held();
      if (drained && this.heldTimer !== null) {
        clearInterval(this.heldTimer);
        this.heldTimer = null;
      }
    }, HELD_POLL_MS);
    this.heldTimer.unref?.();
  }

  private finish(end: LiveArtifactConnectionEnd, code: number): void {
    if (this.ended || this.ending !== null) return;
    this.ending = end;
    this.teardown();
    try {
      this.socket.close(code, end.kind);
    } catch {}
  }

  private socketClosed(code: number): void {
    if (this.ended) return;
    this.ended = true;
    this.teardown();
    const reason = this.closingReason ?? REASON_BY_CODE.get(code) ?? null;
    const end: LiveArtifactConnectionEnd =
      this.ending ??
      (reason === null ? { kind: 'dropped' } : { kind: 'gateway', reason });
    this.options.onEnd(end);
  }

  private teardown(): void {
    if (this.helloTimer !== null) clearTimeout(this.helloTimer);
    this.helloTimer = null;
    if (this.heldTimer !== null) clearInterval(this.heldTimer);
    this.heldTimer = null;
    if (this.renewTimer !== null) clearTimeout(this.renewTimer);
    this.renewTimer = null;
    this.heldListeners.clear();
    this.mux?.close();
  }
}

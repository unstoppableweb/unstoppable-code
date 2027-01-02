import { Duplex } from 'node:stream';
import type {
  TunnelOpenFailureCode,
  TunnelResetCode,
} from '@canopy/protocol/remote-control';

export interface TunnelStreamSink {
  write(chunk: Buffer, done: (error?: Error | null) => void): void;
  end(done: (error?: Error | null) => void): void;
  consumed(bytes: number): void;
  setCompression(enabled: boolean): void;
  destroyed(error: Error | null): void;
}

export class TunnelOpenError extends Error {
  readonly code: TunnelOpenFailureCode;
  constructor(code: TunnelOpenFailureCode) {
    super(`The other computer did not open the connection (${code}).`);
    this.name = 'TunnelOpenError';
    this.code = code;
  }
}

export class TunnelResetError extends Error {
  readonly code: TunnelResetCode;
  constructor(code: TunnelResetCode) {
    super(`The connection through the other computer was reset (${code}).`);
    this.name = 'TunnelResetError';
    this.code = code;
  }
}

export class TunnelClosedError extends Error {
  readonly code = 'ECONNRESET';
  constructor() {
    super('The connection to the other computer closed.');
    this.name = 'TunnelClosedError';
  }
}

export interface TunnelSocketInfo {
  streamId: number;
  host: string;
  port: number;
  connecting: boolean;
  creditOnRead?: boolean;
}

export class TunnelSocket extends Duplex {
  readonly streamId: number;
  readonly remoteHost: string;
  readonly remotePort: number;
  connecting: boolean;
  private readonly creditOnRead: boolean;
  private pushedBytes = 0;
  private reportedBytes = 0;
  private pendingReadBytes = 0;
  private idleTimeoutMs = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    info: TunnelSocketInfo,
    private readonly sink: TunnelStreamSink,
  ) {
    super({ allowHalfOpen: true });
    this.streamId = info.streamId;
    this.remoteHost = info.host;
    this.remotePort = info.port;
    this.connecting = info.connecting;
    this.creditOnRead = info.creditOnRead ?? true;
    this.on('end', () => this.reportConsumed());
  }

  markConnected(): void {
    if (!this.connecting || this.destroyed) return;
    this.connecting = false;
    this.emit('connect');
    this.emit('ready');
  }

  deliver(bytes: Buffer): void {
    if (this.destroyed) return;
    this.touch();
    this.pushedBytes += bytes.byteLength;
    this.push(bytes);
    this.reportConsumed();
  }

  deliverEnd(): void {
    if (this.destroyed) return;
    this.push(null);
  }

  override _read(): void {
    this.reportConsumed();
  }

  override read(size?: number): unknown {
    const chunk: unknown = super.read(size);
    if (size !== undefined && size > 0) {
      this.pendingReadBytes = chunk === null ? size : 0;
    } else if (size === undefined && chunk !== null) {
      this.pendingReadBytes = 0;
    }
    this.reportConsumed();
    return chunk;
  }

  credit(bytes: number): void {
    if (this.creditOnRead || bytes <= 0) return;
    this.sink.consumed(bytes);
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.touch();
    this.sink.write(chunk, callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.sink.end(callback);
  }

  override _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    this.clearIdleTimer();
    this.sink.destroyed(error);
    callback(error);
  }

  setCompression(enabled: boolean): this {
    this.sink.setCompression(enabled);
    return this;
  }

  override setEncoding(_encoding: BufferEncoding): this {
    throw new Error(
      'A tunnel socket carries bytes only; decode what it reads.',
    );
  }

  noteActivity(): void {
    this.touch();
  }

  setTimeout(ms: number, onTimeout?: () => void): this {
    this.idleTimeoutMs = ms;
    if (onTimeout) {
      if (ms === 0) this.removeListener('timeout', onTimeout);
      else this.once('timeout', onTimeout);
    }
    this.touch();
    return this;
  }

  setNoDelay(): this {
    return this;
  }

  setKeepAlive(): this {
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  private reportConsumed(): void {
    if (!this.creditOnRead || this.destroyed) return;
    const held = Math.max(0, this.readableLength - this.pendingReadBytes);
    const consumed = this.pushedBytes - held - this.reportedBytes;
    if (consumed <= 0) return;
    this.reportedBytes += consumed;
    this.sink.consumed(consumed);
  }

  private touch(): void {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0 || this.destroyed) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.emit('timeout');
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

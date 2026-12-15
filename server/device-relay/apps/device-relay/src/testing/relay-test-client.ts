import { generateKeyPairSync } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

import {
  DEVICE_RELAY_CONNECT_PATH,
  DEVICE_RELAY_TOKEN_TTL_MS,
  deviceRelaySubprotocols,
  parseDeviceRelayServerMessage,
  type DeviceRelayDeviceInfo,
  type DeviceRelayLiveShareGrant,
  type DeviceKind,
  type DeviceRelayServerMessage,
} from '@canopy/protocol/device-relay';
import { WebSocket, type ClientOptions, type RawData } from 'ws';

import type { Logger } from '../logger';
import { deviceIdForPublicKey, signDeviceRelayToken } from '../token';

export const TEST_TOKEN_SECRET = 'device-relay-test-secret-0123456789abcdef';
const DEFAULT_WAIT_MS = 3_000;

type ServerMessageType = DeviceRelayServerMessage['type'];
type ServerMessageOf<T extends ServerMessageType> = Extract<
  DeviceRelayServerMessage,
  { type: T }
>;

function isMessageOfType<T extends ServerMessageType>(
  message: DeviceRelayServerMessage,
  type: T,
): message is ServerMessageOf<T> {
  return message.type === type;
}

export interface LoggedEntry {
  level: 'info' | 'warn' | 'error';
  message: string;
  meta?: Record<string, unknown>;
}

export function createMemoryLogger(): Logger & { entries: LoggedEntry[] } {
  const entries: LoggedEntry[] = [];
  return {
    entries,
    info: (message, meta) => entries.push({ level: 'info', message, meta }),
    warn: (message, meta) => entries.push({ level: 'warn', message, meta }),
    error: (message, meta) => entries.push({ level: 'error', message, meta }),
  };
}

export function createTestDevice(name = 'Test device'): DeviceRelayDeviceInfo {
  const { publicKey } = generateKeyPairSync('ed25519');
  const rawKey = publicKey.export({ format: 'jwk' }).x;
  if (rawKey === undefined) throw new Error('Ed25519 JWK has no x');
  const deviceId = deviceIdForPublicKey(rawKey);
  if (deviceId === null) throw new Error('Could not derive a device ID');
  return {
    deviceId,
    name,
    platform: 'linux',
    appVersion: '1.0.0',
    publicKey: rawKey,
    acceptsRemoteControl: true,
  };
}

export function createTestToken(
  userId: string,
  deviceId: string,
  options: { expiresAt?: number; secret?: string; kind?: DeviceKind } = {},
): string {
  return signDeviceRelayToken(
    {
      v: 1,
      ...(options.kind === undefined ? {} : { kind: options.kind }),
      userId,
      deviceId,
      expiresAt: options.expiresAt ?? Date.now() + DEVICE_RELAY_TOKEN_TTL_MS,
    },
    options.secret ?? TEST_TOKEN_SECRET,
  );
}

/** A live-share viewer token (CAN-10166) for one grant. */
export function createLiveShareTestToken(
  userId: string,
  deviceId: string,
  liveShare: DeviceRelayLiveShareGrant,
  options: { expiresAt?: number; secret?: string } = {},
): string {
  return signDeviceRelayToken(
    {
      v: 2,
      userId,
      deviceId,
      expiresAt: options.expiresAt ?? Date.now() + DEVICE_RELAY_TOKEN_TTL_MS,
      kind: 'desktop',
      liveShare,
    },
    options.secret ?? TEST_TOKEN_SECRET,
  );
}

export interface CloseEvent {
  code: number;
  reason: string;
}

interface Waiter<T> {
  accept(item: T): boolean;
}

/** A real `ws` client with queued, type-filtered reads for assertions. */
export class RelayTestClient {
  readonly closed: Promise<CloseEvent>;
  private readonly messages: DeviceRelayServerMessage[] = [];
  private readonly binaries: Buffer[] = [];
  private readonly messageWaiters: Array<Waiter<DeviceRelayServerMessage>> = [];
  private readonly binaryWaiters: Array<Waiter<Buffer>> = [];
  private tcpSocket: Socket | null = null;

  private constructor(readonly socket: WebSocket) {
    socket.on('upgrade', (response: IncomingMessage) => {
      this.tcpSocket = response.socket;
    });
    socket.on('message', (data: RawData, isBinary: boolean) => {
      const bytes = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      if (isBinary) {
        this.deliver(this.binaryWaiters, this.binaries, bytes);
        return;
      }
      const message = parseDeviceRelayServerMessage(bytes.toString('utf8'));
      if (message === null) throw new Error('Relay sent an invalid message');
      this.deliver(this.messageWaiters, this.messages, message);
    });
    this.closed = new Promise((resolve) => {
      socket.on('close', (code: number, reason: Buffer) => {
        resolve({ code, reason: reason.toString('utf8') });
      });
    });
    socket.on('error', () => {
      // Surfaced through `closed` or the open promise.
    });
  }

  /**
   * Opens an upgraded socket offering `subprotocols` (by default the relay
   * protocol with `token`). Rejects with the HTTP status of a refused
   * upgrade as `UpgradeRefusedError`.
   */
  static open(
    port: number,
    options: ClientOptions & {
      path?: string;
      token?: string;
      subprotocols?: string[];
    } = {},
  ): Promise<RelayTestClient> {
    const {
      path = DEVICE_RELAY_CONNECT_PATH,
      token,
      subprotocols,
      ...clientOptions
    } = options;
    const offered =
      subprotocols ??
      (token === undefined ? [] : deviceRelaySubprotocols(token));
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}${path}`,
      offered,
      clientOptions,
    );
    return new Promise((resolve, reject) => {
      socket.once('unexpected-response', (_request, response) => {
        reject(new UpgradeRefusedError(response.statusCode ?? 0));
        socket.terminate();
      });
      const client = new RelayTestClient(socket);
      socket.once('open', () => resolve(client));
      socket.once('error', reject);
    });
  }

  static async connect(
    port: number,
    userId: string,
    device: DeviceRelayDeviceInfo,
    options: ClientOptions = {},
  ): Promise<{
    client: RelayTestClient;
    ready: ServerMessageOf<'ready'>;
  }> {
    const client = await RelayTestClient.open(port, {
      ...options,
      token: createTestToken(userId, device.deviceId, { kind: device.kind }),
    });
    client.sendHello(device);
    const ready = await client.next('ready');
    return { client, ready };
  }

  sendHello(device: DeviceRelayDeviceInfo, features?: string[]): void {
    this.sendJson({
      type: 'hello',
      device,
      ...(features === undefined ? {} : { features }),
    });
  }

  sendJson(message: unknown): void {
    this.socket.send(JSON.stringify(message));
  }

  sendBinary(frame: Uint8Array): void {
    this.socket.send(frame, { binary: true });
  }

  /** Stops reading from the TCP socket so the relay's send buffer grows. */
  pauseReading(): void {
    if (this.tcpSocket === null) throw new Error('Socket is not upgraded');
    this.tcpSocket.pause();
  }

  /** Writes bytes straight to the TCP socket, bypassing WebSocket framing. */
  writeRaw(bytes: Uint8Array): void {
    if (this.tcpSocket === null) throw new Error('Socket is not upgraded');
    this.tcpSocket.write(bytes);
  }

  resumeReading(): void {
    if (this.tcpSocket === null) throw new Error('Socket is not upgraded');
    this.tcpSocket.resume();
  }

  next<T extends ServerMessageType>(
    type: T,
    timeoutMs = DEFAULT_WAIT_MS,
  ): Promise<ServerMessageOf<T>> {
    return new Promise((resolve, reject) => {
      const queuedIndex = this.messages.findIndex((message) =>
        isMessageOfType(message, type),
      );
      const queued = this.messages[queuedIndex];
      if (queued !== undefined && isMessageOfType(queued, type)) {
        this.messages.splice(queuedIndex, 1);
        resolve(queued);
        return;
      }
      const timer = setTimeout(() => {
        const index = this.messageWaiters.indexOf(waiter);
        if (index >= 0) this.messageWaiters.splice(index, 1);
        reject(new Error(`Timed out waiting for a '${type}' message`));
      }, timeoutMs);
      const waiter: Waiter<DeviceRelayServerMessage> = {
        accept: (message) => {
          if (!isMessageOfType(message, type)) return false;
          clearTimeout(timer);
          resolve(message);
          return true;
        },
      };
      this.messageWaiters.push(waiter);
    });
  }

  nextBinary(timeoutMs = DEFAULT_WAIT_MS): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const queued = this.binaries.shift();
      if (queued !== undefined) {
        resolve(queued);
        return;
      }
      const timer = setTimeout(() => {
        const index = this.binaryWaiters.indexOf(waiter);
        if (index >= 0) this.binaryWaiters.splice(index, 1);
        reject(new Error('Timed out waiting for a binary frame'));
      }, timeoutMs);
      const waiter: Waiter<Buffer> = {
        accept: (frame) => {
          clearTimeout(timer);
          resolve(frame);
          return true;
        },
      };
      this.binaryWaiters.push(waiter);
    });
  }

  /** Messages of `type` received so far and not yet consumed. */
  pending<T extends ServerMessageType>(type: T): Array<ServerMessageOf<T>> {
    return this.messages.filter((message): message is ServerMessageOf<T> =>
      isMessageOfType(message, type),
    );
  }

  pendingBinaryCount(): number {
    return this.binaries.length;
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    this.socket.terminate();
    await this.closed;
  }

  private deliver<T>(waiters: Array<Waiter<T>>, queue: T[], item: T): void {
    const index = waiters.findIndex((waiter) => waiter.accept(item));
    if (index >= 0) {
      waiters.splice(index, 1);
      return;
    }
    queue.push(item);
  }
}

/** An upgrade the relay answered with an HTTP status instead of 101. */
export class UpgradeRefusedError extends Error {
  constructor(readonly status: number) {
    super(`Upgrade refused with HTTP ${status}`);
    this.name = 'UpgradeRefusedError';
  }
}

/** The HTTP status the relay refuses an upgrade with, or 101. */
export async function upgradeStatus(
  port: number,
  options: Parameters<typeof RelayTestClient.open>[1] = {},
): Promise<number> {
  try {
    const client = await RelayTestClient.open(port, options);
    await client.close();
    return 101;
  } catch (error) {
    if (error instanceof UpgradeRefusedError) return error.status;
    throw error;
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

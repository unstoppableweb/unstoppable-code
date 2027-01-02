import { deserialize, serialize } from 'node:v8';

export const EXECUTION_HOST_CHANNEL_ENV = 'CANOPY_EXECUTION_HOST_CHANNEL';
export const EXECUTION_HOST_STDIO_CHANNEL = 'stdio';
export const EXECUTION_HOST_IPC_CHANNEL = 'ipc';

const FRAME_MARKER = '\u001ecanopy-host:';
const NEWLINE = 0x0a;

export function encodeExecutionHostFrame(message: unknown): Buffer {
  return Buffer.from(
    `${FRAME_MARKER}${serialize(message).toString('base64')}\n`,
    'utf8',
  );
}

export const MAX_EXECUTION_HOST_FRAME_BYTES = 128 * 1024 * 1024;

const MARKER_BYTES = Buffer.from(FRAME_MARKER, 'utf8');

export class ExecutionHostFrameReader {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private mode: 'unknown' | 'frame' | 'other' | 'dropped' = 'unknown';

  constructor(
    private readonly onFrame: (message: unknown) => void,
    private readonly onOther: (bytes: Buffer) => void,
    private readonly onOversize: () => void = (): void => undefined,
    private readonly maxFrameBytes = MAX_EXECUTION_HOST_FRAME_BYTES,
    private readonly onCorrupt: () => void = (): void => undefined,
  ) {}

  push(chunk: Uint8Array): void {
    let bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    while (bytes.byteLength > 0) {
      const end = bytes.indexOf(NEWLINE);
      const piece = end < 0 ? bytes : bytes.subarray(0, end + 1);
      bytes = end < 0 ? Buffer.alloc(0) : bytes.subarray(end + 1);
      this.take(piece, end >= 0);
    }
  }

  end(): void {
    const frame = this.mode === 'frame';
    const rest = this.reset();
    if (rest.byteLength === 0) return;
    if (frame) this.onCorrupt();
    else this.onOther(rest);
  }

  private take(piece: Buffer, complete: boolean): void {
    if (this.mode === 'dropped' || this.mode === 'other') {
      if (this.mode === 'other') this.onOther(piece);
      if (complete) this.mode = 'unknown';
      return;
    }
    this.pending.push(piece);
    this.pendingBytes += piece.byteLength;
    if (
      this.mode === 'unknown' &&
      this.pendingBytes >= MARKER_BYTES.byteLength
    ) {
      const head = Buffer.concat(this.pending);
      if (!head.subarray(0, MARKER_BYTES.byteLength).equals(MARKER_BYTES)) {
        this.reset();
        if (!complete) this.mode = 'other';
        this.onOther(head);
        return;
      }
      this.mode = 'frame';
    }
    if (this.mode === 'frame' && this.pendingBytes > this.maxFrameBytes) {
      this.reset();
      if (!complete) this.mode = 'dropped';
      this.onOversize();
      return;
    }
    if (complete) this.line(this.reset());
  }

  private reset(): Buffer {
    const bytes = Buffer.concat(this.pending);
    this.pending = [];
    this.pendingBytes = 0;
    this.mode = 'unknown';
    return bytes;
  }

  private line(line: Buffer): void {
    const text = line.toString('utf8');
    if (!text.startsWith(FRAME_MARKER)) {
      this.onOther(line);
      return;
    }
    let message: unknown;
    try {
      message = deserialize(
        Buffer.from(text.slice(FRAME_MARKER.length).trimEnd(), 'base64'),
      );
    } catch {
      this.onCorrupt();
      return;
    }
    this.onFrame(message);
  }
}

export interface ExecutionHostChannel {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  once(event: 'message', listener: (event: { data: unknown }) => void): unknown;
}

export interface ConnectedExecutionHostChannel extends ExecutionHostChannel {
  exit(code: number): void;
  congested(): boolean;
  onceDrained(listener: () => void): void;
  onDisconnect(handler: () => void): void;
}

interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  once(event: 'message', listener: (event: { data: unknown }) => void): unknown;
}

function isParentPort(value: unknown): value is ParentPortLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'postMessage') === 'function' &&
    typeof Reflect.get(value, 'on') === 'function' &&
    typeof Reflect.get(value, 'once') === 'function'
  );
}

export const EXECUTION_HOST_CHANNEL_HIGH_WATER_BYTES = 1024 * 1024;

export function createStdioExecutionHostChannel(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  exitProcess: (code: number) => void,
  highWaterBytes = EXECUTION_HOST_CHANNEL_HIGH_WATER_BYTES,
): ConnectedExecutionHostChannel {
  const listeners = new Set<(event: { data: unknown }) => void>();
  const queued: Buffer[] = [];
  let queuedBytes = 0;
  const drained: (() => void)[] = [];
  let blocked = false;
  let failed = false;
  let exitCode: number | undefined;
  let exiting = false;
  let disconnect: (() => void) | undefined;
  let disconnected = false;
  const lost = (): void => {
    if (disconnected) return;
    disconnected = true;
    if (disconnect) disconnect();
    else exitProcess(0);
  };
  const reader = new ExecutionHostFrameReader(
    (data) => {
      for (const listener of Array.from(listeners)) listener({ data });
    },
    () => undefined,
    undefined,
    undefined,
    lost,
  );
  const flush = (): void => {
    while (!blocked && !failed) {
      const frame = queued.shift();
      if (!frame) break;
      queuedBytes -= frame.byteLength;
      blocked = !output.write(frame);
    }
    if ((queued.length === 0 && !blocked) || failed)
      for (const listener of drained.splice(0)) listener();
    if (exiting || exitCode === undefined) return;
    if (queued.length > 0 && !failed) return;
    const code = exitCode;
    if (failed) {
      exiting = true;
      exitProcess(code);
    } else if (!blocked) {
      exiting = true;
      output.write('', () => exitProcess(code));
    }
  };
  input.on('data', (chunk: Buffer) => reader.push(chunk));
  input.once('end', lost);
  input.once('close', lost);
  input.on('error', lost);
  output.on('drain', () => {
    blocked = false;
    flush();
  });
  output.on('error', () => {
    failed = true;
    queued.length = 0;
    queuedBytes = 0;
    lost();
    flush();
  });

  const channel: ConnectedExecutionHostChannel = {
    postMessage(message: unknown): void {
      if (failed || exitCode !== undefined) return;
      const frame = encodeExecutionHostFrame(message);
      queued.push(frame);
      queuedBytes += frame.byteLength;
      flush();
    },
    on(_event, listener) {
      listeners.add(listener);
      return channel;
    },
    once(_event, listener) {
      const once = (event: { data: unknown }): void => {
        listeners.delete(once);
        listener(event);
      };
      listeners.add(once);
      return channel;
    },
    exit(code: number): void {
      exitCode ??= code;
      flush();
    },
    onDisconnect(handler: () => void): void {
      disconnect = handler;
    },
    congested: () => queuedBytes >= highWaterBytes,
    onceDrained(listener: () => void): void {
      if ((queued.length === 0 && !blocked) || failed) listener();
      else drained.push(listener);
    },
  };
  return channel;
}

export interface NodeIpcProcessLike {
  send(message: unknown, callback?: (error: Error | null) => void): boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  once(event: 'disconnect', listener: () => void): unknown;
}

const NODE_IPC_CONGESTION_PENDING = 64;

const NODE_IPC_EXIT_FLUSH_MS = 5000;

export function createNodeIpcExecutionHostChannel(
  ipc: NodeIpcProcessLike,
  exitProcess: (code: number) => void,
): ConnectedExecutionHostChannel {
  const listeners = new Set<(event: { data: unknown }) => void>();
  const drained: (() => void)[] = [];
  let pendingSends = 0;
  let congestedFlag = false;
  let failed = false;
  let exitCode: number | undefined;
  let exiting = false;
  let disconnect: (() => void) | undefined;
  let disconnected = false;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  const isCongested = (): boolean =>
    !failed && (congestedFlag || pendingSends >= NODE_IPC_CONGESTION_PENDING);

  const settle = (): void => {
    if (!isCongested()) {
      for (const listener of drained.splice(0)) listener();
    }
    if (exiting || exitCode === undefined) return;
    if (pendingSends > 0 && !failed) return;
    exiting = true;
    clearTimeout(flushTimer);
    exitProcess(exitCode);
  };

  const lost = (): void => {
    if (disconnected) return;
    disconnected = true;
    failed = true;
    if (disconnect) disconnect();
    else if (!exiting) {
      exiting = true;
      exitProcess(exitCode ?? 1);
    }
    settle();
  };

  ipc.on('message', (data: unknown) => {
    for (const listener of Array.from(listeners)) listener({ data });
  });
  ipc.once('disconnect', lost);

  const channel: ConnectedExecutionHostChannel = {
    postMessage(message: unknown): void {
      if (failed || exitCode !== undefined) return;
      pendingSends += 1;
      try {
        const belowHighWater = ipc.send(message, (error) => {
          pendingSends = Math.max(0, pendingSends - 1);
          if (pendingSends === 0) congestedFlag = false;
          if (error) failed = true;
          settle();
        });
        if (!belowHighWater) congestedFlag = true;
      } catch {
        pendingSends = Math.max(0, pendingSends - 1);
        failed = true;
        settle();
      }
    },
    on(_event, listener) {
      listeners.add(listener);
      return channel;
    },
    once(_event, listener) {
      const once = (event: { data: unknown }): void => {
        listeners.delete(once);
        listener(event);
      };
      listeners.add(once);
      return channel;
    },
    exit(code: number): void {
      exitCode ??= code;
      if (pendingSends > 0 && !failed && !exiting && !flushTimer) {
        flushTimer = setTimeout(() => {
          if (exiting) return;
          exiting = true;
          exitProcess(exitCode ?? code);
        }, NODE_IPC_EXIT_FLUSH_MS);
        flushTimer.unref();
      }
      settle();
    },
    onDisconnect(handler: () => void): void {
      disconnect = handler;
    },
    congested: isCongested,
    onceDrained(listener: () => void): void {
      if (!isCongested()) listener();
      else drained.push(listener);
    },
  };
  return channel;
}

let nodeIpcChannel: ConnectedExecutionHostChannel | undefined;

export function connectExecutionHostChannel():
  | ConnectedExecutionHostChannel
  | undefined {
  const parentPort: unknown = Reflect.get(process, 'parentPort');
  if (isParentPort(parentPort)) {
    return {
      postMessage: (message) => parentPort.postMessage(message),
      on: (event, listener) => parentPort.on(event, listener),
      once: (event, listener) => parentPort.once(event, listener),
      exit: (code) => process.exit(code),
      onDisconnect: () => undefined,
      congested: () => false,
      onceDrained: (listener) => listener(),
    };
  }
  if (nodeIpcChannel) return nodeIpcChannel;
  const channelMode = process.env[EXECUTION_HOST_CHANNEL_ENV];
  if (channelMode === EXECUTION_HOST_STDIO_CHANNEL)
    return createStdioExecutionHostChannel(
      process.stdin,
      process.stdout,
      (code) => process.exit(code),
    );
  if (
    channelMode === EXECUTION_HOST_IPC_CHANNEL &&
    typeof process.send === 'function'
  ) {
    delete process.env[EXECUTION_HOST_CHANNEL_ENV];
    const ipc: NodeIpcProcessLike = {
      send(
        message: unknown,
        callback?: (error: Error | null) => void,
      ): boolean {
        return (
          process.send?.(message, undefined, undefined, callback) !== false
        );
      },
      on(event, listener): unknown {
        return process.on(event, listener);
      },
      once(event, listener): unknown {
        return process.once(event, listener);
      },
    };
    nodeIpcChannel = createNodeIpcExecutionHostChannel(ipc, (code) =>
      process.exit(code),
    );
    return nodeIpcChannel;
  }
  return undefined;
}

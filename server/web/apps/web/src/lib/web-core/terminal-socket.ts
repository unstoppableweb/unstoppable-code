import 'server-only';
import type { CoreSessionTerminalAttach } from '@/lib/cloud/core-wire';

export type TerminalSocketEvent =
  | {
      readonly kind: 'output';
      readonly fromOffset: number;
      readonly data: Uint8Array;
      readonly truncatedBefore: boolean;
    }
  | {
      readonly kind: 'exit';
      readonly code: number | null;
      readonly signal: string | null;
      readonly offset: number;
    };

const MAX_QUEUED_BYTES = 4 * 1024 * 1024;

const CLOSE_GRACE_MS = 5_000;

export interface TerminalSocket {
  readonly opened: Promise<void>;
  events(): AsyncGenerator<TerminalSocketEvent>;
  readonly endOffset: number;
  send(data: Uint8Array<ArrayBuffer> | string): boolean;
  handled(timeoutMs: number): Promise<boolean>;
  close(): void;
}

function jsonItem(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value))
      : null;
  } catch {
    return null;
  }
}

export function openTerminalSocket(
  attach: Pick<CoreSessionTerminalAttach, 'url' | 'protocol' | 'token'>,
  query: {
    readonly fromOffset: number;
    readonly maxReplayBytes?: number;
    readonly ack?: boolean;
  },
  WebSocketImpl: typeof WebSocket = WebSocket,
): TerminalSocket {
  const url = new URL(attach.url);
  url.searchParams.set('fromOffset', String(query.fromOffset));
  if (query.maxReplayBytes !== undefined)
    url.searchParams.set('maxReplayBytes', String(query.maxReplayBytes));
  if (query.ack === true) url.searchParams.set('ack', '1');
  const socket = new WebSocketImpl(url, [attach.protocol, attach.token]);
  socket.binaryType = 'arraybuffer';

  const queue: TerminalSocketEvent[] = [];
  let queuedBytes = 0;
  let truncated = false;
  let closed = false;
  let exited = false;
  let endOffset = 0;
  let acks = false;
  let unacked = 0;
  const waiting: (() => void)[] = [];
  const settle = (): void => {
    unacked = 0;
    for (const resolve of waiting.splice(0)) resolve();
  };
  let wake: (() => void) | null = null;
  const notify = (): void => {
    wake?.();
    wake = null;
  };
  const push = (event: TerminalSocketEvent): void => {
    queue.push(event);
    if (event.kind === 'output') queuedBytes += event.data.byteLength;
    if (queuedBytes > MAX_QUEUED_BYTES) socket.close();
    notify();
  };

  let attached: () => void = () => undefined;
  const opened = new Promise<void>((resolve, reject) => {
    attached = resolve;
    socket.addEventListener(
      'close',
      () => reject(new Error('The terminal socket closed before it opened.')),
      { once: true },
    );
  });
  opened.catch(() => {});

  socket.addEventListener('message', (event: MessageEvent<unknown>) => {
    const { data } = event;
    if (data instanceof ArrayBuffer) {
      if (data.byteLength < 8) return;
      const fromOffset = Number(new DataView(data).getBigUint64(0));
      endOffset = Math.max(endOffset, fromOffset + data.byteLength - 8);
      push({
        kind: 'output',
        fromOffset,
        data: new Uint8Array(data, 8),
        truncatedBefore: truncated,
      });
      truncated = false;
      return;
    }
    if (typeof data !== 'string') return;
    const item = jsonItem(data);
    if (item?.type === 'attached') {
      truncated = item.truncatedBefore === true;
      acks = item.acks === true;
      exited ||= item.status === 'exited';
      if (typeof item.endOffset === 'number')
        endOffset = Math.max(endOffset, item.endOffset);
      attached();
    } else if (item?.type === 'ack') {
      unacked = Math.max(0, unacked - 1);
      if (unacked === 0) settle();
    } else if (item?.type === 'exit' && typeof item.offset === 'number') {
      exited = true;
      push({
        kind: 'exit',
        code: typeof item.code === 'number' ? item.code : null,
        signal: typeof item.signal === 'string' ? item.signal : null,
        offset: item.offset,
      });
    }
  });
  socket.addEventListener('close', () => {
    closed = true;
    settle();
    notify();
  });

  return {
    opened,
    get endOffset() {
      return endOffset;
    },
    async *events() {
      try {
        for (;;) {
          const event = queue.shift();
          if (event !== undefined) {
            if (event.kind === 'output') queuedBytes -= event.data.byteLength;
            yield event;
            continue;
          }
          if (closed) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      } finally {
        socket.close();
      }
    },
    send(data) {
      if (exited || socket.readyState !== WebSocketImpl.OPEN) return false;
      socket.send(data);
      if (acks) unacked += 1;
      return true;
    },
    handled(timeoutMs) {
      if (unacked === 0) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        let late = false;
        const timer = setTimeout(() => {
          late = true;
          socket.close();
          setTimeout(() => resolve(false), CLOSE_GRACE_MS);
        }, timeoutMs);
        waiting.push(() => {
          clearTimeout(timer);
          resolve(!late);
        });
      });
    },
    close() {
      socket.close();
    },
  };
}

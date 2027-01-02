import {
  parseCanopyJsonRpcMessage,
  type CanopyErrorPayload,
  type CanopyJsonRpcMessage,
} from '@canopy/protocol/canopy-core';

import { CanopyTransportError } from './errors';
import { canopyLostReply, markCanopyPreWriteRefusal } from './lost-reply';
import type { CanopyByteChannel, CanopyFramedConnection } from './types';

export interface CanopyHttpConnectOptions {
  readonly endpoint: string;
  readonly fetch: (path: string, init?: RequestInit) => Promise<Response>;
  readonly signal?: AbortSignal;
}

const CLOSED: CanopyErrorPayload = {
  kind: 'cancelled',
  message: 'The connection was closed.',
  retry: { kind: 'never' },
};

const STATUS_KINDS: ReadonlyMap<number, CanopyErrorPayload['kind']> = new Map([
  [401, 'unauthenticated'],
  [403, 'permission_denied'],
  [404, 'not_found'],
  [429, 'resource_exhausted'],
]);

function statusError(status: number): CanopyErrorPayload {
  const kind =
    STATUS_KINDS.get(status) ?? (status >= 500 ? 'unavailable' : 'internal');
  return {
    kind,
    message: `The web core answered HTTP ${status}.`,
    retry:
      kind === 'unavailable' ? { kind: 'same_request' } : { kind: 'never' },
  };
}

function failsOnlyTheRequest(status: number): boolean {
  return status === 429 || status >= 500;
}

const MAX_FAILED_IN_ROW = 5;

const MAX_RETRY_DELAY_MS = 86_400_000;

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after')?.trim();
  if (!header) return undefined;
  const ms = /^\d+$/.test(header)
    ? Number(header) * 1000
    : Date.parse(header) - Date.now();
  if (!Number.isFinite(ms)) return undefined;
  return Math.min(Math.max(0, Math.round(ms)), MAX_RETRY_DELAY_MS);
}

function gatewayError(response: Response): CanopyErrorPayload {
  const delayMs = retryAfterMs(response);
  return {
    ...statusError(response.status),
    retry:
      delayMs === undefined
        ? { kind: 'same_request' }
        : { kind: 'same_request', delayMs },
  };
}

const UNREACHABLE: CanopyErrorPayload = {
  kind: 'unavailable',
  message: 'The web core is unreachable.',
  retry: { kind: 'same_request' },
};

const NOT_SERVED: CanopyErrorPayload = {
  kind: 'unavailable',
  message: 'This deployment does not serve the web core.',
  retry: { kind: 'never' },
};

const NO_RESPONSE: CanopyErrorPayload = {
  kind: 'unavailable',
  message: 'The web core did not answer this request.',
  retry: { kind: 'same_request' },
};

const JSON_HEADERS = { 'content-type': 'application/json' };
const PUSH_RETRY_MS = 1_000;
const PUSH_MAX_RETRY_MS = 8_000;
const PUSH_IDLE_MS = 60_000;

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

function sseFrame(frame: string): { id?: string; data?: string } {
  const values = (name: string): string[] =>
    frame
      .split('\n')
      .filter((line) => line.startsWith(`${name}:`))
      .map((line) => line.slice(name.length + 1).replace(/^ /, ''));
  const [id] = values('id');
  const data = values('data');
  return { id, data: data.length > 0 ? data.join('\n') : undefined };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readJson(
  response: Response,
  signal: AbortSignal | undefined,
): Promise<{ readonly json: unknown } | CanopyErrorPayload> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    return signal?.aborted ? CLOSED : UNREACHABLE;
  }
  return { json: parseJson(text) };
}

export async function connectCanopyHttp(
  options: CanopyHttpConnectOptions,
): Promise<CanopyFramedConnection> {
  const response = await options
    .fetch(options.endpoint, { method: 'POST', signal: options.signal })
    .catch(() => null);
  if (!response)
    throw new CanopyTransportError(
      options.signal?.aborted ? CLOSED : UNREACHABLE,
    );
  if (response.status === 501) throw new CanopyTransportError(NOT_SERVED);
  if (!response.ok)
    throw new CanopyTransportError(statusError(response.status));
  const read = await readJson(response, options.signal);
  if (!('json' in read)) throw new CanopyTransportError(read);
  const body = read.json;
  const connectionId: unknown =
    typeof body === 'object' && body !== null
      ? Reflect.get(body, 'connectionId')
      : null;
  if (typeof connectionId !== 'string' || connectionId.length === 0)
    throw new CanopyTransportError({
      kind: 'internal',
      message: 'The web core returned no connection.',
      retry: { kind: 'never' },
    });
  const connection = new HttpConnection(connectionId, options);
  if (options.signal?.aborted) {
    connection.close();
    throw new CanopyTransportError(CLOSED);
  }
  return connection;
}

class HttpConnection implements CanopyFramedConnection {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly path: string;
  private readonly inbox: CanopyJsonRpcMessage[] = [];
  private readonly waiters: {
    resolve: (message: CanopyJsonRpcMessage) => void;
    reject: (error: CanopyTransportError) => void;
  }[] = [];
  private reason: CanopyErrorPayload = CLOSED;
  private pushUnreachable = false;
  private lastPostLost = false;
  private failedInRow = 0;

  constructor(
    readonly connectionId: string,
    private readonly options: CanopyHttpConnectOptions,
  ) {
    this.path = `${options.endpoint}/${encodeURIComponent(connectionId)}`;
    options.signal?.addEventListener('abort', () => this.close(), {
      once: true,
      signal: this.signal,
    });
    void this.listen();
  }

  private async listen(): Promise<void> {
    let lastEventId = '';
    let delayMs = PUSH_RETRY_MS;
    while (!this.signal.aborted) {
      const response = await this.options
        .fetch(`${this.path}/events`, {
          headers: {
            accept: 'text/event-stream',
            ...(lastEventId ? { 'last-event-id': lastEventId } : {}),
          },
          signal: this.signal,
        })
        .catch(() => null);
      if (this.signal.aborted) return;
      this.pushUnreachable = response === null;
      const streaming =
        response?.ok === true &&
        response.headers.get('content-type')?.includes('text/event-stream') ===
          true;
      if (response && !streaming) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status < 500 && response.status !== 429) return;
      } else if (response?.body) {
        lastEventId = await this.readPushes(response.body, lastEventId);
        delayMs = PUSH_RETRY_MS;
      }
      await pause(delayMs, this.signal);
      delayMs = Math.min(delayMs * 2, PUSH_MAX_RETRY_MS);
    }
  }

  private async readPushes(
    body: ReadableStream<Uint8Array>,
    lastEventId: string,
  ): Promise<string> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let seen = lastEventId;
    let idle: ReturnType<typeof setTimeout> | undefined;
    try {
      for (;;) {
        clearTimeout(idle);
        idle = setTimeout(() => {
          reader.cancel().catch(() => undefined);
        }, PUSH_IDLE_MS);
        const chunk = await reader.read();
        if (chunk.done || this.signal.aborted) return seen;
        buffer = (
          buffer + decoder.decode(chunk.value, { stream: true })
        ).replace(/\r\n|\r(?!$)/g, '\n');
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const { id, data } = sseFrame(buffer.slice(0, end));
          buffer = buffer.slice(end + 2);
          if (data === undefined) continue;
          const parsed = parseCanopyJsonRpcMessage(parseJson(data));
          if (!parsed.success) {
            this.finish(parsed.error);
            return seen;
          }
          if (id !== undefined) seen = id;
          this.deliver(parsed.message);
        }
      }
    } catch {
      return seen;
    } finally {
      clearTimeout(idle);
      reader.releaseLock();
    }
  }

  private deliver(message: CanopyJsonRpcMessage): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(message);
    else this.inbox.push(message);
  }

  send(
    message: CanopyJsonRpcMessage,
    options?: Parameters<CanopyFramedConnection['send']>[1],
  ): Promise<void> {
    if (this.signal.aborted)
      return Promise.reject(
        markCanopyPreWriteRefusal(new CanopyTransportError(this.reason)),
      );
    try {
      options?.beforeWrite?.();
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error('Request dispatch failed.'),
      );
    }
    void this.post(
      message,
      options?.headers,
      options?.background === true,
      options?.keepalive === true,
    );
    return Promise.resolve();
  }

  private async post(
    message: CanopyJsonRpcMessage,
    headers?: Readonly<Record<string, string>>,
    background = false,
    keepalive = false,
  ): Promise<void> {
    const response = await this.options
      .fetch(this.path, {
        method: 'POST',
        headers: { ...headers, ...JSON_HEADERS },
        body: JSON.stringify(message),
        ...(keepalive ? { keepalive: true } : { signal: this.signal }),
      })
      .catch(() => null);
    if (this.signal.aborted) return;
    if (!response) {
      if (!background) {
        if (this.pushUnreachable || this.lastPostLost)
          return this.finish(UNREACHABLE);
        this.lastPostLost = true;
      }
      if ('id' in message && 'method' in message)
        this.deliver(canopyLostReply(message.id, NO_RESPONSE));
      return;
    }
    if (!background) this.lastPostLost = false;
    if (!response.ok && failsOnlyTheRequest(response.status)) {
      void response.body?.cancel().catch(() => undefined);
      if (!background && (this.failedInRow += 1) >= MAX_FAILED_IN_ROW)
        return this.finish(gatewayError(response));
      if ('id' in message && 'method' in message)
        this.deliver(canopyLostReply(message.id, gatewayError(response)));
      return;
    }
    if (!response.ok) return this.finish(statusError(response.status));
    if (!background) this.failedInRow = 0;
    if (response.status === 202) return;
    const read = await readJson(response, this.signal);
    if (this.signal.aborted) return;
    if (!('json' in read)) return this.finish(read);
    const parsed = parseCanopyJsonRpcMessage(read.json);
    if (!parsed.success) return this.finish(parsed.error);
    this.deliver(parsed.message);
  }

  receive(options?: {
    readonly signal?: AbortSignal;
  }): Promise<CanopyJsonRpcMessage> {
    const queued = this.inbox.shift();
    if (queued) return Promise.resolve(queued);
    if (this.signal.aborted)
      return Promise.reject(
        markCanopyPreWriteRefusal(new CanopyTransportError(this.reason)),
      );
    if (options?.signal?.aborted)
      return Promise.reject(new CanopyTransportError(CLOSED));
    return new Promise((resolve, reject) => {
      const cancel = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new CanopyTransportError(CLOSED));
      };
      const settle = (): void =>
        options?.signal?.removeEventListener('abort', cancel);
      const waiter = {
        resolve: (message: CanopyJsonRpcMessage): void => {
          settle();
          resolve(message);
        },
        reject: (error: CanopyTransportError): void => {
          settle();
          reject(error);
        },
      };
      this.waiters.push(waiter);
      options?.signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  openChannel(): Promise<CanopyByteChannel> {
    return Promise.reject(
      new CanopyTransportError({
        kind: 'capability_unavailable',
        message: 'Byte channels are not available over HTTP.',
        retry: { kind: 'never' },
      }),
    );
  }

  onChannel(): () => void {
    return () => undefined;
  }

  close(error?: CanopyErrorPayload): void {
    if (this.signal.aborted) return;
    void this.options
      .fetch(this.path, { method: 'DELETE' })
      .catch(() => undefined);
    this.finish(error ?? CLOSED);
  }

  private finish(reason: CanopyErrorPayload): void {
    if (this.signal.aborted) return;
    this.reason = reason;
    this.controller.abort(new CanopyTransportError(reason));
    this.waiters
      .splice(0)
      .forEach((waiter) => waiter.reject(new CanopyTransportError(reason)));
  }
}

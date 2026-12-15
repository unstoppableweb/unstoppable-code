import {
  createCloudAccountAuthorizationPort,
  type CloudAccountAuthority,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  MEMORY_SYNC_ROUTES,
  MEMORY_SYNC_ACCOUNT_HEADER,
  MEMORY_SYNC_PROTOCOL_HEADER,
  MEMORY_SYNC_PROTOCOL_VERSION,
  MEMORY_SYNC_REALTIME_EVENT_TYPE,
} from '@canopy/protocol/memory-sync';
import type {
  MemorySyncHttp,
  MemorySyncHttpResponse,
} from '@canopy/memory-store/sync/transport';
const STREAM_RETRY_INITIAL_MS = 5000;
const STREAM_RETRY_MAX_MS = 300000;
export interface ParsedSseEvent {
  event: string | null;
  data: string;
  id: string | null;
}

/**
 * Parse all complete SSE frames from `buffer`, returning the parsed events plus
 * any trailing partial frame to carry into the next read. Frames are separated
 * by a blank line (`\n\n`); `data:` lines are joined with `\n`; comment lines
 * (leading `:`) are ignored.
 */
export function parseSseEvents(buffer: string): {
  events: ParsedSseEvent[];
  remainder: string;
} {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const frames = normalized.split('\n\n');
  // The final segment is an incomplete frame unless the buffer ended on `\n\n`
  // (in which case it is an empty string and yields no event).
  const remainder = frames.pop() ?? '';
  const events: ParsedSseEvent[] = [];

  for (const frame of frames) {
    if (frame.length === 0) {
      continue;
    }
    let event: string | null = null;
    let id: string | null = null;
    const dataLines: string[] = [];
    for (const rawLine of frame.split('\n')) {
      if (rawLine.length === 0 || rawLine.startsWith(':')) {
        continue;
      }
      const colon = rawLine.indexOf(':');
      const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
      let value = colon === -1 ? '' : rawLine.slice(colon + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
      if (field === 'event') {
        event = value;
      } else if (field === 'data') {
        dataLines.push(value);
      } else if (field === 'id') {
        id = value;
      }
    }
    if (dataLines.length > 0 || event !== null) {
      events.push({ event, id, data: dataLines.join('\n') });
    }
  }

  return { events, remainder };
}
function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (header === null) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

/** The body as text, refusing one longer than `maxBytes`. */
async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error('The memory sync response is too large');
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('The memory sync response is too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One account generation's Cloud connection for the sync engine. */
export interface SyncCloudConnection {
  readonly cloudHttp: MemorySyncHttp;
  openMemorySyncNudgeStream(onNudge: () => void): { stop: () => void };
  close(): void;
}

// Sync needs the device session headers and streaming responses. Use the
// authority's one-shot header leases, including for SSE reconnects.
export function syncCloud(
  authority: CloudAccountAuthority,
  baseUrl: string,
  accountId: string,
  generation: number,
): SyncCloudConnection {
  const port = createCloudAccountAuthorizationPort(authority);
  const lifetime = new AbortController();
  const close = (): void => {
    lifetime.abort();
    port.dispose();
  };
  async function send(path: string, options: RequestInit): Promise<Response> {
    // Taken before the request: a 401 that lands after a newer account
    // verification is stale and must not expire the shared session.
    const probe = authority.beginProbe();
    const lease = await port.lease(
      generation,
      (read) =>
        read.kind === 'ok' && !read.guest && read.accountId === accountId,
    );
    const headers = new Headers(options.headers);
    try {
      lease.apply(headers);
      const response = await fetch(baseUrl + path, {
        ...options,
        headers,
        redirect: 'error',
        signal: options.signal
          ? AbortSignal.any([options.signal, lifetime.signal])
          : lifetime.signal,
      });
      if (response.status === 401) {
        void response.body?.cancel().catch(() => undefined);
        await authority.recordCredentialRejected(generation, 'rejected', probe);
        throw new Error('Memory sync account expired');
      }
      return response;
    } finally {
      lease.release();
    }
  }
  const cloudHttp: MemorySyncHttp = async (request) => {
    const timeout = AbortSignal.timeout(request.timeoutMs);
    const signal =
      request.signal === undefined
        ? timeout
        : AbortSignal.any([timeout, request.signal]);
    const response = await send(request.path, {
      method: request.method,
      headers: {
        Accept: 'application/json',

        ...(request.body === undefined
          ? {}
          : { 'Content-Type': 'application/json' }),
        ...request.headers,
      },
      ...(request.body === undefined ? {} : { body: request.body }),
      signal,
    });
    const text = await readCapped(response, request.maxResponseBytes);
    let body: unknown;
    try {
      body = text.length > 0 ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    const answer: MemorySyncHttpResponse = { status: response.status, body };
    const after = retryAfterMs(response);
    return after === undefined ? answer : { ...answer, retryAfterMs: after };
  };

  /**
   * The `memory.scope` nudge stream (design §9.4): every signal asks the engine
   * to pull. A 404 or 403 ends it quietly; the engine's periodic pull covers
   * that. A 401 is recorded against the credential and retried with backoff
   * until the account change resets the engine. Never throws.
   */
  function openMemorySyncNudgeStream(onNudge: () => void): {
    stop: () => void;
  } {
    const controller = new AbortController();
    let lastEventId: string | null = null;
    const delay = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        const onAbort = (): void => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          controller.signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        timer.unref();
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
    const consume = async (body: ReadableStream<Uint8Array>): Promise<void> => {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          buffer += decoder.decode(value, { stream: true });
          const { events, remainder } = parseSseEvents(buffer);
          if (remainder.length > 65536) {
            await reader.cancel();
            return;
          }
          buffer = remainder;
          for (const event of events) {
            if (event.id !== null) lastEventId = event.id;
            if (event.event === MEMORY_SYNC_REALTIME_EVENT_TYPE) onNudge();
          }
        }
      } finally {
        reader.releaseLock();
      }
    };
    const run = async (): Promise<void> => {
      let attempt = 0;
      while (!controller.signal.aborted) {
        try {
          const response = await send(MEMORY_SYNC_ROUTES.stream(), {
            headers: {
              Accept: 'text/event-stream',

              [MEMORY_SYNC_PROTOCOL_HEADER]: String(
                MEMORY_SYNC_PROTOCOL_VERSION,
              ),
              [MEMORY_SYNC_ACCOUNT_HEADER]: accountId,
              ...(lastEventId === null ? {} : { 'Last-Event-ID': lastEventId }),
            },
            signal: controller.signal,
          });
          if ([401, 403, 404].includes(response.status)) return;
          if (response.ok && response.body !== null) {
            attempt = 0;
            // A fresh connection may have missed signals: pull once.
            onNudge();
            await consume(response.body);
          } else await response.body?.cancel();
        } catch {
          if (controller.signal.aborted || lifetime.signal.aborted) return;
        }
        await delay(
          Math.min(STREAM_RETRY_INITIAL_MS * 2 ** attempt, STREAM_RETRY_MAX_MS),
        );
        attempt += 1;
      }
    };
    void run();
    return {
      stop: (): void => {
        controller.abort();
      },
    };
  }

  return { cloudHttp, openMemorySyncNudgeStream, close };
}

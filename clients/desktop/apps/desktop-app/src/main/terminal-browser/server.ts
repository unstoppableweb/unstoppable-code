import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type {
  PlatformEndpointListener,
  PlatformUnixSocketAddress,
} from '@canopy/core-runtime';
import { extractDesktopIntegrationToken } from '@canopy/desktop-shared/lib/desktop-integration-transport';
import { duplexFromByteStream } from './byte-stream-duplex';
import type { TerminalBrowserAnswer } from './routing';
import type {
  TerminalBrowserTokens,
  TerminalBrowserTokenClaims,
} from './token';

export const TERMINAL_BROWSER_ROUTE = '/terminal/browser-open';

export const TERMINAL_BROWSER_SHIM_REPLY_TIMEOUT_MS = 45_000;

export const TERMINAL_BROWSER_MAX_BODY_BYTES = 64 * 1024;
const REQUEST_DEADLINE_MS = 5_000;
const CONNECTION_LIFETIME_MS = 40_000;
const LEDGER_TTL_MS = 5 * 60_000;
const LEDGER_MAX_ENTRIES = 256;
const LEDGER_RETRY_WINDOW_MS =
  2 * TERMINAL_BROWSER_SHIM_REPLY_TIMEOUT_MS + REQUEST_DEADLINE_MS;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{1,128}$/;

export interface TerminalBrowserServerDeps {
  readonly tokens: TerminalBrowserTokens;
  readonly route: (
    target: TerminalBrowserTokenClaims | null,
    url: unknown,
  ) => Promise<TerminalBrowserAnswer>;
}

export interface TerminalBrowserServer {
  close(): Promise<void>;
}

function createRequestLedger(): (
  key: string,
  retry: boolean,
  run: () => Promise<TerminalBrowserAnswer>,
) => Promise<TerminalBrowserAnswer> {
  const entries = new Map<
    string,
    { at: number; settled: boolean; answer: Promise<TerminalBrowserAnswer> }
  >();
  return (key, retry, run) => {
    const now = Date.now();
    for (const [entryKey, entry] of entries) {
      if (entry.settled && now - entry.at > LEDGER_TTL_MS)
        entries.delete(entryKey);
    }
    const existing = entries.get(key);
    if (existing) return existing.answer;
    if (retry)
      return Promise.resolve({ status: 200, target: 'in-app-unconfirmed' });
    if (entries.size >= LEDGER_MAX_ENTRIES) {
      const expired = [...entries].find(
        ([, entry]) => entry.settled && now - entry.at > LEDGER_RETRY_WINDOW_MS,
      );
      if (expired === undefined) return Promise.resolve({ status: 503 });
      entries.delete(expired[0]);
    }
    const entry = {
      at: now,
      settled: false,
      answer: run().catch((): TerminalBrowserAnswer => ({ status: 500 })),
    };
    void entry.answer.then(() => {
      entry.settled = true;
    });
    entries.set(key, entry);
    return entry.answer;
  };
}

function headerValue(
  request: IncomingMessage,
  name: string,
): string | undefined {
  const value = request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function readBody(request: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > TERMINAL_BROWSER_MAX_BODY_BYTES) {
        chunks.length = 0;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    request.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.once('error', reject);
  });
}

function parseRequest(
  text: string,
): { requestId: string; retry: boolean; url: unknown } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const requestId: unknown = Reflect.get(parsed, 'requestId');
  if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId))
    return null;
  const attempt: unknown = Reflect.get(parsed, 'attempt');
  if (attempt !== undefined && attempt !== 1 && attempt !== 2) return null;
  return {
    requestId,
    retry: attempt === 2,
    url: Reflect.get(parsed, 'url'),
  };
}

function respond(
  response: ServerResponse,
  status: number,
  body?: object,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    Connection: 'close',
    ...headers,
  });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

export function serveTerminalBrowserRequests(
  listener: PlatformEndpointListener<PlatformUnixSocketAddress>,
  deps: TerminalBrowserServerDeps,
): TerminalBrowserServer {
  const ledger = createRequestLedger();
  const requestDeadlines = new WeakMap<object, ReturnType<typeof setTimeout>>();
  const server = createServer(
    { maxHeaderSize: 8 * 1024 },
    (request, response) => {
      void handle(request, response).catch(() => {
        if (!response.headersSent) respond(response, 500);
      });
    },
  );
  server.keepAliveTimeout = 0;

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (request.url !== TERMINAL_BROWSER_ROUTE) {
      request.resume();
      respond(response, 404);
      return;
    }
    if (request.method !== 'POST') {
      request.resume();
      respond(response, 405, undefined, { Allow: 'POST' });
      return;
    }
    const token = extractDesktopIntegrationToken((name) =>
      headerValue(request, name),
    );
    if (token === null) {
      request.resume();
      respond(response, 401);
      return;
    }
    const target = deps.tokens.verify(token);
    const text = await readBody(request);
    clearTimeout(requestDeadlines.get(request.socket));
    if (text === null) {
      respond(response, 413);
      return;
    }
    const parsed = parseRequest(text);
    if (parsed === null) {
      respond(response, 400);
      return;
    }
    const answer = await ledger(
      target === null
        ? `\0${parsed.requestId}`
        : `${target.projectId}\0${target.worktreeId}\0${parsed.requestId}`,
      parsed.retry,
      () => deps.route(target, parsed.url),
    );
    if (answer.status === 200) {
      respond(response, 200, { target: answer.target });
      return;
    }
    respond(response, answer.status);
  }

  const open = new Set<ReturnType<typeof duplexFromByteStream>>();
  const accepting = (async (): Promise<void> => {
    for await (const stream of listener.connections()) {
      const connection = duplexFromByteStream(stream);
      open.add(connection);
      const requestDeadline = setTimeout(
        () => connection.destroy(),
        REQUEST_DEADLINE_MS,
      );
      const lifetime = setTimeout(
        () => connection.destroy(),
        CONNECTION_LIFETIME_MS,
      );
      requestDeadlines.set(connection, requestDeadline);
      connection.once('close', () => {
        open.delete(connection);
        clearTimeout(requestDeadline);
        clearTimeout(lifetime);
      });
      connection.on('error', () => undefined);
      server.emit('connection', connection);
    }
  })().catch(() => undefined);

  return {
    close: async (): Promise<void> => {
      await listener.close();
      await accepting;
      for (const connection of open) connection.destroy();
    },
  };
}

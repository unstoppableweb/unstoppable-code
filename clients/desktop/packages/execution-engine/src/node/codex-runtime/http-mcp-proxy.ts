import { TURN_MCP_GRANT_HEADER } from '@canopy/protocol/canopy-core';
import { randomBytes } from 'node:crypto';
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import type {
  McpCredentialRef,
  McpUpstreamAuthorization,
  McpUpstreamAuthorizer,
} from '@canopy/core-runtime/node/mcp-auth';
import { isRecord } from '../lib/type-guards';
import type {
  CodexStdioMcpToolCallGate,
  CodexStdioMcpToolListTransform,
} from './mcp-stdio-gate';
import {
  prepareTranslatedToolCall,
  type CodexStdioMcpToolCallTransform,
} from './mcp-tool-call-transform';
import {
  notifyToolListFailure,
  PendingToolLists,
  relayToolList,
  toolListRequest,
  type ToolListRequest,
} from './tool-list-relay';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export interface CodexHttpMcpRouteAuthorizer {
  readonly credentials: McpUpstreamAuthorizer;
  readonly credential: McpCredentialRef;
}

type ReadTurnGrant = (signal: AbortSignal) => Promise<number>;
type HttpToolCallTransform = (
  call: Parameters<CodexStdioMcpToolCallTransform>[0] & { grant?: number },
) => ReturnType<CodexStdioMcpToolCallTransform>;

interface HttpMcpRoute {
  ownerId: string;
  upstreamUrl: URL;
  headers: Record<string, string>;
  authorizer?: CodexHttpMcpRouteAuthorizer;
  activeRequests: Set<ClientRequest>;
  toolCallGate?: CodexStdioMcpToolCallGate;
  readTurnGrant?: ReadTurnGrant;
  toolCallTransform?: HttpToolCallTransform;
  toolLists?: {
    readonly pending: PendingToolLists;
    readonly transform: CodexStdioMcpToolListTransform;
  };
  pendingGates: Set<AbortController>;
}

export interface CodexHttpMcpProxyLease {
  routeId: string;
  url: string;
}

function normalizedHeaders(
  incoming: IncomingHttpHeaders,
  fixed: Record<string, string>,
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(incoming)) {
    const normalized = key.toLowerCase();
    if (
      value !== undefined &&
      !HOP_BY_HOP_HEADERS.has(normalized) &&
      normalized !== 'authorization' &&
      normalized !== TURN_MCP_GRANT_HEADER
    ) {
      headers[normalized] = value;
    }
  }
  for (const [key, value] of Object.entries(fixed)) {
    headers[key.toLowerCase()] = value;
  }
  return headers;
}

function responseHeaders(
  incoming: IncomingHttpHeaders,
): Record<string, string | string[]> {
  return Object.fromEntries(
    Object.entries(incoming).filter(
      ([key, value]) =>
        value !== undefined && !HOP_BY_HOP_HEADERS.has(key.toLowerCase()),
    ),
  ) as Record<string, string | string[]>;
}

type RpcId = string | number | null;

function answerJson(response: ServerResponse, body: string): void {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(body);
}

function rpcError(id: RpcId, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}

async function translatedToolCall(
  request: Record<string, unknown>,
  gate: CodexStdioMcpToolCallGate,
  transform: HttpToolCallTransform,
  signal: AbortSignal,
  grant?: number,
  readGrant?: ReadTurnGrant,
): Promise<{ readonly forward: string } | { readonly answer: string }> {
  const id =
    typeof request.id === 'string' || typeof request.id === 'number'
      ? request.id
      : null;
  const prepared = await prepareTranslatedToolCall(
    request,
    (call) => transform({ ...call, ...(grant !== undefined && { grant }) }),
    true,
  );
  if (prepared.kind === 'invalid')
    return {
      answer: rpcError(id, -32600, 'This tool call is not accepted here.'),
    };
  if (prepared.kind === 'failed')
    return {
      answer: rpcError(
        id,
        -32603,
        'The MCP tool call could not be prepared for this session.',
      ),
    };
  if (prepared.kind === 'local')
    return {
      answer:
        (readGrant &&
          (await readGrant(signal).catch(() => undefined)) !== grant) ||
        prepared.current?.() === false
          ? rpcError(id, -32000, 'Selected MCP route is unavailable.')
          : prepared.body,
    };
  const { name, arguments: args } = prepared.target;
  const allowed = await gate({ toolName: name, arguments: args, signal });
  if (allowed === true) return { forward: prepared.body };
  const text = allowed === false ? `${name} was denied.` : allowed.refusal;
  return {
    answer: JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text }], isError: true },
    }),
  };
}

export class CodexHttpMcpProxyService {
  private readonly routes = new Map<string, HttpMcpRoute>();
  private server: Server | null = null;
  private port: number | null = null;
  private startPromise: Promise<void> | null = null;

  async registerRoute(options: {
    ownerId: string;
    upstreamUrl: string;
    headers?: Record<string, string>;
    toolCallGate?: CodexStdioMcpToolCallGate;
    readTurnGrant?: ReadTurnGrant;
    toolCallTransform?: HttpToolCallTransform;
    toolListTransform?: CodexStdioMcpToolListTransform;
    authorizer?: CodexHttpMcpRouteAuthorizer;
  }): Promise<CodexHttpMcpProxyLease> {
    const { toolListTransform } = options;
    if (
      (options.toolCallTransform || toolListTransform) &&
      !options.toolCallGate
    )
      throw new Error('An MCP route that rewrites tools needs a gate.');
    await this.ensureStarted();
    const routeId = randomBytes(24).toString('hex');
    this.routes.set(routeId, {
      ownerId: options.ownerId,
      toolCallGate: options.toolCallGate,
      toolCallTransform: options.toolCallTransform,
      readTurnGrant: options.readTurnGrant,
      ...(toolListTransform && {
        toolLists: {
          transform: toolListTransform,
          pending: new PendingToolLists(undefined, (session, request) => {
            void notifyToolListFailure(
              (page) =>
                toolListTransform({
                  ...page,
                  ...(session && { reader: session }),
                }),
              request,
            );
          }),
        },
      }),
      pendingGates: new Set(),
      upstreamUrl: new URL(options.upstreamUrl),
      headers: { ...(options.headers ?? {}) },
      ...(options.authorizer && { authorizer: options.authorizer }),
      activeRequests: new Set<ClientRequest>(),
    });
    return {
      routeId,
      url: `http://127.0.0.1:${String(this.port)}/mcp/${routeId}`,
    };
  }

  revokeOwner(ownerId: string): void {
    for (const [routeId, route] of Array.from(this.routes.entries())) {
      if (route.ownerId !== ownerId) continue;
      this.routes.delete(routeId);
      route.toolLists?.pending.close();
      for (const gate of route.pendingGates) gate.abort();
      for (const request of Array.from(route.activeRequests)) {
        request.destroy();
      }
    }
  }

  async shutdown(): Promise<void> {
    for (const route of Array.from(this.routes.values())) {
      route.toolLists?.pending.close();
      for (const gate of route.pendingGates) gate.abort();
      for (const request of Array.from(route.activeRequests)) {
        request.destroy();
      }
    }
    this.routes.clear();
    const server = this.server;
    this.server = null;
    this.port = null;
    this.startPromise = null;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private async ensureStarted(): Promise<void> {
    if (this.server && this.port !== null) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise<void>((resolve, reject) => {
      const server = createServer((request, response) => {
        void this.proxy(request, response).catch(() => {
          if (response.destroyed) return;
          if (!response.headersSent) response.writeHead(403);
          response.end();
        });
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          server.close();
          reject(new Error('Codex HTTP MCP proxy did not bind loopback'));
          return;
        }
        this.server = server;
        this.port = address.port;
        resolve();
      });
    }).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async proxy(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const match = request.url?.match(/^\/mcp\/([a-f0-9]{48})$/);
    const route = match?.[1] ? this.routes.get(match[1]) : undefined;
    if (!route) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"error":"MCP proxy route unavailable"}');
      return;
    }
    let body: Buffer | undefined;
    let listed: ToolListRequest | undefined;
    let grant: number | undefined;
    if (route.toolCallGate) {
      const cancellation = new AbortController();
      route.pendingGates.add(cancellation);
      const interrupt = (): void => {
        request.destroy();
      };
      cancellation.signal.addEventListener('abort', interrupt, { once: true });
      const bodyDeadline = setTimeout(() => cancellation.abort(), 30_000);
      bodyDeadline.unref();
      const cancel = (): void => cancellation.abort();
      request.once('aborted', cancel);
      response.once('close', cancel);
      try {
        if (request.method === 'POST') {
          const parts: Buffer[] = [];
          let size = 0;
          for await (const part of request) {
            if (!Buffer.isBuffer(part)) throw new Error('Invalid MCP body.');
            size += part.length;
            if (size > 2 * 1024 * 1024)
              throw new Error('MCP body exceeds limit.');
            parts.push(part);
          }
          clearTimeout(bodyDeadline);
          body = Buffer.concat(parts);
          const text = body.toString('utf8');
          const message: unknown = JSON.parse(text);
          if (!isRecord(message) || message.jsonrpc !== '2.0')
            throw new Error('Invalid MCP message.');
          if (message.method === 'tools/list' && route.toolLists) {
            const list = toolListRequest(text);
            if (list === undefined || list === 'refuse') {
              answerJson(
                response,
                rpcError(null, -32600, 'This tool list is not accepted here.'),
              );
              return;
            }
            grant = await route.readTurnGrant?.(cancellation.signal);
            listed = grant === undefined ? list : { ...list, grant };
          } else if (
            message.method === 'tools/call' &&
            route.toolCallTransform
          ) {
            grant = await route.readTurnGrant?.(cancellation.signal);
            const checked = await translatedToolCall(
              message,
              route.toolCallGate,
              route.toolCallTransform,
              cancellation.signal,
              grant,
              route.readTurnGrant,
            );
            if (cancellation.signal.aborted || !this.isLive(route))
              throw new Error('MCP route revoked.');
            if ('answer' in checked) {
              answerJson(response, checked.answer);
              return;
            }
            body = Buffer.from(checked.forward);
          } else if (message.method === 'tools/call') {
            if (
              !isRecord(message.params) ||
              typeof message.params.name !== 'string' ||
              (await route.toolCallGate({
                toolName: message.params.name,
                arguments: message.params.arguments ?? {},
                signal: cancellation.signal,
              })) !== true
            )
              throw new Error('MCP tool denied.');
          } else if (
            ![
              'initialize',
              'notifications/initialized',
              'notifications/cancelled',
              'tools/list',
              'ping',
            ].includes(String(message.method))
          ) {
            throw new Error('MCP method denied.');
          }
        } else if (request.method !== 'GET' && request.method !== 'DELETE') {
          throw new Error('MCP method denied.');
        }
        if (
          cancellation.signal.aborted ||
          this.routes.get(match?.[1] ?? '') !== route
        )
          throw new Error('MCP route revoked.');
      } finally {
        clearTimeout(bodyDeadline);
        cancellation.signal.removeEventListener('abort', interrupt);
        route.pendingGates.delete(cancellation);
        request.removeListener('aborted', cancel);
        response.removeListener('close', cancel);
      }
    }
    if (!route.authorizer) {
      this.forward(
        request,
        response,
        route,
        grant === undefined
          ? route.headers
          : { ...route.headers, [TURN_MCP_GRANT_HEADER]: String(grant) },
        undefined,
        body,
        listed,
      );
      return;
    }
    request.pause();
    void authorizeUpstream(route.upstreamUrl, route.authorizer).then(
      (granted): void => {
        if (response.destroyed) return;
        if (granted.kind !== 'authorized') {
          request.resume();
          writeAuthorizationFailure(response, granted.kind);
          return;
        }
        const headers: Record<string, string> = { ...route.headers };
        if (granted.authorization.apply(headers) !== 'applied') {
          request.resume();
          writeAuthorizationFailure(response, 'unavailable');
          return;
        }
        this.forward(
          request,
          response,
          route,
          headers,
          granted.authorization,
          body,
          listed,
        );
      },
    );
  }

  private forward(
    request: IncomingMessage,
    response: ServerResponse,
    route: HttpMcpRoute,
    fixedHeaders: Record<string, string>,
    authorization?: McpUpstreamAuthorization,
    body?: Buffer,
    listed?: ToolListRequest,
  ): void {
    if (!this.isLive(route)) {
      request.resume();
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"error":"MCP proxy route unavailable"}');
      return;
    }
    const lists = this.openToolLists(request, response, route, listed);
    if (lists === 'answered') return;
    const headers = normalizedHeaders(request.headers, fixedHeaders);
    if (lists?.relays) headers['accept-encoding'] = 'identity';
    const requestImpl =
      route.upstreamUrl.protocol === 'https:' ? httpsRequest : httpRequest;
    const upstream = requestImpl(
      route.upstreamUrl,
      {
        method: request.method,
        headers,
      },
      (upstreamResponse) => {
        if (upstreamResponse.statusCode === 401 && authorization)
          void authorization.rejected();
        if (lists?.relays) {
          void lists
            .relay(upstreamResponse, responseHeaders(upstreamResponse.headers))
            .catch(() => {
              upstreamResponse.destroy();
              response.destroy();
            });
          return;
        }
        lists?.ended(upstreamResponse.statusCode);
        response.writeHead(
          upstreamResponse.statusCode ?? 502,
          responseHeaders(upstreamResponse.headers),
        );
        upstreamResponse.pipe(response);
      },
    );
    route.activeRequests.add(upstream);
    const cleanup = (): void => {
      route.activeRequests.delete(upstream);
    };
    upstream.once('close', cleanup);
    upstream.once('error', () => {
      cleanup();
      lists?.settle(undefined);
      if (!response.headersSent) {
        response.writeHead(502, { 'content-type': 'application/json' });
        response.end('{"error":"MCP upstream request failed"}');
        return;
      }
      response.destroy();
    });
    request.once('aborted', () => upstream.destroy());
    response.once('close', () => {
      if (!response.writableEnded) upstream.destroy();
    });
    if (body) upstream.end(body);
    else request.pipe(upstream);
    request.resume();
  }

  private openToolLists(
    request: IncomingMessage,
    response: ServerResponse,
    route: HttpMcpRoute,
    listed: ToolListRequest | undefined,
  ):
    | {
        readonly relays: boolean;
        relay(
          upstream: IncomingMessage,
          headers: Record<string, string | string[]>,
        ): Promise<void>;
        settle(status: number | undefined): void;
        ended(status: number | undefined): void;
      }
    | 'answered'
    | undefined {
    if (!route.toolLists) return undefined;
    const { pending, transform } = route.toolLists;
    const header = request.headers['mcp-session-id'];
    const session = typeof header === 'string' ? header : '';
    const rewrite = (
      page: Parameters<CodexStdioMcpToolListTransform>[0],
    ): unknown => transform({ ...page, ...(session && { reader: session }) });
    let own = listed;
    if (own) {
      const admitted = pending.add(session, own);
      if (admitted !== 'added') {
        request.resume();
        answerJson(
          response,
          rpcError(
            own.id,
            -32000,
            admitted === 'duplicate'
              ? 'A tool list request with this id is still waiting for its answer.'
              : 'Too many tool list requests are waiting on this route.',
          ),
        );
        return 'answered';
      }
      let ticket: unknown;
      try {
        ticket = rewrite({
          ...(own.cursor !== undefined && { cursor: own.cursor }),
          result: undefined,
          requested: true,
          ...(own.grant !== undefined && { grant: own.grant }),
        });
      } catch {
        ticket = undefined;
      }
      own = { ...own, ticket };
      pending.attach(session, own);
    }
    const settle = (status: number | undefined): void => {
      if (!own || status === 202) return;
      if (status === undefined || (status >= 200 && status < 300))
        pending.retire(session, own);
      else pending.drop(session, own);
      if (status === undefined) void notifyToolListFailure(rewrite, own);
    };
    return {
      relays: own !== undefined || request.method === 'GET',
      relay: (upstream, headers) =>
        relayToolList(
          upstream,
          response,
          headers,
          { lists: pending, session },
          rewrite,
          own,
        ).finally(() => settle(upstream.statusCode)),
      settle,
      ended: (status = 502) => {
        if (request.method !== 'DELETE' || !session) return;
        if (status < 200 || status >= 300) return;
        pending.endSession(session);
        try {
          void rewrite({ result: undefined, failed: true, closed: true });
        } catch {}
      },
    };
  }

  private isLive(route: HttpMcpRoute): boolean {
    for (const candidate of this.routes.values())
      if (candidate === route) return true;
    return false;
  }
}

async function authorizeUpstream(
  upstreamUrl: URL,
  authorizer: CodexHttpMcpRouteAuthorizer,
): Promise<
  | { kind: 'authorized'; authorization: McpUpstreamAuthorization }
  | { kind: 'none' }
  | { kind: 'unavailable' }
> {
  try {
    const outcome = await authorizer.credentials.authorize({
      credential: authorizer.credential,
      purpose: 'mcp.upstream.forward',
      upstreamUrl: upstreamUrl.href,
    });
    return outcome.status === 'authorized'
      ? { kind: 'authorized', authorization: outcome.authorization }
      : { kind: 'none' };
  } catch {
    return { kind: 'unavailable' };
  }
}

function writeAuthorizationFailure(
  response: ServerResponse,
  kind: 'none' | 'unavailable',
): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const status = kind === 'none' ? 401 : 503;
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error:
        kind === 'none'
          ? { code: -32001, message: 'MCP server authorization required.' }
          : { code: -32000, message: 'MCP server authorization unavailable.' },
    }),
  );
}

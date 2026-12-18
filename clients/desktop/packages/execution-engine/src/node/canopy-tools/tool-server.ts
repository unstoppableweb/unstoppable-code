/**
 * The daemon-resident Canopy tool server (CAN-9911 A8 8b-2): an MCP
 * Streamable HTTP endpoint on loopback that serves one route per agent
 * session. A route advertises, from the generated tool definitions, only the
 * families its host serves, and runs every call through the Canopy tool
 * executor over that route's runtime; anything else fails closed. Each route
 * has its own path and bearer token, and the server answers only requests
 * addressed to its loopback host with no browser origin.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  type CanopyInjectedToolKey,
} from '../../lib/canopy-injected-tools';
import { canopyToolUnavailable, executeCanopyToolCall } from './execute';
import type {
  CanopyToolExecutorContext,
  CanopyToolExecutorRuntime,
  CanopyToolTextResult,
} from './executor-ports';
import toolDefinitions from './generated/tool-definitions.json';

/** The executor key a route advertises and serves a family by. */
export type CanopyToolKey = CanopyInjectedToolKey;

const LOOPBACK_HOST = '127.0.0.1';
const MCP_PROTOCOL_VERSION = '2025-06-18';
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

interface AdvertisedTool {
  name: string;
  description: string;
  inputSchema: unknown;
}

function isCanopyInjectedToolKey(key: string): key is CanopyInjectedToolKey {
  return Object.prototype.hasOwnProperty.call(
    CANOPY_INJECTED_TOOL_REGISTRY,
    key,
  );
}

/** The generated definitions by tool name, with their executor key. */
const DEFINITIONS_BY_NAME = new Map<
  string,
  { key: CanopyInjectedToolKey; tool: AdvertisedTool }
>();
for (const tool of toolDefinitions.tools) {
  if (!isCanopyInjectedToolKey(tool.key)) continue;
  DEFINITIONS_BY_NAME.set(tool.name, {
    key: tool.key,
    tool: {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    },
  });
}

/**
 * The person-facing requests a route can make. The daemon has no channel to
 * the renderer yet, so no host binds it and AskUserQuestion and ShowFiles
 * fail closed; a host that has one binds it and both are served.
 */
export type CanopyToolUiPort = Pick<
  CanopyToolExecutorRuntime,
  'requestUserAnswers' | 'showFiles'
>;

export interface CanopyToolServerRouteOptions {
  /** The MCP server name the route reports at `initialize`. */
  serverName: string;
  /** The executor runtime the route's resident families run over. */
  runtime: CanopyToolExecutorRuntime;
  /** The executor keys the route advertises and serves; every other call fails closed. */
  served: ReadonlySet<CanopyToolKey>;
  /** Aborts the route's in-flight calls when it fires, as a turn's end does. */
  signal?: AbortSignal;
}

export interface CanopyToolServerRegistration {
  readonly routeId: string;
  /** The route's MCP endpoint on loopback. */
  readonly url: string;
  /** The `Authorization` header value the route's client must send. */
  readonly authorization: string;
  /** Unregisters the route; later requests to it are refused. */
  close(): void;
}

export interface CanopyToolServer {
  /** Binds the loopback listener; a second call shares the first. */
  start(): Promise<void>;
  /** Unregisters every route, aborts in-flight calls and closes the listener. */
  stop(): Promise<void>;
  /** Whether the server is listening, so routes can register. */
  listening(): boolean;
  /** Registers a session route. Refused until the server listens. */
  register(options: CanopyToolServerRouteOptions): CanopyToolServerRegistration;
}

interface RegisteredRoute extends CanopyToolServerRouteOptions {
  token: Buffer;
}

type JsonRpcResponse = Record<string, unknown>;

function jsonRpcError(
  id: unknown,
  code: number,
  message: string,
): JsonRpcResponse {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The provider call identity, when the Claude CLI sends one within the
 * protocol's 512-character id bound; a longer one pairs nothing (S2b-ii).
 */
function toolUseIdFrom(meta: unknown): string | undefined {
  const toolUseId = isRecord(meta) ? meta['claudecode/toolUseId'] : undefined;
  return typeof toolUseId === 'string' &&
    toolUseId.length > 0 &&
    toolUseId.length <= 512
    ? toolUseId
    : undefined;
}

function toMcpToolResult(result: CanopyToolTextResult): JsonRpcResponse {
  const image = result.imageDataUrl?.match(
    /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/,
  );
  return {
    content: [
      { type: 'text', text: result.text },
      ...(image ? [{ type: 'image', mimeType: image[1], data: image[2] }] : []),
    ],
    ...(result.isError ? { isError: true } : {}),
  };
}

function bearerMatches(header: string | undefined, token: Buffer): boolean {
  const prefix = 'Bearer ';
  if (header === undefined || !header.startsWith(prefix)) return false;
  const presented = Buffer.from(header.slice(prefix.length), 'utf8');
  return presented.length === token.length && timingSafeEqual(presented, token);
}

function readBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const declared = Number(request.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      request.resume();
      resolve(null);
      return;
    }
    const collect = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > maxBytes) {
        // Stop collecting and drain the rest, so the 413 still reaches the
        // client before the connection closes.
        request.off('data', collect);
        request.resume();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    };
    request.on('data', collect);
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function send(
  response: ServerResponse,
  status: number,
  body?: JsonRpcResponse,
): void {
  if (body === undefined) {
    response.writeHead(status).end();
    return;
  }
  response
    .writeHead(status, { 'content-type': 'application/json' })
    .end(JSON.stringify(body));
}

export function createCanopyToolServer(
  options: { maxBodyBytes?: number } = {},
): CanopyToolServer {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const routes = new Map<string, RegisteredRoute>();
  const inFlight = new Set<AbortController>();
  let server: Server | undefined;
  let starting: Promise<void> | undefined;
  let port: number | undefined;

  async function handleRpc(
    route: RegisteredRoute,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<JsonRpcResponse | null> {
    if (!isRecord(payload))
      return jsonRpcError(null, -32600, 'Invalid request');
    if (!('id' in payload)) return null;
    const { id } = payload;
    const params = isRecord(payload.params) ? payload.params : {};
    switch (payload.method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: route.serverName, version: '1.0.0' },
          },
        };
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: [...DEFINITIONS_BY_NAME.values()]
              .filter(({ key }) => route.served.has(key))
              .map(({ tool }) => tool),
          },
        };
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : '';
        const definition = DEFINITIONS_BY_NAME.get(name);
        if (!definition)
          return jsonRpcError(id, -32602, `Unknown tool: ${name}`);
        // Claude's tool-use id pairs a question wait with its tool call.
        const toolUseId = toolUseIdFrom(params._meta);
        const context: CanopyToolExecutorContext = {
          signal: route.signal
            ? AbortSignal.any([route.signal, signal])
            : signal,
          ...(toolUseId !== undefined && {
            toolUseId,
            invocationId: `claude:${toolUseId}`,
          }),
        };
        const result = route.served.has(definition.key)
          ? await executeCanopyToolCall(
              definition.key,
              params.arguments ?? {},
              { runtime: route.runtime },
              context,
            )
          : canopyToolUnavailable();
        return { jsonrpc: '2.0', id, result: toMcpToolResult(result) };
      }
      default:
        return jsonRpcError(id, -32601, 'Method not found');
    }
  }

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    // Loopback only: no browser origin, and the Host must name this listener.
    if (
      request.headers.origin !== undefined ||
      (request.headers.host !== `${LOOPBACK_HOST}:${port}` &&
        request.headers.host !== `localhost:${port}`)
    ) {
      send(response, 403);
      return;
    }
    const match = request.url?.match(/^\/canopy-tools\/([0-9a-f-]{36})\/mcp$/);
    const route = match ? routes.get(match[1]) : undefined;
    if (!route || !bearerMatches(request.headers.authorization, route.token)) {
      send(response, 401);
      return;
    }
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST');
      send(response, 405);
      return;
    }
    // Aborts the call when its client goes away or the server stops.
    const aborted = new AbortController();
    inFlight.add(aborted);
    response.once('close', () => {
      inFlight.delete(aborted);
      if (!response.writableFinished) aborted.abort();
    });
    const body = await readBody(request, maxBodyBytes);
    if (body === null) {
      response.setHeader('connection', 'close');
      send(response, 413);
      return;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      send(response, 400, jsonRpcError(null, -32700, 'Parse error'));
      return;
    }
    const reply = await handleRpc(route, payload, aborted.signal);
    if (reply === null) send(response, 202);
    else send(response, 200, reply);
  }

  function listen(listener: Server): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, LOOPBACK_HOST, () => {
        const address = listener.address();
        if (address === null || typeof address === 'string') {
          listener.close();
          reject(new Error('The Canopy tool server has no TCP address.'));
          return;
        }
        // A stop that came while binding has dropped this listener.
        if (server !== listener) {
          listener.close();
          resolve();
          return;
        }
        port = address.port;
        resolve();
      });
    });
  }

  return {
    start: () => {
      if (!starting) {
        const listener = createServer((request, response) => {
          handle(request, response).catch(() => {
            if (!response.headersSent) send(response, 500);
            else response.end();
          });
        });
        server = listener;
        starting = listen(listener);
      }
      return starting;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        routes.clear();
        for (const controller of inFlight) controller.abort();
        inFlight.clear();
        const listener = server;
        server = undefined;
        starting = undefined;
        port = undefined;
        if (!listener?.listening) {
          resolve();
          return;
        }
        listener.closeAllConnections();
        listener.close(() => resolve());
      }),
    listening: () => port !== undefined,
    register: (route) => {
      if (port === undefined)
        throw new Error('The Canopy tool server is not listening.');
      const routeId = randomUUID();
      const token = randomBytes(32).toString('base64url');
      routes.set(routeId, { ...route, token: Buffer.from(token, 'utf8') });
      return {
        routeId,
        url: `http://${LOOPBACK_HOST}:${port}/canopy-tools/${routeId}/mcp`,
        authorization: `Bearer ${token}`,
        close: () => {
          routes.delete(routeId);
        },
      };
    },
  };
}

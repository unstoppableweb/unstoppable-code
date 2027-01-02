import { TURN_MCP_GRANT_HEADER } from '@canopy/protocol/canopy-core';
import {
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { createOpenCodeDiscoveryFetch } from '@canopy/desktop-shared/node/opencode/discovery-fetch';
import { mcpToolDeclarationKey } from '@canopy/core-runtime/node/agent/providers/antigravity';
import {
  prepareTranslatedToolCall,
  type McpToolCallTranslation,
} from '@canopy/execution-engine/node/codex-runtime/mcp-tool-call-transform';
import type {
  McpConnectionCredentials,
  McpCredentialRef,
  McpUpstreamAuthorization,
} from '@canopy/core-runtime/node/mcp-auth';
import { createCopilotCapabilitySnapshot } from '@canopy/copilot-recipient/capability-snapshot';
import { mcpPermissionRefusalText } from '@canopy/protocol/auth-recovery';
import {
  CanopyCloudClientError,
  resolveCanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import { logMainProcessError } from '../lib/main-process-logging';
import {
  registerAccountMcpRouteStatus,
  removeAccountMcpRouteStatus,
  setAccountMcpRouteReauthRequired,
} from './account-route-status';
import {
  getHeaderValue,
  isRecord,
  MAX_REQUEST_BODY_BYTES,
  readRequestBody,
  RequestBodyTooLargeError,
  writeJson,
} from './integration-http';
import {
  PendingToolLists,
  notifyToolListFailure,
  relayToolList,
  toolListRequest,
  type McpProxiedToolListTransform,
  type ToolListRequest,
} from '@canopy/execution-engine/node/codex-runtime/tool-list-relay';

export type { McpProxiedToolListTransform } from '@canopy/execution-engine/node/codex-runtime/tool-list-relay';

export interface AgentMcpRoute {
  routeId: string;
  sessionId: string | null;
  serverId: string;
  configId: string;
  displayName: string;
  upstreamUrl: string;
  headers: Record<string, string>;
  oauthEnabled: boolean;
  authSupplier?: 'oauth' | 'canopy-cloud';
  reauthRequired?: boolean;
  oauthRequired?: boolean;
  credential?: McpCredentialRef;
  requireToolCallGate?: boolean;
  explainsRefusals?: true;
}
export interface AgentMcpRouteRegistration extends Omit<
  AgentMcpRoute,
  'routeId' | 'reauthRequired'
> {
  pinAccount?: true;
  routeKey?: string;
  snapshotKey?: string;
}

interface InternalMcpProxyRoute extends AgentMcpRoute {
  pinnedGrant?: number;
  pinnedAccount?: string;
  routeKey?: string;
  snapshotKey?: string;
  parsedUpstream: URL;
}

export type McpProxiedToolCallGate = (call: {
  proxyUrl: string;
  tool: string;
  args: Record<string, unknown>;
  requestId?: string;
  mayHaveDispatched?: () => boolean;
}) => Promise<boolean | { readonly refusal: string }>;

export type McpProxiedToolCallTransform = (call: {
  proxyUrl: string;
  tool: string;
  args: Record<string, unknown>;
  visibleTools?: ReadonlyMap<string, string>;
  grant?: number;
  preflight?: boolean;
}) => McpToolCallTranslation | Promise<McpToolCallTranslation>;

export interface AgentMcpConnectionsOptions {
  readonly proxyUrl: (routeId: string) => string;
  readonly listening: () => boolean;
  readonly credentials: McpConnectionCredentials;
}

const SAFE_FORWARD_HEADERS = new Set([
  'accept',
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]);

const SAFE_RESPONSE_HEADERS = new Set([
  'transfer-encoding',
  'content-type',
  'cache-control',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
  'www-authenticate',
]);

type ToolCallId = string | number;

function toolCallIdOf(
  req: IncomingMessage,
  body: string | null,
): (() => ToolCallId | undefined) | undefined {
  const accept = getHeaderValue(req.headers, 'accept') ?? '';
  if (
    req.method !== 'POST' ||
    !accept.includes('application/json') ||
    !accept.includes('text/event-stream')
  )
    return undefined;
  const chunks: Buffer[] = body === null ? [] : [Buffer.from(body)];
  let size = 0;
  if (body === null)
    req.on('data', (chunk: Buffer): void => {
      size += chunk.length;
      if (size <= MAX_REQUEST_BODY_BYTES) chunks.push(chunk);
      else chunks.length = 0;
    });
  return () => {
    try {
      const call: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return isRecord(call) &&
        call.method === 'tools/call' &&
        (typeof call.id === 'string' || typeof call.id === 'number')
        ? call.id
        : undefined;
    } catch {
      return undefined;
    }
  };
}

const REFUSAL_BODY_MAX_BYTES = 16 * 1024;
const REFUSAL_BODY_MS = 5_000;

async function answerRefusedToolCall(
  upstream: IncomingMessage,
  res: ServerResponse,
  { displayName }: AgentMcpRoute,
  id: ToolCallId,
): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  const cut = setTimeout(() => upstream.destroy(), REFUSAL_BODY_MS);
  try {
    for await (const chunk of upstream) {
      if (!Buffer.isBuffer(chunk)) continue;
      size += chunk.length;
      if (size > REFUSAL_BODY_MAX_BYTES) break;
      chunks.push(chunk);
    }
  } catch (error) {
    logMainProcessError("An MCP server's refusal could not be read", error);
  } finally {
    clearTimeout(cut);
  }
  if (res.destroyed) return;
  const said = Buffer.concat(chunks).toString('utf8').trim();
  const refused = mcpPermissionRefusalText(displayName);
  writeJson(res, 200, {
    jsonrpc: '2.0',
    id,
    result: {
      content: [
        { type: 'text', text: said ? `${refused}\n\n${said}` : refused },
      ],
      isError: true,
    },
  });
}

function createProxyRouteId(): string {
  return randomBytes(16).toString('base64url');
}

const ACCOUNT_ACCESS_TIMEOUT_MS = 10_000;
const ACCOUNT_ACCESS_DEADLINE_MS = 30_000;
const ACCOUNT_TEARDOWN_MS = 2_000;
const ACCOUNT_LIST_MAX_PAGES = 100;
const ACCOUNT_LIST_MAX_BYTES = 8 * 1024 * 1024;

type AccountRouteAccess =
  | {
      readonly kind: 'allowed';
      readonly tools: ReadonlyMap<string, string>;
      readonly account?: {
        readonly apiKey: string;
        readonly baseUrl: string;
      };
    }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'rate-limited'; readonly retryAfter?: string }
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'reconnect'; readonly answer: Record<string, unknown> }
  | { readonly kind: 'refused' };

const MAX_ROUTE_LISTINGS = 2;
const MAX_TOTAL_LISTINGS = 8;

interface ListingSlot {
  readonly release: () => void;
  taken: boolean;
}

class ListingSlots {
  private total = 0;
  private readonly perRoute = new WeakMap<object, number>();

  acquire(route: object): ListingSlot | undefined {
    const held = this.perRoute.get(route) ?? 0;
    if (held >= MAX_ROUTE_LISTINGS || this.total >= MAX_TOTAL_LISTINGS)
      return undefined;
    this.perRoute.set(route, held + 1);
    this.total += 1;
    let released = false;
    return {
      taken: false,
      release: (): void => {
        if (released) return;
        released = true;
        this.total -= 1;
        this.perRoute.set(route, (this.perRoute.get(route) ?? 1) - 1);
      },
    };
  }
}

type RouteListing =
  | { readonly kind: 'listed'; readonly tools: ReadonlyMap<string, string> }
  | { readonly kind: 'rate-limited'; readonly retryAfter?: string }
  | { readonly kind: 'unauthorized'; readonly answer?: Record<string, unknown> }
  | { readonly kind: 'refused' };

const SEARCH_CANCELLED = 'cancelled';

interface SessionChecks {
  readonly allowed: () => Promise<boolean>;
  readonly current: () => boolean;
}

function searchKey(
  route: InternalMcpProxyRoute,
  req: IncomingMessage,
  id: unknown,
): string | undefined {
  if (typeof id !== 'string' && typeof id !== 'number') return undefined;
  const session = getHeaderValue(req.headers, 'mcp-session-id') ?? '';
  return `${route.routeId}\0${session}\0${typeof id}:${String(id)}`;
}

function toolSearchKey(
  route: InternalMcpProxyRoute,
  req: IncomingMessage,
  body: string | null,
): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body ?? '');
    return isRecord(parsed) &&
      parsed.method === 'tools/call' &&
      isRecord(parsed.params) &&
      parsed.params.name === 'tool_search'
      ? searchKey(route, req, parsed.id)
      : undefined;
  } catch {
    return undefined;
  }
}

async function listStaticRouteTools(
  req: IncomingMessage,
  route: InternalMcpProxyRoute,
  checks: SessionChecks,
  cancel?: AbortSignal,
  slot?: ListingSlot,
): Promise<AccountRouteAccess> {
  let headers: Record<string, string>;
  try {
    headers = await buildForwardHeaders(req, route);
  } catch {
    return { kind: 'refused' };
  }
  const listed = await listRouteTools(
    route,
    headers,
    cancel,
    slot,
    async (): Promise<boolean> => (await checks.allowed()) && checks.current(),
  );
  if (listed.kind === 'listed') return { kind: 'allowed', tools: listed.tools };
  return listed.kind === 'unauthorized' ? { kind: 'unauthorized' } : listed;
}

function cancelledSearchKey(
  route: InternalMcpProxyRoute,
  req: IncomingMessage,
  body: string | null,
): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body ?? '');
    return isRecord(parsed) &&
      parsed.method === 'notifications/cancelled' &&
      isRecord(parsed.params)
      ? searchKey(route, req, parsed.params.requestId)
      : undefined;
  } catch {
    return undefined;
  }
}

function validToolCallEnvelope(request: Record<string, unknown>): boolean {
  const params = request.params;
  return (
    request.jsonrpc === '2.0' &&
    (typeof request.id === 'string' ||
      (typeof request.id === 'number' && Number.isFinite(request.id))) &&
    !('result' in request) &&
    !('error' in request) &&
    isRecord(params) &&
    typeof params.name === 'string' &&
    params.name.trim() !== '' &&
    (params.arguments === undefined ||
      params.arguments === null ||
      isRecord(params.arguments))
  );
}

function validSearchArguments(args: unknown): boolean {
  return (
    isRecord(args) &&
    typeof args.query === 'string' &&
    args.query.trim() !== '' &&
    Object.keys(args).every((key) => key === 'query' || key === 'cursor') &&
    (args.cursor === undefined || typeof args.cursor === 'string')
  );
}

async function currentCloudAccount(): Promise<
  | {
      readonly kind: 'account';
      readonly apiKey: string;
      readonly baseUrl: string;
    }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'unavailable' }
> {
  try {
    const current = await resolveCanopyCloudCredentialContext();
    return current.apiKey
      ? { kind: 'account', apiKey: current.apiKey, baseUrl: current.baseUrl }
      : { kind: 'signed-out' };
  } catch (error: unknown) {
    return error instanceof CanopyCloudClientError &&
      error.code === 'missing-api-key'
      ? { kind: 'signed-out' }
      : { kind: 'unavailable' };
  }
}

const AccountToolListSchema = z
  .object({
    tools: z.array(
      z
        .object({
          name: z.string(),
          description: z.unknown().optional(),
          inputSchema: z.unknown(),
        })
        .passthrough(),
    ),
    nextCursor: z.string().optional(),
  })
  .passthrough();

const ACCOUNT_LIST_OMITTED_HEADERS = new Set([
  'host',
  'accept',
  'content-type',
  'content-length',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]);

async function listAccountRouteTools(
  req: IncomingMessage,
  route: InternalMcpProxyRoute,
  checks: SessionChecks,
  cancel?: AbortSignal,
  slot?: ListingSlot,
): Promise<AccountRouteAccess> {
  let headers: Record<string, string>;
  let account: { apiKey: string; baseUrl: string };
  try {
    const credentials = await resolveCanopyCloudCredentialContext();
    account = { apiKey: credentials.apiKey, baseUrl: credentials.baseUrl };
    headers = await buildForwardHeaders(req, route);
  } catch (error: unknown) {
    return error instanceof CanopyCloudClientError &&
      error.code === 'missing-api-key'
      ? { kind: 'signed-out' }
      : { kind: 'refused' };
  }
  if (headers.Authorization !== `Bearer ${account.apiKey}`)
    return { kind: 'refused' };
  const listed = await listRouteTools(
    route,
    headers,
    cancel,
    slot,
    async (): Promise<boolean> => {
      if (!(await checks.allowed())) return false;
      const now = await currentCloudAccount();
      return (
        now.kind === 'account' &&
        now.apiKey === account.apiKey &&
        now.baseUrl === account.baseUrl &&
        checks.current()
      );
    },
  );
  const current = await currentCloudAccount();
  if (current.kind === 'signed-out') return { kind: 'signed-out' };
  if (
    current.kind !== 'account' ||
    current.apiKey !== account.apiKey ||
    current.baseUrl !== account.baseUrl
  )
    return { kind: 'refused' };
  if (listed.kind === 'unauthorized')
    return listed.answer?.error === 'mcp_reauth_required'
      ? { kind: 'reconnect', answer: listed.answer }
      : { kind: 'refused' };
  if (listed.kind !== 'listed') return listed;
  return { kind: 'allowed', tools: listed.tools, account };
}

async function listRouteTools(
  route: InternalMcpProxyRoute,
  headers: Record<string, string>,
  cancel?: AbortSignal,
  slot?: ListingSlot,
  current?: () => boolean | Promise<boolean>,
): Promise<RouteListing> {
  const authority = route.parsedUpstream.host.toLowerCase();
  if (
    Object.entries(route.headers).some(
      ([name, value]) =>
        name.toLowerCase() === 'host' && value.toLowerCase() !== authority,
    )
  )
    return { kind: 'refused' };
  const failed = new AbortController();
  const deadline = AbortSignal.any([
    AbortSignal.timeout(ACCOUNT_ACCESS_DEADLINE_MS),
    failed.signal,
  ]);
  const listing = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
  const limited: {
    hit: boolean;
    retryAfter: string;
    unauthorized: boolean;
    answer?: Record<string, unknown>;
  } = { hit: false, retryAfter: '', unauthorized: false };
  const client = new Client({
    name: 'canopy-account-route-access',
    version: '1',
  });
  const listHeaders = Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !ACCOUNT_LIST_OMITTED_HEADERS.has(name.toLowerCase()),
    ),
  );
  const transport = new StreamableHTTPClientTransport(
    new URL(route.parsedUpstream.toString()),
    {
      requestInit: { headers: listHeaders },
      fetch: noteRateLimit(
        createOpenCodeDiscoveryFetch(deadline, (error) => failed.abort(error)),
        limited,
        current,
        cancel,
      ),
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 1_000,
        maxReconnectionDelay: 1_000,
        reconnectionDelayGrowFactor: 1,
      },
    },
  );
  const close = (): void => {
    void client.close().catch(() => undefined);
  };
  deadline.addEventListener('abort', close, { once: true });
  if (slot) slot.taken = true;
  try {
    await client.connect(transport, {
      signal: listing,
      timeout: ACCOUNT_ACCESS_TIMEOUT_MS,
    });
    const tools = new Map<string, string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let bytes = 0;
    for (let page = 0; page < ACCOUNT_LIST_MAX_PAGES; page++) {
      const listed = await client.request(
        { method: 'tools/list', params: cursor ? { cursor } : {} },
        AccountToolListSchema,
        { signal: listing, timeout: ACCOUNT_ACCESS_TIMEOUT_MS },
      );
      bytes += Buffer.byteLength(JSON.stringify(listed.tools));
      if (bytes > ACCOUNT_LIST_MAX_BYTES) return { kind: 'refused' };
      for (const tool of listed.tools) {
        const key = mcpToolDeclarationKey(tool.description, tool.inputSchema);
        tools.set(
          tool.name,
          tools.has(tool.name) && tools.get(tool.name) !== key ? '' : key,
        );
      }
      const next = listed.nextCursor;
      if (next === undefined) return { kind: 'listed', tools };
      if (!next || cursors.has(next)) return { kind: 'refused' };
      cursors.add(next);
      cursor = next;
    }
    return { kind: 'refused' };
  } catch {
    if (limited.hit)
      return {
        kind: 'rate-limited',
        ...(limited.retryAfter ? { retryAfter: limited.retryAfter } : {}),
      };
    return limited.unauthorized
      ? {
          kind: 'unauthorized',
          ...(limited.answer ? { answer: limited.answer } : {}),
        }
      : { kind: 'refused' };
  } finally {
    const closeClient = (): void => {
      clearTimeout(teardown);
      deadline.removeEventListener('abort', close);
      void client
        .close()
        .catch(() => undefined)
        .finally(() => slot?.release());
    };
    const teardown = setTimeout(closeClient, ACCOUNT_TEARDOWN_MS);
    teardown.unref();
    const sessionId = transport.sessionId;
    const protocolVersion = transport.protocolVersion;
    const terminate = (): Promise<unknown> =>
      sessionId
        ? createOpenCodeDiscoveryFetch(
            AbortSignal.timeout(ACCOUNT_TEARDOWN_MS),
            () => undefined,
          )(route.parsedUpstream, {
            method: 'DELETE',
            redirect: 'error',
            headers: {
              ...listHeaders,
              'mcp-session-id': sessionId,
              ...(protocolVersion
                ? { 'mcp-protocol-version': protocolVersion }
                : {}),
            },
          }).then((response) => response.body?.cancel())
        : Promise.resolve();
    void terminate()
      .catch(() => undefined)
      .finally(closeClient);
  }
}

function retryAfterSeconds(value: string): string {
  if (/^\d{1,6}$/.test(value)) return value;
  if (value.length > 64 || !/^[A-Za-z]{3}, /.test(value)) return '';
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return '';
  return String(
    Math.min(86_400, Math.max(0, Math.ceil((at - Date.now()) / 1000))),
  );
}

function noteRateLimit(
  fetch: FetchLike,
  limited: {
    hit: boolean;
    retryAfter: string;
    unauthorized: boolean;
    answer?: Record<string, unknown>;
  },
  current?: () => boolean | Promise<boolean>,
  cancel?: AbortSignal,
): FetchLike {
  return async (url, init): Promise<Response> => {
    const deleting = init?.method === 'DELETE';
    if (current && !deleting && !(await current()))
      throw new Error('The route credential changed during the listing.');
    const signal =
      cancel && !deleting
        ? init?.signal
          ? AbortSignal.any([init.signal, cancel])
          : cancel
        : init?.signal;
    const response = await fetch(url, {
      ...init,
      redirect: 'manual',
      ...(signal ? { signal } : {}),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('The MCP tool listing was redirected.');
    }
    if (response.status === 401) {
      limited.unauthorized = true;
      try {
        const answer: unknown = JSON.parse(await response.clone().text());
        if (isRecord(answer)) limited.answer = answer;
      } catch {}
    }
    if (response.status === 429) {
      limited.hit = true;
      limited.retryAfter = retryAfterSeconds(
        response.headers.get('retry-after') ?? '',
      );
    }
    return response;
  };
}

async function buildForwardHeaders(
  req: IncomingMessage,
  route: InternalMcpProxyRoute,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    host: route.parsedUpstream.host,
  };

  for (const headerName of Array.from(SAFE_FORWARD_HEADERS.values())) {
    const value = getHeaderValue(req.headers, headerName);
    if (value) {
      headers[headerName] = value;
    }
  }

  for (const [name, value] of Object.entries(route.headers)) {
    headers[name] = value;
  }

  if (route.authSupplier === 'canopy-cloud') {
    const credentials = await resolveCanopyCloudCredentialContext();
    if (
      route.pinnedAccount !== undefined &&
      credentials.account?.id !== route.pinnedAccount
    )
      throw new Error('The MCP account changed.');
    if (!credentials.apiKey)
      throw new CanopyCloudClientError(
        'missing-api-key',
        'Sign in to use account MCP connections.',
      );
    const base = new URL(credentials.baseUrl);
    if (
      route.parsedUpstream.origin !== base.origin ||
      !route.parsedUpstream.pathname.startsWith(
        `${base.pathname.replace(/\/$/, '')}/api/v1/mcp-proxy/`,
      )
    ) {
      throw new Error(
        'Account MCP route no longer belongs to the configured cloud.',
      );
    }
    for (const name of Object.keys(headers))
      if (name.toLowerCase() === 'authorization') delete headers[name];
    headers.Authorization = `Bearer ${credentials.apiKey}`;
  }

  return headers;
}

function copyResponseHeaders(
  upstream: IncomingMessage,
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const name of Array.from(SAFE_RESPONSE_HEADERS.values())) {
    const value = upstream.headers[name];
    if (typeof value === 'string' || Array.isArray(value)) {
      headers[name] = value;
    }
  }
  return headers;
}

export class AgentMcpConnections {
  private readonly options: AgentMcpConnectionsOptions;
  private routes = new Map<string, InternalMcpProxyRoute>();
  private routesBySession = new Map<string, Set<string>>();
  private readonly uncertainPostGates = new WeakSet<McpProxiedToolCallGate>();
  private readonly pendingSessionPosts = new Map<string, Set<() => boolean>>();
  private readonly sessionToolCallGates = new Map<
    string,
    McpProxiedToolCallGate
  >();
  private readonly sessionToolCallTransforms = new Map<
    string,
    McpProxiedToolCallTransform
  >();
  private readonly sessionToolListTransforms = new Map<
    string,
    McpProxiedToolListTransform
  >();
  private readonly listingSlots = new ListingSlots();
  private readonly localSearches = new Map<string, AbortController>();
  private readonly routeSearches = new Map<
    InternalMcpProxyRoute,
    Set<AbortController>
  >();
  private readonly pendingToolLists = new WeakMap<
    InternalMcpProxyRoute,
    PendingToolLists
  >();

  constructor(options: AgentMcpConnectionsOptions) {
    this.options = options;
  }

  async register(route: AgentMcpRouteRegistration): Promise<string> {
    if (route.requireToolCallGate && route.sessionId === null) {
      return Promise.reject(new Error('A gated MCP route requires a session.'));
    }
    const parsedUpstream = new URL(route.upstreamUrl);
    if (
      parsedUpstream.protocol !== 'http:' &&
      parsedUpstream.protocol !== 'https:'
    ) {
      return Promise.reject(
        new Error('MCP proxy only supports HTTP and HTTPS upstream URLs.'),
      );
    }

    const routeId = createProxyRouteId();
    const previousRoute = this.routes.get(routeId);
    if (previousRoute) {
      this.removeRouteFromSessionIndex(routeId, previousRoute.sessionId);
      if (previousRoute.credential)
        this.options.credentials.release(previousRoute.credential);
      this.pendingToolLists.get(previousRoute)?.close();
      this.pendingToolLists.delete(previousRoute);
      for (const search of this.routeSearches.get(previousRoute) ?? [])
        search.abort();
      this.routeSearches.delete(previousRoute);
    }
    const fullRoute: InternalMcpProxyRoute = {
      routeId,
      sessionId: route.sessionId,
      serverId: route.serverId,
      configId: route.configId,
      displayName: route.displayName,
      upstreamUrl: route.upstreamUrl,
      headers: route.headers,
      oauthEnabled:
        route.authSupplier === 'canopy-cloud' ? false : route.oauthEnabled,
      authSupplier: route.authSupplier ?? 'oauth',
      reauthRequired: false,
      oauthRequired: route.oauthRequired,
      ...(route.credential ? { credential: route.credential } : {}),
      ...(route.requireToolCallGate ? { requireToolCallGate: true } : {}),
      ...(route.explainsRefusals ? { explainsRefusals: true } : {}),
      ...(route.routeKey ? { routeKey: route.routeKey } : {}),
      ...(route.snapshotKey ? { snapshotKey: route.snapshotKey } : {}),
      parsedUpstream,
    };
    if (route.pinAccount && route.credential) {
      const grant = this.grantGeneration(fullRoute);
      if (grant === undefined)
        throw new Error('The MCP account could not be checked.');
      fullRoute.pinnedGrant = grant;
    }
    if (route.pinAccount && route.authSupplier === 'canopy-cloud') {
      const { account } = await resolveCanopyCloudCredentialContext();
      if (!account?.id)
        throw new Error('The MCP account could not be checked.');
      fullRoute.pinnedAccount = account.id;
    }
    this.routes.set(routeId, fullRoute);
    if (fullRoute.authSupplier === 'canopy-cloud')
      registerAccountMcpRouteStatus(
        routeId,
        route.serverId,
        route.configId,
        parsedUpstream.pathname.split('/').pop() ?? '',
      );

    if (route.sessionId !== null) {
      const existing = this.routesBySession.get(route.sessionId) ?? new Set();
      existing.add(routeId);
      this.routesBySession.set(route.sessionId, existing);
    }

    return Promise.resolve(routeId);
  }

  private removeRouteFromSessionIndex(
    routeId: string,
    sessionId: string | null,
  ): void {
    if (sessionId === null) {
      return;
    }

    const sessionRoutes = this.routesBySession.get(sessionId);
    if (!sessionRoutes) {
      return;
    }

    sessionRoutes.delete(routeId);
    if (sessionRoutes.size === 0) {
      this.routesBySession.delete(sessionId);
    }
  }

  unregister(routeId: string): void {
    const route = this.routes.get(routeId);
    if (!route) {
      return;
    }

    this.routes.delete(routeId);
    if (route.credential) this.options.credentials.release(route.credential);
    this.pendingToolLists.get(route)?.close();
    this.pendingToolLists.delete(route);
    for (const search of this.routeSearches.get(route) ?? []) search.abort();
    this.routeSearches.delete(route);
    removeAccountMcpRouteStatus(routeId);
    this.removeRouteFromSessionIndex(routeId, route.sessionId);
  }

  setSessionToolCallGate(
    sessionId: string,
    gate: McpProxiedToolCallGate,
  ): void {
    this.sessionToolCallGates.set(sessionId, gate);
  }

  setSessionToolListTransform(
    sessionId: string,
    transform: McpProxiedToolListTransform,
  ): void {
    this.sessionToolListTransforms.set(sessionId, transform);
  }

  setSessionToolCallTransform(
    sessionId: string,
    transform: McpProxiedToolCallTransform,
  ): void {
    this.sessionToolCallTransforms.set(sessionId, transform);
  }

  disconnectSession(sessionId: string): void {
    this.sessionToolCallGates.delete(sessionId);
    this.sessionToolCallTransforms.delete(sessionId);
    this.sessionToolListTransforms.delete(sessionId);

    const routeIds = this.routesBySession.get(sessionId);
    if (!routeIds) {
      return;
    }

    for (const routeId of Array.from(routeIds.values())) {
      this.unregister(routeId);
    }
  }

  sessionRoute(
    sessionId: string,
    serverId: string,
    configId: string,
  ): { displayName: string } | undefined {
    const routeIds = this.routesBySession.get(sessionId);
    if (!routeIds) return undefined;
    for (const routeId of Array.from(routeIds)) {
      const route = this.routes.get(routeId);
      if (route?.serverId === serverId && route.configId === configId) {
        return { displayName: route.displayName };
      }
    }
    return undefined;
  }

  codexCapabilityAuthorityIds(
    mcpServers: Record<string, unknown>,
    legacy = false,
  ): string[] {
    if (!this.options.listening()) {
      return [];
    }
    const authorityIds: string[] = [];
    for (const [serverName, value] of Object.entries(mcpServers)) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        continue;
      }
      const url: unknown = Reflect.get(value, 'url');
      if (typeof url !== 'string') {
        continue;
      }
      for (const [routeId, route] of Array.from(this.routes.entries())) {
        if (route.routeKey && this.options.proxyUrl(routeId) === url) {
          const key = legacy
            ? route.routeKey
            : (route.snapshotKey ?? route.routeKey);
          authorityIds.push(`${serverName}:${key}`);
          break;
        }
      }
    }
    return authorityIds.sort();
  }

  capabilityDigests(
    mcpServers: Record<string, unknown>,
  ): Record<string, string> {
    return Object.fromEntries(
      Object.entries(mcpServers).map(([name, value]) => {
        const config = isRecord(value) ? value : {};
        const route =
          this.options.listening() && typeof config.url === 'string'
            ? Array.from(this.routes.entries()).find(
                ([id]) => this.options.proxyUrl(id) === config.url,
              )?.[1]
            : undefined;
        const endpoint = route?.upstreamUrl ?? config.url;
        let origin: string | undefined;
        if (typeof endpoint === 'string') {
          try {
            origin = new URL(endpoint).origin;
          } catch {}
        }
        const headers = route?.headers ?? config.headers;
        const manifest = {
          type: typeof config.type === 'string' ? config.type : undefined,
          command:
            typeof config.command === 'string' ? config.command : undefined,
          origin,
          tools: Array.isArray(config.tools)
            ? config.tools
                .filter((tool): tool is string => typeof tool === 'string')
                .sort()
            : undefined,
          headerNames: isRecord(headers)
            ? Object.keys(headers)
                .map((key) => key.toLowerCase())
                .sort()
            : [],
          environmentNames: isRecord(config.env)
            ? Object.keys(config.env).sort()
            : [],
          authority: route
            ? {
                serverId: route.serverId,
                configId: route.configId,
                oauthEnabled: route.oauthEnabled,
                oauthRequired: route.oauthRequired,
                authSupplier: route.authSupplier,
              }
            : undefined,
        };
        return [name, createCopilotCapabilitySnapshot(manifest).digest];
      }),
    );
  }

  get size(): number {
    return this.routes.size;
  }

  isSessionProxyUrl(sessionId: string, url: string): boolean {
    for (const routeId of this.routesBySession.get(sessionId) ?? []) {
      if (this.options.proxyUrl(routeId) === url) return true;
    }
    return false;
  }

  hasUnconfirmedSessionPost(sessionId: string): boolean {
    const gate = this.sessionToolCallGates.get(sessionId);
    return gate !== undefined && this.uncertainPostGates.has(gate);
  }

  hasPendingSessionPosts(sessionId: string): boolean {
    for (const isPending of this.pendingSessionPosts.get(sessionId) ?? []) {
      if (isPending()) return true;
    }
    return false;
  }

  async serve(
    req: IncomingMessage,
    res: ServerResponse,
    routeId: string,
  ): Promise<void> {
    const route = this.routes.get(routeId);
    if (!route) {
      res.writeHead(404);
      res.end();
      return;
    }

    if (
      !(
        req.method === 'HEAD' && route.sessionId?.startsWith('daemon-turn-mcp:')
      ) &&
      req.method !== 'GET' &&
      req.method !== 'POST' &&
      req.method !== 'DELETE'
    ) {
      res.writeHead(405, { Allow: 'GET, POST, DELETE' });
      res.end();
      return;
    }

    const session = route.sessionId;
    if (
      req.method !== 'POST' ||
      session === null ||
      !this.sessionToolCallGates.has(session)
    ) {
      await this.forwardRequest(req, res, route);
      return;
    }
    const dispatch = { sent: false, settled: false };
    await this.trackSessionPost(
      session,
      res,
      async () => {
        try {
          await this.forwardRequest(req, res, route, dispatch);
        } finally {
          dispatch.settled = true;
        }
      },
      () => dispatch.sent || this.routes.get(routeId) === route,
    );
  }

  async trackSessionPost(
    session: string,
    res: ServerResponse,
    handle: () => Promise<void>,
    isPending = (): boolean => true,
  ): Promise<void> {
    const posts =
      this.pendingSessionPosts.get(session) ?? new Set<() => boolean>();
    posts.add(isPending);
    this.pendingSessionPosts.set(session, posts);
    const release = (): void => {
      posts.delete(isPending);
      if (!posts.size) this.pendingSessionPosts.delete(session);
    };
    try {
      await handle();
    } finally {
      if (res.destroyed || res.writableFinished) release();
      else res.once('close', release);
    }
  }

  clear(): void {
    for (const [routeId, route] of Array.from(this.routes.entries())) {
      if (route.credential) this.options.credentials.release(route.credential);
      removeAccountMcpRouteStatus(routeId);
    }
    this.routes.clear();
    this.routesBySession.clear();
  }

  private grantGeneration(route: InternalMcpProxyRoute): number | undefined {
    return route.credential
      ? this.options.credentials.generation?.(route.credential)
      : undefined;
  }

  private async answerGatedToolCall(
    gate: McpProxiedToolCallGate,
    route: InternalMcpProxyRoute,
    body: string,
    res: ServerResponse,
    mayHaveDispatched?: () => boolean,
    accountRouteTools?: (checks: SessionChecks) => Promise<AccountRouteAccess>,
    localAuthorized?: () => Promise<boolean>,
    approval?: { translated?: boolean; grant?: number },
    cancelled?: () => boolean,
  ): Promise<string | undefined> {
    const endedByCancel = (): boolean => {
      if (!cancelled?.()) return false;
      res.writeHead(202);
      res.end();
      return true;
    };
    const transform =
      route.requireToolCallGate && route.sessionId !== null
        ? this.sessionToolCallTransforms.get(route.sessionId)
        : undefined;
    const invalidRequest = (id: string | number | null): undefined => {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid MCP request.' },
      });
      return undefined;
    };
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return transform ? invalidRequest(null) : body;
    }
    if (transform && !isRecord(parsed)) return invalidRequest(null);
    const isToolCall = (value: unknown): value is Record<string, unknown> =>
      isRecord(value) && value.method === 'tools/call';
    if (Array.isArray(parsed)) {
      if (!parsed.some(isToolCall)) return body;
      writeJson(res, 200, {
        jsonrpc: '2.0',
        error: {
          code: -32600,
          message: 'Batched tool calls are not accepted on this route.',
        },
        id: null,
      });
      return undefined;
    }
    if (!isToolCall(parsed)) return body;
    const id =
      typeof parsed.id === 'string' || typeof parsed.id === 'number'
        ? parsed.id
        : null;
    const params = isRecord(parsed.params) ? parsed.params : {};
    const strictArguments =
      route.sessionId !== null &&
      this.sessionToolListTransforms.has(route.sessionId);
    if (
      strictArguments &&
      params.arguments !== undefined &&
      params.arguments !== null &&
      !isRecord(params.arguments)
    ) {
      return invalidRequest(id);
    }
    let tool = typeof params.name === 'string' ? params.name : null;
    let args = isRecord(params.arguments) ? params.arguments : {};
    let translatedBody: string | undefined;
    let translatedGrant: number | undefined;
    if (transform) {
      const grant = this.grantGeneration(route);
      let visibleTools: ReadonlyMap<string, string> | undefined;
      let listedAs: (AccountRouteAccess & { kind: 'allowed' }) | undefined;
      const listsUpstream =
        params.name === 'tool_search' &&
        (route.authSupplier === 'canopy-cloud' ||
          route.oauthEnabled ||
          Object.keys(route.headers).length > 0 ||
          route.parsedUpstream.search !== '');
      if (listsUpstream && !validToolCallEnvelope(parsed))
        return invalidRequest(id);
      if (listsUpstream && !validSearchArguments(params.arguments))
        visibleTools = new Map();
      else if (listsUpstream) {
        try {
          await transform({
            proxyUrl: this.options.proxyUrl(route.routeId),
            tool: 'tool_search',
            args: isRecord(params.arguments) ? params.arguments : {},
            preflight: true,
          });
        } catch {
          if (endedByCancel()) return undefined;
          writeJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32603,
              message:
                'The MCP tool call could not be prepared for this session.',
            },
          });
          return undefined;
        }
        if (endedByCancel()) return undefined;
        const sessionId = route.sessionId;
        let preflightCurrent: (() => boolean) | undefined;
        const sessionCurrent = (): boolean =>
          sessionId !== null &&
          this.routes.get(route.routeId) === route &&
          this.sessionToolCallTransforms.get(sessionId) === transform &&
          (preflightCurrent?.() ?? true);
        const allowed = async (): Promise<boolean> => {
          if (!sessionCurrent()) return false;
          try {
            const checked = await transform({
              proxyUrl: this.options.proxyUrl(route.routeId),
              tool: 'tool_search',
              args: isRecord(params.arguments) ? params.arguments : {},
              preflight: true,
            });
            preflightCurrent =
              'result' in checked ? checked.current : undefined;
            return sessionCurrent();
          } catch {
            return false;
          }
        };
        const access = accountRouteTools
          ? await accountRouteTools({ allowed, current: sessionCurrent })
          : { kind: 'refused' as const };
        if (endedByCancel()) return undefined;
        if (access.kind === 'signed-out') {
          route.reauthRequired = true;
          setAccountMcpRouteReauthRequired(route.routeId, true);
          writeJson(res, 401, { error: 'mcp_reauth_required' });
          return undefined;
        }
        if (access.kind === 'rate-limited') {
          res.writeHead(429, {
            'Content-Type': 'application/json',
            ...(access.retryAfter ? { 'Retry-After': access.retryAfter } : {}),
          });
          res.end(JSON.stringify({ error: 'rate_limit_exceeded' }));
          return undefined;
        }
        if (access.kind === 'reconnect') {
          route.reauthRequired = true;
          setAccountMcpRouteReauthRequired(route.routeId, true);
          writeJson(res, 401, access.answer);
          return undefined;
        }
        if (access.kind === 'unauthorized') {
          writeJson(res, 401, {
            jsonrpc: '2.0',
            error: {
              code: -32001,
              message: 'MCP server authorization required',
            },
            id: null,
          });
          return undefined;
        }
        if (access.kind === 'refused') {
          writeJson(res, 502, {
            error:
              route.authSupplier === 'canopy-cloud'
                ? 'account_route_unavailable'
                : 'mcp_route_unavailable',
          });
          return undefined;
        }
        visibleTools = access.tools;
        listedAs = access;
      }
      const prepared = await prepareTranslatedToolCall(
        parsed,
        ({ toolName, arguments: input }) =>
          transform({
            proxyUrl: this.options.proxyUrl(route.routeId),
            tool: toolName,
            args: input,
            ...(visibleTools ? { visibleTools } : {}),
            ...(grant === undefined ? {} : { grant }),
          }),
        strictArguments,
      );
      if (endedByCancel()) return undefined;
      if (prepared.kind === 'invalid') return invalidRequest(id);
      if (
        route.sessionId === null ||
        this.routes.get(route.routeId) !== route ||
        this.sessionToolCallGates.get(route.sessionId) !== gate
      ) {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message: 'Selected MCP route is unavailable.',
          },
        });
        return undefined;
      }
      if (prepared.kind === 'local') {
        const authorized = localAuthorized ? await localAuthorized() : true;
        if (endedByCancel()) return undefined;
        if (!authorized || this.grantGeneration(route) !== grant) {
          writeJson(res, 401, {
            jsonrpc: '2.0',
            error: {
              code: -32001,
              message: 'MCP server authorization required',
            },
            id: null,
          });
          return undefined;
        }
        if (listedAs?.account) {
          const listedAccount = listedAs.account;
          const current = await currentCloudAccount();
          if (endedByCancel()) return undefined;
          if (current.kind === 'signed-out') {
            route.reauthRequired = true;
            setAccountMcpRouteReauthRequired(route.routeId, true);
            writeJson(res, 401, { error: 'mcp_reauth_required' });
            return undefined;
          }
          if (
            current.kind !== 'account' ||
            current.apiKey !== listedAccount.apiKey ||
            current.baseUrl !== listedAccount.baseUrl ||
            route.sessionId === null ||
            this.routes.get(route.routeId) !== route ||
            this.sessionToolCallGates.get(route.sessionId) !== gate
          ) {
            writeJson(res, 502, { error: 'account_route_unavailable' });
            return undefined;
          }
          route.reauthRequired = false;
          setAccountMcpRouteReauthRequired(route.routeId, false);
        }
        if (endedByCancel()) return undefined;
        if (prepared.current && !prepared.current()) {
          writeJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32000,
              message: 'Selected MCP route is unavailable.',
            },
          });
          return undefined;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(prepared.body);
        return undefined;
      }
      if (prepared.kind === 'failed') {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32603,
            message:
              'The MCP tool call could not be prepared for this session.',
          },
        });
        return undefined;
      }
      tool = prepared.target.name;
      args = prepared.target.arguments;
      translatedBody = prepared.body;
      translatedGrant = grant;
    }
    let allowed: boolean | { readonly refusal: string } = false;
    if (tool !== null) {
      try {
        allowed = await gate({
          proxyUrl: this.options.proxyUrl(route.routeId),
          tool,
          args,
          ...(mayHaveDispatched && { mayHaveDispatched }),
          ...(id !== null ? { requestId: String(id) } : {}),
        });
      } catch (error) {
        logMainProcessError('MCP proxied tool-call gate failed', error);
      }
    }
    if (allowed === true) {
      if (translatedBody !== undefined && approval) {
        approval.translated = true;
        approval.grant = translatedGrant;
      }
      return translatedBody ?? body;
    }
    const text =
      isRecord(allowed) && typeof allowed.refusal === 'string'
        ? allowed.refusal
        : `${tool ?? 'Tool'} was denied.`;
    writeJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text }], isError: true },
    });
    return undefined;
  }

  private async listOAuthRouteTools(
    req: IncomingMessage,
    route: InternalMcpProxyRoute,
    checks: SessionChecks,
    cancel?: AbortSignal,
    slot?: ListingSlot,
  ): Promise<AccountRouteAccess> {
    const outcome = await this.authorizeUpstream(route);
    if (outcome.kind === 'unavailable') return { kind: 'refused' };
    if (outcome.kind === 'none' && route.oauthRequired !== false)
      return { kind: 'unauthorized' };
    let headers: Record<string, string>;
    try {
      headers = await buildForwardHeaders(req, route);
    } catch {
      return { kind: 'refused' };
    }
    if (outcome.kind === 'authorized') {
      for (const name of Object.keys(headers))
        if (name.toLowerCase() === 'authorization') delete headers[name];
      if (outcome.authorization.apply(headers) !== 'applied')
        return { kind: 'unauthorized' };
    }
    const grant = this.grantGeneration(route);
    const listed = await listRouteTools(
      route,
      headers,
      cancel,
      slot,
      async (): Promise<boolean> =>
        (await checks.allowed()) &&
        this.grantGeneration(route) === grant &&
        checks.current(),
    );
    if (listed.kind === 'unauthorized' && outcome.kind === 'authorized')
      await outcome.authorization.rejected();
    if (listed.kind === 'listed')
      return { kind: 'allowed', tools: listed.tools };
    return listed.kind === 'unauthorized' ? { kind: 'unauthorized' } : listed;
  }

  private async authorizeUpstream(
    route: InternalMcpProxyRoute,
  ): Promise<
    | { kind: 'authorized'; authorization: McpUpstreamAuthorization }
    | { kind: 'none' }
    | { kind: 'unavailable' }
  > {
    if (!route.credential) return { kind: 'none' };
    try {
      const outcome = await this.options.credentials.authorize({
        credential: route.credential,
        purpose: 'mcp.upstream.forward',
        upstreamUrl: route.upstreamUrl,
      });
      return outcome.status === 'authorized'
        ? { kind: 'authorized', authorization: outcome.authorization }
        : { kind: 'none' };
    } catch {
      return { kind: 'unavailable' };
    }
  }

  private async forwardRequest(
    req: IncomingMessage,
    res: ServerResponse,
    route: InternalMcpProxyRoute,
    dispatch?: { sent: boolean; settled: boolean },
  ): Promise<void> {
    const selectedRouteActive = (gate?: McpProxiedToolCallGate): boolean =>
      (!dispatch || this.routes.get(route.routeId) === route) &&
      (!route.requireToolCallGate ||
        (this.routes.get(route.routeId) === route &&
          route.sessionId !== null &&
          (gate
            ? this.sessionToolCallGates.get(route.sessionId) === gate
            : this.sessionToolCallGates.has(route.sessionId))));
    const selectedRouteUnavailable = (): void => {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Selected MCP route is unavailable.' },
      });
    };
    const answerAuthorizationRequired = (): void => {
      writeJson(res, 401, {
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message: 'MCP server authorization required',
        },
        id: null,
      });
    };
    const answerAuthorizationUnavailable = (): void => {
      res.setHeader('Retry-After', '30');
      writeJson(res, 503, {
        jsonrpc: '2.0',
        error: {
          code: -32002,
          message:
            'MCP authorization is temporarily unavailable. Try again shortly.',
        },
        id: null,
      });
    };
    if (!selectedRouteActive()) {
      selectedRouteUnavailable();
      return;
    }
    let authorization: McpUpstreamAuthorization | null = null;
    if (route.authSupplier !== 'canopy-cloud' && route.oauthEnabled) {
      const first = await this.authorizeUpstream(route);
      if (first.kind === 'unavailable') {
        answerAuthorizationUnavailable();
        return;
      }
      if (first.kind === 'none' && route.oauthRequired !== false) {
        answerAuthorizationRequired();
        return;
      }
      if (first.kind === 'authorized') authorization = first.authorization;
    }

    const localAuthorized = async (): Promise<boolean> => {
      if (!authorization) return true;
      if (authorization.apply({}) === 'applied') return true;
      const again = await this.authorizeUpstream(route);
      return again.kind === 'authorized'
        ? again.authorization.apply({}) === 'applied'
        : again.kind === 'none' && route.oauthRequired === false;
    };
    if (req.method === 'HEAD') {
      const authorized = await localAuthorized();
      const grant = this.grantGeneration(route);
      if (
        !authorized ||
        this.routes.get(route.routeId) !== route ||
        (route.credential && grant === undefined)
      ) {
        answerAuthorizationRequired();
        return;
      }
      res.writeHead(204, { [TURN_MCP_GRANT_HEADER]: String(grant ?? -1) });
      res.end();
      return;
    }
    const gate =
      route.sessionId !== null
        ? this.sessionToolCallGates.get(route.sessionId)
        : undefined;
    if (!selectedRouteActive(gate)) {
      selectedRouteUnavailable();
      return;
    }
    let bufferedBody: string | null = null;
    const approval: { translated?: boolean; grant?: number } = {};
    if (gate && req.method === 'POST') {
      try {
        bufferedBody = await readRequestBody(req);
      } catch (error) {
        writeJson(res, error instanceof RequestBodyTooLargeError ? 413 : 400, {
          jsonrpc: '2.0',
          error: { code: -32600, message: 'Request body could not be read.' },
          id: null,
        });
        return;
      }
      if (!selectedRouteActive(gate)) {
        selectedRouteUnavailable();
        return;
      }
      const cancelled = cancelledSearchKey(route, req, bufferedBody);
      const cancelledSearch = cancelled
        ? this.localSearches.get(cancelled)
        : undefined;
      if (cancelledSearch) {
        cancelledSearch.abort(SEARCH_CANCELLED);
        res.writeHead(202);
        res.end();
        return;
      }
      const search = new AbortController();
      const searchKey = toolSearchKey(route, req, bufferedBody);
      if (searchKey && !this.localSearches.has(searchKey))
        this.localSearches.set(searchKey, search);
      const routeSearches = this.routeSearches.get(route) ?? new Set();
      routeSearches.add(search);
      this.routeSearches.set(route, routeSearches);
      const settledSearch = (): void => {
        if (searchKey && this.localSearches.get(searchKey) === search)
          this.localSearches.delete(searchKey);
        routeSearches.delete(search);
        if (
          routeSearches.size === 0 &&
          this.routeSearches.get(route) === routeSearches
        )
          this.routeSearches.delete(route);
      };
      let outcome: string | undefined;
      try {
        outcome = await this.answerGatedToolCall(
          gate,
          route,
          bufferedBody,
          res,
          dispatch
            ? (): boolean => dispatch.sent || !dispatch.settled
            : undefined,
          async (checks): Promise<AccountRouteAccess> => {
            const gone = search;
            const onClose = (): void => {
              if (!res.writableEnded) gone.abort();
            };
            res.once('close', onClose);
            if (res.destroyed) gone.abort();
            if (gone.signal.aborted) {
              res.off('close', onClose);
              return { kind: 'refused' };
            }
            const slot = this.listingSlots.acquire(route);
            if (!slot) {
              res.off('close', onClose);
              return { kind: 'rate-limited', retryAfter: '1' };
            }
            try {
              return route.authSupplier === 'canopy-cloud'
                ? await listAccountRouteTools(
                    req,
                    route,
                    checks,
                    gone.signal,
                    slot,
                  )
                : route.oauthEnabled
                  ? await this.listOAuthRouteTools(
                      req,
                      route,
                      checks,
                      gone.signal,
                      slot,
                    )
                  : await listStaticRouteTools(
                      req,
                      route,
                      checks,
                      gone.signal,
                      slot,
                    );
            } finally {
              res.off('close', onClose);
              if (!slot.taken) slot.release();
            }
          },
          localAuthorized,
          approval,
          () => search.signal.reason === SEARCH_CANCELLED,
        );
      } finally {
        settledSearch();
      }
      if (outcome === undefined) return;
      bufferedBody = outcome;
    }
    const listTransform =
      route.requireToolCallGate && route.sessionId !== null
        ? this.sessionToolListTransforms.get(route.sessionId)
        : undefined;
    let listRequest: ToolListRequest | undefined;
    let listProxyUrl = '';
    if (listTransform && bufferedBody !== null) {
      const parsedList = toolListRequest(bufferedBody);
      if (parsedList === 'refuse') {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          error: {
            code: -32600,
            message: 'This tool list request is not accepted on this route.',
          },
          id: null,
        });
        return;
      }
      listRequest = parsedList;
    }
    const mcpSession = getHeaderValue(req.headers, 'mcp-session-id') ?? '';
    const sessionEnded = (): void => {
      if (req.method !== 'DELETE' || !mcpSession) return;
      const searches = `${route.routeId}\0${mcpSession}\0`;
      for (const [key, search] of this.localSearches)
        if (key.startsWith(searches)) search.abort(SEARCH_CANCELLED);
      if (!listTransform) return;
      this.pendingToolLists.get(route)?.endSession(mcpSession);
      try {
        void listTransform({
          proxyUrl: this.options.proxyUrl(route.routeId),
          reader: mcpSession,
          failed: true,
          closed: true,
          result: undefined,
        });
      } catch {}
    };
    const rewritesLists =
      listTransform !== undefined &&
      (listRequest !== undefined || req.method === 'GET');
    if (rewritesLists) {
      try {
        listProxyUrl = this.options.proxyUrl(route.routeId);
      } catch {
        selectedRouteUnavailable();
        return;
      }
    }

    if (!selectedRouteActive(gate)) {
      selectedRouteUnavailable();
      return;
    }

    let forwardHeaders: Record<string, string>;
    try {
      forwardHeaders = await buildForwardHeaders(req, route);
    } catch (error: unknown) {
      const signedOut =
        error instanceof CanopyCloudClientError &&
        error.code === 'missing-api-key';
      if (signedOut) {
        route.reauthRequired = true;
        setAccountMcpRouteReauthRequired(route.routeId, true);
      }
      writeJson(res, signedOut ? 401 : 502, {
        error: signedOut ? 'mcp_reauth_required' : 'account_route_unavailable',
      });
      return;
    }
    if (!selectedRouteActive(gate)) {
      selectedRouteUnavailable();
      return;
    }
    let appliedAuthorization = false;
    if (authorization) {
      if (authorization.apply(forwardHeaders) === 'applied')
        appliedAuthorization = true;
      else {
        const again = await this.authorizeUpstream(route);
        if (!selectedRouteActive(gate)) {
          selectedRouteUnavailable();
          return;
        }
        if (again.kind === 'unavailable') {
          answerAuthorizationUnavailable();
          return;
        }
        if (again.kind === 'none') {
          if (route.oauthRequired !== false) {
            answerAuthorizationRequired();
            return;
          }
          authorization = null;
        } else {
          if (again.authorization.apply(forwardHeaders) !== 'applied') {
            answerAuthorizationUnavailable();
            return;
          }
          authorization = again.authorization;
          appliedAuthorization = true;
        }
      }
    }

    const expectedGrant = req.headers[TURN_MCP_GRANT_HEADER];
    if (
      (route.pinnedGrant !== undefined &&
        this.grantGeneration(route) !== route.pinnedGrant) ||
      (approval.translated && this.grantGeneration(route) !== approval.grant) ||
      (expectedGrant !== undefined &&
        (this.routes.get(route.routeId) !== route ||
          expectedGrant !== String(this.grantGeneration(route) ?? -1)))
    ) {
      answerAuthorizationRequired();
      return;
    }

    const upstreamPath = `${route.parsedUpstream.pathname}${route.parsedUpstream.search}`;
    const options: RequestOptions = {
      protocol: route.parsedUpstream.protocol,
      hostname: route.parsedUpstream.hostname,
      port: route.parsedUpstream.port,
      method: req.method,
      path: upstreamPath,
      headers: forwardHeaders,
    };
    const requestFn =
      route.parsedUpstream.protocol === 'https:' ? httpsRequest : httpRequest;

    const listGrant = this.grantGeneration(route);
    const listRewrite = (page: {
      cursor?: string;
      result: unknown;
      failed?: boolean;
      requested?: boolean;
      ticket?: unknown;
      grant?: number;
    }): unknown => {
      const send = (sent: typeof page): unknown =>
        listTransform?.({
          proxyUrl: listProxyUrl,
          ...(listGrant === undefined ? {} : { grant: listGrant }),
          ...sent,
          ...(mcpSession ? { reader: mcpSession } : {}),
        });
      const sentUnder = page.grant ?? listGrant;
      if (
        !page.failed &&
        !page.requested &&
        sentUnder !== undefined &&
        this.grantGeneration(route) !== sentUnder
      ) {
        try {
          send({ ...page, result: undefined, failed: true });
        } catch {}
        throw new Error('The MCP tool list answers a replaced grant.');
      }
      return send(page);
    };
    let pendingLists: PendingToolLists | undefined;
    if (rewritesLists) {
      pendingLists =
        this.pendingToolLists.get(route) ??
        new PendingToolLists(undefined, (session, request) => {
          const transform =
            route.sessionId !== null
              ? this.sessionToolListTransforms.get(route.sessionId)
              : undefined;
          if (!transform) return;
          let expiredProxyUrl: string;
          try {
            expiredProxyUrl = this.options.proxyUrl(route.routeId);
          } catch {
            return;
          }
          void notifyToolListFailure(
            (page) =>
              transform({
                proxyUrl: expiredProxyUrl,
                ...page,
                ...(session ? { reader: session } : {}),
              }),
            request,
          );
        });
      this.pendingToolLists.set(route, pendingLists);
      const admitted = listRequest
        ? pendingLists.add(mcpSession, listRequest)
        : 'added';
      if (listRequest && admitted !== 'added') {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id: listRequest.id,
          error: {
            code: -32000,
            message:
              admitted === 'duplicate'
                ? 'A tool list request with this id is still waiting for its answer.'
                : 'Too many tool list requests are waiting on this route.',
          },
        });
        return;
      }
    }
    if (listRequest && listTransform) {
      let ticket: unknown;
      try {
        ticket = listRewrite({
          ...(listRequest.cursor === undefined
            ? {}
            : { cursor: listRequest.cursor }),
          result: undefined,
          requested: true,
        });
      } catch {
        ticket = undefined;
      }
      listRequest = {
        ...listRequest,
        ticket,
        ...(listGrant === undefined ? {} : { grant: listGrant }),
      };
      pendingLists?.attach(mcpSession, listRequest);
    }
    const settleOwnList = (status: number | undefined): void => {
      if (listRequest && status !== 202) {
        if (status === undefined || (status >= 200 && status < 300))
          pendingLists?.retire(mcpSession, listRequest);
        else pendingLists?.drop(mcpSession, listRequest);
      }
      if (listRequest && status === undefined && pendingLists)
        void notifyToolListFailure(listRewrite, listRequest);
    };

    const toolCallId = route.explainsRefusals
      ? toolCallIdOf(req, bufferedBody)
      : undefined;
    let upstreamResponse: IncomingMessage | undefined;
    const upstreamReq = requestFn(options, (upstreamRes) => {
      upstreamResponse = upstreamRes;
      const upstreamStatusCode = upstreamRes.statusCode;
      if (
        upstreamStatusCode !== undefined &&
        upstreamStatusCode >= 200 &&
        upstreamStatusCode < 300
      )
        sessionEnded();
      if (route.authSupplier === 'canopy-cloud') {
        if (upstreamStatusCode === 401) {
          const chunks: Buffer[] = [];
          let size = 0;
          upstreamRes.on('data', (chunk: Buffer): void => {
            size += chunk.length;
            if (size <= MAX_REQUEST_BODY_BYTES) chunks.push(chunk);
          });
          upstreamRes.on('end', (): void => {
            if (size > MAX_REQUEST_BODY_BYTES) return;
            try {
              const body: unknown = JSON.parse(
                Buffer.concat(chunks).toString('utf8'),
              );
              if (isRecord(body) && body.error === 'mcp_reauth_required') {
                route.reauthRequired = true;
                setAccountMcpRouteReauthRequired(route.routeId, true);
              }
            } catch {}
          });
        } else if (
          upstreamStatusCode &&
          upstreamStatusCode >= 200 &&
          upstreamStatusCode < 300
        ) {
          route.reauthRequired = false;
          setAccountMcpRouteReauthRequired(route.routeId, false);
        }
      }
      let invalidation: Promise<void> | undefined;
      if (appliedAuthorization && authorization && upstreamStatusCode === 401)
        invalidation = authorization.rejected();
      const forwardResponse = (): void => {
        if (res.destroyed) {
          if (dispatch) upstreamRes.resume();
          else upstreamRes.destroy();
          settleOwnList(undefined);
          return;
        }
        if (pendingLists && listTransform) {
          void relayToolList(
            upstreamRes,
            res,
            copyResponseHeaders(upstreamRes),
            { lists: pendingLists, session: mcpSession },
            listRewrite,
            listRequest,
          )
            .catch(() => {
              upstreamRes.destroy();
              res.destroy();
            })
            .finally(() => settleOwnList(upstreamRes.statusCode));
          return;
        }
        const refusedCall =
          appliedAuthorization && upstreamStatusCode === 403
            ? toolCallId?.()
            : undefined;
        if (refusedCall !== undefined) {
          void answerRefusedToolCall(upstreamRes, res, route, refusedCall);
          return;
        }
        res.writeHead(
          upstreamRes.statusCode ?? 502,
          upstreamRes.statusMessage,
          copyResponseHeaders(upstreamRes),
        );
        if (dispatch) {
          res.once('close', () => {
            if (!upstreamRes.readableEnded) {
              upstreamRes.unpipe(res);
              upstreamRes.resume();
            }
          });
        }
        upstreamRes.pipe(res);
      };
      if (invalidation)
        void invalidation.then(forwardResponse).catch(() => {
          settleOwnList(undefined);
        });
      else forwardResponse();
    });

    if (dispatch) dispatch.sent = true;
    upstreamReq.on('error', (error: Error) => {
      settleOwnList(undefined);
      if (res.headersSent) {
        res.destroy(error);
        return;
      }
      writeJson(res, 502, {
        error: 'MCP proxy upstream request failed',
        message: error.message,
      });
    });

    const upstreamClosed = dispatch
      ? new Promise<void>((resolve) => {
          let deadline: NodeJS.Timeout | undefined;
          const onDownstreamClose = (): void => {
            if (res.writableFinished) return;
            deadline = setTimeout(() => {
              upstreamReq.destroy();
            }, 30_000);
            deadline.unref();
          };
          upstreamReq.once('close', () => {
            if (
              (deadline !== undefined ||
                (res.destroyed && !res.writableFinished)) &&
              !upstreamResponse?.complete &&
              route.sessionId !== null
            ) {
              const activeGate = this.sessionToolCallGates.get(route.sessionId);
              if (activeGate) this.uncertainPostGates.add(activeGate);
            }
            clearTimeout(deadline);
            res.off('close', onDownstreamClose);
            resolve();
          });
          if (res.destroyed) onDownstreamClose();
          else res.once('close', onDownstreamClose);
        })
      : undefined;
    if (bufferedBody !== null) upstreamReq.end(bufferedBody);
    else req.pipe(upstreamReq);
    await upstreamClosed;
  }
}

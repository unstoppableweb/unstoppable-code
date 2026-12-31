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
import { classifyMcpAuthFailure } from '@canopy/execution-engine/agent-failures';
import {
  CanopyCloudClientError,
  resolveCanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import { clearAuthFailureToolNameCache } from '../lib/auth-failure-event';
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
  clearPendingAuthFailures,
  recordPendingMcpAuthFailure,
} from './pending-auth-failures';
import {
  PendingToolLists,
  notifyToolListFailure,
  relayToolList,
  toolListRequest,
  type McpProxiedToolListTransform,
  type ToolListRequest,
} from './tool-list-relay';

export type { McpProxiedToolListTransform } from './tool-list-relay';

/** A route as the connection service stores it (CAN-4126): a credential reference, never an OAuth definition or token. */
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
  /** Owner-minted reference; present exactly when the route authenticates with MCP OAuth. */
  credential?: McpCredentialRef;
  /** Delegated routes must never forward without their live parent gate. */
  requireToolCallGate?: boolean;
}
export interface AgentMcpRouteRegistration extends Omit<
  AgentMcpRoute,
  'routeId' | 'reauthRequired'
> {
  routeKey?: string;
  /**
   * The host-neutral key the capability snapshot names a plugin server's
   * route by (CAN-6168); `routeKey` names it otherwise.
   */
  snapshotKey?: string;
}

interface InternalMcpProxyRoute extends AgentMcpRoute {
  routeKey?: string;
  snapshotKey?: string;
  parsedUpstream: URL;
}

/**
 * Execution-time gate a session installs for the proxied plugin and
 * standalone MCP routes it owns. Consulted for every `tools/call` before it
 * is forwarded upstream; `false` answers the call with a denial instead, and
 * a refusal answers it with the refusal's text.
 */
export type McpProxiedToolCallGate = (call: {
  proxyUrl: string;
  tool: string;
  args: Record<string, unknown>;
  requestId?: string;
  /** False only after the proxy conclusively refused to forward this POST. */
  mayHaveDispatched?: () => boolean;
}) => Promise<boolean | { readonly refusal: string }>;

export type McpProxiedToolCallTransform = (call: {
  proxyUrl: string;
  tool: string;
  args: Record<string, unknown>;
  /**
   * For tool_search on an account route: each tool the hosted proxy grants,
   * keyed to its current declaration (see `mcpToolDeclarationKey`).
   */
  visibleTools?: ReadonlyMap<string, string>;
  /** The route's current grant generation, for an OAuth route. */
  grant?: number;
  /**
   * Asked before a search contacts the route's upstream: the session's
   * availability, consent and permission checks run, and a throw refuses the
   * search without contacting it. The translation returned is ignored.
   */
  preflight?: boolean;
}) => McpToolCallTranslation | Promise<McpToolCallTranslation>;

export interface AgentMcpConnectionsOptions {
  /** The transport's URL for a route; throws `Error('MCP proxy is not started.')` while stopped. */
  readonly proxyUrl: (routeId: string) => string;
  /** True while the transport listens. */
  readonly listening: () => boolean;
  readonly credentials: McpConnectionCredentials;
  readonly detachedPostTimeoutMs?: number;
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

function createProxyRouteId(): string {
  return randomBytes(16).toString('base64url');
}

const ACCOUNT_ACCESS_TIMEOUT_MS = 10_000;
const ACCOUNT_ACCESS_DEADLINE_MS = 30_000;
const ACCOUNT_TEARDOWN_MS = 2_000;
const ACCOUNT_LIST_MAX_PAGES = 100;
const ACCOUNT_LIST_MAX_BYTES = 8 * 1024 * 1024;

/** What a route's upstream lists now, before search reveals its catalog. */
type AccountRouteAccess =
  | {
      readonly kind: 'allowed';
      /** Each granted tool's declaration key, as the current grant lists it. */
      readonly tools: ReadonlyMap<string, string>;
      /** On an account route: the account the listing ran as. */
      readonly account?: {
        readonly apiKey: string;
        readonly baseUrl: string;
      };
    }
  | { readonly kind: 'signed-out' }
  /** The upstream's rate limit refused the listing. */
  | { readonly kind: 'rate-limited'; readonly retryAfter?: string }
  /** The upstream refused the route's credential (an OAuth route). */
  | { readonly kind: 'unauthorized' }
  /**
   * The hosted proxy asks for the connector to be reconnected: its answer,
   * with any guidance it carries, is the search's answer.
   */
  | { readonly kind: 'reconnect'; readonly answer: Record<string, unknown> }
  | { readonly kind: 'refused' };

/**
 * Upstream listings search may run at once, per route and in this process:
 * each buffers bounded pages, but nothing else bounds how many run.
 */
const MAX_ROUTE_LISTINGS = 2;
const MAX_TOTAL_LISTINGS = 8;

/** A held listing slot; the listing that takes it releases it at teardown. */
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

/** One bounded listing of a route's upstream, with the headers it was given. */
type RouteListing =
  | { readonly kind: 'listed'; readonly tools: ReadonlyMap<string, string> }
  | { readonly kind: 'rate-limited'; readonly retryAfter?: string }
  /** A 401, with its JSON body when it had one. */
  | { readonly kind: 'unauthorized'; readonly answer?: Record<string, unknown> }
  | { readonly kind: 'refused' };

/** The abort reason of a search its caller cancelled over MCP. */
const SEARCH_CANCELLED = 'cancelled';

/**
 * The session's own checks for a search's listing. `allowed` runs them
 * (availability, live consent, workflow permission) and may await; `current`
 * says, synchronously, whether what `allowed` last found still holds, so it
 * can run with no await before a page request is sent.
 */
interface SessionChecks {
  readonly allowed: () => Promise<boolean>;
  readonly current: () => boolean;
}

/** A search's key among local searches: route, MCP session, request id. */
function searchKey(
  route: InternalMcpProxyRoute,
  req: IncomingMessage,
  id: unknown,
): string | undefined {
  if (typeof id !== 'string' && typeof id !== 'number') return undefined;
  const session = getHeaderValue(req.headers, 'mcp-session-id') ?? '';
  return `${route.routeId}\0${session}\0${typeof id}:${String(id)}`;
}

/** A tool_search call's key among local searches, if the body is one. */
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

/**
 * Lists a route authenticated by its configured headers (a static bearer
 * token or key) before search reveals its cached catalog, so a credential
 * the upstream has revoked is believed. A 401 refuses the search.
 */
async function listStaticRouteTools(
  req: IncomingMessage,
  route: InternalMcpProxyRoute,
  /**
   * The session's own checks (consent included): a disconnect or withdrawn
   * consent stops the listing before its next request with the credential.
   */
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

/** The local search a `notifications/cancelled` body names, if any. */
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

/** The JSON-RPC envelope `prepareTranslatedToolCall` accepts for a call. */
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

/** Arguments tool_search accepts: a query, and a cursor string if any. */
function validSearchArguments(args: unknown): boolean {
  return (
    isRecord(args) &&
    typeof args.query === 'string' &&
    args.query.trim() !== '' &&
    Object.keys(args).every((key) => key === 'query' || key === 'cursor') &&
    (args.cursor === undefined || typeof args.cursor === 'string')
  );
}

/**
 * The signed-in account as of now. Signing out is typed whichever way the
 * credential read reports it; any other failure names no account.
 */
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

/** Names only: a strict tool schema would refuse listings search can use. */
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

/** The client's session and transport headers stay with the client. */
const ACCOUNT_LIST_OMITTED_HEADERS = new Set([
  'host',
  'accept',
  'content-type',
  'content-length',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]);

/**
 * Lists the tools the hosted proxy grants the current account on this
 * route, before a local answer reveals any of its cached catalog. The hosted
 * proxy authorizes every request against the signed-in account, the
 * connection's owner and status and any shared-project claim, and filters a
 * listing by the connection's current tool policy, so a `tools/list` with
 * the headers a forwarded call would carry gets the same decision and the
 * current grants. The listing runs in its own MCP session through the SDK
 * client, which takes answers as JSON, as SSE on the request or on the
 * session's GET stream. A JSON-RPC error, an invalid or oversized answer, a
 * failure or the deadline refuses.
 */
async function listAccountRouteTools(
  req: IncomingMessage,
  route: InternalMcpProxyRoute,
  /** The session's own checks, which each page request must still pass. */
  checks: SessionChecks,
  /** Aborts when the search's caller is gone: paging stops, teardown starts. */
  cancel?: AbortSignal,
  slot?: ListingSlot,
): Promise<AccountRouteAccess> {
  let headers: Record<string, string>;
  // The account the listing runs as; the answer is released only if it is
  // still the signed-in account when the listing ends.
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
  // The listing runs as the account recorded above, or not at all: the
  // headers read the credential again and must carry the same key.
  if (headers.Authorization !== `Bearer ${account.apiKey}`)
    return { kind: 'refused' };
  // Each page goes out only while that account is still signed in: signing
  // out or switching accounts stops the listing before its next request.
  const listed = await listRouteTools(
    route,
    headers,
    cancel,
    slot,
    // The session's checks first; the account read is the last await, and
    // its comparison is the last step before the request is sent.
    async (): Promise<boolean> => {
      if (!(await checks.allowed())) return false;
      const now = await currentCloudAccount();
      // After the account read, the account and the session's own checks
      // are compared synchronously, with no await before the send.
      return (
        now.kind === 'account' &&
        now.apiKey === account.apiKey &&
        now.baseUrl === account.baseUrl &&
        checks.current()
      );
    },
  );
  // Read once the listing settles, whatever its outcome: signing out during
  // it asks for reauthorization rather than reporting the listing's failure.
  const current = await currentCloudAccount();
  if (current.kind === 'signed-out') return { kind: 'signed-out' };
  // Every other answer, a reconnect request included, belongs to the
  // account the listing ran as and is released only while it is current.
  if (
    current.kind !== 'account' ||
    current.apiKey !== account.apiKey ||
    current.baseUrl !== account.baseUrl
  )
    return { kind: 'refused' };
  // The hosted proxy's reconnect answer is the search's, as it would be a
  // forwarded call's; its other refusals keep refusing.
  if (listed.kind === 'unauthorized')
    return listed.answer?.error === 'mcp_reauth_required'
      ? { kind: 'reconnect', answer: listed.answer }
      : { kind: 'refused' };
  if (listed.kind !== 'listed') return listed;
  return { kind: 'allowed', tools: listed.tools, account };
}

/**
 * Lists a route's upstream once, in its own MCP session through the SDK
 * client, with `headers` (the route's own, and its credential). Only the
 * route's upstream receives them. Each tool is recorded by its declaration
 * key. A JSON-RPC error, an invalid or oversized answer, a failure, the
 * deadline or `cancel` refuses; a 429 or a 401 is reported as such.
 */
async function listRouteTools(
  route: InternalMcpProxyRoute,
  headers: Record<string, string>,
  cancel?: AbortSignal,
  /** Released once this listing's session teardown has ended. */
  slot?: ListingSlot,
  /**
   * False once the credential in `headers` is no longer current: no further
   * request is sent with it, and the listing refuses.
   */
  current?: () => boolean | Promise<boolean>,
): Promise<RouteListing> {
  // The listing transport addresses the URL's own authority. A route that
  // names another virtual host with a configured Host header is not listed
  // with its credentials at all, rather than presenting them elsewhere.
  // Every Host entry counts: header names that differ only in case all
  // survive, and forwarding may use any of them.
  const authority = route.parsedUpstream.host.toLowerCase();
  if (
    Object.entries(route.headers).some(
      ([name, value]) =>
        name.toLowerCase() === 'host' && value.toLowerCase() !== authority,
    )
  )
    return { kind: 'refused' };
  // One deadline bounds the whole listing, from connect through session
  // close. The discovery fetch counts every body as it is read, so no
  // response is buffered past its bound, and an oversized one ends it all.
  const failed = new AbortController();
  const deadline = AbortSignal.any([
    AbortSignal.timeout(ACCOUNT_ACCESS_DEADLINE_MS),
    failed.signal,
  ]);
  // A caller that leaves stops the listing's requests; the session still
  // ends through the bounded teardown below.
  const listing = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
  // A 429 is answered as the upstream answered it, with its retry hint, and
  // a 401 is reported so the credential can be invalidated.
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
  // From here the teardown below releases the slot.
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
        // A name listed twice with different declarations matches nothing.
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
    // Ending the session never holds the answer and has its own short bound,
    // within the listing deadline: closing the client cancels a DELETE still
    // in flight and the session's GET stream.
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
    // The established session is ended with a request of its own, bounded
    // by the teardown alone: the listing deadline (or an oversized answer)
    // may abort the transport at any moment, its own DELETE included.
    const sessionId = transport.sessionId;
    const protocolVersion = transport.protocolVersion;
    const terminate = (): Promise<unknown> =>
      sessionId
        ? createOpenCodeDiscoveryFetch(
            AbortSignal.timeout(ACCOUNT_TEARDOWN_MS),
            () => undefined,
          )(route.parsedUpstream, {
            method: 'DELETE',
            // The listing's headers carry the route's credential: they go
            // to its own upstream only, never on through a redirect.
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

/**
 * A `Retry-After` value as whole seconds: delay-seconds as given, an
 * HTTP-date as the time left until it (at most a day), anything else none.
 */
function retryAfterSeconds(value: string): string {
  if (/^\d{1,6}$/.test(value)) return value;
  if (value.length > 64 || !/^[A-Za-z]{3}, /.test(value)) return '';
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return '';
  return String(
    Math.min(86_400, Math.max(0, Math.ceil((at - Date.now()) / 1000))),
  );
}

/** Records a 429 (with a well-formed retry hint) or a 401 the upstream answers. */
function noteRateLimit(
  fetch: FetchLike,
  limited: {
    hit: boolean;
    retryAfter: string;
    unauthorized: boolean;
    answer?: Record<string, unknown>;
  },
  current?: () => boolean | Promise<boolean>,
  /** The caller's cancellation: it ends every request but the DELETE. */
  cancel?: AbortSignal,
): FetchLike {
  return async (url, init): Promise<Response> => {
    const deleting = init?.method === 'DELETE';
    // A credential replaced or cleared mid-listing goes out on no further
    // page; ending the session may still use it.
    if (current && !deleting && !(await current()))
      throw new Error('The route credential changed during the listing.');
    // A caller that leaves ends the handshake and its notifications too,
    // not only the requests the client awaits; the session DELETE keeps its
    // own teardown bound.
    const signal =
      cancel && !deleting
        ? init?.signal
          ? AbortSignal.any([init.signal, cancel])
          : cancel
        : init?.signal;
    // The listing carries the route's credential and its answer decides
    // what search shows: it is read from the route's own endpoint only, so
    // no redirect is followed, not even within the origin.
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
      // Kept for its guidance; the discovery fetch already bounds its size.
      try {
        const answer: unknown = JSON.parse(await response.clone().text());
        if (isRecord(answer)) limited.answer = answer;
      } catch {
        /* A 401 without a JSON body carries no guidance. */
      }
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

/**
 * Worker-side agent MCP connections (CAN-4125): the upstream routes each
 * agent session owns, their tool-call gates and request forwarding. The
 * transport authenticates nothing here; it hands over a route id it parsed.
 */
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
  /**
   * Searches listing an upstream now, by route, MCP session and request id,
   * so an MCP cancellation can end one. Each holds a listing slot.
   */
  private readonly localSearches = new Map<string, AbortController>();
  /** Every in-flight gated call's search signal on a route, ended on release. */
  private readonly routeSearches = new Map<
    InternalMcpProxyRoute,
    Set<AbortController>
  >();
  /** Unanswered `tools/list` requests per gated route; released with the route. */
  private readonly pendingToolLists = new WeakMap<
    InternalMcpProxyRoute,
    PendingToolLists
  >();

  constructor(options: AgentMcpConnectionsOptions) {
    this.options = options;
  }

  register(route: AgentMcpRouteRegistration): Promise<string> {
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
      // As on unregister: the replaced route's open relays refuse every list
      // answer, and its in-flight searches stop paging with its credential.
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
      ...(route.routeKey ? { routeKey: route.routeKey } : {}),
      ...(route.snapshotKey ? { snapshotKey: route.snapshotKey } : {}),
      parsedUpstream,
    };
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

  routeStatus(routeId: string): { reauthRequired: boolean } | undefined {
    const route = this.routes.get(routeId);
    return route
      ? { reauthRequired: route.reauthRequired === true }
      : undefined;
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
    // Its pending lists and replay pages, with their timer, go with it.
    this.pendingToolLists.get(route)?.close();
    this.pendingToolLists.delete(route);
    // Its in-flight searches stop paging the upstream with its credentials;
    // each listing's teardown still ends its upstream session.
    for (const search of this.routeSearches.get(route) ?? []) search.abort();
    this.routeSearches.delete(route);
    removeAccountMcpRouteStatus(routeId);
    this.removeRouteFromSessionIndex(routeId, route.sessionId);
  }

  /** Installs (or replaces) the session's proxied tool-call gate. */
  setSessionToolCallGate(
    sessionId: string,
    gate: McpProxiedToolCallGate,
  ): void {
    this.sessionToolCallGates.set(sessionId, gate);
  }

  /**
   * Installs (or replaces) the session's `tools/list` rewrite for its gated
   * routes. The session's gate must enforce whatever the rewrite omits.
   */
  setSessionToolListTransform(
    sessionId: string,
    transform: McpProxiedToolListTransform,
  ): void {
    this.sessionToolListTransforms.set(sessionId, transform);
  }

  /** Translate tool calls for this session's explicitly gated routes. */
  setSessionToolCallTransform(
    sessionId: string,
    transform: McpProxiedToolCallTransform,
  ): void {
    this.sessionToolCallTransforms.set(sessionId, transform);
  }

  disconnectSession(sessionId: string): void {
    // Drop any auth failure this owner published but never claimed, and
    // its tool-name correlation cache (CAN-1814), unconditionally — a
    // session can end without routes still registered (e.g. already
    // unregistered individually) while either process-global registry
    // still holds an entry with no other eviction path.
    clearPendingAuthFailures(sessionId);
    clearAuthFailureToolNameCache(sessionId);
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

  /**
   * The authority ids the capability snapshot names proxied servers by:
   * a plugin route by its host-neutral key (fingerprint v2, CAN-6168),
   * any other by its route key. `legacy` gives fingerprint v1's, by route
   * key alone, to recognize a lease written before v2.
   */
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

  /** Stable config identities without persisting credentials or ephemeral proxy addresses. */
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
        // These fields are an allowlist, not a recursive hash of configuration.
        // Arbitrary headers/env/args, OAuth records and URL path/query/userinfo
        // can contain credentials. Even their hashes must never be persisted.
        const endpoint = route?.upstreamUrl ?? config.url;
        let origin: string | undefined;
        if (typeof endpoint === 'string') {
          try {
            origin = new URL(endpoint).origin;
          } catch {
            /* Invalid URLs have no public origin. */
          }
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

  /** Registered routes, for /health and the start rule. */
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

  /** Serves one request for a route id: 404 when unknown, 405 for other methods, else forwarding. */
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
    // OAuth and body buffering both precede the execution gate. A disconnected
    // client also cannot prove the forwarding coroutine has returned.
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

  /** Shutdown: removes every account route status and clears routes and the session index (gates stay). */
  clear(): void {
    for (const [routeId, route] of Array.from(this.routes.entries())) {
      if (route.credential) this.options.credentials.release(route.credential);
      removeAccountMcpRouteStatus(routeId);
    }
    this.routes.clear();
    this.routesBySession.clear();
  }

  /** The generation of an OAuth route's grant; undefined without one. */
  private grantGeneration(route: InternalMcpProxyRoute): number | undefined {
    return route.credential
      ? this.options.credentials.generation?.(route.credential)
      : undefined;
  }

  /**
   * Answers a proxied `tools/call` the session's gate refuses; batches that
   * include a tool call are refused outright rather than partially forwarded.
   * Returns the authorized wire body, or undefined if the request was answered.
   */
  private async answerGatedToolCall(
    gate: McpProxiedToolCallGate,
    route: InternalMcpProxyRoute,
    body: string,
    res: ServerResponse,
    mayHaveDispatched?: () => boolean,
    /**
     * Lists the route for a search; `allowed` is the session's own checks,
     * which every page request of the listing must still pass.
     */
    accountRouteTools?: (checks: SessionChecks) => Promise<AccountRouteAccess>,
    localAuthorized?: () => Promise<boolean>,
    /** Set when a translated call is approved: the grant it was decided under. */
    approval?: { translated?: boolean; grant?: number },
    /** True once the caller cancelled this call (a tool_search). */
    cancelled?: () => boolean,
  ): Promise<string | undefined> {
    // A cancelled search gets no result, whichever await it was cancelled in:
    // its request is acknowledged with an empty 202.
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
    // A session that rewrites tool lists validates arguments on the host, so
    // its gate must see what is forwarded: non-object arguments are invalid.
    // `null`, which some clients send for no arguments, reads as none (the
    // body is forwarded unchanged; a schema that requires fields refuses it).
    // Other sessions keep their previous handling.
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
      // tool_search answers from the cached catalog, so on an account route
      // the hosted proxy must still grant this account the connection, and
      // search shows only the tools it lists now.
      // Local answers are bound to the grant the catalog was listed under,
      // read before the upstream listing so a change during it refuses too.
      const grant = this.grantGeneration(route);
      let visibleTools: ReadonlyMap<string, string> | undefined;
      let listedAs: (AccountRouteAccess & { kind: 'allowed' }) | undefined;
      // An OAuth route's upstream is asked the same way, under its current
      // grant.
      // A route that may carry a credential (configured headers, or a query
      // on its upstream URL such as an API key) is confirmed the same way.
      const listsUpstream =
        params.name === 'tool_search' &&
        (route.authSupplier === 'canopy-cloud' ||
          route.oauthEnabled ||
          Object.keys(route.headers).length > 0 ||
          route.parsedUpstream.search !== '');
      // A call the translator would refuse opens no upstream listing: an
      // invalid envelope is answered here, and search arguments it would
      // reject need no catalog to be refused.
      if (listsUpstream && !validToolCallEnvelope(parsed))
        return invalidRequest(id);
      if (listsUpstream && !validSearchArguments(params.arguments))
        visibleTools = new Map();
      else if (listsUpstream) {
        // The session's own checks (availability, live consent, permission)
        // come before any credentialed contact with the upstream.
        try {
          await transform({
            proxyUrl: this.options.proxyUrl(route.routeId),
            tool: 'tool_search',
            args: isRecord(params.arguments) ? params.arguments : {},
            preflight: true,
          });
        } catch {
          // A search cancelled meanwhile is not answered, even with an error.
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
        // The same checks hold for every page: a disconnect or withdrawn
        // consent while the listing pages stops it before its next request.
        const sessionId = route.sessionId;
        // The session's own synchronous check from its last preflight (its
        // consent generation, for example), if it gives one.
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
      // The adapter can release its session while deciding.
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
        // A local answer must not outlive the route's upstream authorization,
        // which forwarding checks as it applies the credential.
        const authorized = localAuthorized ? await localAuthorized() : true;
        // A cancellation during that read is honored before any failure is
        // reported.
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
          // The last await before the answer: it is released only to the
          // account the hosted listing ran as.
          const current = await currentCloudAccount();
          // Cancelled during the account read: no error, and the route's
          // reconnect state is left as it was.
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
          // The hosted proxy just granted this account the connection: it
          // works, as a forwarded call's success would show.
          route.reauthRequired = false;
          setAccountMcpRouteReauthRequired(route.routeId, false);
        }
        // Cancelled during the final authorization or account reads.
        if (endedByCancel()) return undefined;
        // The session's own state (live consent included) is checked again
        // with no await before the write, so a change during the reads above
        // withholds the answer.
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

  /**
   * Lists an OAuth route's upstream under its current grant before search
   * reveals its cached catalog, so a server that withdrew access since the
   * catalog was listed is believed, not the cache. The broker's handle is
   * applied to this listing's headers only, which go to the route's own
   * upstream; a 401 invalidates the presented token, as forwarding does.
   */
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
      // The broker's header is the listing's only credential: a configured
      // one under any casing would be sent beside it.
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
      // The session's checks await; the grant is compared after them, with no
      // await before the request is sent under it.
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

  /** CAN-4126: one authorization attempt for an OAuth route. */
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

    // A session that owns this route may gate tool calls at execution time;
    // its POST bodies are read here so the JSON-RPC method can be inspected.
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
      // A cancellation of a search this proxy is answering locally ends
      // that search's listing; the upstream never saw the request.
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
      // A search registers before its preflight, so a cancellation at any
      // point before its answer ends it, and it then lists nothing.
      const search = new AbortController();
      const searchKey = toolSearchKey(route, req, bufferedBody);
      if (searchKey && !this.localSearches.has(searchKey))
        this.localSearches.set(searchKey, search);
      // Releasing the route ends its searches' credentialed listings.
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
            // A caller that disconnects mid-listing ends it at once, as does an
            // MCP cancellation (registered above).
            const gone = search;
            const onClose = (): void => {
              if (!res.writableEnded) gone.abort();
            };
            res.once('close', onClose);
            if (res.destroyed) gone.abort();
            // Cancelled before its listing: nothing is listed.
            if (gone.signal.aborted) {
              res.off('close', onClose);
              return { kind: 'refused' };
            }
            // Listings are bounded per route and in this process; a search
            // past the bound is answered as a rate limit, without listing.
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
              // A search that never reached its listing frees the slot now.
              if (!slot.taken) slot.release();
            }
          },
          async (): Promise<boolean> => {
            if (!authorization) return true;
            // The handle is never applied on a locally answered call, so it
            // reports whether the credential is still current.
            if (authorization.apply({}) === 'applied') return true;
            const again = await this.authorizeUpstream(route);
            return again.kind === 'authorized'
              ? again.authorization.apply({}) === 'applied'
              : again.kind === 'none' && route.oauthRequired === false;
          },
          approval,
          () => search.signal.reason === SEARCH_CANCELLED,
        );
      } finally {
        settledSearch();
      }
      if (outcome === undefined) return;
      bufferedBody = outcome;
    }
    // Only a gated route's session may rewrite what its runtime is told.
    const listTransform =
      route.requireToolCallGate && route.sessionId !== null
        ? this.sessionToolListTransforms.get(route.sessionId)
        : undefined;
    let listRequest: ToolListRequest | undefined;
    // Captured while the route is served: the URL the session keyed its servers by.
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
    // The client's MCP session keys its pending lists on this route.
    const mcpSession = getHeaderValue(req.headers, 'mcp-session-id') ?? '';
    // A client ending its MCP session ends that reader's catalog traversals,
    // as a closed stdio connection does, once the server accepts: a server
    // may refuse termination (405) and keep the session and its GET stream,
    // whose list answers must still be matched and rewritten.
    const sessionEnded = (): void => {
      if (req.method !== 'DELETE' || !mcpSession) return;
      // Its local searches end with it, as a cancellation ends one: their
      // listings stop paging and tear down, and none of them is answered.
      const searches = `${route.routeId}\0${mcpSession}\0`;
      for (const [key, search] of this.localSearches)
        if (key.startsWith(searches)) search.abort(SEARCH_CANCELLED);
      if (!listTransform) return;
      // The closed notice retires them; they must not expire into a second.
      // Their records stay, so a reply still queued on the session's GET
      // stream is refused rather than relayed unrewritten.
      this.pendingToolLists.get(route)?.endSession(mcpSession);
      try {
        void listTransform({
          proxyUrl: this.options.proxyUrl(route.routeId),
          reader: mcpSession,
          failed: true,
          closed: true,
          result: undefined,
        });
      } catch {
        /* The session closes as it would without the notice. */
      }
    };
    // A list POST, or a GET stream that may carry a list answered with 202.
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

    // A translated call runs only under the grant it was approved under: a
    // grant replaced while approval waited (another account, another scope)
    // must not carry it. Checked after the last await before sending.
    if (approval.translated && this.grantGeneration(route) !== approval.grant) {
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

    // Ties each page to the client's MCP session, when the server set one.
    const listGrant = this.grantGeneration(route);
    // A page names the grant its own request was sent under; otherwise this
    // request's grant applies.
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
      // A page answers under the grant its request was sent with. One that
      // arrives after that grant was replaced or revoked is never recorded:
      // its request is retired as failed and the page is refused.
      const sentUnder = page.grant ?? listGrant;
      if (
        !page.failed &&
        !page.requested &&
        sentUnder !== undefined &&
        this.grantGeneration(route) !== sentUnder
      ) {
        try {
          send({ ...page, result: undefined, failed: true });
        } catch {
          /* The page is refused either way. */
        }
        throw new Error('The MCP tool list answers a replaced grant.');
      }
      return send(page);
    };
    let pendingLists: PendingToolLists | undefined;
    if (rewritesLists) {
      pendingLists =
        this.pendingToolLists.get(route) ??
        new PendingToolLists(undefined, (session, request) => {
          // An expired request was never answered: retire what waited on it.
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
      // Orders the answer by when the list was asked for, not when it lands.
      // Issued only once admitted, so a refused request holds no ticket.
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
      // A 202 leaves the answer to the session's GET stream. A request still
      // pending after its stream failed or was cut never had its answer
      // claimed, so it is retired: a copy of that answer on the GET stream,
      // or a replay, is refused rather than relayed raw. An upstream error
      // status answered the request itself, which is simply dropped.
      if (listRequest && status !== 202) {
        if (status === undefined || (status >= 200 && status < 300))
          pendingLists?.retire(mcpSession, listRequest);
        else pendingLists?.drop(mcpSession, listRequest);
      }
      // No answer reached the ledger: retire the traversal that asked.
      if (listRequest && status === undefined && pendingLists)
        void notifyToolListFailure(listRewrite, listRequest);
    };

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
          // Observe a bounded copy while piping the original bytes and headers.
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
            } catch {
              /* Non-JSON 401 responses are forwarded too. */
            }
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
      if (
        appliedAuthorization &&
        authorization &&
        (upstreamStatusCode === 401 || upstreamStatusCode === 403)
      ) {
        const diagnostic = `OAuth token was rejected by the upstream MCP server (HTTP ${String(
          upstreamStatusCode,
        )}).`;
        if (upstreamStatusCode === 401) {
          invalidation = authorization.rejected();
        }
        // Publish for transcript attachment. A route with no owning session
        // (for example a settings-surface health check) has no turn to
        // attach to, so it is intentionally skipped here while still
        // recording the error above.
        if (route.sessionId) {
          const failure = classifyMcpAuthFailure({
            serverId: route.serverId,
            configId: route.configId,
            displayName: route.displayName,
            statusCode: upstreamStatusCode,
            diagnostic,
          });
          if (failure) {
            recordPendingMcpAuthFailure(route.sessionId, failure);
          }
        }
      }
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
      // Persist the rejection before the caller can retry the failed request.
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

    // A tracked POST can outlive its downstream client. Node closes the
    // ClientRequest on upstream completion or transport termination.
    const upstreamClosed = dispatch
      ? new Promise<void>((resolve) => {
          let deadline: NodeJS.Timeout | undefined;
          const onDownstreamClose = (): void => {
            if (res.writableFinished) return;
            deadline = setTimeout(() => {
              upstreamReq.destroy();
            }, this.options.detachedPostTimeoutMs ?? 30_000);
            deadline.unref();
          };
          upstreamReq.once('close', () => {
            // A detached caller cannot observe an incomplete upstream response.
            // Both expiry and an upstream reset can follow a committed write.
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

import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { requireBrandForRequest } from '@/lib/brand';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';
import { isMcpAccountConnectionsEnabledFor } from '@/lib/feature-flags/mcp-account-connections';
import { isDesktopCloudChatsEnabledFor } from '@/lib/feature-flags/desktop-cloud-chats';
import { acquireMcpStream } from './active-streams';
import { consumeMcpRateLimit } from '@/lib/mcp/google-calendar/rate-limit';
import {
  runCorrelatedProxyRoute,
  STRIPPED_REQUEST_HEADERS,
  withGatewayCorrelation,
  type GatewayDeliveryMarker,
} from '@/lib/llm-proxy/gateway-forward';
import {
  getOrganizationProxyConnection,
  getProxyConnection,
  type ProxyConnection,
  type ProxyConnectionLookup,
} from './service';
import { SHARED_CONNECTION_CLAIM_HEADER } from '@canopy/protocol/canopy-core';
import type { SharedConnectionCallDecision } from '@/lib/shared-connections/service';
import {
  MCP_PROXY_BRAND_CLAIM_HEADER,
  verifyMcpProxyBrandClaim,
} from './proxy-brand-claim';
import {
  getValidUpstreamToken,
  invalidateAccessToken,
  upstreamTokenFingerprint,
} from './token-resolver';
import { resolveExtraHeaders, type ExtraHeaders } from './extra-headers';
import { fetchUpstreamStream, validateUpstreamUrl } from './outbound';
import { McpToolGate } from './tool-gate';
import {
  awaitDesktopHostAnswer,
  desktopHostOnline,
  desktopReachAllowed,
  enqueueDesktopHostRequest,
} from './host-requests';
import type { PublicHttpsRequestInit } from '@/lib/plugin-marketplaces/public-https-fetch';

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_REQUESTS_PER_USER_PER_MINUTE = 600;
const REQUEST_HEADERS = [
  'accept',
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
  'content-length',
];
const RESPONSE_HEADERS = [
  'content-type',
  'content-encoding',
  'mcp-session-id',
  'mcp-protocol-version',
  'cache-control',
  'expires',
  'etag',
  'last-modified',
  'vary',
  'age',
  'retry-after',
];

class BodyTooLargeError extends Error {}

async function readCappedBody(
  body: ReadableStream<Uint8Array>,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch((): void => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function errorResponse(error: string, status: number): Response {
  return Response.json(
    { error },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}

const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/**
 * Sends one request to the owner's desktop and returns its answer (D22 to
 * D24, D27). Offline answers at once; a request is delivered at most once, so
 * one the desktop lost is never retried here.
 */
async function forwardToDesktop(
  request: Request,
  caller: CurrentCanopyApiUser,
  connection: ProxyConnection,
  signal: AbortSignal,
  marker: GatewayDeliveryMarker,
): Promise<Response> {
  if (connection.hostApiKeyId === null) return errorResponse('not_found', 404);
  // Off for the owner: the desktop reads as unavailable, at once.
  if (
    !(await isDesktopCloudChatsEnabledFor(
      await buildBrowserUserFeatureFlagContext(caller),
    ))
  )
    return errorResponse('mcp_desktop_offline', 503);
  // Reach-back serves the owner's own desktop; only a personal row has one.
  if (connection.userId === null) return errorResponse('not_found', 404);
  const chat = await desktopReachAllowed(caller, connection.userId);
  if (chat === null)
    return errorResponse('mcp_desktop_not_available_here', 403);
  // No server-initiated streams over reach-back (D24); MCP allows a 405.
  const method = request.method.toUpperCase();
  if (method !== 'POST' && method !== 'DELETE')
    return errorResponse('method_not_allowed', 405);
  const now = new Date();
  if (!(await desktopHostOnline(connection.hostApiKeyId, now)))
    return errorResponse('mcp_desktop_offline', 503);
  let body = new Uint8Array();
  if (request.body) {
    try {
      body = await readCappedBody(request.body);
    } catch (error) {
      if (error instanceof BodyTooLargeError)
        return errorResponse('request_body_too_large', 413);
      throw error;
    }
  }
  const tools = enabledTools(connection.enabledTools);
  const gate = new McpToolGate(tools);
  if (tools !== null && body.byteLength > 0) {
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return errorResponse('invalid_json', 400);
    }
    const rejection = gate.rejectDisabledToolCall(json);
    if (rejection !== null)
      return Response.json(rejection, {
        headers: { 'cache-control': 'no-store' },
      });
  }
  // Visible to the desktop once enqueued: from here a failure may follow a
  // run, so it must not read as never sent (a retry would run it again).
  marker.transmitted = true;
  const { requestId, deadlineAt } = await enqueueDesktopHostRequest(
    { id: connection.id, hostApiKeyId: connection.hostApiKeyId },
    { method, headers: request.headers, body, chat },
    now,
  );
  const outcome = await awaitDesktopHostAnswer(requestId, deadlineAt, signal);
  if (outcome.kind === 'timeout')
    return errorResponse('mcp_desktop_timeout', 504);
  if (outcome.kind === 'withdrawn')
    return outcome.reason === 'deadline'
      ? errorResponse('mcp_desktop_timeout', 504)
      : errorResponse('mcp_desktop_lost', 502);
  const headers = new Headers({ 'cache-control': 'no-store' });
  for (const [name, value] of Object.entries(outcome.headers))
    if (value !== undefined) headers.set(name, value);
  // A null-body status can't carry one, even empty.
  if (NULL_BODY_STATUSES.has(outcome.status))
    return new Response(null, { status: outcome.status, headers });
  return new Response(desktopAnswerBody(outcome, gate, tools !== null), {
    status: outcome.status,
    headers,
  });
}

/**
 * The desktop's answer, with `tools/list` narrowed to the connection's
 * enabled tools as an HTTP upstream's is. Error statuses stay opaque.
 */
function desktopAnswerBody(
  outcome: {
    readonly status: number;
    readonly headers: Partial<Record<string, string>>;
    readonly body: Buffer;
  },
  gate: McpToolGate,
  gated: boolean,
): BodyInit {
  const raw = new Uint8Array(outcome.body);
  if (!gated || outcome.status < 200 || outcome.status >= 300) return raw;
  const contentType = outcome.headers['content-type']?.toLowerCase() ?? '';
  if (contentType.includes('text/event-stream'))
    return new Blob([raw]).stream().pipeThrough(gate.createSseTransformer());
  if (!contentType.includes('application/json')) return raw;
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return raw;
  }
  const filtered = gate.filterToolsListResponse(json);
  return filtered === json ? raw : JSON.stringify(filtered);
}

function reauthRequired(
  connection: ProxyConnection,
  /** An organization's connection, which only its owners and admins reconnect. */
  shared = false,
): Response {
  return Response.json(
    {
      error: 'mcp_reauth_required',
      connectionId: connection.externalId,
      displayName: connection.displayName,
      // What a person on the project can do about it (CAN-6253).
      ...(shared
        ? {
            message: `Ask an organization owner or admin to reconnect ${sharedConnectionName(connection)}.`,
          }
        : {}),
    },
    { status: 401, headers: { 'cache-control': 'no-store' } },
  );
}

function enabledTools(value: ProxyConnection['enabledTools']): string[] | null {
  if (value === null) return null;
  // Corrupt non-null policies fail closed, rather than granting all tools.
  return Array.isArray(value)
    ? value.filter((tool): tool is string => typeof tool === 'string')
    : [];
}

function upstreamHeaders(request: Request): Headers {
  const headers = new Headers();
  const connectionHeaders = new Set(
    (request.headers.get('connection') ?? '')
      .toLowerCase()
      .split(',')
      .map((name): string => name.trim()),
  );
  for (const name of REQUEST_HEADERS) {
    // The LLM proxy strips length because it rewrites bodies. This proxy retains
    // exact request bytes, including its buffered gate path, so length is safe.
    if (
      (STRIPPED_REQUEST_HEADERS.has(name) && name !== 'content-length') ||
      connectionHeaders.has(name)
    )
      continue;
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

async function forwardResponse(
  response: Response,
  gate: McpToolGate,
  gated: boolean,
): Promise<Response> {
  const headers = new Headers();
  const hopHeaders = new Set(
    (response.headers.get('connection') ?? '')
      .toLowerCase()
      .split(',')
      .map((name): string => name.trim()),
  );
  for (const name of RESPONSE_HEADERS) {
    if (hopHeaders.has(name)) continue;
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  let body = response.body;
  if (
    gated &&
    response.ok &&
    response.headers.has('content-encoding') &&
    response.headers.get('content-encoding') !== 'identity'
  ) {
    await body?.cancel();
    return errorResponse('unsupported_upstream_encoding', 502);
  }
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  // Error statuses must remain opaque, including 403 JSON/SSE payloads.
  if (body && response.ok) {
    if (contentType.includes('text/event-stream')) {
      body = body.pipeThrough(gate.createSseTransformer());
    } else if (gated && contentType.includes('application/json')) {
      let raw: Uint8Array<ArrayBuffer>;
      try {
        raw = await readCappedBody(body);
      } catch (error) {
        // readCappedBody cancels the tracked upstream body and releases its slot.
        if (error instanceof BodyTooLargeError)
          return errorResponse('upstream_response_too_large', 502);
        throw error;
      }
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return new Response(raw, { status: response.status, headers });
      }
      const filtered = gate.filterToolsListResponse(json);
      return new Response(filtered === json ? raw : JSON.stringify(filtered), {
        status: response.status,
        headers,
      });
    }
  }
  return new Response(body, { status: response.status, headers });
}

/**
 * The brand whose catalog decides which curated servers this call may reach
 * (REG-3042). A cloud chat reaches the proxy through the shared broker host,
 * which names its own brand, so a session token is trusted only with the
 * brand its bundle's producer signed for this route; an account key calls the
 * host of its own brand. Null when neither names one, which the connection
 * gate refuses for a curated server rather than treating as any brand.
 */
async function proxyCatalogBrand(
  request: Request,
  routeId: string,
  sessionToken: boolean,
): Promise<string | null> {
  if (sessionToken)
    return verifyMcpProxyBrandClaim(
      routeId,
      request.headers.get(MCP_PROXY_BRAND_CLAIM_HEADER),
    );
  const brand = await requireBrandForRequest(request);
  return brand instanceof Response ? null : brand.id;
}

function refusal(
  lookup: Extract<ProxyConnectionLookup, { ok: false }>,
): Response {
  return lookup.reason === 'catalog_brand_unresolved'
    ? errorResponse('mcp_catalog_brand_unresolved', 403)
    : errorResponse('not_found', 404);
}

/** A shared connection as people see it: its label, else the service's name. */
function sharedConnectionName(
  connection: Pick<ProxyConnection, 'label' | 'displayName'>,
): string {
  return connection.label ?? connection.displayName;
}

type SharedConnectionAllowed = Extract<
  SharedConnectionCallDecision,
  { ok: true }
>;

/**
 * The shared connections check (CAN-6243) for a call to an organization
 * connection: the claim the chat sent, re-checked against the person's
 * project grant and the project's bindings and limits on every call.
 */
async function authorizeSharedCall(
  request: Request,
  user: CurrentCanopyApiUser,
  connection: ProxyConnection,
): Promise<SharedConnectionCallDecision> {
  if (connection.ownerOrganizationId === null)
    return {
      ok: false,
      reason: 'claimInvalid',
      message: 'This connection is not shared with a project.',
    };
  const [{ authorizeSharedConnectionCall }, { prismaSharedConnectionStore }] =
    await Promise.all([
      import('@/lib/shared-connections/service'),
      import('@/lib/shared-connections/prisma-store'),
    ]);
  return authorizeSharedConnectionCall(prismaSharedConnectionStore, {
    caller: { userId: user.id, apiKeyId: user.apiKeyId },
    connection: {
      externalId: connection.externalId,
      ownerOrganizationId: connection.ownerOrganizationId,
      // As the claim names it: the connection's label, else the service.
      name: sharedConnectionName(connection),
      enabledTools: enabledTools(connection.enabledTools),
      // A list the proxy can't read counts as none: every tool a write.
      readOnlyTools:
        connection.readOnlyTools === null
          ? null
          : (enabledTools(connection.readOnlyTools) ?? []),
    },
    claimToken: request.headers.get(SHARED_CONNECTION_CLAIM_HEADER),
  });
}

/**
 * Records one tool call to an organization connection (CAN-6249) from what
 * the proxy knows: the person it authenticated and, when the claim was
 * valid, the claim's chat and a project of the connection's own
 * organization. Never throws.
 */
async function recordSharedUse(
  user: CurrentCanopyApiUser,
  connection: ProxyConnection,
  decision: SharedConnectionCallDecision,
  call: { readonly method: string; readonly tool: string | null },
  outcome: { readonly allowed: boolean; readonly reason: string | null },
): Promise<void> {
  if (connection.ownerOrganizationId === null) return;
  const project =
    decision.project?.organizationId === connection.ownerOrganizationId
      ? decision.project
      : undefined;
  const { recordSharedConnectionUse } =
    await import('@/lib/shared-connections/usage');
  await recordSharedConnectionUse({
    organizationId: connection.ownerOrganizationId,
    connection: { id: connection.id, name: sharedConnectionName(connection) },
    userId: user.id,
    project: project
      ? { trackedWorkspaceId: project.trackedWorkspaceId, name: project.name }
      : null,
    chatId: project && decision.claim ? decision.claim.chat : null,
    runKind: decision.claim?.run ?? null,
    method: call.method,
    tool: call.tool,
    outcome: outcome.allowed ? 'ALLOWED' : 'REFUSED',
    reason: outcome.reason,
  });
}

/**
 * Tells the organization's owners and admins that a scheduled run tried a
 * write its automation wasn't allowed (CAN-6252), once a day per connection,
 * project and tool. Never throws.
 */
async function noticeScheduledWriteRefused(
  user: CurrentCanopyApiUser,
  connection: ProxyConnection,
  decision: SharedConnectionAllowed,
  tool: string | null,
): Promise<void> {
  if (connection.ownerOrganizationId === null) return;
  const { queueSharedConnectionAdminNotice } =
    await import('@/lib/shared-connections/admin-notices');
  await queueSharedConnectionAdminNotice({
    organizationId: connection.ownerOrganizationId,
    kind: 'scheduledWriteRefused',
    connection: { id: connection.id, name: sharedConnectionName(connection) },
    project: {
      trackedWorkspaceId: decision.project.trackedWorkspaceId,
      name: decision.project.name,
    },
    userId: user.id,
    tool,
  });
}

/**
 * A refused shared connection call, recorded. A JSON-RPC request gets a
 * JSON-RPC error whose message the agent can relay ("You aren't on the
 * project ..."); any other request gets a 403 with the same message.
 */
async function sharedConnectionRefusal(
  request: Request,
  user: CurrentCanopyApiUser,
  connection: ProxyConnection,
  decision: Extract<SharedConnectionCallDecision, { ok: false }>,
): Promise<Response> {
  let id: string | number | null | undefined;
  let call: { readonly method: string; readonly tool: string | null } = {
    method: request.method.toUpperCase(),
    tool: null,
  };
  if (request.body) {
    try {
      const { jsonRpcCall } = await import('@/lib/shared-connections/usage');
      const parsed = jsonRpcCall(
        JSON.parse(
          new TextDecoder().decode(await readCappedBody(request.body)),
        ),
      );
      if (parsed) {
        call = parsed;
        id = parsed.id ?? undefined;
      }
    } catch {
      id = undefined;
    }
  }
  await recordSharedUse(user, connection, decision, call, {
    allowed: false,
    reason: decision.reason,
  });
  if (id !== undefined)
    return Response.json(
      {
        jsonrpc: '2.0',
        id,
        error: { code: -32001, message: decision.message },
      },
      { headers: { 'cache-control': 'no-store' } },
    );
  return Response.json(
    {
      error: 'mcp_shared_connection_refused',
      reason: decision.reason,
      message: decision.message,
    },
    { status: 403, headers: { 'cache-control': 'no-store' } },
  );
}

/**
 * The gate for a shared connection's request body: a batch carrying a tool
 * call is refused (it could not be recorded call by call), and a single tool
 * call is recorded, allowed or refused, before anything goes upstream.
 */
async function sharedToolCallRejection(
  json: unknown,
  gate: McpToolGate,
  /** Why a scheduled run may not call a tool (CAN-6252), or null. */
  writeRefusal: (tool: string) => string | null,
  record: (
    call: { readonly method: string; readonly tool: string | null },
    refusal: 'toolLimited' | 'writeNotAllowed' | null,
  ) => Promise<void>,
): Promise<unknown> {
  if (Array.isArray(json)) {
    const batchedCall = json.some(
      (item: unknown): boolean =>
        typeof item === 'object' &&
        item !== null &&
        'method' in item &&
        item.method === 'tools/call',
    );
    return batchedCall
      ? {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32600,
            message: 'Batched tool calls are not accepted on this route.',
          },
        }
      : null;
  }
  const { jsonRpcCall } = await import('@/lib/shared-connections/usage');
  const call = jsonRpcCall(json);
  const rejection = gate.rejectDisabledToolCall(json);
  if (call?.method !== 'tools/call') return rejection;
  if (rejection !== null) {
    await record(call, 'toolLimited');
    return rejection;
  }
  const writeMessage = call.tool === null ? null : writeRefusal(call.tool);
  await record(call, writeMessage === null ? null : 'writeNotAllowed');
  return writeMessage === null
    ? null
    : {
        jsonrpc: '2.0',
        id: call.id ?? null,
        error: { code: -32602, message: writeMessage },
      };
}

async function forward(
  request: Request,
  routeId: string,
  path: string[],
  marker: GatewayDeliveryMarker,
): Promise<Response> {
  const auth = await getCurrentCanopyApiUser(request, {
    requiredScope: 'mcp-proxy',
  });
  if (!auth.ok) return errorResponse(auth.error, auth.status);
  if (
    !(await isMcpAccountConnectionsEnabledFor(
      await buildBrowserUserFeatureFlagContext(auth.user),
    ))
  )
    return errorResponse('not_found', 404);
  const catalogBrand = await proxyCatalogBrand(
    request,
    routeId,
    auth.user.apiKeySource === 'COWORK_SESSION',
  );
  let lookup = await getProxyConnection(auth.user, routeId, catalogBrand);
  let shared: SharedConnectionAllowed | null = null;
  if (!lookup.ok && lookup.reason === 'not_found') {
    // Not the caller's own: an organization's, served only with a claim for
    // a project that holds it (CAN-6243).
    const organization = await getOrganizationProxyConnection(
      routeId,
      catalogBrand,
    );
    if (organization.ok) {
      const decision = await authorizeSharedCall(
        request,
        auth.user,
        organization.connection,
      );
      if (!decision.ok)
        return sharedConnectionRefusal(
          request,
          auth.user,
          organization.connection,
          decision,
        );
      shared = decision;
    }
    if (organization.ok || organization.reason !== 'not_found')
      lookup = organization;
  }
  if (!lookup.ok) return refusal(lookup);
  const { connection } = lookup;
  if (connection.status === 'REAUTH_REQUIRED')
    return reauthRequired(connection, shared !== null);
  const userLimit = consumeMcpRateLimit(
    `mcp-proxy-user:${auth.user.id}`,
    MAX_REQUESTS_PER_USER_PER_MINUTE,
  );
  const limit = userLimit.limited
    ? userLimit
    : consumeMcpRateLimit(`mcp-proxy:${auth.user.id}:${connection.id}`);
  if (limit.limited) {
    const response = errorResponse('rate_limit_exceeded', 429);
    response.headers.set('retry-after', String(limit.retryAfterSeconds));
    return response;
  }
  const slot = acquireMcpStream(
    `${auth.user.id}:${connection.id}`,
    String(auth.user.id),
    request.signal,
  );
  if (!slot) return errorResponse('too_many_streams', 429);
  let handedOff = false;
  try {
    slot.signal.throwIfAborted();
    const length = request.headers.get('content-length');
    if (
      length !== null &&
      (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))
    )
      return errorResponse('invalid_content_length', 400);
    if (length !== null && Number(length) > MAX_BODY_BYTES)
      return errorResponse('request_body_too_large', 413);
    // Encoded requests cannot be inspected by the JSON gate and would also make
    // the raw byte cap misleading. MCP uses uncompressed JSON requests.
    if (request.headers.has('content-encoding'))
      return errorResponse('unsupported_content_encoding', 415);
    if (
      path.some(
        (segment): boolean =>
          segment === '.' || segment === '..' || /[/\\]/.test(segment),
      )
    )
      return errorResponse('invalid_path', 400);
    // Reach-back (CAN-6176): the owner's desktop answers; nothing is fetched.
    if (connection.kind === 'DESKTOP')
      return await forwardToDesktop(
        request,
        auth.user,
        connection,
        slot.signal,
        marker,
      );
    const url = validateUpstreamUrl(connection.upstreamUrl);
    if (path.length)
      url.pathname = `${url.pathname.replace(/\/$/, '')}/${path.map(encodeURIComponent).join('/')}`;
    // Preserve configured query parameters and append the caller's raw query.
    const search = new URL(request.url).search.slice(1);
    if (search) url.search += `${url.search ? '&' : '?'}${search}`;
    url.hash = '';
    // A shared connection calls only the tools its project allows.
    const tools = shared ? shared.tools : enabledTools(connection.enabledTools);
    const gate = shared
      ? new McpToolGate(tools, shared.toolRefusalMessage)
      : new McpToolGate(tools);
    const headers = upstreamHeaders(request);
    let extraHeaders: ExtraHeaders;
    try {
      extraHeaders = resolveExtraHeaders(connection);
    } catch {
      return errorResponse('mcp_extra_headers_unavailable', 502);
    }
    // Applied after the strip pass: the caller's stripped headers (x-api-key)
    // never reach the upstream, forwarded MCP headers win, and upstream auth
    // is set after these.
    for (const [name, value] of Object.entries(extraHeaders))
      if (!headers.has(name)) headers.set(name, value);
    let body: PublicHttpsRequestInit['body'] = request.body ?? undefined;
    // A shared connection's calls are always read, so each one is recorded.
    const inspected = tools !== null || shared !== null;
    const streamed = body !== undefined && !inspected;
    let oversized = false;
    const uploadAbort = new AbortController();
    const signal = AbortSignal.any([slot.signal, uploadAbort.signal]);
    let checkedUpload: Promise<void> = Promise.resolve();
    if (request.body && inspected) {
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        bytes = await readCappedBody(request.body);
      } catch (error) {
        if (error instanceof BodyTooLargeError)
          return errorResponse('request_body_too_large', 413);
        throw error;
      }
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        return errorResponse('invalid_json', 400);
      }
      const rejection = shared
        ? await sharedToolCallRejection(
            json,
            gate,
            shared.writeRefusal,
            async (call, refusal) => {
              await recordSharedUse(auth.user, connection, shared, call, {
                allowed: refusal === null,
                reason: refusal,
              });
              if (refusal === 'writeNotAllowed')
                await noticeScheduledWriteRefused(
                  auth.user,
                  connection,
                  shared,
                  call.tool,
                );
            },
          )
        : gate.rejectDisabledToolCall(json);
      if (rejection !== null)
        return Response.json(rejection, {
          headers: { 'cache-control': 'no-store' },
        });
      body = bytes;
    } else if (request.body) {
      let size = 0;
      const capped = request.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller): void {
            size += chunk.byteLength;
            if (size > MAX_BODY_BYTES) {
              oversized = true;
              throw new BodyTooLargeError();
            }
            controller.enqueue(chunk);
          },
        }),
        { signal },
      );
      // The audit branch ensures a 413 even when upstream responds before reading
      // the body. tee can queue at most the capped 1 MiB; it stores no replay copy.
      const [outgoing, audit] = capped.tee();
      body = outgoing;
      checkedUpload = (async (): Promise<void> => {
        const reader = audit.getReader();
        try {
          while (!(await reader.read()).done) {
            /* Counted by the transform. */
          }
        } catch {
          uploadAbort.abort();
        } finally {
          reader.releaseLock();
        }
      })();
    }
    let token: string | null;
    try {
      token =
        connection.authMode === 'NONE'
          ? null
          : await getValidUpstreamToken(connection.id);
    } catch {
      uploadAbort.abort();
      throw new Error('MCP token resolution failed');
    }
    const unavailableToken = async (): Promise<Response> => {
      // Read again on the lane the call was served on: an organization's
      // connection has no user, so the personal lookup never finds it.
      const lookup = await (
        shared
          ? getOrganizationProxyConnection(routeId, catalogBrand)
          : getProxyConnection(auth.user, routeId, catalogBrand)
      ).catch(() => null);
      if (lookup === null) return errorResponse('mcp_token_unavailable', 503);
      if (!lookup.ok) return refusal(lookup);
      const current = lookup.connection;
      return current.status === 'REAUTH_REQUIRED'
        ? reauthRequired(current, shared !== null)
        : errorResponse('mcp_token_unavailable', 503);
    };
    if (connection.authMode !== 'NONE' && !token) {
      uploadAbort.abort();
      return unavailableToken();
    }
    const send = async (): Promise<Response> => {
      if (token) headers.set('authorization', `Bearer ${token}`);
      headers.set('accept-encoding', 'identity');
      const init: PublicHttpsRequestInit = {
        method:
          request.method === 'POST'
            ? 'POST'
            : request.method === 'DELETE'
              ? 'DELETE'
              : 'GET',
        headers: Object.fromEntries(headers),
        body,
      };
      marker.transmitted = true;
      return fetchUpstreamStream(url.toString(), init, { signal });
    };
    let response: Response;
    try {
      response = await send();
      await checkedUpload;
      if (oversized) {
        await response.body?.cancel().catch((): void => {});
        return errorResponse('request_body_too_large', 413);
      }
      signal.throwIfAborted();
    } catch (error) {
      uploadAbort.abort();
      await checkedUpload;
      if (oversized) return errorResponse('request_body_too_large', 413);
      throw error;
    }
    if (response.status === 401 && token) {
      await invalidateAccessToken(
        connection.id,
        upstreamTokenFingerprint(token),
      );
      token = await getValidUpstreamToken(connection.id);
      if (!token) {
        await response.body?.cancel();
        return unavailableToken();
      }
      // Once body bytes may have reached upstream, never replay the operation.
      if (!streamed) {
        await response.body?.cancel();
        response = await send();
        if (response.status === 401) {
          await response.body?.cancel();
          await invalidateAccessToken(
            connection.id,
            upstreamTokenFingerprint(token),
            { terminal: true },
          );
          return reauthRequired(connection);
        }
      }
    }
    if (response.body) {
      response = new Response(slot.trackBody(response.body), {
        status: response.status,
        headers: response.headers,
      });
    } else {
      slot.release();
    }
    const forwarded = await forwardResponse(response, gate, tools !== null);
    handedOff = true;
    return forwarded;
  } finally {
    if (!handedOff) slot.release();
  }
}

/** Sanitize failures before the shared correlation boundary can log them. */
export function proxyMcpRequest(
  request: Request,
  routeId: string,
  path: string[] = [],
): Promise<Response> {
  return runCorrelatedProxyRoute(async (marker): Promise<Response> => {
    try {
      return withGatewayCorrelation(
        await forward(request, routeId, path, marker),
      );
    } catch {
      // Upstream errors can contain credentials or full URLs. Do not attach cause.
      throw new Error('MCP proxy request failed');
    }
  });
}

import {
  MCP_ACCEPT_HEADER,
  MCP_MAX_RESPONSE_BYTES,
  readMcpJsonRpcMessage,
} from '@canopy/mcp-oauth-core';
import type { AccountMcpUpstreamTool } from '@canopy/protocol/mcp-servers';
import { prisma } from '@/lib/prisma';
import { consumeMcpRateLimit } from '@/lib/mcp/google-calendar/rate-limit';
import { resolveExtraHeaders } from './extra-headers';
import { fetchUpstreamStream, validateUpstreamUrl } from './outbound';
import {
  getOrganizationProxyConnectionById,
  getProxyConnectionById,
  McpConnectionError,
  type ProxyConnection,
} from './service';
import {
  getValidUpstreamToken,
  invalidateAccessToken,
  upstreamTokenFingerprint,
} from './token-resolver';

const PROTOCOL_VERSION = '2025-06-18';
const REQUEST_TIMEOUT_MS = 10_000;
const TOTAL_TIMEOUT_MS = 30_000;
const MAX_PAGES = 20;
const MAX_TOOLS = 1000;
const MAX_NAME_LENGTH = 256;
const MAX_TITLE_LENGTH = 256;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_LISTINGS_PER_USER_PER_MINUTE = 30;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The upstream refused the stored credential; the caller must reconnect. */
class UpstreamUnauthorized extends Error {}

function unavailable(): McpConnectionError {
  return new McpConnectionError('tools_unavailable', 502);
}

function optionalText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function parseTool(value: unknown): AccountMcpUpstreamTool | null {
  if (
    !isRecord(value) ||
    typeof value.name !== 'string' ||
    !value.name ||
    value.name.length > MAX_NAME_LENGTH
  )
    return null;
  const annotations = isRecord(value.annotations) ? value.annotations : {};
  const title =
    optionalText(value.title, MAX_TITLE_LENGTH) ??
    optionalText(annotations.title, MAX_TITLE_LENGTH);
  const description = optionalText(value.description, MAX_DESCRIPTION_LENGTH);
  return {
    name: value.name,
    ...(title && title !== value.name ? { title } : {}),
    ...(description ? { description } : {}),
    ...(typeof annotations.readOnlyHint === 'boolean'
      ? { readOnly: annotations.readOnlyHint }
      : {}),
  };
}

interface Session {
  url: string;
  headers: Headers;
  signal: AbortSignal;
}

async function post(
  session: Session,
  body: Record<string, unknown>,
): Promise<Response> {
  const response = await fetchUpstreamStream(
    session.url,
    {
      method: 'POST',
      headers: {
        ...Object.fromEntries(session.headers),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    {
      signal: AbortSignal.any([
        session.signal,
        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ]),
    },
  );
  if (response.status === 401) {
    await response.body?.cancel().catch((): void => {});
    throw new UpstreamUnauthorized();
  }
  return response;
}

/** A malformed or oversized body still releases the upstream stream. */
async function readMessage(
  response: Response,
): Promise<{ message: Record<string, unknown>; bytesRead: number }> {
  try {
    return await readMcpJsonRpcMessage(response);
  } catch {
    await response.body?.cancel().catch((): void => {});
    throw unavailable();
  }
}

async function request(
  session: Session,
  body: Record<string, unknown>,
): Promise<{ result: Record<string, unknown>; response: Response }> {
  const response = await post(session, body);
  if (!response.ok) {
    await response.body?.cancel().catch((): void => {});
    throw unavailable();
  }
  const { message } = await readMessage(response);
  if (!isRecord(message.result)) throw unavailable();
  return { result: message.result, response };
}

async function listWithToken(
  connection: ProxyConnection,
  token: string | null,
  signal: AbortSignal,
): Promise<AccountMcpUpstreamTool[]> {
  const headers = new Headers(resolveExtraHeaders(connection));
  headers.set('accept', MCP_ACCEPT_HEADER);
  headers.set('accept-encoding', 'identity');
  if (token) headers.set('authorization', `Bearer ${token}`);
  const session: Session = {
    url: validateUpstreamUrl(connection.upstreamUrl).toString(),
    headers,
    signal,
  };
  const init = await request(session, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'canopy-tool-listing', version: '1.0.0' },
    },
  });
  const sessionId = init.response.headers.get('mcp-session-id');
  headers.set(
    'mcp-protocol-version',
    typeof init.result.protocolVersion === 'string'
      ? init.result.protocolVersion
      : PROTOCOL_VERSION,
  );
  if (sessionId) headers.set('mcp-session-id', sessionId);
  try {
    const initialized = await post(session, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    await initialized.body?.cancel().catch((): void => {});
    if (!initialized.ok) throw unavailable();
    const tools = new Map<string, AccountMcpUpstreamTool>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let totalBytes = 0;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const response = await post(session, {
        jsonrpc: '2.0',
        id: page + 2,
        method: 'tools/list',
        params: cursor ? { cursor } : {},
      });
      if (!response.ok) {
        await response.body?.cancel().catch((): void => {});
        throw unavailable();
      }
      const { message, bytesRead } = await readMessage(response);
      totalBytes += bytesRead;
      if (totalBytes > MCP_MAX_RESPONSE_BYTES * 4) throw unavailable();
      if (!isRecord(message.result) || !Array.isArray(message.result.tools))
        throw unavailable();
      for (const raw of message.result.tools) {
        const tool = parseTool(raw);
        if (tool && !tools.has(tool.name)) tools.set(tool.name, tool);
        if (tools.size > MAX_TOOLS) throw unavailable();
      }
      const next = message.result.nextCursor;
      if (typeof next !== 'string' || !next || seenCursors.has(next))
        return [...tools.values()];
      seenCursors.add(next);
      cursor = next;
    }
    throw unavailable();
  } finally {
    if (sessionId)
      void fetchUpstreamStream(
        session.url,
        { method: 'DELETE', headers: Object.fromEntries(headers) },
        { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      )
        .then((response): Promise<void> | undefined => response.body?.cancel())
        .catch((): void => {});
  }
}

/**
 * Lists every tool the connection's upstream advertises, ignoring the
 * connection's own tool policy, so its owner can choose which to enable. The
 * proxy route cannot serve this: it filters `tools/list` by that policy.
 */
export async function listUpstreamTools(
  user: { id: number },
  id: string,
): Promise<AccountMcpUpstreamTool[]> {
  return listConnectionTools(user, await getProxyConnectionById(user, id));
}

/**
 * {@link listUpstreamTools} for an organization's connection (CAN-6248), so
 * an admin can limit a project to some of its tools. The caller has checked
 * that `user` administers `organizationId`; the listing counts against that
 * admin's rate.
 */
export async function listOrganizationUpstreamTools(
  user: { id: number },
  organizationId: number,
  id: string,
): Promise<AccountMcpUpstreamTool[]> {
  const connection = await getOrganizationProxyConnectionById(
    organizationId,
    id,
  );
  const tools = await listConnectionTools(user, connection);
  if (connection)
    // Which tools a scheduled run may always call (CAN-6252): the ones the
    // server marks read-only. Only a listing that succeeded replaces them.
    await prisma.mcpConnection.update({
      where: { id: connection.id },
      data: {
        readOnlyTools: tools
          .filter((tool) => tool.readOnly === true)
          .map((tool) => tool.name),
        readOnlyToolsAt: new Date(),
      },
    });
  return tools;
}

async function listConnectionTools(
  user: { id: number },
  connection: ProxyConnection | null,
): Promise<AccountMcpUpstreamTool[]> {
  if (!connection) throw new McpConnectionError('not_found', 404);
  if (connection.status === 'REAUTH_REQUIRED')
    throw new McpConnectionError('mcp_reauth_required', 409);
  if (
    consumeMcpRateLimit(
      `mcp-tool-list:${user.id}`,
      MAX_LISTINGS_PER_USER_PER_MINUTE,
    ).limited
  )
    throw new McpConnectionError('rate_limit_exceeded', 429);
  const signal = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
  let token =
    connection.authMode === 'NONE'
      ? null
      : await getValidUpstreamToken(connection.id);
  if (connection.authMode !== 'NONE' && !token)
    throw new McpConnectionError('mcp_token_unavailable', 503);
  for (let attempt = 0; ; attempt += 1) {
    try {
      const tools = await listWithToken(connection, token, signal);
      return tools.sort((left, right): number =>
        left.name.localeCompare(right.name),
      );
    } catch (error) {
      if (error instanceof McpConnectionError) throw error;
      if (!(error instanceof UpstreamUnauthorized)) throw unavailable();
      if (!token) throw unavailable();
      // Listing is read-only, so one retry with a refreshed token is safe.
      await invalidateAccessToken(
        connection.id,
        upstreamTokenFingerprint(token),
        attempt > 0 ? { terminal: true } : {},
      );
      if (attempt > 0) throw new McpConnectionError('mcp_reauth_required', 409);
      token = await getValidUpstreamToken(connection.id);
      if (!token) throw new McpConnectionError('mcp_reauth_required', 409);
    }
  }
}

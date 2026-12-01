/**
 * Minimal MCP (JSON-RPC 2.0) dispatch for the stateless Google Calendar
 * endpoint.
 *
 * Every method requires the caller's Google access token. Unlike Google's own
 * `calendarmcp.googleapis.com` — which answers `initialize` and `tools/list`
 * unauthenticated and therefore reports a healthy connection for a connector
 * that cannot actually do anything — this server requires auth for all methods
 * so a connection check reflects real capability.
 */

import {
  GOOGLE_CALENDAR_TOOLS,
  GoogleApiError,
  ToolInputError,
  callGoogleCalendarTool,
  isGoogleAuthFailure,
} from './tools';

export const MCP_PROTOCOL_VERSION = '2025-06-18';

/** Protocol versions this server can serve, newest first. */
const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  '2025-06-18',
  '2025-03-26',
];

/**
 * Google rejected the forwarded token.
 *
 * Surfaced as a transport-level 401 rather than a JSON-RPC tool error because
 * Canopy's MCP proxy decides a connector needs re-authentication purely from
 * the upstream HTTP status. Returning 200 with `isError` would leave a revoked
 * or rescoped token looking healthy forever — the exact dishonesty this server
 * refuses `initialize` without a token to avoid.
 */
export class UpstreamUnauthorizedError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export const MCP_SERVER_NAME = 'google-calendar';
export const MCP_SERVER_VERSION = '1.0.0';

/** JSON-RPC error codes used by this server. */
const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_INTERNAL_ERROR = -32603;

type JsonRpcId = string | number | null;

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readId(message: Record<string, unknown>): JsonRpcId {
  const id = message.id;
  if (typeof id === 'string' || typeof id === 'number') return id;
  return null;
}

function ok(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function fail(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export const PARSE_ERROR_RESPONSE: JsonRpcResponse = {
  jsonrpc: '2.0',
  id: null,
  error: { code: JSON_RPC_PARSE_ERROR, message: 'Invalid JSON payload.' },
};

/**
 * Handle one JSON-RPC message.
 *
 * Returns `null` for notifications (messages without an id), which take no
 * response per JSON-RPC.
 */
export async function handleMcpMessage(
  message: unknown,
  accessToken: string,
): Promise<JsonRpcResponse | null> {
  if (!isRecord(message) || typeof message.method !== 'string') {
    return fail(
      null,
      JSON_RPC_INVALID_REQUEST,
      'Expected a JSON-RPC 2.0 request object.',
    );
  }

  const id = readId(message);
  const isNotification = message.id === undefined;
  const method = message.method;

  if (isNotification) {
    // `notifications/initialized` and friends are acknowledged by silence.
    return null;
  }

  switch (method) {
    case 'initialize': {
      const requested = isRecord(message.params)
        ? message.params.protocolVersion
        : undefined;
      // Answering a newer version than the client asked for invites it to
      // disconnect; echo anything we can actually serve.
      const protocolVersion =
        typeof requested === 'string' &&
        SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : MCP_PROTOCOL_VERSION;
      return ok(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
      });
    }

    case 'ping':
      return ok(id, {});

    case 'tools/list':
      return ok(id, { tools: GOOGLE_CALENDAR_TOOLS });

    case 'tools/call': {
      const params = isRecord(message.params) ? message.params : {};
      const name = params.name;
      if (typeof name !== 'string') {
        return fail(
          id,
          JSON_RPC_INVALID_PARAMS,
          'tools/call requires a string "name".',
        );
      }
      const args = isRecord(params.arguments) ? params.arguments : {};

      try {
        const result = await callGoogleCalendarTool(name, args, accessToken);
        return ok(id, result);
      } catch (error) {
        if (error instanceof ToolInputError) {
          return fail(id, JSON_RPC_INVALID_PARAMS, error.message);
        }
        if (error instanceof GoogleApiError) {
          if (isGoogleAuthFailure(error)) {
            // A rejected token is a transport concern: the client needs to
            // re-authenticate, and Canopy's proxy only notices via the status.
            // Deliberately narrower than "any 403" — Google also uses 403 for
            // quota and organizer/ACL failures, and escalating those would
            // prompt a re-login that cannot fix them while hiding Google's
            // own message.
            throw new UpstreamUnauthorizedError(error.status, error.message);
          }
          // Other upstream failures stay tool errors so the agent can read
          // Google's message and correct the call.
          return ok(id, {
            content: [
              {
                type: 'text',
                text: `Google Calendar API error (HTTP ${String(
                  error.status,
                )}): ${error.message}`,
              },
            ],
            isError: true,
          });
        }
        return fail(
          id,
          JSON_RPC_INTERNAL_ERROR,
          error instanceof Error ? error.message : 'Unknown error.',
        );
      }
    }

    default:
      return fail(
        id,
        JSON_RPC_METHOD_NOT_FOUND,
        `Unsupported method "${method}".`,
      );
  }
}

/**
 * Extract a bearer token from an Authorization header.
 *
 * Never log the return value or the source header.
 */
export function readBearerToken(
  authorization: string | null,
): string | undefined {
  if (!authorization) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : undefined;
}

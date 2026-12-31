import {
  GOOGLE_CALENDAR_TOOLS,
  GoogleApiError,
  ToolInputError,
  callGoogleCalendarTool,
  isGoogleAuthFailure,
} from './tools';

export const MCP_PROTOCOL_VERSION = '2025-06-18';

const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  '2025-06-18',
  '2025-03-26',
];

export class UpstreamUnauthorizedError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export const MCP_SERVER_NAME = 'google-calendar';
export const MCP_SERVER_VERSION = '1.0.0';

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
    return null;
  }

  switch (method) {
    case 'initialize': {
      const requested = isRecord(message.params)
        ? message.params.protocolVersion
        : undefined;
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
            throw new UpstreamUnauthorizedError(error.status, error.message);
          }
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

export function readBearerToken(
  authorization: string | null,
): string | undefined {
  if (!authorization) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : undefined;
}

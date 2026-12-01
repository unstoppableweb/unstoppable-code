import {
  CallToolRequestSchema,
  JSONRPCRequestSchema,
} from '@modelcontextprotocol/core';
import {
  MCP_PROTOCOL_VERSIONS,
  type McpProtocolVersion,
} from '@/lib/oauth-server/audit-events';

const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';

type HeadersReader = Pick<Headers, 'get'>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProtocolVersion(value: string): value is McpProtocolVersion {
  return MCP_PROTOCOL_VERSIONS.some((version) => version === value);
}

function protocolVersionMeta(body: unknown): unknown {
  if (
    !isRecord(body) ||
    !isRecord(body.params) ||
    !isRecord(body.params._meta)
  ) {
    return undefined;
  }
  return body.params._meta[PROTOCOL_VERSION_META_KEY];
}

/** Returns whether a parsed JSON value is a JSON-RPC batch. */
export function isBatch(body: unknown): body is unknown[] {
  return Array.isArray(body);
}

/** Classifies only tool calls accepted by the MCP SDK's request schemas. */
export function classifyToolCall(
  body: unknown,
  headers: HeadersReader,
): {
  name: string;
  args: Record<string, unknown>;
  protocolVersion: McpProtocolVersion;
} | null {
  if (!isRecord(body)) return null;

  const jsonRpcRequest = JSONRPCRequestSchema.safeParse(body);
  const toolRequest = CallToolRequestSchema.safeParse(body);
  if (!jsonRpcRequest.success || !toolRequest.success) return null;

  const headerVersion = headers.get('mcp-protocol-version');
  const metaVersion = protocolVersionMeta(body);
  if (
    (headerVersion !== null && !isProtocolVersion(headerVersion)) ||
    (metaVersion !== undefined &&
      (typeof metaVersion !== 'string' || !isProtocolVersion(metaVersion)))
  ) {
    return null;
  }
  if (
    headerVersion !== null &&
    typeof metaVersion === 'string' &&
    headerVersion !== metaVersion
  ) {
    return null;
  }

  const request = toolRequest.data;
  const protocolVersion = protocolVersionOf(body, headers);
  if (protocolVersion === '2026-07-28') {
    if (
      headers.get('mcp-method') !== 'tools/call' ||
      headers.get('mcp-name') !== request.params.name
    ) {
      return null;
    }
  }

  return {
    name: request.params.name,
    args: request.params.arguments ?? {},
    protocolVersion,
  };
}

/** Selects the protocol revision recorded for a call in audit events. */
export function protocolVersionOf(
  body: unknown,
  headers: HeadersReader,
): McpProtocolVersion {
  if (protocolVersionMeta(body) === '2026-07-28') return '2026-07-28';
  const headerVersion = headers.get('mcp-protocol-version');
  if (headerVersion !== null && isProtocolVersion(headerVersion)) {
    return headerVersion;
  }
  return '2025-06-18';
}

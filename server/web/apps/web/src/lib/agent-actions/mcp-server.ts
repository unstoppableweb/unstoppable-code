import {
  AGENT_ACTION_TOOL_DISPLAY_NAMES,
  AGENT_ACTION_TOOL_KEYS,
  type AgentActionBrand,
  type AgentActionToolDefinition,
  type AgentActionToolKey,
  type AgentActionToolResult,
} from '@canopy/agent-actions';

export const AGENT_ACTIONS_MCP_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];
const SERVER_VERSION = '1.0.0';

export const JSON_RPC_PARSE_ERROR = -32700;
export const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;

type JsonRpcId = string | number | null;

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string };
}

/** What one authenticated MCP request can do with the agent surface. */
export interface AgentActionMcpSession {
  readonly brand: AgentActionBrand;
  tools(): readonly AgentActionToolDefinition<AgentActionToolKey>[];
  call(
    key: AgentActionToolKey,
    args: unknown,
    meta: { toolUseId?: string },
  ): Promise<AgentActionToolResult>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ok(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function fail(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function readId(value: unknown): JsonRpcId | undefined {
  if (value === null || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}

function toolKeyOf(name: string): AgentActionToolKey | null {
  return (
    AGENT_ACTION_TOOL_KEYS.find(
      (key) => AGENT_ACTION_TOOL_DISPLAY_NAMES[key] === name,
    ) ?? null
  );
}

/** A tool-use id the MCP client attached to the call, when it sent one. */
function toolUseIdOf(params: Record<string, unknown>): string | undefined {
  const meta = params._meta;
  if (!isRecord(meta)) return undefined;
  for (const key of ['claudecode/toolUseId', 'toolUseId']) {
    const value = meta[key];
    if (typeof value === 'string' && value.length > 0 && value.length <= 200) {
      return value;
    }
  }
  return undefined;
}

function toolResultContent(result: AgentActionToolResult): unknown {
  const content: unknown[] = [{ type: 'text', text: result.text }];
  const image = /^data:(image\/[\w.+-]+);base64,(.+)$/.exec(
    result.imageDataUrl ?? '',
  );
  if (image) {
    content.push({ type: 'image', mimeType: image[1], data: image[2] });
  }
  return { content, ...(result.isError ? { isError: true } : {}) };
}

function initializeResult(
  params: Record<string, unknown>,
  session: AgentActionMcpSession,
): unknown {
  const requested = params.protocolVersion;
  return {
    protocolVersion:
      typeof requested === 'string' &&
      SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : AGENT_ACTIONS_MCP_PROTOCOL_VERSION,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: session.brand.toolNamespace, version: SERVER_VERSION },
  };
}

async function callTool(
  id: JsonRpcId,
  params: Record<string, unknown>,
  session: AgentActionMcpSession,
): Promise<JsonRpcResponse> {
  const name = params.name;
  if (typeof name !== 'string') {
    return fail(
      id,
      JSON_RPC_INVALID_PARAMS,
      'tools/call requires a string "name".',
    );
  }
  const key = toolKeyOf(name);
  if (key === null || !session.tools().some((tool) => tool.key === key)) {
    return fail(id, JSON_RPC_INVALID_PARAMS, `Unknown tool "${name}".`);
  }
  const toolUseId = toolUseIdOf(params);
  const result = await session.call(
    key,
    params.arguments === undefined ? {} : params.arguments,
    toolUseId === undefined ? {} : { toolUseId },
  );
  return ok(id, toolResultContent(result));
}

/** The request a message carries, or the reply that ends it here. */
function readRequest(message: unknown):
  | {
      kind: 'request';
      id: JsonRpcId;
      method: string;
      params: Record<string, unknown>;
    }
  | { kind: 'reply'; reply: JsonRpcResponse | null } {
  if (!isRecord(message) || message.jsonrpc !== '2.0') {
    return {
      kind: 'reply',
      reply: fail(
        null,
        JSON_RPC_INVALID_REQUEST,
        'Expected a JSON-RPC 2.0 message object.',
      ),
    };
  }
  if (typeof message.method !== 'string') {
    const isResponse = 'result' in message || 'error' in message;
    return {
      kind: 'reply',
      reply: isResponse
        ? null
        : fail(null, JSON_RPC_INVALID_REQUEST, 'Expected a method.'),
    };
  }
  if (!('id' in message)) return { kind: 'reply', reply: null };
  const id = readId(message.id);
  if (id === undefined) {
    return {
      kind: 'reply',
      reply: fail(null, JSON_RPC_INVALID_REQUEST, 'Invalid request id.'),
    };
  }
  return {
    kind: 'request',
    id,
    method: message.method,
    params: isRecord(message.params) ? message.params : {},
  };
}

/** A well-formed tools/call request for a known agent action tool. */
export interface AgentActionMcpToolCall {
  readonly id: JsonRpcId;
  readonly key: AgentActionToolKey;
  readonly args: unknown;
  readonly toolUseId?: string;
}

/**
 * The tool call `message` makes, read as {@link handleAgentActionMcpMessage}
 * reads it, or null for any other message. It neither validates arguments
 * nor checks that the session offers the tool.
 */
export function readAgentActionMcpToolCall(
  message: unknown,
): AgentActionMcpToolCall | null {
  const request = readRequest(message);
  if (request.kind !== 'request' || request.method !== 'tools/call')
    return null;
  const { name } = request.params;
  const key = typeof name === 'string' ? toolKeyOf(name) : null;
  if (key === null) return null;
  const toolUseId = toolUseIdOf(request.params);
  return {
    id: request.id,
    key,
    args: request.params.arguments,
    ...(toolUseId === undefined ? {} : { toolUseId }),
  };
}

/** The reply to the tool call `id` with `result`, as a session call returns it. */
export function agentActionMcpToolReply(
  id: JsonRpcId,
  result: AgentActionToolResult,
): JsonRpcResponse {
  return ok(id, toolResultContent(result));
}

/**
 * Handle one JSON-RPC message for the agent-actions MCP server. Null for a
 * notification or a client response, which take no reply.
 */
export async function handleAgentActionMcpMessage(
  message: unknown,
  session: AgentActionMcpSession,
): Promise<JsonRpcResponse | null> {
  const request = readRequest(message);
  if (request.kind === 'reply') return request.reply;
  const { id, method, params } = request;
  switch (method) {
    case 'initialize':
      return ok(id, initializeResult(params, session));
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, {
        tools: session.tools().map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      });
    case 'tools/call':
      return callTool(id, params, session);
    default:
      return fail(
        id,
        JSON_RPC_METHOD_NOT_FOUND,
        `Unsupported method "${method}".`,
      );
  }
}

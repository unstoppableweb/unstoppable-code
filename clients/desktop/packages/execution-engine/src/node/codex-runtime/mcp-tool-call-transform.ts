import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

export type McpToolCallTranslation =
  | { forward: { name: string; arguments: Record<string, unknown> } }
  | {
      result: CallToolResult;
      /**
       * Checked synchronously right before the local answer is written, after
       * the relay's own last await: false withholds it (for example, consent
       * withdrawn since the translation read it).
       */
      current?: () => boolean;
    };

/** May settle asynchronously, for example to read live consent first. */
export type CodexStdioMcpToolCallTransform = (call: {
  toolName: string;
  arguments: Record<string, unknown>;
}) => McpToolCallTranslation | Promise<McpToolCallTranslation>;

type PreparedToolCall =
  | { kind: 'invalid' }
  | { kind: 'failed' }
  | { kind: 'local'; body: string; current?: () => boolean }
  | {
      kind: 'forward';
      request: Record<string, unknown>;
      target: { name: string; arguments: Record<string, unknown> };
      body: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Prepare a single answerable tools/call. No translation outcome grants approval. */
export async function prepareTranslatedToolCall(
  request: Record<string, unknown>,
  transform: CodexStdioMcpToolCallTransform,
  allowNullArguments: boolean,
): Promise<PreparedToolCall> {
  const params = request.params;
  if (
    request.jsonrpc !== '2.0' ||
    (typeof request.id !== 'string' && !Number.isFinite(request.id)) ||
    'result' in request ||
    'error' in request ||
    !isRecord(params) ||
    typeof params.name !== 'string' ||
    !params.name.trim() ||
    (params.arguments !== undefined &&
      !(allowNullArguments && params.arguments === null) &&
      !isRecord(params.arguments))
  )
    return { kind: 'invalid' };
  try {
    const translated = await transform({
      toolName: params.name,
      arguments: isRecord(params.arguments) ? params.arguments : {},
    });
    if ('result' in translated) {
      return {
        kind: 'local',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          result: translated.result,
        }),
        ...(translated.current ? { current: translated.current } : {}),
      };
    }
    const target = translated.forward;
    const body = JSON.stringify({
      ...request,
      params: { ...params, name: target.name, arguments: target.arguments },
    });
    // Bind approval to the bytes we will send, not live adapter-owned objects
    // that could change while the request waits or serialize differently.
    const wire: unknown = JSON.parse(body);
    if (
      !isRecord(wire) ||
      !isRecord(wire.params) ||
      typeof wire.params.name !== 'string' ||
      !wire.params.name.trim() ||
      !isRecord(wire.params.arguments)
    )
      return { kind: 'failed' };
    return {
      kind: 'forward',
      request: wire,
      target: { name: wire.params.name, arguments: wire.params.arguments },
      body,
    };
  } catch {
    // A broken session adapter cannot fall back to forwarding the wrapper.
    return { kind: 'failed' };
  }
}

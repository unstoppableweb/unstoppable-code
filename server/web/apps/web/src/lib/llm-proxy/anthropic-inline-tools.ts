import { readGatewayErrorPayload } from './gateway-rejection';

/**
 * Claude Code can declare a deferred tool mid-conversation with an inline
 * `{"type":"tool_addition","tool":{"type":"tool_definition",...}}` block. The
 * gateway rejects it as `messages.N.content: Invalid input`, which the CLI does
 * not recognize, so it resends the same history and the chat stays broken
 * (CAN-4647). Anthropic words the same rejection `Input tag 'tool_definition'
 * ...`, which makes the CLI drop inline definitions for the rest of the
 * conversation and retry the turn. Desktops that predate the
 * `CLAUDE_CODE_INLINE_TOOLS=false` launch env recover through that rewording.
 *
 * Verified against Claude Code 2.1.293, which serializes request bodies
 * compactly and falls back on a 400 matching `/Input tag 'tool_definition'/`.
 * It reads a message naming `tool_addition` as a different rejection, so the
 * reworded message must not mention it. Recheck both on a CLI bump; the
 * `anthropic_inline_tool_rejection_reworded` log shows whether this is still
 * needed.
 */
const INLINE_TOOL_DEFINITION_MARKER = Buffer.from('"type":"tool_definition"');
const GATEWAY_CONTENT_REJECTION = /^messages\.(\d+)\.content: Invalid input$/;

export interface InlineToolDefinitionObserver {
  body: ReadableStream<Uint8Array>;
  /** True once the forwarded bytes carried an inline tool definition. */
  sawInlineToolDefinition(): boolean;
}

/**
 * Pass request bytes through unchanged while watching for the inline
 * definition marker. The marker's quotes are escaped inside JSON strings, so
 * prompt text that mentions it does not match, and a key merely named
 * `tool_definition` lacks the `"type":` prefix.
 */
export function observeInlineToolDefinitions(
  body: ReadableStream<Uint8Array>,
): InlineToolDefinitionObserver {
  const overlap = INLINE_TOOL_DEFINITION_MARKER.length - 1;
  let seen = false;
  let carry = Buffer.alloc(0);
  const scanner = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (!seen) {
        // Scan the chunk in place; only the boundary with the previous chunk
        // is copied, so large request bodies are not duplicated.
        const view = Buffer.from(
          chunk.buffer,
          chunk.byteOffset,
          chunk.byteLength,
        );
        const boundary = Buffer.concat([carry, view.subarray(0, overlap)]);
        if (
          boundary.includes(INLINE_TOOL_DEFINITION_MARKER) ||
          view.includes(INLINE_TOOL_DEFINITION_MARKER)
        ) {
          seen = true;
          carry = Buffer.alloc(0);
        } else {
          const tail = view.length >= overlap ? view : boundary;
          carry = Buffer.from(
            tail.subarray(Math.max(0, tail.length - overlap)),
          );
        }
      }
      controller.enqueue(chunk);
    },
  });
  return {
    body: body.pipeThrough(scanner),
    sawInlineToolDefinition: () => seen,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reword the gateway's content rejection of a request that carried an inline
 * tool definition. Any other response, or one that cannot be read in time, is
 * returned unchanged.
 */
export async function rewordInlineToolDefinitionRejection(
  response: Response,
  headers: Headers,
): Promise<Response> {
  if (response.status !== 400 || !response.body) return response;
  const payload = await readGatewayErrorPayload(response.clone());
  const error = isRecord(payload) ? payload['error'] : undefined;
  const message = isRecord(error) ? error['message'] : undefined;
  const match =
    typeof message === 'string'
      ? GATEWAY_CONTENT_REJECTION.exec(message)
      : null;
  if (!isRecord(payload) || !isRecord(error) || !match) return response;
  void response.body.cancel().catch(() => undefined);
  return new Response(
    JSON.stringify({
      ...payload,
      error: {
        ...error,
        message: `messages.${match[1]}.content: Input tag 'tool_definition' found using 'type' does not match any of the expected tags (inline tool definitions are not supported by this gateway)`,
      },
    }),
    { status: response.status, headers },
  );
}

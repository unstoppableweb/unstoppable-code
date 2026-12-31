import { readGatewayErrorPayload } from './gateway-rejection';

const INLINE_TOOL_DEFINITION_MARKER = Buffer.from('"type":"tool_definition"');
const GATEWAY_CONTENT_REJECTION = /^messages\.(\d+)\.content: Invalid input$/;

export interface InlineToolDefinitionObserver {
  body: ReadableStream<Uint8Array>;
  sawInlineToolDefinition(): boolean;
}

export function observeInlineToolDefinitions(
  body: ReadableStream<Uint8Array>,
): InlineToolDefinitionObserver {
  const overlap = INLINE_TOOL_DEFINITION_MARKER.length - 1;
  let seen = false;
  let carry = Buffer.alloc(0);
  const scanner = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (!seen) {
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

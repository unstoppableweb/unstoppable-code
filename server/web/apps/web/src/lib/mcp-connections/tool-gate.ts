/** Pure JSON-RPC gate. No transport, persistence, or token dependencies. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MAX_SSE_FRAME_BYTES = 1024 * 1024;

export class McpToolGate {
  private readonly enabled: Set<string> | null;
  private readonly refusalMessage: (tool: string | null) => string;

  /**
   * `refusalMessage` explains a refused call to the agent; a shared
   * connection names the project that turned the tool off (CAN-6248).
   */
  constructor(
    enabledTools: string[] | null,
    refusalMessage: (tool: string | null) => string = () =>
      'tool is not enabled for this connection',
  ) {
    this.enabled = enabledTools === null ? null : new Set(enabledTools);
    this.refusalMessage = refusalMessage;
  }

  filterToolsListResponse(json: unknown): unknown {
    if (this.enabled === null) return json;
    if (Array.isArray(json)) {
      const filtered = json.map((item): unknown =>
        this.filterToolsListResponse(item),
      );
      return filtered.some((item, index): boolean => item !== json[index])
        ? filtered
        : json;
    }
    if (
      !isRecord(json) ||
      !isRecord(json.result) ||
      !Array.isArray(json.result.tools)
    )
      return json;
    const tools = json.result.tools.filter(
      (tool: unknown): boolean | undefined =>
        isRecord(tool) &&
        typeof tool.name === 'string' &&
        this.enabled?.has(tool.name),
    );
    if (tools.length === json.result.tools.length) return json;
    return { ...json, result: { ...json.result, tools } };
  }

  rejectDisabledToolCall(json: unknown): unknown | null {
    if (this.enabled === null) return null;
    // Match the desktop execution gate: never partially forward a tool batch.
    if (Array.isArray(json)) {
      return json.some(
        (item: unknown): boolean =>
          isRecord(item) && item.method === 'tools/call',
      )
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
    if (!isRecord(json) || json.method !== 'tools/call') return null;
    const tool =
      isRecord(json.params) && typeof json.params.name === 'string'
        ? json.params.name
        : null;
    if (tool !== null && this.enabled.has(tool)) return null;
    return {
      jsonrpc: '2.0',
      id:
        typeof json.id === 'string' || typeof json.id === 'number'
          ? json.id
          : null,
      error: {
        code: -32602,
        message: this.refusalMessage(tool),
      },
    };
  }

  /** Buffer one bounded frame, never the stream. Unchanged frames retain raw bytes. */
  createSseTransformer(): TransformStream<
    Uint8Array<ArrayBuffer>,
    Uint8Array<ArrayBuffer>
  > {
    if (this.enabled === null) return new TransformStream();
    let parts: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    let terminators = 0;
    let previousCr = false;
    const emit = (
      controller: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>,
    ): void => {
      const raw = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        raw.set(part, offset);
        offset += part.length;
      }
      controller.enqueue(this.filterSseFrame(raw));
      parts = [];
      size = 0;
      terminators = 0;
    };
    return new TransformStream({
      transform: (chunk, controller): void => {
        let start = 0;
        for (let index = 0; index < chunk.length; index += 1) {
          size += 1;
          if (size > MAX_SSE_FRAME_BYTES)
            throw new Error('MCP SSE frame too large');
          const byte = chunk[index];
          const continuesCr = previousCr && byte === 0x0a;
          previousCr = byte === 0x0d;
          if (!continuesCr) {
            terminators = byte === 0x0d || byte === 0x0a ? terminators + 1 : 0;
          }
          // CR ends a line immediately. A following LF belongs to that same
          // terminator, even across chunks or after an already emitted frame.
          if (terminators === 2 || (continuesCr && size === 1)) {
            parts.push(chunk.slice(start, index + 1));
            emit(controller);
            start = index + 1;
          }
        }
        if (start < chunk.length) parts.push(chunk.slice(start));
      },
      flush: (controller): void => {
        if (size) emit(controller);
      },
    });
  }

  private filterSseFrame(
    raw: Uint8Array<ArrayBuffer>,
  ): Uint8Array<ArrayBuffer> {
    const text = new TextDecoder().decode(raw);
    const fields = text.split(/(\r\n|\r|\n)/);
    const lines = fields.filter((_field, index): boolean => index % 2 === 0);
    const data = lines
      .filter((line): boolean => line.startsWith('data:'))
      .map((line): string => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) return raw;
    try {
      const json: unknown = JSON.parse(data);
      const filtered = this.filterToolsListResponse(json);
      if (filtered === json) return raw;
      // Keep event/id/retry/comment lines and the original frame delimiter.
      let replaced = false;
      const output: string[] = [];
      for (let index = 0; index < fields.length; index += 2) {
        const line = fields[index];
        const ending = fields[index + 1] ?? '';
        if (!line.startsWith('data:')) {
          output.push(line, ending);
        } else if (!replaced) {
          output.push(`data: ${JSON.stringify(filtered)}`, ending);
          replaced = true;
        }
      }
      return new TextEncoder().encode(output.join(''));
    } catch {
      return raw;
    }
  }
}

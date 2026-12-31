// ---------------------------------------------------------------------------
// The four Ollama REST calls the service makes (CAN-9909 P1): list, show,
// streamed pull and delete. core-runtime may not import the `ollama` npm
// client, so this speaks the same HTTP API with the same request bodies and
// error text: a failed response throws an `Error` whose message is the
// server's `error` field, its body text, or `Error <status>: <statusText>`,
// and a streamed `error` line throws its message.
// ---------------------------------------------------------------------------

export interface ModelDetails {
  parent_model?: string;
  format?: string;
  family?: string;
  families?: string[];
  parameter_size?: string;
  quantization_level?: string;
}

export interface ModelResponse {
  name: string;
  model: string;
  modified_at: string | Date;
  size: number;
  digest: string;
  details?: ModelDetails;
  expires_at?: string | Date;
  size_vram?: number;
}

export interface ListResponse {
  models: ModelResponse[];
}

export interface Message {
  role: string;
  content: string;
  thinking?: string;
  tool_name?: string;
}

export interface ShowResponse {
  license?: string;
  modelfile?: string;
  parameters?: string;
  template?: string;
  system?: string;
  details?: ModelDetails;
  messages?: Message[];
  modified_at?: string | Date;
  model_info?: unknown;
  projector_info?: unknown;
  capabilities?: string[];
}

export interface ProgressResponse {
  status: string;
  digest: string;
  total: number;
  completed: number;
}

export class OllamaResponseError extends Error {
  public constructor(
    message: string,
    public readonly status_code: number,
  ) {
    super(message);
    this.name = 'ResponseError';
  }
}

const HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
} as const;

async function checkOk(response: Response): Promise<void> {
  if (response.ok) return;
  let message = `Error ${String(response.status)}: ${response.statusText}`;
  try {
    if (response.headers.get('content-type')?.includes('application/json')) {
      const body: unknown = await response.json();
      if (
        typeof body === 'object' &&
        body !== null &&
        'error' in body &&
        typeof body.error === 'string' &&
        body.error.length > 0
      )
        message = body.error;
    } else {
      const text = await response.text();
      if (text.length > 0) message = text;
    }
  } catch {
    // Keep the status line.
  }
  throw new OllamaResponseError(message, response.status);
}

async function* parseJsonLines(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<unknown> {
  const decoder = new TextDecoder('utf-8');
  const reader = body.getReader();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        if (part.trim().length === 0) continue;
        try {
          yield JSON.parse(part) as unknown;
        } catch {
          // A malformed line is skipped, as the npm client does.
        }
      }
    }
    buffer += decoder.decode();
    for (const part of buffer.split('\n')) {
      if (part.trim().length === 0) continue;
      try {
        yield JSON.parse(part) as unknown;
      } catch {
        // As above.
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * A client for one `http://127.0.0.1:<port>` Ollama server. It never follows
 * a redirect, so no call leaves the configured loopback server.
 */
export class OllamaHttpClient {
  public constructor(private readonly host: string) {}

  // `signal` is the calling operation's: an abandoned call stops its request.
  async list(signal?: AbortSignal): Promise<ListResponse> {
    const response = await fetch(`${this.host}/api/tags`, {
      headers: HEADERS,
      redirect: 'error',
      signal: signal ?? null,
    });
    await checkOk(response);
    return (await response.json()) as ListResponse;
  }

  async show(
    request: { model: string },
    signal?: AbortSignal,
  ): Promise<ShowResponse> {
    const response = await fetch(`${this.host}/api/show`, {
      method: 'POST',
      headers: HEADERS,
      redirect: 'error',
      signal: signal ?? null,
      body: JSON.stringify({ model: request.model }),
    });
    await checkOk(response);
    return (await response.json()) as ShowResponse;
  }

  async delete(
    request: { model: string },
    signal?: AbortSignal,
  ): Promise<void> {
    const response = await fetch(`${this.host}/api/delete`, {
      method: 'DELETE',
      headers: HEADERS,
      redirect: 'error',
      signal: signal ?? null,
      body: JSON.stringify({ name: request.model }),
    });
    await checkOk(response);
  }

  /** Streams pull progress until `success`; an `error` line throws. */
  async pull(request: {
    model: string;
    stream: true;
  }): Promise<AsyncIterable<ProgressResponse>> {
    const response = await fetch(`${this.host}/api/pull`, {
      method: 'POST',
      headers: HEADERS,
      redirect: 'error',
      body: JSON.stringify({ name: request.model, stream: true }),
    });
    await checkOk(response);
    const body = response.body;
    if (!body) throw new Error('Missing body');
    return (async function* (): AsyncGenerator<ProgressResponse> {
      for await (const message of parseJsonLines(body)) {
        if (typeof message !== 'object' || message === null) continue;
        if ('error' in message) throw new Error(String(message.error));
        const progress = message as ProgressResponse & { done?: boolean };
        yield progress;
        if (progress.done === true || progress.status === 'success') return;
      }
      throw new Error('Did not receive done or success response in stream.');
    })();
  }
}

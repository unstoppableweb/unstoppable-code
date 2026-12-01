const MAX_PREFIX_BYTES = 64 * 1024;

type RoutingField = 'model' | 'stream';

export class DuplicateRoutingFieldError extends Error {
  constructor() {
    super('Duplicate LLM routing field');
    this.name = 'DuplicateRoutingFieldError';
  }
}

// Track JSON structure without retaining prompt strings. Continue the same
// check while forwarding so a duplicate routing key in the tail cannot change
// the model authorized from the prefix (JSON.parse otherwise takes the last).
class RoutingFieldsScanner {
  readonly payload: Partial<Record<RoutingField, unknown>> = {};
  private depth = 0;
  private inString = false;
  private escaped = false;
  private token = '';
  private phase: 'key' | 'colon' | 'value' | 'after' = 'key';
  private key = '';
  private scalar = false;
  private readonly seen = new Set<string>();

  private get routingKey(): RoutingField | undefined {
    return this.key === 'model' || this.key === 'stream' ? this.key : undefined;
  }

  scan(text: string): void {
    for (const char of text) {
      if (this.inString) {
        if (this.depth === 1 && (this.phase === 'key' || this.routingKey)) {
          if (this.token.length < MAX_PREFIX_BYTES) this.token += char;
        }
        if (this.escaped) this.escaped = false;
        else if (char === '\\') this.escaped = true;
        else if (char === '"') {
          this.inString = false;
          if (this.depth === 1) {
            if (this.phase === 'key') {
              this.key =
                this.token.length === MAX_PREFIX_BYTES
                  ? ''
                  : JSON.parse(this.token);
              if (this.routingKey) {
                if (this.seen.has(this.key))
                  throw new DuplicateRoutingFieldError();
                this.seen.add(this.key);
              }
              this.phase = 'colon';
            } else if (this.phase === 'value') {
              if (this.routingKey)
                this.payload[this.routingKey] = JSON.parse(this.token);
              this.phase = 'after';
            }
          }
          this.token = '';
        }
        continue;
      }
      if (this.scalar && /[\s,}]/.test(char)) {
        if (this.routingKey)
          this.payload[this.routingKey] = JSON.parse(this.token);
        this.scalar = false;
        this.token = '';
        this.phase = 'after';
      }
      if (char === '"') {
        this.inString = true;
        this.token = '"';
      } else if (char === '{' || char === '[') {
        if (this.depth === 1) this.phase = 'after';
        this.depth += 1;
      } else if (char === '}' || char === ']') {
        this.depth -= 1;
      } else if (this.depth === 1) {
        if (char === ':' && this.phase === 'colon') this.phase = 'value';
        else if (char === ',') {
          this.phase = 'key';
          this.key = '';
        } else if (this.phase === 'value' && !/\s/.test(char)) {
          this.scalar = true;
          if (this.routingKey && this.token.length < MAX_PREFIX_BYTES)
            this.token += char;
        }
      }
    }
  }

  get complete(): boolean {
    return (
      Object.hasOwn(this.payload, 'model') &&
      Object.hasOwn(this.payload, 'stream')
    );
  }
}

export async function scanBodyPrefix(
  request: Request,
): Promise<Record<string, unknown> | undefined> {
  const reader = request.clone().body?.getReader();
  if (!reader) return undefined;
  const scanner = new RoutingFieldsScanner();
  const decoder = new TextDecoder();
  let bytes = 0;
  try {
    while (bytes < MAX_PREFIX_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      const prefix = value.subarray(0, MAX_PREFIX_BYTES - bytes);
      bytes += prefix.byteLength;
      scanner.scan(decoder.decode(prefix, { stream: true }));
      if (scanner.complete) return scanner.payload;
    }
    return undefined;
  } finally {
    // A tee branch's cancellation waits for its sibling; awaiting it here
    // would deadlock until fetch consumes the untouched forwarding branch.
    void reader.cancel().catch(() => {});
  }
}

export function guardRoutingFields(
  body: ReadableStream<Uint8Array> | null,
): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  const scanner = new RoutingFieldsScanner();
  const decoder = new TextDecoder();
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        scanner.scan(decoder.decode(chunk, { stream: true }));
        controller.enqueue(chunk);
      },
    }),
  );
}

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';

export type SnapshotArrayKey = 'files' | 'symbols' | 'edges';

/** How much of a snapshot file one read takes. */
const SNAPSHOT_READ_CHUNK_BYTES = 1024 * 1024;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const LEFT_BRACE = 0x7b;
const RIGHT_BRACE = 0x7d;
const LEFT_BRACKET = 0x5b;
const RIGHT_BRACKET = 0x5d;
const COMMA = 0x2c;
const COLON = 0x3a;

function isWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

// `JSON.parse` makes every key an own data property, "__proto__" included;
// plain assignment would run the `__proto__` setter and let the document
// choose the skeleton's prototype.
function setOwn(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isSnapshotArrayKey(value: unknown): value is SnapshotArrayKey {
  return value === 'files' || value === 'symbols' || value === 'edges';
}

/**
 * A snapshot document's top level without the contents of its arrays: each
 * top-level `files`, `symbols` or `edges` array is empty, and every other
 * top-level value is parsed whole. A root that isn't an object is itself.
 * The whole document and this skeleton fail the same top-level checks.
 */
export interface SnapshotJsonShape {
  skeleton: unknown;
  /** The top-level keys in document order. */
  keyOrder: string[];
  /** The SHA-256 of every byte read, so later passes can prove the same file. */
  digest: string;
}

/**
 * The largest single value a scan parses: a whole element or top-level
 * value. Real elements are a few KB; the cap bounds what one value can make
 * the reader buffer.
 */
export const SNAPSHOT_MAX_VALUE_BYTES = 64 * 1024 * 1024;

/** Thrown for a value longer than {@link SNAPSHOT_MAX_VALUE_BYTES}. */
export class SnapshotValueTooLargeError extends Error {
  public constructor(offset: number) {
    super(
      `Snapshot import: the value at byte ${offset} is larger than ` +
        `${SNAPSHOT_MAX_VALUE_BYTES} bytes.`,
    );
    this.name = 'SnapshotValueTooLargeError';
  }
}

/** Thrown when a later pass over a snapshot file reads different bytes. */
export class SnapshotFileChangedError extends Error {
  public constructor() {
    super('Snapshot import: the snapshot file changed while it was imported.');
    this.name = 'SnapshotFileChangedError';
  }
}

/** Thrown for a snapshot file that isn't one JSON document. */
export class SnapshotJsonSyntaxError extends SyntaxError {
  public constructor(offset: number, detail: string) {
    super(
      `Snapshot import: the snapshot is not valid JSON at byte ${offset}: ${detail}`,
    );
    this.name = 'SnapshotJsonSyntaxError';
  }
}

// Reads a file forward a chunk at a time. Byte scanning is safe on UTF-8:
// every byte of a multi-byte character is above 0x7f, so it is never taken
// for a quote, a backslash or a bracket.
class SnapshotByteReader {
  private buffer: Buffer = Buffer.alloc(0);
  private position = 0;
  private bufferOffset = 0;
  private ended = false;
  private readonly hash = createHash('sha256');

  public constructor(private readonly handle: fs.FileHandle) {}

  public get offset(): number {
    return this.bufferOffset + this.position;
  }

  private async fill(): Promise<boolean> {
    if (this.ended) {
      return false;
    }
    const chunk = Buffer.allocUnsafe(SNAPSHOT_READ_CHUNK_BYTES);
    const { bytesRead } = await this.handle.read(
      chunk,
      0,
      SNAPSHOT_READ_CHUNK_BYTES,
      null,
    );
    this.bufferOffset += this.buffer.length;
    this.buffer = chunk.subarray(0, bytesRead);
    this.hash.update(this.buffer);
    this.position = 0;
    if (bytesRead === 0) {
      this.ended = true;
    }
    return bytesRead > 0;
  }

  /** The SHA-256 of every byte read so far, as hex. */
  public digest(): string {
    return this.hash.digest('hex');
  }

  /** The next byte that isn't whitespace, left unread, or null at the end. */
  public async peekToken(): Promise<number | null> {
    for (;;) {
      while (this.position < this.buffer.length) {
        const byte = this.buffer[this.position];
        if (byte === undefined || !isWhitespace(byte)) {
          return byte ?? null;
        }
        this.position += 1;
      }
      if (!(await this.fill())) {
        return null;
      }
    }
  }

  public async expect(byte: number, detail: string): Promise<void> {
    if ((await this.peekToken()) !== byte) {
      throw new SnapshotJsonSyntaxError(this.offset, detail);
    }
    this.position += 1;
  }

  /**
   * Reads the JSON value starting at the next token and returns its bytes,
   * or skips it when `keep` is false. Only the value's extent is found here;
   * `JSON.parse` of the bytes checks the value itself.
   */
  public async readValue(keep: boolean): Promise<Buffer | null> {
    const first = await this.peekToken();
    if (first === null) {
      throw new SnapshotJsonSyntaxError(this.offset, 'a value is missing.');
    }
    const parts: Buffer[] = [];
    const valueOffset = this.offset;
    let kept = 0;
    // Keeps the bytes from `start` to the read position, checking the cap
    // once per chunk, so at most one chunk past it is ever buffered.
    const keepSegment = (start: number): void => {
      if (!keep) {
        return;
      }
      kept += this.position - start;
      if (kept > SNAPSHOT_MAX_VALUE_BYTES) {
        throw new SnapshotValueTooLargeError(valueOffset);
      }
      parts.push(this.buffer.subarray(start, this.position));
    };
    const container = first === LEFT_BRACE || first === LEFT_BRACKET;
    const literal = !container && first !== QUOTE;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let started = false;
    for (;;) {
      const start = this.position;
      while (this.position < this.buffer.length) {
        const byte = this.buffer[this.position] ?? 0;
        if (literal) {
          if (
            isWhitespace(byte) ||
            byte === COMMA ||
            byte === RIGHT_BRACE ||
            byte === RIGHT_BRACKET
          ) {
            keepSegment(start);
            return keep ? Buffer.concat(parts) : null;
          }
          this.position += 1;
          continue;
        }
        this.position += 1;
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (byte === BACKSLASH) {
            escaped = true;
          } else if (byte === QUOTE) {
            inString = false;
            if (!container) {
              keepSegment(start);
              return keep ? Buffer.concat(parts) : null;
            }
          }
        } else if (byte === QUOTE) {
          if (container || !started) {
            inString = true;
          }
        } else if (byte === LEFT_BRACE || byte === LEFT_BRACKET) {
          depth += 1;
        } else if (byte === RIGHT_BRACE || byte === RIGHT_BRACKET) {
          depth -= 1;
          if (depth === 0) {
            keepSegment(start);
            return keep ? Buffer.concat(parts) : null;
          }
        }
        started = true;
      }
      keepSegment(start);
      if (!(await this.fill())) {
        if (literal) {
          return keep ? Buffer.concat(parts) : null;
        }
        throw new SnapshotJsonSyntaxError(this.offset, 'the file ends early.');
      }
    }
  }
}

function parseValue(bytes: Buffer, offset: number): unknown {
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    return value;
  } catch (error) {
    throw new SnapshotJsonSyntaxError(
      offset,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function readParsedValue(reader: SnapshotByteReader): Promise<unknown> {
  const offset = reader.offset;
  const bytes = await reader.readValue(true);
  return bytes === null ? null : parseValue(bytes, offset);
}

async function scanArray(
  reader: SnapshotByteReader,
  key: SnapshotArrayKey,
  onElement:
    | ((key: SnapshotArrayKey, index: number, value: unknown) => void)
    | null,
): Promise<void> {
  await reader.expect(LEFT_BRACKET, 'an array must open with "[".');
  if ((await reader.peekToken()) === RIGHT_BRACKET) {
    await reader.expect(RIGHT_BRACKET, 'an array must close with "]".');
    return;
  }
  for (let index = 0; ; index += 1) {
    if (onElement === null) {
      await reader.readValue(false);
    } else {
      onElement(key, index, await readParsedValue(reader));
    }
    const next = await reader.peekToken();
    if (next === RIGHT_BRACKET) {
      await reader.expect(RIGHT_BRACKET, 'an array must close with "]".');
      return;
    }
    await reader.expect(COMMA, 'array elements must be separated by ",".');
  }
}

/**
 * Reads a snapshot file once without holding it: `onElement` gets each
 * element of the top-level `arrays` asked for, parsed with `JSON.parse`, in
 * document order with its index, and the returned shape describes the top
 * level. Elements of the other top-level arrays are skipped unparsed, so
 * only a scan that asks for every array checks the whole file. Throws
 * {@link SnapshotJsonSyntaxError} for text that isn't one JSON document, and
 * for a top-level key that appears twice, which `JSON.parse` would resolve
 * by keeping the last.
 */
export async function scanSnapshotJsonFile(input: {
  path: string;
  arrays: readonly SnapshotArrayKey[];
  onElement?: (key: SnapshotArrayKey, index: number, value: unknown) => void;
}): Promise<SnapshotJsonShape> {
  const arrays = new Set(input.arrays);
  const handle = await fs.open(input.path, 'r');
  try {
    const reader = new SnapshotByteReader(handle);
    const first = await reader.peekToken();
    if (first === null) {
      throw new SnapshotJsonSyntaxError(0, 'the file is empty.');
    }
    if (first !== LEFT_BRACE) {
      const skeleton = await readParsedValue(reader);
      if ((await reader.peekToken()) !== null) {
        throw new SnapshotJsonSyntaxError(
          reader.offset,
          'text follows the value.',
        );
      }
      return { skeleton, keyOrder: [], digest: reader.digest() };
    }
    await reader.expect(LEFT_BRACE, 'the snapshot must open with "{".');
    const skeleton: Record<string, unknown> = {};
    const keyOrder: string[] = [];
    if ((await reader.peekToken()) === RIGHT_BRACE) {
      await reader.expect(RIGHT_BRACE, 'the snapshot must close with "}".');
    } else {
      for (;;) {
        const keyOffset = reader.offset;
        if ((await reader.peekToken()) !== QUOTE) {
          throw new SnapshotJsonSyntaxError(
            keyOffset,
            'a key must be a string.',
          );
        }
        const key = await readParsedValue(reader);
        if (typeof key !== 'string') {
          throw new SnapshotJsonSyntaxError(
            keyOffset,
            'a key must be a string.',
          );
        }
        if (keyOrder.includes(key)) {
          throw new SnapshotJsonSyntaxError(
            keyOffset,
            `the top-level key ${JSON.stringify(key)} appears twice.`,
          );
        }
        keyOrder.push(key);
        await reader.expect(COLON, 'a key must be followed by ":".');
        if (
          isSnapshotArrayKey(key) &&
          (await reader.peekToken()) === LEFT_BRACKET
        ) {
          setOwn(skeleton, key, []);
          await scanArray(
            reader,
            key,
            arrays.has(key) ? (input.onElement ?? null) : null,
          );
        } else {
          setOwn(skeleton, key, await readParsedValue(reader));
        }
        if ((await reader.peekToken()) === RIGHT_BRACE) {
          await reader.expect(RIGHT_BRACE, 'the snapshot must close with "}".');
          break;
        }
        await reader.expect(COMMA, 'members must be separated by ",".');
      }
    }
    if ((await reader.peekToken()) !== null) {
      throw new SnapshotJsonSyntaxError(
        reader.offset,
        'text follows the snapshot.',
      );
    }
    return { skeleton, keyOrder, digest: reader.digest() };
  } finally {
    await handle.close();
  }
}

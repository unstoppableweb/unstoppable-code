import { randomUUID } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConfinedFs } from './confined-fs';

const SLICE_CODE_UNITS = 16_384;
export const SPOOL_MAX_STRING_CODE_UNITS = SLICE_CODE_UNITS + 1;
export const SPOOL_YIELD_BYTES = 1024 * 1024;

export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

export class SurrogateTracker {
  private pendingHigh = false;
  private unpaired = false;

  public accept(chunk: string): void {
    if (this.unpaired || chunk.length === 0) return;
    if (!this.pendingHigh && !/[\uD800-\uDFFF]/.test(chunk)) return;
    for (let index = 0; index < chunk.length; index += 1) {
      const unit = chunk.charCodeAt(index);
      if (this.pendingHigh) {
        this.pendingHigh = false;
        if (isLowSurrogate(unit)) continue;
        this.unpaired = true;
        return;
      }
      if (isHighSurrogate(unit)) this.pendingHigh = true;
      else if (isLowSurrogate(unit)) {
        this.unpaired = true;
        return;
      }
    }
  }

  public get unpairedSeen(): boolean {
    return this.unpaired;
  }

  public finish(): boolean {
    return this.unpaired || this.pendingHigh;
  }
}

const ENCODE_SLICE_CODE_UNITS = 131_072;

export class Utf8FieldEncoder {
  private readonly tracker = new SurrogateTracker();
  private readonly buffer = Buffer.allocUnsafe(ENCODE_SLICE_CODE_UNITS * 3);
  private carry = '';

  public accept(chunk: string): boolean {
    this.tracker.accept(chunk);
    return !this.tracker.unpairedSeen;
  }

  public get held(): string {
    return this.carry;
  }

  public finish(): boolean {
    return !this.tracker.finish();
  }

  public async encode(
    chunk: string,
    sink: (bytes: Buffer) => Promise<void>,
  ): Promise<void> {
    let text = this.carry + chunk;
    this.carry = '';
    if (text.length > 0 && isHighSurrogate(text.charCodeAt(text.length - 1))) {
      this.carry = text.slice(-1);
      text = text.slice(0, -1);
    }
    for (let start = 0; start < text.length;) {
      let end = Math.min(text.length, start + ENCODE_SLICE_CODE_UNITS);
      if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1)))
        end -= 1;
      const slice = text.slice(start, end);
      const written = this.buffer.write(slice, 0, this.buffer.length, 'utf8');
      if (written !== Buffer.byteLength(slice, 'utf8'))
        throw new Error('Transcript field exceeded its encoder');
      await sink(this.buffer.subarray(0, written));
      start = end;
    }
  }
}

export class FieldSpool {
  private readonly tracker = new SurrogateTracker();
  private readonly buffer = Buffer.allocUnsafe(SLICE_CODE_UNITS * 2);
  private pending = 0;
  private bytes = 0;
  private bytesSinceYield = 0;
  private finished = false;
  private closed = false;

  private constructor(
    public readonly path: string,
    private readonly handle: FileHandle,
    private readonly files: ConfinedFs,
  ) {}

  public static async create(
    directory: string,
    files: ConfinedFs,
  ): Promise<FieldSpool> {
    const path = join(directory, `.${randomUUID()}.tmp`);
    return new FieldSpool(path, await files.open(path, 'wx+', 0o600), files);
  }

  public async append(chunk: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.finished) throw new Error('Staged transcript field is finished');
    for (let start = 0; start < chunk.length;) {
      const room = (this.buffer.length - this.pending) / 2;
      const slice = chunk.slice(start, start + room);
      this.tracker.accept(slice);
      this.pending += this.buffer.write(
        slice,
        this.pending,
        this.buffer.length - this.pending,
        'utf16le',
      );
      start += slice.length;
      if (this.pending === this.buffer.length) await this.flush(signal);
    }
  }

  private async flush(signal?: AbortSignal): Promise<void> {
    let offset = 0;
    while (offset < this.pending) {
      const result = await this.handle.write(
        this.buffer,
        offset,
        this.pending - offset,
        this.bytes,
      );
      offset += result.bytesWritten;
      this.bytes += result.bytesWritten;
    }
    this.bytesSinceYield += this.pending;
    this.pending = 0;
    if (this.bytesSinceYield >= SPOOL_YIELD_BYTES) {
      this.bytesSinceYield = 0;
      await yieldToEventLoop();
      signal?.throwIfAborted();
    }
  }

  public async finish(signal?: AbortSignal): Promise<'utf-8' | 'utf-16le'> {
    if (!this.finished) {
      await this.flush(signal);
      this.finished = true;
    }
    return this.tracker.finish() ? 'utf-16le' : 'utf-8';
  }

  public async *strings(signal?: AbortSignal): AsyncGenerator<string> {
    if (!this.finished) throw new Error('Staged transcript field is open');
    const raw = Buffer.allocUnsafe(SLICE_CODE_UNITS * 2);
    let position = 0;
    let carry = '';
    while (position < this.bytes) {
      signal?.throwIfAborted();
      const length = Math.min(raw.length, this.bytes - position);
      let read = 0;
      while (read < length) {
        const result = await this.handle.read(
          raw,
          read,
          length - read,
          position + read,
        );
        if (result.bytesRead === 0)
          throw new Error('Unexpected end of staged transcript field');
        read += result.bytesRead;
      }
      position += read;
      let text = carry + raw.toString('utf16le', 0, read);
      carry = '';
      if (
        position < this.bytes &&
        text.length > 0 &&
        isHighSurrogate(text.charCodeAt(text.length - 1))
      ) {
        carry = text.slice(-1);
        text = text.slice(0, -1);
      }
      if (text.length > 0) yield text;
    }
    if (carry.length > 0) yield carry;
  }

  public async *rawChunks(signal?: AbortSignal): AsyncGenerator<Buffer> {
    if (!this.finished) throw new Error('Staged transcript field is open');
    const raw = Buffer.allocUnsafe(SLICE_CODE_UNITS * 4);
    let position = 0;
    while (position < this.bytes) {
      signal?.throwIfAborted();
      const result = await this.handle.read(
        raw,
        0,
        Math.min(raw.length, this.bytes - position),
        position,
      );
      if (result.bytesRead === 0)
        throw new Error('Unexpected end of staged transcript field');
      position += result.bytesRead;
      yield raw.subarray(0, result.bytesRead);
    }
  }

  public async sync(): Promise<void> {
    await this.handle.sync();
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.handle.close();
  }

  public async discard(): Promise<void> {
    try {
      await this.close();
    } finally {
      await this.files.rm(this.path, { force: true });
    }
  }
}

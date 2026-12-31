import type { FileHandle } from 'node:fs/promises';
import {
  SEALED_CHAT_ARTIFACT_CHUNK_BYTES,
  isChatScopeRecordRejected,
  sealedChatArtifactChunkCount,
  sealedChatArtifactStoredLength,
  type ChatArtifactChunkCodec,
} from './chat-scope-file-codec';
import {
  SPOOL_YIELD_BYTES,
  yieldToEventLoop,
} from './chat-transcript-field-spool';

const CHUNK_BYTES = SEALED_CHAT_ARTIFACT_CHUNK_BYTES;
const ENVELOPE_OVERHEAD = sealedChatArtifactStoredLength(0);
const STORED_CHUNK_BYTES = CHUNK_BYTES + ENVELOPE_OVERHEAD;

export class SealedArtifactWriter {
  private readonly pending = Buffer.allocUnsafe(CHUNK_BYTES);
  private pendingBytes = 0;
  private chunks = 0;
  private position = 0;
  private plaintextBytes = 0;
  private bytesSinceYield = 0;

  public constructor(
    private readonly handle: FileHandle,
    private readonly codec: ChatArtifactChunkCodec,
    private readonly signal?: AbortSignal,
  ) {}

  public async write(bytes: Uint8Array): Promise<void> {
    for (let offset = 0; offset < bytes.byteLength;) {
      const taken = Math.min(
        CHUNK_BYTES - this.pendingBytes,
        bytes.byteLength - offset,
      );
      this.pending.set(
        bytes.subarray(offset, offset + taken),
        this.pendingBytes,
      );
      this.pendingBytes += taken;
      offset += taken;
      if (this.pendingBytes === CHUNK_BYTES) await this.flush();
    }
  }

  private async flush(): Promise<void> {
    this.signal?.throwIfAborted();
    const envelope = await this.codec.seal(
      this.chunks,
      this.pending.subarray(0, this.pendingBytes),
    );
    for (let written = 0; written < envelope.byteLength;) {
      const result = await this.handle.write(
        envelope,
        written,
        envelope.byteLength - written,
        this.position + written,
      );
      written += result.bytesWritten;
    }
    this.position += envelope.byteLength;
    this.plaintextBytes += this.pendingBytes;
    this.bytesSinceYield += this.pendingBytes;
    this.pendingBytes = 0;
    this.chunks += 1;
    if (this.bytesSinceYield >= SPOOL_YIELD_BYTES) {
      this.bytesSinceYield = 0;
      await yieldToEventLoop();
      this.signal?.throwIfAborted();
    }
  }

  public async finish(expectedBytes?: number): Promise<number> {
    if (this.pendingBytes > 0 || this.chunks === 0) await this.flush();
    if (expectedBytes !== undefined && this.plaintextBytes !== expectedBytes)
      throw new Error('Sealed artifact length changed while it was written');
    return this.position;
  }

  public get byteLength(): number {
    return this.plaintextBytes + this.pendingBytes;
  }
}

export class SealedArtifactReader {
  private readonly chunkCount: number;
  private first: { index: number; plaintext: Buffer } | undefined;
  private cached: { index: number; plaintext: Buffer } | undefined;

  public constructor(
    private readonly handle: FileHandle,
    private readonly codec: ChatArtifactChunkCodec,
    private readonly byteLength: number,
    private readonly integrityError: () => Error,
  ) {
    this.chunkCount = sealedChatArtifactChunkCount(byteLength);
  }

  private chunkLength(index: number): number {
    return index === this.chunkCount - 1
      ? this.byteLength - index * CHUNK_BYTES
      : CHUNK_BYTES;
  }

  private async chunk(index: number): Promise<Buffer> {
    if (this.cached?.index === index) return this.cached.plaintext;
    if (this.first?.index === index) return this.first.plaintext;
    const length = this.chunkLength(index);
    const envelope = Buffer.allocUnsafe(length + ENVELOPE_OVERHEAD);
    for (let read = 0; read < envelope.byteLength;) {
      const result = await this.handle.read(
        envelope,
        read,
        envelope.byteLength - read,
        index * STORED_CHUNK_BYTES + read,
      );
      if (result.bytesRead === 0) throw this.integrityError();
      read += result.bytesRead;
    }
    let plaintext: Buffer;
    try {
      plaintext = await this.codec.open(index, envelope);
    } catch (error) {
      if (isChatScopeRecordRejected(error)) throw this.integrityError();
      throw error;
    }
    this.cached = { index, plaintext };
    this.first ??= this.cached;
    return plaintext;
  }

  public async authenticateLast(): Promise<void> {
    await this.chunk(this.chunkCount - 1);
  }

  public async read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<number> {
    let copied = 0;
    while (copied < length && position + copied < this.byteLength) {
      const at = position + copied;
      const index = Math.floor(at / CHUNK_BYTES);
      const plaintext = await this.chunk(index);
      const start = at - index * CHUNK_BYTES;
      const taken = Math.min(plaintext.byteLength - start, length - copied);
      plaintext.copy(buffer, offset + copied, start, start + taken);
      copied += taken;
    }
    return copied;
  }

  public async *chunks(signal?: AbortSignal): AsyncGenerator<Buffer> {
    let bytesSinceYield = 0;
    for (let index = 0; index < this.chunkCount; index += 1) {
      signal?.throwIfAborted();
      const plaintext = await this.chunk(index);
      bytesSinceYield += plaintext.byteLength;
      yield plaintext;
      if (bytesSinceYield >= SPOOL_YIELD_BYTES) {
        bytesSinceYield = 0;
        await yieldToEventLoop();
      }
    }
  }

  public async readAll(signal?: AbortSignal): Promise<Buffer> {
    const plaintext = Buffer.allocUnsafe(this.byteLength);
    let offset = 0;
    for await (const chunk of this.chunks(signal)) {
      chunk.copy(plaintext, offset);
      offset += chunk.byteLength;
    }
    if (offset !== this.byteLength) throw this.integrityError();
    return plaintext;
  }
}

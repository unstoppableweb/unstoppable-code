import { createWriteStream, type WriteStream } from 'node:fs';
import { rm, type FileHandle } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

import { openScratchFile } from './private-scratch-file';
import { SurrogatePairGuard } from './surrogate-safe-text';

export interface RecordStore {
  append(text: string): boolean;
  whenDrained(): Promise<void>;
  readonly length: number;
  readonly spilled: boolean;
  readonly residentLength: number;
  settling(): Promise<void> | undefined;
  readonly location: string | undefined;
  replay(): AsyncIterable<string>;
  dispose(): Promise<void>;
}

const REPLAY_CHUNK_CHARS = 64 * 1024;

class FileRecordStore implements RecordStore {
  private readonly pairs = new SurrogatePairGuard();
  private stream: WriteStream | undefined;
  private draining: Promise<void> | undefined;
  private failure: Error | undefined;
  private total = 0;
  private closed = false;

  constructor(
    private readonly directory: string,
    file: string,
    private readonly handle: FileHandle,
    seed: readonly string[],
    private readonly encoding: RecordEncoding = 'utf8',
  ) {
    this.stream = createWriteStream(file, {
      fd: handle.fd,
      autoClose: false,
    });
    this.stream.on('error', (error: Error) => {
      this.failure = error;
    });
    for (const part of seed) this.append(part);
  }

  get length(): number {
    return this.total;
  }
  get spilled(): boolean {
    return true;
  }
  get location(): string {
    return this.directory;
  }
  get residentLength(): number {
    return this.pairs.heldLength + (this.stream?.writableLength ?? 0);
  }

  settling(): undefined {
    return undefined;
  }

  append(text: string): boolean {
    if (this.failure) throw this.failure;
    const stream = this.stream;
    if (!stream) throw new Error('Record store is closed');
    this.total += text.length;
    const safe = this.encoding === 'utf8' ? this.pairs.take(text) : text;
    if (safe.length === 0) return !stream.writableNeedDrain;
    return stream.write(safe, this.encoding);
  }

  whenDrained(): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    const stream = this.stream;
    if (!stream) return Promise.resolve();
    if (!stream.writableNeedDrain) return Promise.resolve();
    const waiting = this.draining;
    if (waiting) return waiting;
    const created = new Promise<void>((resolve, reject) => {
      const done = (): void => {
        stream.off('drain', onDrain);
        stream.off('close', done);
        stream.off('finish', done);
        stream.off('error', onError);
        resolve();
      };
      const onDrain = (): void => {
        done();
      };
      const onError = (error: Error): void => {
        stream.off('drain', onDrain);
        stream.off('close', done);
        stream.off('finish', done);
        reject(error);
      };
      stream.once('drain', onDrain);
      stream.once('close', done);
      stream.once('finish', done);
      stream.once('error', onError);
    }).finally(() => {
      this.draining = undefined;
    });
    this.draining = created;
    return created;
  }

  private async closeForReading(): Promise<void> {
    if (this.failure) throw this.failure;
    const stream = this.stream;
    if (!stream) return;
    this.stream = undefined;
    const trailing = this.pairs.flush();
    if (trailing.length > 0) stream.write(trailing, 'utf8');
    await new Promise<void>((resolve, reject) => {
      stream.once('error', reject);
      stream.end(() => {
        resolve();
      });
    });
    const late = this.recordedFailure();
    if (late) throw late;
  }

  private recordedFailure(): Error | undefined {
    return this.failure;
  }

  async *replay(): AsyncIterable<string> {
    await this.closeForReading();
    const decoder = new StringDecoder(this.encoding);
    const block = Buffer.allocUnsafe(REPLAY_CHUNK_CHARS);
    let position = 0;
    for (;;) {
      const { bytesRead } = await this.handle.read(
        block,
        0,
        block.length,
        position,
      );
      if (bytesRead === 0) break;
      position += bytesRead;
      const text = decoder.write(block.subarray(0, bytesRead));
      if (text.length > 0) yield text;
    }
    const rest = decoder.end();
    if (rest.length > 0) yield rest;
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.pairs.flush();
    const stream = this.stream;
    this.stream = undefined;
    if (stream)
      await new Promise<void>((resolve) => {
        stream.end(() => {
          resolve();
        });
      }).catch(() => undefined);
    await this.handle.close().catch(() => undefined);
    await rm(this.directory, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

export type RecordEncoding = 'utf8' | 'utf16le';

export class SpillingRecordStore implements RecordStore {
  private held: string[] = [];
  private heldLength = 0;
  private file: RecordStore | undefined;
  private pendingSpill: Promise<void> | undefined;
  private spillFailure: Error | undefined;

  constructor(
    private readonly spillAfterChars: number,
    private readonly label: string,
    private readonly encoding: RecordEncoding = 'utf8',
  ) {}

  get length(): number {
    return this.file ? this.file.length : this.heldLength;
  }
  get spilled(): boolean {
    return this.file !== undefined;
  }
  get location(): string | undefined {
    return this.file?.location;
  }
  get residentLength(): number {
    return this.file ? this.file.residentLength : this.heldLength;
  }
  get failure(): Error | undefined {
    return this.spillFailure;
  }

  settling(): Promise<void> | undefined {
    if (this.file) return undefined;
    return this.pendingSpill;
  }

  append(text: string): boolean {
    if (this.spillFailure) throw this.spillFailure;
    const file = this.file;
    if (file) return file.append(text);
    this.held.push(text);
    this.heldLength += text.length;
    if (this.heldLength >= this.spillAfterChars) this.beginSpill();
    return true;
  }

  private beginSpill(): void {
    if (this.pendingSpill) return;
    this.pendingSpill = createFileRecordStore(
      this.label,
      this.held,
      this.encoding,
    )
      .then((file) => {
        this.file = file;
        this.held = [];
      })
      .catch((error: unknown) => {
        this.spillFailure =
          error instanceof Error ? error : new Error(String(error));
      });
  }

  async whenDrained(): Promise<void> {
    if (this.pendingSpill) await this.pendingSpill;
    if (this.spillFailure) throw this.spillFailure;
    await (this.file?.whenDrained() ?? Promise.resolve());
  }

  async *replay(): AsyncIterable<string> {
    if (this.pendingSpill) await this.pendingSpill;
    if (this.spillFailure) throw this.spillFailure;
    const file = this.file;
    if (file) {
      yield* file.replay();
      return;
    }
    for (const part of this.held)
      for (let at = 0; at < part.length; at += REPLAY_CHUNK_CHARS)
        yield part.slice(at, at + REPLAY_CHUNK_CHARS);
  }

  async dispose(): Promise<void> {
    if (this.pendingSpill) await this.pendingSpill.catch(() => undefined);
    this.held = [];
    this.heldLength = 0;
    const file = this.file;
    this.file = undefined;
    if (file) await file.dispose();
  }
}

export async function createFileRecordStore(
  label: string,
  seed: readonly string[] = [],
  encoding: RecordEncoding = 'utf8',
): Promise<RecordStore> {
  const { handle, directory, path } = await openScratchFile(
    `canopy-record-${label}-`,
    'record',
  );
  return new FileRecordStore(directory, path, handle, seed, encoding);
}

export function trackLateStorageCleanup(work: Promise<unknown>): void {
  void work.catch(() => undefined);
}

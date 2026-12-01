import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';
import {
  decryptSecret,
  encryptSecret,
  type EncryptionEnv,
} from '@/lib/crypto/envelope-encryption';

/**
 * Segmented AES-256-GCM for export objects. Each export has its own random
 * 256-bit data key, wrapped with the app's envelope encryption and bound to
 * the export's external ID. The stream is a magic-and-version header, then
 * segments of: final flag (1 byte), ciphertext length (4 bytes BE), nonce (12),
 * ciphertext, tag (16). Each segment's AAD binds version, export ID, index and
 * the final flag, which rejects reordered, truncated and cross-export
 * segments.
 */

const MAGIC = Buffer.from('COTX', 'ascii');
const VERSION = 1;
const HEADER = Buffer.concat([MAGIC, Buffer.from([VERSION])]);
export const EXPORT_SEGMENT_BYTES = 4 * 1024 * 1024;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SEGMENT_PREFIX_BYTES = 1 + 4 + NONCE_BYTES;
const MAX_CIPHERTEXT_BYTES = EXPORT_SEGMENT_BYTES;

function wrapAad(exportId: string): string {
  return `organization-transcript-export|${exportId}`;
}

function segmentAad(exportId: string, index: number, final: boolean): Buffer {
  return Buffer.from(
    `v${VERSION}|${exportId}|${index}|${final ? 1 : 0}`,
    'utf8',
  );
}

export interface WrappedExportKey {
  dataKey: Buffer;
  wrappedDataKey: string;
  keyVersion: string;
}

/** A fresh data key for one export, wrapped for storage on its row. */
export function createExportDataKey(
  exportId: string,
  env: EncryptionEnv = process.env,
): WrappedExportKey {
  const dataKey = randomBytes(32);
  const { envelope, keyVersion } = encryptSecret(
    dataKey.toString('base64'),
    wrapAad(exportId),
    env,
  );
  return { dataKey, wrappedDataKey: envelope, keyVersion };
}

export function unwrapExportDataKey(
  exportId: string,
  wrappedDataKey: string,
  keyVersion: string,
  env: EncryptionEnv = process.env,
): Buffer {
  const key = Buffer.from(
    decryptSecret(wrappedDataKey, keyVersion, wrapAad(exportId), env),
    'base64',
  );
  if (key.length !== 32) throw new Error('Invalid export data key');
  return key;
}

/** Encrypts a plaintext stream; `plaintextBytes` is the exact size that entered. */
export class ExportSegmentEncryptor extends Transform {
  plaintextBytes = 0;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private index = 0;
  private headerWritten = false;

  constructor(
    private readonly dataKey: Buffer,
    private readonly exportId: string,
  ) {
    super();
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    this.plaintextBytes += chunk.length;
    this.pending.push(chunk);
    this.pendingBytes += chunk.length;
    // Keep at least one byte back, so the last segment is always flagged final.
    while (this.pendingBytes > EXPORT_SEGMENT_BYTES) {
      const all = Buffer.concat(this.pending);
      this.emitSegment(all.subarray(0, EXPORT_SEGMENT_BYTES), false);
      const rest = all.subarray(EXPORT_SEGMENT_BYTES);
      this.pending = [rest];
      this.pendingBytes = rest.length;
    }
    callback();
  }

  override _flush(callback: TransformCallback): void {
    this.emitSegment(Buffer.concat(this.pending), true);
    this.pending = [];
    this.pendingBytes = 0;
    callback();
  }

  private emitSegment(plaintext: Buffer, final: boolean): void {
    if (!this.headerWritten) {
      this.push(HEADER);
      this.headerWritten = true;
    }
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.dataKey, nonce);
    cipher.setAAD(segmentAad(this.exportId, this.index, final));
    const ciphertext = Buffer.concat([
      cipher.update(plaintext),
      cipher.final(),
    ]);
    const prefix = Buffer.alloc(SEGMENT_PREFIX_BYTES);
    prefix.writeUInt8(final ? 1 : 0, 0);
    prefix.writeUInt32BE(ciphertext.length, 1);
    nonce.copy(prefix, 5);
    this.push(Buffer.concat([prefix, ciphertext, cipher.getAuthTag()]));
    this.index += 1;
  }
}

/**
 * Decrypts an export stream segment by segment. A failed tag, a reordered or
 * foreign segment, data after the final segment, or a stream that ends before
 * it all fail the stream.
 */
export class ExportSegmentDecryptor extends Transform {
  /**
   * Unread input, oldest first. Storage reads are small (mostly 16 KiB), so
   * a segment is joined once when all of it has arrived: re-copying the held
   * bytes on every read was quadratic and hung web pods on a 193 MB export.
   */
  private readonly pending: Buffer[] = [];
  private pendingBytes = 0;
  private headerRead = false;
  private index = 0;
  private finished = false;

  constructor(
    private readonly dataKey: Buffer,
    private readonly exportId: string,
  ) {
    super();
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    try {
      this.pending.push(chunk);
      this.pendingBytes += chunk.length;
      this.drain();
      callback();
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  override _flush(callback: TransformCallback): void {
    if (!this.finished || this.pendingBytes > 0) {
      callback(new Error('Export stream is truncated'));
      return;
    }
    callback();
  }

  private drain(): void {
    if (!this.headerRead) {
      if (this.pendingBytes < HEADER.length) return;
      if (!this.consumeHeld(HEADER.length).equals(HEADER)) {
        throw new Error('Not an export stream');
      }
      this.headerRead = true;
    }
    while (this.pendingBytes >= SEGMENT_PREFIX_BYTES) {
      if (this.finished) throw new Error('Data after the final segment');
      const prefix = this.peekHeld(SEGMENT_PREFIX_BYTES);
      const finalFlag = prefix.readUInt8(0);
      const length = prefix.readUInt32BE(1);
      if (finalFlag > 1 || length > MAX_CIPHERTEXT_BYTES) {
        throw new Error('Malformed export segment');
      }
      const total = SEGMENT_PREFIX_BYTES + length + TAG_BYTES;
      if (this.pendingBytes < total) return;
      const segment = this.consumeHeld(total);
      const nonce = segment.subarray(5, SEGMENT_PREFIX_BYTES);
      const ciphertext = segment.subarray(
        SEGMENT_PREFIX_BYTES,
        SEGMENT_PREFIX_BYTES + length,
      );
      const tag = segment.subarray(SEGMENT_PREFIX_BYTES + length, total);
      const final = finalFlag === 1;
      const decipher = createDecipheriv('aes-256-gcm', this.dataKey, nonce);
      decipher.setAAD(segmentAad(this.exportId, this.index, final));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([
        decipher.update(ciphertext),
        decipher.final(),
      ]);
      this.index += 1;
      this.finished = final;
      if (plaintext.length > 0) this.push(plaintext);
    }
  }

  /** The first `bytes` held, left in place. The caller checks they are held. */
  private peekHeld(bytes: number): Buffer {
    const parts: Buffer[] = [];
    let held = 0;
    for (const part of this.pending) {
      if (held === 0 && part.length >= bytes) return part.subarray(0, bytes);
      parts.push(part);
      held += part.length;
      if (held >= bytes) break;
    }
    return Buffer.concat(parts, bytes);
  }

  /** Removes the first `bytes` held. The caller checks they are held. */
  private consumeHeld(bytes: number): Buffer {
    const parts: Buffer[] = [];
    let needed = bytes;
    while (needed > 0) {
      const head = this.pending[0];
      if (head === undefined) throw new Error('Export stream is truncated');
      if (head.length <= needed) {
        parts.push(head);
        this.pending.shift();
        needed -= head.length;
      } else {
        parts.push(head.subarray(0, needed));
        this.pending[0] = head.subarray(needed);
        needed = 0;
      }
    }
    this.pendingBytes -= bytes;
    return parts.length === 1 && parts[0] !== undefined
      ? parts[0]
      : Buffer.concat(parts, bytes);
  }
}

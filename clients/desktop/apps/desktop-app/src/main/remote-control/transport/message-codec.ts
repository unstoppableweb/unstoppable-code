import { deserialize, serialize } from 'node:v8';
import {
  deflateRaw,
  deflateRawSync,
  inflateRaw,
  inflateRawSync,
} from 'node:zlib';
import {
  MAX_FRAGMENT_BYTES,
  MAX_MESSAGE_BYTES,
  COMPRESSION_THRESHOLD_BYTES,
} from '@canopy/protocol/remote-control';
export {
  MAX_FRAGMENT_BYTES,
  MAX_MESSAGE_BYTES,
} from '@canopy/protocol/remote-control';

const FLAG_FINAL = 0x01;
const FLAG_COMPRESSED = 0x02;
const FLAG_TRANSPORT_CONTROL = 0x04;
const CONTROL_ACK = 0x01;
const ACK_FRAGMENT_BYTES = 1 + 1 + 8;
const MAX_ZLIB_CHUNK_BYTES = 1024 * 1024;
export const SYNC_CODEC_BYTES = 32 * 1024;
const MIN_ZLIB_CHUNK_BYTES = 64 * 1024;

export class MessageCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MessageCodecError';
  }
}

export interface MessageCodecOptions {
  maxMessageBytes?: number;
  onSerialized?: (byteLength: number) => void;
  compress?: boolean;
}

export interface MessageCompressor {
  readonly deflate: (serialized: Buffer) => Promise<Buffer | null>;
  readonly inflate: (compressed: Buffer, maxBytes: number) => Promise<Buffer>;
}

function chunkSize(expectedBytes: number): number {
  return Math.min(
    MAX_ZLIB_CHUNK_BYTES,
    Math.max(MIN_ZLIB_CHUNK_BYTES, expectedBytes),
  );
}

export const zlibMessageCompressor: MessageCompressor = {
  deflate: (serialized) =>
    new Promise((resolve, reject) => {
      deflateRaw(
        serialized,
        { level: 1, chunkSize: chunkSize(serialized.byteLength) },
        (error, deflated) => {
          if (error) reject(error);
          else
            resolve(
              deflated.byteLength < serialized.byteLength ? deflated : null,
            );
        },
      );
    }),
  inflate: (compressed, maxBytes) =>
    new Promise((resolve, reject) => {
      inflateRaw(
        compressed,
        {
          maxOutputLength: maxBytes,
          chunkSize: chunkSize(compressed.byteLength * 4),
        },
        (error, inflated) => {
          if (error)
            reject(new MessageCodecError('Incoming message is too large.'));
          else resolve(inflated);
        },
      );
    }),
};

export function deflateSmallMessage(serialized: Buffer): Buffer | null {
  const deflated = deflateRawSync(serialized, { level: 1 });
  return deflated.byteLength < serialized.byteLength ? deflated : null;
}

export function inflateSmallMessage(
  compressed: Buffer,
  maxBytes: number,
): Buffer | null {
  if (compressed.byteLength > SYNC_CODEC_BYTES) return null;
  try {
    return inflateRawSync(compressed, {
      maxOutputLength: Math.min(SYNC_CODEC_BYTES, maxBytes),
    });
  } catch {
    return null;
  }
}

export function serializeMessage(
  value: unknown,
  options: MessageCodecOptions = {},
): Buffer {
  const maxMessageBytes = options.maxMessageBytes ?? MAX_MESSAGE_BYTES;
  const serialized = serialize(value);
  options.onSerialized?.(serialized.byteLength);
  if (serialized.byteLength > maxMessageBytes) {
    throw new MessageCodecError('Message is too large to send.');
  }
  return serialized;
}

export function wantsCompression(
  serialized: Buffer,
  options: Pick<MessageCodecOptions, 'compress'> = {},
): boolean {
  return (
    options.compress !== false &&
    serialized.byteLength >= COMPRESSION_THRESHOLD_BYTES
  );
}

export function fragmentPayload(
  payload: Buffer,
  compressed: boolean,
): Buffer[] {
  const fragments: Buffer[] = [];
  let offset = 0;
  do {
    const end = Math.min(offset + MAX_FRAGMENT_BYTES, payload.byteLength);
    const flags =
      (end === payload.byteLength ? FLAG_FINAL : 0) |
      (compressed ? FLAG_COMPRESSED : 0);
    fragments.push(
      Buffer.concat([Buffer.from([flags]), payload.subarray(offset, end)]),
    );
    offset = end;
  } while (offset < payload.byteLength);
  return fragments;
}

export async function encodeMessage(
  value: unknown,
  options: MessageCodecOptions = {},
  compressor: MessageCompressor = zlibMessageCompressor,
): Promise<Buffer[]> {
  const serialized = serializeMessage(value, options);
  const deflated = wantsCompression(serialized, options)
    ? await compressor.deflate(serialized)
    : null;
  return deflated === null
    ? fragmentPayload(serialized, false)
    : fragmentPayload(deflated, true);
}

export function encodeAckFragment(nextExpected: bigint): Buffer {
  const fragment = Buffer.alloc(ACK_FRAGMENT_BYTES);
  fragment[0] = FLAG_TRANSPORT_CONTROL | FLAG_FINAL;
  fragment[1] = CONTROL_ACK;
  fragment.writeBigUInt64BE(nextExpected, 2);
  return fragment;
}

export function isTransportControlFragment(fragment: Buffer): boolean {
  return ((fragment[0] ?? 0) & FLAG_TRANSPORT_CONTROL) !== 0;
}

export function decodeAckFragment(fragment: Buffer): bigint {
  if (
    fragment.byteLength !== ACK_FRAGMENT_BYTES ||
    fragment[0] !== (FLAG_TRANSPORT_CONTROL | FLAG_FINAL) ||
    fragment[1] !== CONTROL_ACK
  ) {
    throw new MessageCodecError('Unknown transport-control fragment.');
  }
  return fragment.readBigUInt64BE(2);
}

export function decodeMessage(serialized: Buffer): unknown {
  try {
    return deserialize(serialized);
  } catch {
    throw new MessageCodecError('Incoming message could not be decoded.');
  }
}

export interface AssembledMessage {
  payload: Buffer;
  compressed: boolean;
}

export class MessageAssembler {
  private parts: Buffer[] = [];
  private size = 0;
  readonly maxMessageBytes: number;

  constructor(options: MessageCodecOptions = {}) {
    this.maxMessageBytes = options.maxMessageBytes ?? MAX_MESSAGE_BYTES;
  }

  get bufferedBytes(): number {
    return this.size;
  }

  reset(): void {
    this.parts = [];
    this.size = 0;
  }

  pushFragment(fragment: Buffer): AssembledMessage | null {
    if (fragment.byteLength < 1) {
      throw new MessageCodecError('Empty message fragment.');
    }
    const flags = fragment[0] ?? 0;
    if ((flags & FLAG_TRANSPORT_CONTROL) !== 0) {
      throw new MessageCodecError('Unexpected transport-control fragment.');
    }
    const body = fragment.subarray(1);
    if ((flags & FLAG_FINAL) === 0 && body.byteLength !== MAX_FRAGMENT_BYTES) {
      throw new MessageCodecError('Message fragment is not full.');
    }
    this.size += body.byteLength;
    if (this.size > this.maxMessageBytes) {
      throw new MessageCodecError('Incoming message is too large.');
    }
    this.parts.push(body);
    if ((flags & FLAG_FINAL) === 0) return null;
    const payload = Buffer.concat(this.parts);
    this.parts = [];
    this.size = 0;
    return { payload, compressed: (flags & FLAG_COMPRESSED) !== 0 };
  }

  async push(
    fragment: Buffer,
    compressor: MessageCompressor = zlibMessageCompressor,
  ): Promise<{ complete: true; value: unknown } | null> {
    const assembled = this.pushFragment(fragment);
    if (assembled === null) return null;
    const serialized = assembled.compressed
      ? await compressor.inflate(assembled.payload, this.maxMessageBytes)
      : assembled.payload;
    return { complete: true, value: decodeMessage(serialized) };
  }
}

import { Buffer } from 'node:buffer';

import { CanopyTransportError } from './errors';
import { CanopyChannelIdSchema } from './frames';

export { CanopyTransportError };

export const CANOPY_DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;

export const CANOPY_MAX_MESSAGE_BYTES = 512 * 1024 * 1024;

const HEADER_BYTES = 4;
const JSON_OBJECT_TAG = 0x7b;
const JSON_ARRAY_TAG = 0x5b;
const CHANNEL_DATA_TAG = 0x00;
const MESSAGE_PART_TAG = 0x01;
const MESSAGE_PART_FINAL = 0x01;
const MESSAGE_PART_OVERHEAD_BYTES = 2;

function frameError(
  kind: 'invalid_argument' | 'resource_exhausted',
  message: string,
): CanopyTransportError {
  return new CanopyTransportError({ kind, message, retry: { kind: 'never' } });
}

export type CanopyDecodedFrame =
  | {
      readonly type: 'json';
      readonly value: object;
      readonly byteLength: number;
    }
  | {
      readonly type: 'channel.data';
      readonly channelId: string;
      readonly bytes: Uint8Array;
    };

function withLengthPrefix(body: Buffer, maxFrameBytes: number): Buffer {
  if (body.length > maxFrameBytes)
    throw frameError(
      'resource_exhausted',
      `Frame of ${body.length} bytes exceeds the ${maxFrameBytes}-byte cap.`,
    );
  const header = Buffer.allocUnsafe(HEADER_BYTES);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

function isJsonSafe(value: unknown, ancestors: Set<object>): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || ancestors.has(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  const isArray = Array.isArray(value);
  if (!isArray && prototype !== Object.prototype && prototype !== null)
    return false;
  if (Object.getOwnPropertySymbols(value).length) return false;
  const names = Object.getOwnPropertyNames(value);
  if (isArray && names.length !== value.length + 1) return false;
  const keys = isArray
    ? Array.from({ length: value.length }, (_, index) => String(index))
    : names;
  ancestors.add(value);
  const safe = keys.every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || descriptor.get || descriptor.set)
      return false;
    return (
      (!isArray && descriptor.value === undefined) ||
      isJsonSafe(descriptor.value, ancestors)
    );
  });
  ancestors.delete(value);
  return safe;
}

function stringifyJsonSafe(value: object): string {
  try {
    if (isJsonSafe(value, new Set())) return JSON.stringify(value);
  } catch {}
  throw frameError('invalid_argument', 'Frame is not JSON-safe.');
}

export function encodeCanopyJsonFrame(
  value: object,
  maxFrameBytes = CANOPY_DEFAULT_MAX_FRAME_BYTES,
): Buffer {
  if (Array.isArray(value))
    throw frameError('invalid_argument', 'Frames carry one JSON object.');
  return withLengthPrefix(
    Buffer.from(stringifyJsonSafe(value), 'utf8'),
    maxFrameBytes,
  );
}

export function encodeCanopyJsonMessage(
  value: object,
  maxFrameBytes = CANOPY_DEFAULT_MAX_FRAME_BYTES,
  maxMessageBytes = maxFrameBytes,
): Buffer {
  if (Array.isArray(value))
    throw frameError('invalid_argument', 'Frames carry one JSON object.');
  const body = Buffer.from(stringifyJsonSafe(value), 'utf8');
  if (body.length <= maxFrameBytes)
    return withLengthPrefix(body, maxFrameBytes);
  if (body.length > maxMessageBytes)
    throw frameError(
      'resource_exhausted',
      `Message of ${body.length} bytes exceeds the ${Math.max(maxFrameBytes, maxMessageBytes)}-byte cap.`,
    );
  const partBytes = maxFrameBytes - MESSAGE_PART_OVERHEAD_BYTES;
  if (partBytes < 1)
    throw frameError('invalid_argument', 'Frames are too small for parts.');
  const frames: Buffer[] = [];
  for (let offset = 0; offset < body.length; offset += partBytes) {
    const end = Math.min(offset + partBytes, body.length);
    const header = Buffer.allocUnsafe(HEADER_BYTES + 2);
    header.writeUInt32BE(end - offset + MESSAGE_PART_OVERHEAD_BYTES, 0);
    header[HEADER_BYTES] = MESSAGE_PART_TAG;
    header[HEADER_BYTES + 1] = end === body.length ? MESSAGE_PART_FINAL : 0;
    frames.push(header, body.subarray(offset, end));
  }
  return Buffer.concat(frames);
}

export function encodeCanopyChannelDataFrame(
  channelId: string,
  bytes: Uint8Array,
  maxFrameBytes = CANOPY_DEFAULT_MAX_FRAME_BYTES,
): Buffer {
  if (!CanopyChannelIdSchema.safeParse(channelId).success)
    throw frameError('invalid_argument', 'Invalid channel id.');
  const id = Buffer.from(channelId, 'ascii');
  return withLengthPrefix(
    Buffer.concat([Buffer.from([CHANNEL_DATA_TAG, id.length]), id, bytes]),
    maxFrameBytes,
  );
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

function decodeJson(body: Buffer): CanopyDecodedFrame {
  if (body[0] !== JSON_OBJECT_TAG && body[0] !== JSON_ARRAY_TAG)
    throw frameError('invalid_argument', 'Unknown frame type.');
  let value: unknown;
  try {
    value = JSON.parse(utf8.decode(body));
  } catch {
    throw frameError('invalid_argument', 'Frame is not valid UTF-8 JSON.');
  }
  if (typeof value !== 'object' || value === null)
    throw frameError('invalid_argument', 'Frames carry one JSON object.');
  return { type: 'json', value, byteLength: body.length };
}

function decodeBody(body: Buffer): CanopyDecodedFrame {
  if (body[0] === CHANNEL_DATA_TAG) {
    const idEnd = 2 + (body[1] ?? 0);
    if (body.length < 2 || body[1] === 0 || body.length < idEnd)
      throw frameError('invalid_argument', 'Malformed channel data frame.');
    const channelId = body.toString('latin1', 2, idEnd);
    if (!CanopyChannelIdSchema.safeParse(channelId).success)
      throw frameError('invalid_argument', 'Malformed channel id.');
    return {
      type: 'channel.data',
      channelId,
      bytes: new Uint8Array(body.subarray(idEnd)),
    };
  }
  return decodeJson(body);
}

const NO_BYTES = Buffer.alloc(0);

class JoinedBytes {
  private storage: Buffer = NO_BYTES;
  private start = 0;
  private end = 0;

  get length(): number {
    return this.end - this.start;
  }

  view(): Buffer {
    return this.storage.subarray(this.start, this.end);
  }

  adopt(bytes: Buffer): void {
    this.storage = bytes;
    this.start = 0;
    this.end = bytes.length;
  }

  append(bytes: Uint8Array, expected = Infinity): void {
    const length = this.length + bytes.length;
    if (this.end + bytes.length > this.storage.length) {
      const doubled = this.length * 2;
      const room = length <= expected ? Math.min(doubled, expected) : doubled;
      this.move(Math.max(length, room));
    }
    this.storage.set(bytes, this.end);
    this.end += bytes.length;
  }

  consume(count: number): void {
    this.start += count;
    if (this.length === 0) this.adopt(NO_BYTES);
    else if (this.length * 4 <= this.storage.length) this.move(this.length);
  }

  private move(capacity: number): void {
    const held = this.view();
    const storage = Buffer.allocUnsafeSlow(capacity);
    storage.set(held, 0);
    this.storage = storage;
    this.start = 0;
    this.end = held.length;
  }
}

export class CanopyFrameDecoder {
  private readonly pending = new JoinedBytes();
  private bodyLength: number | null = null;
  private readonly message = new JoinedBytes();

  constructor(
    private readonly maxFrameBytes = CANOPY_DEFAULT_MAX_FRAME_BYTES,
    private maxMessageBytes = maxFrameBytes,
  ) {}

  setMaxMessageBytes(bytes: number): void {
    this.maxMessageBytes = bytes;
  }

  push(chunk: Uint8Array): CanopyDecodedFrame[] {
    this.append(chunk);
    const frames: CanopyDecodedFrame[] = [];
    for (let frame = this.nextFrame(); frame; frame = this.nextFrame())
      frames.push(frame);
    return frames;
  }

  append(chunk: Uint8Array): void {
    if (this.pending.length === 0)
      this.pending.adopt(
        Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length),
      );
    else
      this.pending.append(
        chunk,
        this.bodyLength === null ? undefined : HEADER_BYTES + this.bodyLength,
      );
  }

  nextFrame(): CanopyDecodedFrame | null {
    for (let body = this.nextBody(); body; body = this.nextBody()) {
      if (body[0] !== MESSAGE_PART_TAG) {
        if (this.message.length)
          throw frameError('invalid_argument', 'Message parts interleaved.');
        return decodeBody(body);
      }
      if (body.length <= MESSAGE_PART_OVERHEAD_BYTES)
        throw frameError('invalid_argument', 'Empty message part.');
      const part = body.subarray(MESSAGE_PART_OVERHEAD_BYTES);
      if (this.message.length + part.length > this.maxMessageBytes)
        throw frameError(
          'resource_exhausted',
          `Message exceeds the ${this.maxMessageBytes}-byte cap.`,
        );
      this.message.append(part, this.maxMessageBytes);
      if (body[1] === MESSAGE_PART_FINAL) {
        const message = this.message.view();
        this.message.consume(message.length);
        return decodeJson(message);
      }
    }
    return null;
  }

  private nextBody(): Buffer | null {
    if (this.bodyLength === null) {
      if (this.pending.length < HEADER_BYTES) return null;
      const length = this.pending.view().readUInt32BE(0);
      if (length > this.maxFrameBytes)
        throw frameError(
          'resource_exhausted',
          `Frame of ${length} bytes exceeds the ${this.maxFrameBytes}-byte cap.`,
        );
      if (length === 0) throw frameError('invalid_argument', 'Empty frame.');
      this.bodyLength = length;
    }
    const frameEnd = HEADER_BYTES + this.bodyLength;
    if (this.pending.length < frameEnd) return null;
    const body = this.pending.view().subarray(HEADER_BYTES, frameEnd);
    this.pending.consume(frameEnd);
    this.bodyLength = null;
    return body;
  }
}

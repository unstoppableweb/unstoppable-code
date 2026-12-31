import { Inflate } from 'pako';
import { openZip } from './zip-reader';
import {
  ARCHIVE_ENTRIES_MAX,
  ARCHIVE_ENTRY_PREVIEW_MAX_BYTES,
  ARCHIVE_EXPANDED_MAX_BYTES,
  ARCHIVE_EXPANSION_MAX_RATIO,
  BINARY_PREVIEW_MAX_BYTES,
  BinaryPreviewRefusal,
  type ArchiveEntrySummary,
  type ArchiveFormat,
} from './binary-preview-protocol';

const ZIP_LOCAL = 0x04034b50;
const ZIP_END = 0x06054b50;
const TAR_BLOCK = 512;
const SPARSE_KEY = 'GNU.sparse.';
const PAX_RECORD_MAX_BYTES = 64 * 1024;
const TAR_LISTING_MAX_CHARS = 8 * 1024 * 1024;
const TAR_METADATA_MAX_BYTES = 1024 * 1024;
const NAME_MAX_CHARS = 4096;
const INFLATE_CHUNK_BYTES = 64 * 1024;

const damaged = (): BinaryPreviewRefusal => new BinaryPreviewRefusal('damaged');

export interface OpenedArchive {
  readonly format: ArchiveFormat;
  readonly entries: readonly ArchiveEntrySummary[];
  readEntry(index: number): Uint8Array | Promise<Uint8Array>;
}

function within(length: number, offset: number, size: number): void {
  if (offset < 0 || size < 0 || offset > length || size > length - offset)
    throw damaged();
}

function tarChecksumMatches(
  bytes: Uint8Array,
  offset: number,
  stored: number,
): boolean {
  let unsigned = 0;
  let signed = 0;
  for (let index = 0; index < TAR_BLOCK; index += 1) {
    const byte = index >= 148 && index < 156 ? 32 : bytes[offset + index];
    unsigned += byte;
    signed += byte < 128 ? byte : byte - 256;
  }
  return stored === unsigned || (stored !== 0 && stored === signed);
}

function tarString(bytes: Uint8Array, offset: number, length: number): string {
  const field = bytes.subarray(offset, offset + length);
  const nul = field.indexOf(0);
  return new TextDecoder('utf-8').decode(
    nul === -1 ? field : field.subarray(0, nul),
  );
}

function tarOctal(bytes: Uint8Array, offset: number, length: number): number {
  if ((bytes[offset] & 0x80) !== 0) {
    if ((bytes[offset] & 0x40) !== 0) throw damaged();
    let value = bytes[offset] & 0x3f;
    for (let index = 1; index < length; index += 1) {
      value = value * 256 + bytes[offset + index];
      if (!Number.isSafeInteger(value)) throw damaged();
    }
    return value;
  }
  const text = tarString(bytes, offset, length).trim();
  if (!/^[0-7]*$/.test(text)) throw damaged();
  return text === '' ? 0 : Number.parseInt(text, 8);
}

function tarTime(bytes: Uint8Array, offset: number): number | null {
  const length = 12;
  if ((bytes[offset] & 0x80) === 0) {
    const text = tarString(bytes, offset, length).trim();
    return /^[0-7]*$/.test(text) && text !== ''
      ? Number.parseInt(text, 8)
      : null;
  }
  const negative = (bytes[offset] & 0x40) !== 0;
  const bits = (byte: number): number => (negative ? ~byte & 0xff : byte);
  let value = bits(bytes[offset]) & 0x3f;
  for (let index = 1; index < length; index += 1) {
    value = value * 256 + bits(bytes[offset + index]);
    if (!Number.isSafeInteger(value)) return null;
  }
  const time = negative ? -(value + 1) : value;
  return Number.isSafeInteger(time) ? time : null;
}

function isEmptyTar(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 2 * TAR_BLOCK &&
    bytes.length % TAR_BLOCK === 0 &&
    bytes.every((byte) => byte === 0)
  );
}

function looksLikeTar(bytes: Uint8Array): boolean {
  if (bytes.length < TAR_BLOCK) return false;
  const field = tarString(bytes, 148, 8).trim();
  return (
    /^[0-7]+$/.test(field) &&
    tarChecksumMatches(bytes, 0, Number.parseInt(field, 8))
  );
}

function parsePax(content: Uint8Array): Map<string, string> {
  if (content.length > PAX_RECORD_MAX_BYTES)
    throw new BinaryPreviewRefusal('too-large');
  const records = new Map<string, string>();
  const decoder = new TextDecoder('utf-8');
  let cursor = 0;
  while (cursor < content.length) {
    const space = content.indexOf(32, cursor);
    if (space === -1 || space - cursor > 10) throw damaged();
    const lengthText = decoder.decode(content.subarray(cursor, space));
    if (!/^[1-9]\d*$/.test(lengthText)) throw damaged();
    const end = cursor + Number(lengthText);
    if (end > content.length || end <= space + 1 || content[end - 1] !== 10)
      throw damaged();
    const record = decoder.decode(content.subarray(space + 1, end - 1));
    const equals = record.indexOf('=');
    if (equals < 1) throw damaged();
    records.set(record.slice(0, equals), record.slice(equals + 1));
    cursor = end;
  }
  return records;
}

function openTar(bytes: Uint8Array, format: ArchiveFormat): OpenedArchive {
  const summaries: ArchiveEntrySummary[] = [];
  const contents: (Uint8Array | null)[] = [];
  let longName: string | null = null;
  let longLink: string | null = null;
  let local = new Map<string, string>();
  const global = new Map<string, string>();
  let metadataBytes = 0;
  let listingChars = 0;
  let offset = 0;
  let pending = false;
  while (offset + TAR_BLOCK <= bytes.length) {
    const header = bytes.subarray(offset, offset + TAR_BLOCK);
    if (header.every((byte) => byte === 0)) break;
    if (!tarChecksumMatches(bytes, offset, tarOctal(bytes, offset + 148, 8)))
      throw damaged();
    const type = String.fromCharCode(bytes[offset + 156] || 0x30);
    let dataStart = offset + TAR_BLOCK;
    if (type === 'S') {
      let extended = bytes[offset + 482] !== 0;
      while (extended) {
        within(bytes.length, dataStart, TAR_BLOCK);
        extended = bytes[dataStart + 504] !== 0;
        dataStart += TAR_BLOCK;
      }
    }
    const pax = (key: string): string | undefined => {
      const value = local.get(key) ?? global.get(key);
      return value === '' ? undefined : value;
    };
    const paxSize = pax('size');
    if (paxSize !== undefined && !/^\d+$/.test(paxSize)) throw damaged();
    const metadata =
      type === 'L' || type === 'K' || type === 'x' || type === 'g';
    const size =
      !metadata && paxSize !== undefined
        ? Number(paxSize)
        : tarOctal(bytes, offset + 124, 12);
    if (!Number.isSafeInteger(size) || dataStart + size > bytes.length)
      throw damaged();
    const content = bytes.subarray(dataStart, dataStart + size);
    if (metadata) {
      metadataBytes += size;
      if (metadataBytes > TAR_METADATA_MAX_BYTES)
        throw new BinaryPreviewRefusal('too-large');
    }
    if (type === 'L' || type === 'K' || type === 'x') pending = true;
    if (type === 'L') longName = tarString(content, 0, content.length);
    else if (type === 'K') longLink = tarString(content, 0, content.length);
    else if (type === 'x') local = parsePax(content);
    else if (type === 'g')
      for (const [key, value] of parsePax(content)) {
        if (value === '') global.delete(key);
        else global.set(key, value);
      }
    else {
      const ustar = tarString(bytes, offset + 257, 6) === 'ustar';
      const prefix = ustar ? tarString(bytes, offset + 345, 155) : '';
      const name = tarString(bytes, offset, 100);
      const sparse =
        type === 'S' ||
        [...local.keys()].some((key) => key.startsWith(SPARSE_KEY));
      const path =
        pax(`${SPARSE_KEY}name`) ??
        pax('path') ??
        longName ??
        (prefix ? `${prefix}/${name}` : name);
      if (path.length > NAME_MAX_CHARS) throw damaged();
      const link =
        pax('linkpath') ?? longLink ?? tarString(bytes, offset + 157, 100);
      if (link.length > NAME_MAX_CHARS) throw damaged();
      const mtimeText = pax('mtime');
      const mtime =
        mtimeText !== undefined && /^-?\d+(\.\d+)?$/.test(mtimeText)
          ? Number(mtimeText)
          : tarTime(bytes, offset + 136);
      const date = new Date((mtime ?? Number.NaN) * 1000);
      const file = type === '0' || type === '7' || type === 'S';
      const sparseSize = (): number | null => {
        const text =
          type === 'S'
            ? String(tarOctal(bytes, offset + 483, 12))
            : (pax(`${SPARSE_KEY}realsize`) ?? pax(`${SPARSE_KEY}size`));
        return text !== undefined &&
          /^\d+$/.test(text) &&
          Number.isSafeInteger(Number(text))
          ? Number(text)
          : null;
      };
      const directory =
        type === '5' || (file && path.endsWith('/') && size === 0);
      const linked = type === '1' || type === '2';
      const special = type === '3' || type === '4' || type === '6';
      if (file || directory || linked || special) {
        if (summaries.length >= ARCHIVE_ENTRIES_MAX)
          throw new BinaryPreviewRefusal('too-large');
        listingChars += path.length + (linked ? link.length : 0);
        if (listingChars > TAR_LISTING_MAX_CHARS)
          throw new BinaryPreviewRefusal('too-large');
        summaries.push({
          path,
          size: !file || directory ? null : sparse ? sparseSize() : size,
          directory,
          link: linked ? link : null,
          modified: Number.isNaN(date.getTime()) ? null : date.toISOString(),
          unavailable: linked
            ? 'link'
            : special
              ? 'special'
              : sparse
                ? 'sparse'
                : null,
        });
        contents.push(file && !directory && !sparse ? content : null);
      }
      longName = null;
      longLink = null;
      local = new Map();
      pending = false;
    }
    offset = dataStart + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  if (pending) throw damaged();
  if (bytes.subarray(offset).some((byte) => byte !== 0)) throw damaged();
  return {
    format,
    entries: summaries,
    readEntry(index): Uint8Array {
      const summary = summaries[index];
      const content = contents[index];
      if (summary === undefined) throw new BinaryPreviewRefusal('unavailable');
      if (content === null || content === undefined)
        throw new BinaryPreviewRefusal('unsupported');
      if (content.length > ARCHIVE_ENTRY_PREVIEW_MAX_BYTES)
        throw new BinaryPreviewRefusal('too-large');
      return content.slice();
    },
  };
}

const GZIP_EXPANSION_FLOOR_BYTES = 1024 * 1024;
const GZIP_HEADER_TEXT_MAX_BYTES = 64 * 1024;

const GZIP_MEMBERS_MAX = ARCHIVE_ENTRIES_MAX;
const GZIP_FLAG_HCRC = 0x02;
const GZIP_FLAG_EXTRA = 0x04;
const GZIP_FLAG_NAME = 0x08;
const GZIP_FLAG_COMMENT = 0x10;

const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, crc = 0): number {
  let value = ~crc >>> 0;
  for (const byte of bytes)
    value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  return ~value >>> 0;
}

function gzipBodyStart(bytes: Uint8Array, start: number): number {
  within(bytes.length, start, 10);
  if (bytes[start] !== 0x1f || bytes[start + 1] !== 0x8b) throw damaged();
  if (bytes[start + 2] !== 8) throw damaged();
  const flags = bytes[start + 3];
  if ((flags & 0xe0) !== 0) throw damaged();
  let cursor = start + 10;
  if ((flags & GZIP_FLAG_EXTRA) !== 0) {
    within(bytes.length, cursor, 2);
    cursor += 2 + (bytes[cursor] | (bytes[cursor + 1] << 8));
    if (cursor > bytes.length) throw damaged();
  }
  for (const flag of [GZIP_FLAG_NAME, GZIP_FLAG_COMMENT]) {
    if ((flags & flag) === 0) continue;
    const window = bytes.subarray(
      cursor,
      cursor + GZIP_HEADER_TEXT_MAX_BYTES + 1,
    );
    const length = window.indexOf(0);
    if (length === -1)
      throw window.length > GZIP_HEADER_TEXT_MAX_BYTES
        ? new BinaryPreviewRefusal('too-large')
        : damaged();
    cursor += length + 1;
  }
  if ((flags & GZIP_FLAG_HCRC) !== 0) {
    within(bytes.length, cursor, 2);
    const stored = bytes[cursor] | (bytes[cursor + 1] << 8);
    if ((crc32(bytes.subarray(start, cursor)) & 0xffff) !== stored)
      throw damaged();
    cursor += 2;
  }
  return cursor;
}

function inflatedInputLength(inflater: Inflate): number {
  const stream: unknown = Reflect.get(inflater, 'strm');
  const next: unknown =
    typeof stream === 'object' && stream !== null
      ? Reflect.get(stream, 'next_in')
      : undefined;
  if (typeof next !== 'number') throw new Error('pako stream state changed');
  return next;
}

function gunzip(bytes: Uint8Array, limit: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let cursor = 0;
  let members = 0;
  do {
    members += 1;
    if (members > GZIP_MEMBERS_MAX) throw new BinaryPreviewRefusal('too-large');
    const body = gzipBodyStart(bytes, cursor);
    const inflater = new Inflate({ raw: true, chunkSize: INFLATE_CHUNK_BYTES });
    let memberLength = 0;
    let memberCrc = 0;
    let overLimit = false;
    inflater.onData = (chunk): void => {
      const view = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      const data =
        view.byteLength === view.buffer.byteLength ? view : view.slice();
      total += data.length;
      if (total > limit) {
        overLimit = true;
        throw new BinaryPreviewRefusal('too-large');
      }
      memberLength += data.length;
      memberCrc = crc32(data, memberCrc);
      chunks.push(data);
    };
    let complete = false;
    inflater.onEnd = (status: number): void => {
      complete = status === 0;
    };
    try {
      inflater.push(bytes.subarray(body), false);
    } catch (error) {
      if (overLimit) throw new BinaryPreviewRefusal('too-large');
      if (error instanceof BinaryPreviewRefusal) throw error;
      throw damaged();
    }
    if (!complete) throw damaged();
    const trailer = body + inflatedInputLength(inflater);
    within(bytes.length, trailer, 8);
    const view = new DataView(bytes.buffer, bytes.byteOffset + trailer, 8);
    if (
      view.getUint32(0, true) !== memberCrc ||
      view.getUint32(4, true) !== memberLength % 2 ** 32
    )
      throw damaged();
    cursor = trailer + 8;
  } while (bytes.subarray(cursor).some((byte) => byte !== 0));
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function openGzip(bytes: Uint8Array, name: string): OpenedArchive {
  const limit = Math.min(
    ARCHIVE_EXPANDED_MAX_BYTES,
    Math.max(
      GZIP_EXPANSION_FLOOR_BYTES,
      bytes.length * ARCHIVE_EXPANSION_MAX_RATIO,
    ),
  );
  const expanded = gunzip(bytes, limit);
  if (looksLikeTar(expanded)) return openTar(expanded, 'tar.gz');
  if (/\.(tar\.gz|tgz)$/i.test(name)) {
    if (!isEmptyTar(expanded)) throw damaged();
    return openTar(expanded, 'tar.gz');
  }
  const base = name.slice(
    Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1,
  );
  const path = base.replace(/\.gz$/i, '') || 'contents';
  return {
    format: 'gzip',
    entries: [
      {
        path,
        size: expanded.length,
        directory: false,
        link: null,
        modified: null,
        unavailable: null,
      },
    ],
    readEntry(index): Uint8Array {
      if (index !== 0) throw new BinaryPreviewRefusal('unavailable');
      if (expanded.length > ARCHIVE_ENTRY_PREVIEW_MAX_BYTES)
        throw new BinaryPreviewRefusal('too-large');
      return expanded.slice();
    },
  };
}

export async function openArchive(
  buffer: ArrayBuffer,
  name: string,
): Promise<OpenedArchive> {
  if (buffer.byteLength > BINARY_PREVIEW_MAX_BYTES)
    throw new BinaryPreviewRefusal('too-large');
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const zipSignature =
    bytes.length >= 4 && [ZIP_LOCAL, ZIP_END].includes(view.getUint32(0, true));
  if (zipSignature) return openZip(bytes, 'damaged');
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b)
    return openGzip(bytes, name);
  if (looksLikeTar(bytes)) return openTar(bytes, 'tar');
  if (isEmptyTar(bytes)) return openTar(bytes, 'tar');
  return openZip(bytes, 'not-archive');
}

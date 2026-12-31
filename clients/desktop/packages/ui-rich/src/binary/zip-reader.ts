import {
  configure,
  ERR_AMBIGUOUS_ARCHIVE,
  ERR_BAD_FORMAT,
  ERR_CENTRAL_DIRECTORY_NOT_FOUND,
  ERR_CODEC_OUT_OF_MEMORY,
  ERR_ENCRYPTED,
  ERR_ENCRYPTED_CENTRAL_DIRECTORY,
  ERR_ENTRY_DATA_OUT_OF_BOUNDS,
  ERR_EOCDR_LOCATOR_ZIP64_NOT_FOUND,
  ERR_EOCDR_NOT_FOUND,
  ERR_EXTRAFIELD_ZIP64_NOT_FOUND,
  ERR_INVALID_COMPRESSED_DATA,
  ERR_INVALID_CRC32,
  ERR_INVALID_UNCOMPRESSED_SIZE,
  ERR_LOCAL_FILE_HEADER_NOT_FOUND,
  ERR_OVERLAPPING_ENTRY,
  ERR_SPLIT_ZIP_FILE,
  ERR_UNSUPPORTED_COMPRESSION,
  ERR_UNSUPPORTED_ENCRYPTION,
  ERR_UNSUPPORTED_UINT64,
  Uint8ArrayReader,
  ZipReader,
  type Entry,
} from '@zip.js/zip.js/lib/zip-core-custom.js';
import {
  ARCHIVE_ENTRIES_MAX,
  ARCHIVE_ENTRY_PREVIEW_MAX_BYTES,
  BinaryPreviewRefusal,
  type ArchiveEntrySummary,
  type BinaryPreviewRefusalCode,
} from './binary-preview-protocol';
import type { OpenedArchive } from './archive-reader';

configure({ useWebWorkers: false, chunkSize: 64 * 1024 });

const NAME_MAX_CHARS = 4096;
const EXTRA_FIELDS_MAX = 100_000;
const EXTRA_BYTES_MAX = 4 * 1024 * 1024;
const READABLE_METHODS: ReadonlySet<number> = new Set([0, 8]);

const ZIP_REFUSALS: ReadonlyMap<string, BinaryPreviewRefusalCode> = new Map([
  [ERR_BAD_FORMAT, 'damaged'],
  [ERR_EOCDR_NOT_FOUND, 'damaged'],
  [ERR_EOCDR_LOCATOR_ZIP64_NOT_FOUND, 'damaged'],
  [ERR_CENTRAL_DIRECTORY_NOT_FOUND, 'damaged'],
  [ERR_LOCAL_FILE_HEADER_NOT_FOUND, 'damaged'],
  [ERR_EXTRAFIELD_ZIP64_NOT_FOUND, 'damaged'],
  [ERR_ENTRY_DATA_OUT_OF_BOUNDS, 'damaged'],
  [ERR_AMBIGUOUS_ARCHIVE, 'damaged'],
  [ERR_OVERLAPPING_ENTRY, 'damaged'],
  [ERR_INVALID_CRC32, 'damaged'],
  [ERR_INVALID_UNCOMPRESSED_SIZE, 'damaged'],
  [ERR_INVALID_COMPRESSED_DATA, 'damaged'],
  [ERR_UNSUPPORTED_UINT64, 'too-large'],
  [ERR_CODEC_OUT_OF_MEMORY, 'too-large'],
  [ERR_SPLIT_ZIP_FILE, 'unsupported'],
  [ERR_ENCRYPTED, 'unsupported'],
  [ERR_ENCRYPTED_CENTRAL_DIRECTORY, 'unsupported'],
  [ERR_UNSUPPORTED_ENCRYPTION, 'unsupported'],
  [ERR_UNSUPPORTED_COMPRESSION, 'unsupported'],
]);

function refusalFor(
  error: unknown,
  unrecognized: BinaryPreviewRefusalCode = 'damaged',
): unknown {
  if (error instanceof BinaryPreviewRefusal) return error;
  if (
    error instanceof Error &&
    (error.message === ERR_EOCDR_NOT_FOUND || error.message === ERR_BAD_FORMAT)
  )
    return new BinaryPreviewRefusal(unrecognized);
  if (error instanceof TypeError) return new BinaryPreviewRefusal('damaged');
  if (!(error instanceof Error)) return error;
  const code = ZIP_REFUSALS.get(error.message);
  return code === undefined ? error : new BinaryPreviewRefusal(code);
}

const pad = (value: number): string => String(value).padStart(2, '0');

function zipTime(date: Date): string | null {
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function summarize(entry: Entry): ArchiveEntrySummary {
  if (entry.filename.length > NAME_MAX_CHARS)
    throw new BinaryPreviewRefusal('damaged');
  const unavailable: ArchiveEntrySummary['unavailable'] = entry.directory
    ? null
    : entry.symlink
      ? 'link'
      : entry.encrypted
        ? 'encrypted'
        : READABLE_METHODS.has(entry.compressionMethod)
          ? null
          : 'unsupported-method';
  return {
    path: entry.filename,
    size: entry.directory || entry.symlink ? null : entry.uncompressedSize,
    directory: entry.directory,
    link: null,
    modified: zipTime(entry.lastModDate),
    unavailable,
  };
}

const ZIP_FLAG_DESCRIPTOR = 0x08;

function blankLocalHeader(entry: Entry): boolean {
  const local = entry.localDirectory;
  if (local === undefined) throw new Error('zip.js read no local header');
  if ((local.rawBitFlag & ZIP_FLAG_DESCRIPTOR) !== 0) return false;
  const blank =
    local.crc32 === 0 &&
    local.compressedSize === 0 &&
    local.uncompressedSize === 0;
  const empty =
    entry.compressedSize === 0 &&
    entry.uncompressedSize === 0 &&
    (entry.crc32 ?? 0) === 0;
  return blank && !empty;
}

function cappedSink(limit: number): {
  readonly writable: WritableStream<Uint8Array>;
  bytes(): Uint8Array;
} {
  const chunks: Uint8Array[] = [];
  let total = 0;
  return {
    writable: new WritableStream<Uint8Array>({
      write(chunk): void {
        total += chunk.length;
        if (total > limit) throw new BinaryPreviewRefusal('damaged');
        chunks.push(chunk);
      },
    }),
    bytes(): Uint8Array {
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
      }
      return out;
    },
  };
}

export async function openZip(
  bytes: Uint8Array,
  unrecognized: BinaryPreviewRefusalCode,
): Promise<OpenedArchive> {
  const reader = new ZipReader(new Uint8ArrayReader(bytes));
  const entries: Entry[] = [];
  let extraFields = 0;
  let extraBytes = 0;
  try {
    for await (const entry of reader.getEntriesGenerator({
      strictness: 'strict',
      filenameValidation: 'tolerant',
    })) {
      if (entries.length >= ARCHIVE_ENTRIES_MAX)
        throw new BinaryPreviewRefusal('too-large');
      extraFields += entry.extraField?.size ?? 0;
      extraBytes += entry.rawExtraField.length;
      if (extraFields > EXTRA_FIELDS_MAX || extraBytes > EXTRA_BYTES_MAX)
        throw new BinaryPreviewRefusal('too-large');
      entries.push(entry);
    }
  } catch (error) {
    throw refusalFor(error, unrecognized);
  }
  const summaries = entries.map(summarize);
  return {
    format: 'zip',
    entries: summaries,
    async readEntry(index): Promise<Uint8Array> {
      const entry = entries[index];
      const summary = summaries[index];
      if (entry === undefined || summary === undefined || entry.directory)
        throw new BinaryPreviewRefusal('unavailable');
      if (summary.unavailable !== null)
        throw new BinaryPreviewRefusal('unsupported');
      if (entry.uncompressedSize > ARCHIVE_ENTRY_PREVIEW_MAX_BYTES)
        throw new BinaryPreviewRefusal('too-large');
      const sink = cappedSink(entry.uncompressedSize);
      try {
        await entry.getData(sink, {
          strictness: 'strict',
          checkCrc32: true,
          checkOverlappingEntry: true,
        });
      } catch (error) {
        throw refusalFor(error);
      }
      if (blankLocalHeader(entry)) throw new BinaryPreviewRefusal('damaged');
      const out = sink.bytes();
      if (out.length !== entry.uncompressedSize)
        throw new BinaryPreviewRefusal('damaged');
      return out;
    },
  };
}

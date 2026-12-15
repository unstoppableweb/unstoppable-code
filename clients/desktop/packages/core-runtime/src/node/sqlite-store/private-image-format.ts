import { constants as fsConstants } from 'node:fs';
import { type FileHandle, lstat, open as openFile } from 'node:fs/promises';
import { SqliteStoreError, type SqliteStoreErrorPhase } from './errors';
import { assertTrustedFileFacts, hasTrustedFileFacts } from './store-root';

/** Checked device and inode identity of a regular file. */
export interface CheckedSource {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Checked file identity together with observed size and mtime in nanoseconds. */
export interface CheckedState extends CheckedSource {
  readonly size: bigint;
  readonly mtimeNs: bigint;
}

/**
 * Classification of whether SQLite's rollback truncates the database to 0 pages:
 * `'yes'` / `'no'` when the caller supplies the pager's initial sector size, or
 * `'unknown'` when that initial sector size is omitted or invalid.
 */
export type EmptyRollbackClassification = 'yes' | 'no' | 'unknown';

/** Rollback-journal header and segment walk facts used by recovery checks. */
export interface JournalHeader {
  /** The original database size in pages (offset 16), with exact journal magic. */
  readonly originalPages: number;
  /** Whether SQLite's rollback of this journal truncates the database to 0 pages. */
  readonly emptyRollback: EmptyRollbackClassification;
  /** Whether sector size and page size are in SQLite's power-of-two ranges. */
  readonly valid: boolean;
  /** The page size declared by the first header (offset 24). */
  readonly pageSize: number;
  /** Count of header segments carrying the exact journal magic. */
  readonly segments: number;
  /** Whether any page-1 record has format version bytes (18, 19) other than (1, 1). */
  readonly page1NotLegacy: boolean;
  /** Total records walked across all valid segments. */
  readonly records: number;
  /** Whether every walked record is a record of page 1. */
  readonly onlyPage1: boolean;
  /** Whether the segment walk ran (the first header was valid). */
  readonly walked: boolean;
  /** Whether the journal ends with a super-journal magic trailer. */
  readonly superJournal: boolean;
}

/** Main SQLite database copy header facts read from a private copy handle. */
export interface MainCopyHeader {
  readonly pageSize: number;
  readonly walMode: boolean;
}

/** Copied WAL header and bounded frame-walk facts. */
export interface WalCopyFacts {
  readonly pageSize: number;
  readonly maxCommit: number;
  readonly frameCount: number;
}

/** SQLite rollback-journal magic header (pager.c). */
export const JOURNAL_MAGIC: Buffer = Buffer.from([
  0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7,
]);

/** SQLite 16-byte main database file header magic. */
const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');

/** SQLite WAL header magics: 0x377f0682 uses little-endian checksum words, 0x377f0683 big-endian. */
const WAL_MAGIC_LE = 0x377f0682;
const WAL_MAGIC_BE = 0x377f0683;
const WAL_FORMAT_VERSION = 3007000;

function walChecksumBytes(
  buffer: Buffer,
  start: number,
  length: number,
  bigEndian: boolean,
  initialS0: number,
  initialS1: number,
): readonly [number, number] {
  let s0 = initialS0;
  let s1 = initialS1;
  for (let offset = start; offset < start + length; offset += 8) {
    const first = bigEndian
      ? buffer.readUInt32BE(offset)
      : buffer.readUInt32LE(offset);
    const second = bigEndian
      ? buffer.readUInt32BE(offset + 4)
      : buffer.readUInt32LE(offset + 4);
    s0 = (s0 + first + s1) >>> 0;
    s1 = (s1 + second + s0) >>> 0;
  }
  return [s0, s1];
}

async function readExact(
  handle: FileHandle,
  buffer: Buffer,
  length: number,
  position: number,
): Promise<boolean> {
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      length - offset,
      position + offset,
    );
    if (bytesRead === 0) return false;
    offset += bytesRead;
  }
  return true;
}

/** Walks check their caller-supplied time budget every this many records or frames. */
export const WALK_CHECK_RECORDS = 1024;

const MAX_SAFE_OFFSET = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Every checked read open of a store or copy file: read-only, never following
 * a symbolic link, and nonblocking where the platform exposes the flag so a
 * non-regular entry returns immediately and is rejected by handle stat.
 */
const NO_FOLLOW: unknown = Reflect.get(fsConstants, 'O_NOFOLLOW');
const NON_BLOCK: unknown = Reflect.get(fsConstants, 'O_NONBLOCK');
export const READ_CHECKED_FLAGS =
  fsConstants.O_RDONLY |
  (typeof NO_FOLLOW === 'number' ? NO_FOLLOW : 0) |
  (typeof NON_BLOCK === 'number' ? NON_BLOCK : 0);

const NOT_THE_CHECKED_FILE: ReadonlySet<string> = new Set([
  'ELOOP',
  'ENOENT',
  'ENOTDIR',
]);

function fsErrorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function pathRefused(): SqliteStoreError {
  return new SqliteStoreError('INVALID_REQUEST', undefined, { step: 'path' });
}

/** Refusal when a journal or WAL walk exhausts its caller-provided budget. */
export function walkTimeout(phase: SqliteStoreErrorPhase): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
    step: 'timeout',
    phase,
  });
}

/** Refusal when a side-file or private-copy header violates recovery shape rules. */
export function shapeRefused(): SqliteStoreError {
  return new SqliteStoreError('STORE_MISMATCH', undefined, {
    step: 'recovery_shape_refused',
  });
}

/** Whether `value` is a power of two in `[low, high]`. */
function isPowerOfTwoIn(value: number, low: number, high: number): boolean {
  return value >= low && value <= high && (value & (value - 1)) === 0;
}

/**
 * Parses and validates the declared journal sector size (offset 20) and page
 * size (offset 24) from a 28-byte rollback-journal header prefix.
 */
function declaredJournalSector(header: Buffer): bigint | undefined {
  if (header.length < 28 || !header.subarray(0, 8).equals(JOURNAL_MAGIC)) {
    return undefined;
  }
  const sector = header.readUInt32BE(20);
  const pageSize = header.readUInt32BE(24);
  if (
    !isPowerOfTwoIn(sector, 32, 65536) ||
    !isPowerOfTwoIn(pageSize, 512, 65536)
  ) {
    return undefined;
  }
  return BigInt(sector);
}

/**
 * Opens a file for read with checked flags and verifies through the opened
 * handle that it is a single-link regular file passing the trusted-file rule
 * and (when provided) matching `checked.dev` and `checked.ino`.
 */
export async function openRegularForRead(
  path: string,
  checked: CheckedSource | undefined,
  refuse: () => SqliteStoreError,
): Promise<FileHandle> {
  const handle = await openFile(path, READ_CHECKED_FLAGS).catch(
    (error: unknown): never => {
      const code = fsErrorCode(error);
      if (typeof code === 'string' && NOT_THE_CHECKED_FILE.has(code)) {
        throw refuse();
      }
      throw error;
    },
  );
  try {
    const held = await handle.stat({ bigint: true });
    if (
      !held.isFile() ||
      held.nlink !== 1n ||
      !hasTrustedFileFacts(held.uid, held.mode) ||
      (checked !== undefined &&
        (held.dev !== checked.dev || held.ino !== checked.ino))
    ) {
      throw refuse();
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * Checks via one checked handle open that `path` is a trusted single-link
 * regular file matching `checked` (if provided).
 */
export async function isCheckedRegularFile(
  path: string,
  checked: CheckedSource | undefined,
): Promise<boolean> {
  try {
    const handle = await openRegularForRead(path, checked, pathRefused);
    await handle.close();
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether `path` is still the checked database main file without
 * opening a descriptor (closing a descriptor on a main file held by SQLite in
 * this process would release POSIX locks across threads).
 */
export async function isCheckedMainEntry(
  path: string,
  checked: CheckedSource,
  ledger?: { readonly size: bigint; readonly mtimeNs: bigint },
): Promise<boolean> {
  const entry = await lstat(path, { bigint: true }).catch(
    (): undefined => undefined,
  );
  if (
    entry === undefined ||
    entry.isSymbolicLink() ||
    !entry.isFile() ||
    entry.nlink !== 1n ||
    entry.dev !== checked.dev ||
    entry.ino !== checked.ino ||
    (ledger !== undefined &&
      (entry.size !== ledger.size || entry.mtimeNs !== ledger.mtimeNs))
  ) {
    return false;
  }
  assertTrustedFileFacts(entry.uid, entry.mode);
  return true;
}

/** Reads the first byte of a journal through one checked handle. */
export async function readJournalFirstByte(
  path: string,
  checked: CheckedSource,
  refuse: () => SqliteStoreError = pathRefused,
): Promise<number | undefined> {
  const handle = await openRegularForRead(path, checked, refuse);
  try {
    const byte = Buffer.alloc(1);
    const { bytesRead } = await handle.read(byte, 0, 1, 0);
    return bytesRead === 1 ? byte[0] : undefined;
  } finally {
    await handle.close();
  }
}

/**
 * Whether a journal ends with a super-journal record (the 8-byte journal magic
 * at the tail of a file of at least 16 bytes; pager.c).
 */
export async function hasSuperJournal(
  path: string,
  checked: CheckedSource | undefined,
  refuse: () => SqliteStoreError = pathRefused,
): Promise<boolean> {
  const handle = await openRegularForRead(path, checked, refuse);
  try {
    const size = (await handle.stat({ bigint: true })).size;
    if (size < 16n) return false;
    if (size > MAX_SAFE_OFFSET) throw shapeRefused();
    const tail = Buffer.alloc(8);
    if (!(await readExact(handle, tail, 8, Number(size - 8n)))) {
      throw refuse();
    }
    return tail.equals(JOURNAL_MAGIC);
  } finally {
    await handle.close();
  }
}

function validInitialPagerSector(
  initialPagerSectorSize: number | undefined,
): bigint | undefined {
  if (
    initialPagerSectorSize === undefined ||
    !Number.isSafeInteger(initialPagerSectorSize) ||
    !isPowerOfTwoIn(initialPagerSectorSize, 512, 65536)
  ) {
    return undefined;
  }
  return BigInt(initialPagerSectorSize);
}

/**
 * Classifies whether SQLite rolls this journal back to 0 pages (SQLite
 * `pager.c`): compares the journal size against the caller-supplied pager
 * initial sector size (matching `readJournalHdr` before installing the declared
 * sector), validates the magic, declared sector size, and page size, and checks
 * `originalPages === 0`. Assumes SQLite plays the journal back (callers checking
 * super-journal trailers handle skipped child-journal playback separately).
 * Returns `'unknown'` when `initialPagerSectorSize` is not provided or not a
 * valid power of two in `[512, 65536]`, or when a legacy zero page-size field
 * leaves the effective pager page size unavailable.
 */
export function rollsBackToEmpty(
  header: Buffer,
  size: bigint,
  initialPagerSectorSize?: number,
): EmptyRollbackClassification {
  const initialSector = validInitialPagerSector(initialPagerSectorSize);
  if (initialSector === undefined) return 'unknown';
  if (size < initialSector) return 'no';
  if (header.length < 28 || !header.subarray(0, 8).equals(JOURNAL_MAGIC)) {
    return 'no';
  }
  if (!isPowerOfTwoIn(header.readUInt32BE(20), 32, 65536)) return 'no';
  if (header.readUInt32BE(16) !== 0) return 'no';
  const pageSize = header.readUInt32BE(24);
  if (pageSize === 0) return 'unknown';
  return isPowerOfTwoIn(pageSize, 512, 65536) ? 'yes' : 'no';
}

/** Whether two journal parses agree on every fact used by recovery checks. */
export function sameJournalParse(
  copied: JournalHeader | undefined,
  ledger: JournalHeader,
): boolean {
  return (
    copied !== undefined &&
    copied.originalPages === ledger.originalPages &&
    copied.emptyRollback === ledger.emptyRollback &&
    copied.valid === ledger.valid &&
    copied.pageSize === ledger.pageSize &&
    copied.segments === ledger.segments &&
    copied.page1NotLegacy === ledger.page1NotLegacy &&
    copied.records === ledger.records &&
    copied.onlyPage1 === ledger.onlyPage1 &&
    copied.walked === ledger.walked &&
    copied.superJournal === ledger.superJournal
  );
}

async function walkJournalSegments(
  handle: FileHandle,
  size: bigint,
  step: bigint,
  pageSize: number,
  timeUp: (() => boolean) | undefined,
  shortRead: () => SqliteStoreError,
  initialSector: bigint | undefined,
): Promise<{
  readonly segments: number;
  readonly page1NotLegacy: boolean;
  readonly records: number;
  readonly onlyPage1: boolean;
}> {
  const head = Buffer.alloc(28);
  const number = Buffer.alloc(4);
  const mode = Buffer.alloc(2);
  const recordSize = BigInt(pageSize + 8);
  let segments = 0;
  let page1NotLegacy = false;
  let onlyPage1 = true;
  let offset = 0n;
  let walkedRecords = 0;

  while (
    offset === 0n
      ? (initialSector !== undefined ? initialSector : step) <= size
      : offset + step <= size
  ) {
    if (timeUp?.() === true) throw walkTimeout('journal_walk');
    if (!(await readExact(handle, head, 28, Number(offset)))) {
      throw shortRead();
    }
    if (!head.subarray(0, 8).equals(JOURNAL_MAGIC)) break;
    segments += 1;
    const declared = head.readUInt32BE(8);
    const first = offset + step;
    const toEnd = declared === 0xffffffff;
    const available = size > first ? (size - first) / recordSize : 0n;
    const records = toEnd
      ? available
      : BigInt(declared) < available
        ? BigInt(declared)
        : available;
    for (let index = 0n; index < records; index += 1n) {
      walkedRecords += 1;
      if (walkedRecords % WALK_CHECK_RECORDS === 0 && timeUp?.() === true) {
        throw walkTimeout('journal_walk');
      }
      const at = first + index * recordSize;
      if (!(await readExact(handle, number, 4, Number(at)))) {
        throw shortRead();
      }
      if (number.readUInt32BE(0) !== 1) {
        onlyPage1 = false;
        continue;
      }
      if (!(await readExact(handle, mode, 2, Number(at + 4n + 18n)))) {
        throw shortRead();
      }
      if (mode[0] !== 1 || mode[1] !== 1) page1NotLegacy = true;
    }
    if (toEnd) break;
    const end = first + records * recordSize;
    offset = ((end + step - 1n) / step) * step;
  }

  if (timeUp?.() === true) throw walkTimeout('journal_walk');
  return { segments, page1NotLegacy, records: walkedRecords, onlyPage1 };
}

/**
 * Reads and parses a rollback journal through one checked handle. Returns
 * `undefined` when the file is shorter than 28 bytes or lacks the exact magic.
 */
export async function readJournalHeader(
  path: string,
  checked: CheckedSource | undefined,
  refuse: () => SqliteStoreError,
  timeUp: (() => boolean) | undefined,
  shortRead: () => SqliteStoreError,
  initialPagerSectorSize?: number,
): Promise<JournalHeader | undefined> {
  const handle = await openRegularForRead(path, checked, refuse);
  try {
    const size = (await handle.stat({ bigint: true })).size;
    if (size > MAX_SAFE_OFFSET) throw shortRead();
    if (size < 28n) return undefined;
    const header = Buffer.alloc(28);
    if (!(await readExact(handle, header, 28, 0))) {
      throw shortRead();
    }
    if (!header.subarray(0, 8).equals(JOURNAL_MAGIC)) {
      return undefined;
    }
    const pageSize = header.readUInt32BE(24);
    const declaredSector = declaredJournalSector(header);
    const initialSector = validInitialPagerSector(initialPagerSectorSize);
    const valid = declaredSector !== undefined;
    const walked = valid;
    const shape =
      declaredSector !== undefined
        ? await walkJournalSegments(
            handle,
            size,
            declaredSector,
            pageSize,
            timeUp,
            shortRead,
            initialSector,
          )
        : { segments: 0, page1NotLegacy: false, records: 0, onlyPage1: false };
    const tail = Buffer.alloc(8);
    let superJournal = false;
    if (size >= 16n) {
      if (!(await readExact(handle, tail, 8, Number(size - 8n)))) {
        throw shortRead();
      }
      superJournal = tail.equals(JOURNAL_MAGIC);
    }
    const headerEmptyRollback = rollsBackToEmpty(
      header,
      size,
      initialPagerSectorSize,
    );
    return {
      originalPages: header.readUInt32BE(16),
      emptyRollback:
        superJournal && headerEmptyRollback === 'yes'
          ? 'unknown'
          : headerEmptyRollback,
      valid,
      pageSize,
      segments: shape.segments,
      page1NotLegacy: shape.page1NotLegacy,
      records: shape.records,
      onlyPage1: shape.onlyPage1,
      walked,
      superJournal,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Reads a private main-database copy's 100-byte SQLite header through one
 * checked handle. Returns `undefined` when the copy is shorter than 100 bytes,
 * lacks the SQLite header magic, or has an invalid page size.
 */
export async function readMainCopyHeader(
  copyPath: string,
  made: CheckedSource | undefined,
  refuse: () => SqliteStoreError = shapeRefused,
): Promise<MainCopyHeader | undefined> {
  const handle = await openRegularForRead(copyPath, made, refuse);
  try {
    const head = Buffer.alloc(100);
    if (
      !(await readExact(handle, head, 100, 0)) ||
      !head.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)
    ) {
      return undefined;
    }
    const field = head.readUInt16BE(16);
    const pageSize = field === 1 ? 65536 : field;
    if (!isPowerOfTwoIn(pageSize, 512, 65536)) return undefined;
    return {
      pageSize,
      walMode: head[18] === 2 || head[19] === 2,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Parses a private `-wal` copy through one checked handle: validates the
 * 32-byte WAL header (magic, format version, page size, header checksum) and
 * walks frames bounded by `timeUp`, validating each frame's page number,
 * generation salts, and rolling checksum and stopping at the first invalid
 * frame (such as stale tail frames left after WAL restart). Returns
 * `undefined` for an invalid WAL header.
 */
export async function readWalCopyFacts(
  walPath: string,
  made: CheckedSource | undefined,
  timeUp: (() => boolean) | undefined,
  refuse: () => SqliteStoreError = shapeRefused,
): Promise<WalCopyFacts | undefined> {
  const handle = await openRegularForRead(walPath, made, refuse);
  try {
    const size = (await handle.stat({ bigint: true })).size;
    if (size > MAX_SAFE_OFFSET) throw shapeRefused();
    const head = Buffer.alloc(32);
    if (!(await readExact(handle, head, 32, 0))) return undefined;
    const magic = head.readUInt32BE(0);
    if (
      (magic !== WAL_MAGIC_LE && magic !== WAL_MAGIC_BE) ||
      head.readUInt32BE(4) !== WAL_FORMAT_VERSION ||
      !isPowerOfTwoIn(head.readUInt32BE(8), 512, 65536)
    ) {
      return undefined;
    }
    const bigEndian = magic === WAL_MAGIC_BE;
    let [s0, s1] = walChecksumBytes(head, 0, 24, bigEndian, 0, 0);
    if (s0 !== head.readUInt32BE(24) || s1 !== head.readUInt32BE(28)) {
      return undefined;
    }
    const pageSize = head.readUInt32BE(8);
    const salt1 = head.readUInt32BE(16);
    const salt2 = head.readUInt32BE(20);
    const frameLength = 24 + pageSize;
    const frame = Buffer.alloc(frameLength);
    const frameSize = BigInt(frameLength);
    let maxCommit = 0;
    let frameCount = 0;
    let inspectedFrames = 0;
    for (let at = 32n; at + frameSize <= size; at += frameSize) {
      if (inspectedFrames % WALK_CHECK_RECORDS === 0 && timeUp?.() === true) {
        throw walkTimeout('wal_walk');
      }
      inspectedFrames += 1;
      if (!(await readExact(handle, frame, frameLength, Number(at)))) {
        throw shapeRefused();
      }
      const pageNumber = frame.readUInt32BE(0);
      if (
        pageNumber === 0 ||
        frame.readUInt32BE(8) !== salt1 ||
        frame.readUInt32BE(12) !== salt2
      ) {
        break;
      }
      const [afterHeaderS0, afterHeaderS1] = walChecksumBytes(
        frame,
        0,
        8,
        bigEndian,
        s0,
        s1,
      );
      const [nextS0, nextS1] = walChecksumBytes(
        frame,
        24,
        pageSize,
        bigEndian,
        afterHeaderS0,
        afterHeaderS1,
      );
      if (
        nextS0 !== frame.readUInt32BE(16) ||
        nextS1 !== frame.readUInt32BE(20)
      ) {
        break;
      }
      s0 = nextS0;
      s1 = nextS1;
      frameCount += 1;
      maxCommit = Math.max(maxCommit, frame.readUInt32BE(4));
    }
    if (timeUp?.() === true) throw walkTimeout('wal_walk');
    return { pageSize, maxCommit, frameCount };
  } finally {
    await handle.close();
  }
}

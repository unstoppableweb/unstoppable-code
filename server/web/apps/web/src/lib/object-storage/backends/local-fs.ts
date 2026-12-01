// The local filesystem backend (CAN-7960): a self-hosted server's storage
// with no cloud dependency. Each logical store is one subtree of the storage
// directory (`<dir>/<store>`).
//
// Layout and invariants:
// - One file per object: a 4-byte big-endian header length, a JSON header
//   (random version, content type, metadata, timestamps), then the body. Data
//   and metadata live in one file, so they cannot tear. The header carries no
//   size: the body is whatever follows it.
// - Object files are never modified in place. Every write goes to a temp file
//   in the target directory, is fsynced, and is then committed with `link()`
//   (create-only, EEXIST is a 412) or `rename()` (replace). Readers that
//   opened the old file keep reading it, so a read never sees a mix.
// - `ifVersion` writes and deletes hold a per-object lock file (O_EXCL) for
//   the version check and the commit only.
// - Key segments map to file names injectively, even on a case-insensitive
//   filesystem: every byte outside `[a-z0-9._-]` (uppercase letters and `%`
//   included) becomes `%XX`. Directories are `d.<segment>`, objects
//   `o.<segment>`, locks `l.<segment>` and temp files `t.<random>`, so keys
//   `a` and `a/b` coexist and a listing never mistakes one kind for another.
// - Empty directories are never removed, so a delete cannot race a create.

import { randomUUID } from 'node:crypto';
import { promises as fs, type Dirent, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Writable, type Readable } from 'node:stream';
import { loggerFor } from '@/lib/logger';
import type { EnvSource } from '@/lib/config/env';
import {
  DEFAULT_LOCAL_STORAGE_DIR,
  readLocalStorageDir,
} from '@/lib/config/storage-settings';
import { keyFromRelayPublicUrl, relayPublicUrl } from '../config';
import {
  ObjectStoreError,
  objectNotFound,
  preconditionFailed,
} from '../errors';
import {
  assertValidObjectKey,
  assertValidObjectPrefix,
  lowercaseMetadata,
} from '../keys';
import type {
  ObjectHead,
  ObjectListing,
  ObjectStore,
  ObjectStoreName,
} from '../port';
import {
  createRelayDownloadTarget,
  createRelayUploadTarget,
} from '../transfer-token';

const log = loggerFor('object-storage');

const HEADER_FORMAT = 1;
const HEADER_LENGTH_BYTES = 4;
/** A larger declared header means the file is not an object file. */
const MAX_HEADER_BYTES = 1024 * 1024;
/** Most filesystems cap a file name at 255 bytes. */
const MAX_FILE_NAME_BYTES = 255;
const COPY_CHUNK_BYTES = 1024 * 1024;
const LIST_CONCURRENCY = 32;

const DIRECTORY_PREFIX = 'd.';
const OBJECT_PREFIX = 'o.';
const LOCK_PREFIX = 'l.';
const TEMP_PREFIX = 't.';

/** A temp file this old belongs to a crashed or abandoned write. */
const TEMP_MAX_AGE_MS = 60 * 60 * 1000;
/** A write sweeps its directory for old temp files at most this often. */
const WRITE_SWEEP_INTERVAL_MS = 60 * 1000;
const MAX_TRACKED_SWEEPS = 10_000;
/** Locks are held for a version check and one rename, never this long. */
const LOCK_STALE_MS = 30 * 1000;
/** Longer than the stale age, so a crashed holder's lock is always taken over. */
const LOCK_WAIT_MS = 45 * 1000;

let defaultDirectoryLogged = false;
let writeFailureReported = false;
const lastWriteSweep = new Map<string, number>();

// --- Errors ----------------------------------------------------------------

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

function isMissing(error: unknown): boolean {
  const code = errnoCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function corruptObject(): ObjectStoreError {
  return new ObjectStoreError('Local object file is corrupt.');
}

/** A read failure: a missing file is a 404, anything else has no status. */
function readFailure(error: unknown): ObjectStoreError {
  if (error instanceof ObjectStoreError) return error;
  if (isMissing(error)) return objectNotFound(error);
  const code = errnoCode(error);
  return new ObjectStoreError(
    `Could not read from local object storage${code ? ` (${code})` : ''}.`,
    { cause: error },
  );
}

/**
 * A write failure, with no status. The first one in the process names the
 * storage directory: a bind mount owned by another user is the likely
 * first-run failure.
 */
function writeFailure(error: unknown, root: string): ObjectStoreError {
  if (error instanceof ObjectStoreError) return error;
  const code = errnoCode(error);
  let message = `Could not write to local object storage${code ? ` (${code})` : ''}.`;
  if (!writeFailureReported) {
    writeFailureReported = true;
    message += ` Check that ${root} exists and is writable by the server process.`;
  }
  return new ObjectStoreError(message, { cause: error });
}

async function removeQuietly(filePath: string): Promise<void> {
  await fs.rm(filePath, { force: true }).catch(() => undefined);
}

// --- Paths -----------------------------------------------------------------

function resolveRoot(env: EnvSource): string {
  const configured = readLocalStorageDir(env);
  if (configured !== undefined) {
    if (!path.isAbsolute(configured)) {
      throw new ObjectStoreError(
        'CANOPY_STORAGE_LOCAL_DIR must be an absolute path.',
      );
    }
    return path.resolve(configured);
  }
  const resolved = path.resolve(process.cwd(), DEFAULT_LOCAL_STORAGE_DIR);
  if (!defaultDirectoryLogged) {
    defaultDirectoryLogged = true;
    log.info('Local object storage is using the default directory.', {
      directory: resolved,
    });
  }
  return resolved;
}

function isLiteralByte(byte: number): boolean {
  return (
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    (byte >= 0x30 && byte <= 0x39) || // 0-9
    byte === 0x2e || // .
    byte === 0x5f || // _
    byte === 0x2d // -
  );
}

function encodeSegment(segment: string): string {
  const bytes = Buffer.from(segment, 'utf8');
  let encoded = '';
  bytes.forEach((byte, index) => {
    // A trailing dot is escaped too: Windows drops it from file names.
    const literal =
      isLiteralByte(byte) && !(byte === 0x2e && index === bytes.length - 1);
    encoded += literal
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  });
  if (OBJECT_PREFIX.length + encoded.length > MAX_FILE_NAME_BYTES) {
    throw new ObjectStoreError(
      'Object key segment is too long for local storage.',
      { status: 400 },
    );
  }
  return encoded;
}

const ENCODED_SEGMENT = /^(?:[a-z0-9._-]|%[0-9A-F]{2})+$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** The segment behind a file name, or null for a name this backend never writes. */
function decodeSegment(encoded: string): string | null {
  if (!ENCODED_SEGMENT.test(encoded)) return null;
  const bytes: number[] = [];
  for (let index = 0; index < encoded.length; index += 1) {
    if (encoded[index] === '%') {
      bytes.push(Number.parseInt(encoded.slice(index + 1, index + 3), 16));
      index += 2;
    } else {
      bytes.push(encoded.charCodeAt(index));
    }
  }
  let segment: string;
  try {
    segment = utf8.decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
  // Only the canonical encoding names an object.
  return encodeSegment(segment) === encoded ? segment : null;
}

interface ObjectLocation {
  readonly dir: string;
  readonly objectPath: string;
  readonly lockPath: string;
}

function assertInside(base: string, target: string): void {
  const relative = path.relative(base, target);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new ObjectStoreError('Object key resolves outside its store.', {
      status: 400,
    });
  }
}

function locate(storeDir: string, key: string): ObjectLocation {
  assertValidObjectKey(key);
  // A lone surrogate would encode as U+FFFD and collide with a real one.
  if (!key.isWellFormed()) {
    throw new ObjectStoreError('Invalid object key.', { status: 400 });
  }
  const segments = key.split('/').map(encodeSegment);
  const leaf = segments.pop() ?? '';
  const dir = path.join(
    storeDir,
    ...segments.map((segment) => `${DIRECTORY_PREFIX}${segment}`),
  );
  const objectPath = path.join(dir, `${OBJECT_PREFIX}${leaf}`);
  const lockPath = path.join(dir, `${LOCK_PREFIX}${leaf}`);
  assertInside(storeDir, objectPath);
  assertInside(storeDir, lockPath);
  return { dir, objectPath, lockPath };
}

function tempPathIn(dir: string): string {
  return path.join(dir, `${TEMP_PREFIX}${randomUUID()}`);
}

// --- Object file format ----------------------------------------------------

interface ObjectFileHeader {
  readonly format: typeof HEADER_FORMAT;
  readonly version: string;
  readonly contentType: string;
  readonly metadata: Record<string, string>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function newHeader(
  contentType: string,
  metadata: Record<string, string>,
): ObjectFileHeader {
  const now = new Date().toISOString();
  return {
    format: HEADER_FORMAT,
    version: randomUUID(),
    contentType,
    metadata,
    createdAt: now,
    updatedAt: now,
  };
}

function encodeHeader(header: ObjectFileHeader): Buffer {
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const length = Buffer.alloc(HEADER_LENGTH_BYTES);
  length.writeUInt32BE(json.length);
  return Buffer.concat([length, json]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  );
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function isObjectFileHeader(value: unknown): value is ObjectFileHeader {
  return (
    isRecord(value) &&
    value.format === HEADER_FORMAT &&
    typeof value.version === 'string' &&
    value.version !== '' &&
    typeof value.contentType === 'string' &&
    isStringRecord(value.metadata) &&
    isTimestamp(value.createdAt) &&
    isTimestamp(value.updatedAt)
  );
}

async function readExactly(
  handle: FileHandle,
  length: number,
  position: number,
): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      length - offset,
      position + offset,
    );
    if (bytesRead === 0) throw corruptObject();
    offset += bytesRead;
  }
  return buffer;
}

async function writeAll(
  handle: FileHandle,
  bytes: Uint8Array,
  position: number,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(
      bytes,
      offset,
      bytes.byteLength - offset,
      position + offset,
    );
    offset += bytesWritten;
  }
}

interface OpenObject {
  readonly handle: FileHandle;
  readonly header: ObjectFileHeader;
  readonly bodyOffset: number;
  readonly sizeBytes: number;
}

/** Opens an object file and parses its header; null when it is missing. */
async function openObject(objectPath: string): Promise<OpenObject | null> {
  let handle: FileHandle;
  try {
    handle = await fs.open(objectPath, 'r');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    const { size } = await handle.stat();
    if (size < HEADER_LENGTH_BYTES) throw corruptObject();
    const headerLength = (
      await readExactly(handle, HEADER_LENGTH_BYTES, 0)
    ).readUInt32BE(0);
    const bodyOffset = HEADER_LENGTH_BYTES + headerLength;
    if (headerLength > MAX_HEADER_BYTES || bodyOffset > size) {
      throw corruptObject();
    }
    const json = await readExactly(handle, headerLength, HEADER_LENGTH_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(json.toString('utf8'));
    } catch {
      throw corruptObject();
    }
    if (!isObjectFileHeader(parsed)) throw corruptObject();
    return { handle, header: parsed, bodyOffset, sizeBytes: size - bodyOffset };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function openExistingObject(objectPath: string): Promise<OpenObject> {
  const opened = await openObject(objectPath);
  if (opened === null) throw objectNotFound();
  return opened;
}

async function readVersion(objectPath: string): Promise<string | null> {
  const opened = await openObject(objectPath);
  if (opened === null) return null;
  await opened.handle.close();
  return opened.header.version;
}

// --- Temp files ------------------------------------------------------------

async function sweepTempFiles(
  dir: string,
  entries: readonly Dirent[],
): Promise<void> {
  const cutoff = Date.now() - TEMP_MAX_AGE_MS;
  await Promise.all(
    entries
      .filter((entry) => entry.name.startsWith(TEMP_PREFIX) && entry.isFile())
      .map(async (entry) => {
        const tempPath = path.join(dir, entry.name);
        const stats = await fs.lstat(tempPath).catch(() => null);
        if (stats !== null && stats.mtimeMs < cutoff) {
          await removeQuietly(tempPath);
        }
      }),
  );
}

/**
 * Sweeps old temp files from a directory a write is about to use. Throttled
 * per directory, so a busy directory is not re-read on every write.
 */
async function sweepBeforeWrite(dir: string): Promise<void> {
  const now = Date.now();
  const last = lastWriteSweep.get(dir);
  if (last !== undefined && now - last < WRITE_SWEEP_INTERVAL_MS) return;
  if (lastWriteSweep.size >= MAX_TRACKED_SWEEPS) lastWriteSweep.clear();
  lastWriteSweep.set(dir, now);
  const entries = await fs
    .readdir(dir, { withFileTypes: true })
    .catch(() => null);
  if (entries !== null) await sweepTempFiles(dir, entries);
}

async function prepareDirectory(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await sweepBeforeWrite(dir);
}

/**
 * Writes a complete, fsynced object file to a new temp file in `dir` and
 * returns its path. A failed write removes the temp file.
 */
async function writeTempObject(
  dir: string,
  header: ObjectFileHeader,
  writeBody: (handle: FileHandle, position: number) => Promise<void>,
): Promise<string> {
  await prepareDirectory(dir);
  const tempPath = tempPathIn(dir);
  const handle = await fs.open(tempPath, 'wx');
  try {
    const headerBytes = encodeHeader(header);
    await writeAll(handle, headerBytes, 0);
    await writeBody(handle, headerBytes.length);
    await handle.sync();
    await handle.close();
    return tempPath;
  } catch (error) {
    await handle.close().catch(() => undefined);
    await removeQuietly(tempPath);
    throw error;
  }
}

// --- Locks -----------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Removes a stale lock. Several processes may see the same stale lock, so
 * each renames it to a unique name first and only the one whose rename
 * succeeds removes it. If the renamed file turns out to be a fresh lock
 * (taken between the stat and the rename), it is put back.
 */
async function takeOverStaleLock(lockPath: string): Promise<void> {
  let observed: Stats;
  try {
    observed = await fs.stat(lockPath);
  } catch {
    return;
  }
  if (Date.now() - observed.mtimeMs < LOCK_STALE_MS) return;
  const aside = tempPathIn(path.dirname(lockPath));
  try {
    await fs.rename(lockPath, aside);
  } catch {
    return;
  }
  const moved = await fs.stat(aside).catch(() => null);
  if (
    moved !== null &&
    (moved.ino !== observed.ino || moved.mtimeMs !== observed.mtimeMs)
  ) {
    await fs.link(aside, lockPath).catch(() => undefined);
  }
  await removeQuietly(aside);
}

/** Holds the object's lock while `action` runs. */
async function withObjectLock<T>(
  lockPath: string,
  action: () => Promise<T>,
): Promise<T> {
  const token = randomUUID();
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await fs.writeFile(lockPath, token, { flag: 'wx' });
      break;
    } catch (error) {
      if (errnoCode(error) !== 'EEXIST') throw error;
    }
    await takeOverStaleLock(lockPath);
    if (Date.now() > deadline) {
      throw new ObjectStoreError('Timed out waiting for a local object lock.');
    }
    await sleep(10 + Math.random() * 20);
  }
  try {
    return await action();
  } finally {
    // Release only our own lock: a holder that overran the stale age may have
    // been taken over. A lock that cannot be removed goes stale instead.
    const content = await fs.readFile(lockPath, 'utf8').catch(() => null);
    if (content === token) await removeQuietly(lockPath);
  }
}

// --- Commit ----------------------------------------------------------------

type CommitMode =
  | { readonly kind: 'create' }
  | { readonly kind: 'replace' }
  | { readonly kind: 'ifVersion'; readonly version: string };

function commitMode(options: {
  readonly ifAbsent?: boolean;
  readonly ifVersion?: string;
}): CommitMode {
  if (options.ifAbsent === true) return { kind: 'create' };
  if (options.ifVersion !== undefined) {
    return { kind: 'ifVersion', version: options.ifVersion };
  }
  return { kind: 'replace' };
}

/** Moves a complete temp file into place. The temp file is always consumed. */
async function commitTempObject(
  tempPath: string,
  target: ObjectLocation,
  mode: CommitMode,
): Promise<void> {
  try {
    switch (mode.kind) {
      case 'create':
        try {
          await fs.link(tempPath, target.objectPath);
        } catch (error) {
          if (errnoCode(error) === 'EEXIST') throw preconditionFailed(error);
          throw error;
        }
        return;
      case 'replace':
        // Under the lock too, so it cannot land between an `ifVersion`
        // writer's version check and its rename and be silently lost.
        await withObjectLock(target.lockPath, () =>
          fs.rename(tempPath, target.objectPath),
        );
        return;
      case 'ifVersion':
        await withObjectLock(target.lockPath, async () => {
          const current = await readVersion(target.objectPath);
          if (current !== mode.version) throw preconditionFailed();
          await fs.rename(tempPath, target.objectPath);
        });
        return;
    }
  } finally {
    // After a link or a failed commit; a no-op after a rename.
    await removeQuietly(tempPath);
  }
}

// --- Listing ---------------------------------------------------------------

async function listingFor(
  key: string,
  objectPath: string,
): Promise<ObjectListing | null> {
  const opened = await openObject(objectPath);
  if (opened === null) return null; // Deleted since the directory was read.
  await opened.handle.close();
  return {
    key,
    sizeBytes: opened.sizeBytes,
    version: opened.header.version,
    createdAt: new Date(opened.header.createdAt),
    updatedAt: new Date(opened.header.updatedAt),
  };
}

/** Collects every object under `dir` whose key starts with `prefix`. */
async function collectObjects(
  dir: string,
  keyPrefix: string,
  prefix: string,
  found: Array<{ key: string; objectPath: string }>,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  await sweepTempFiles(dir, entries);
  for (const entry of entries) {
    if (entry.name.startsWith(OBJECT_PREFIX) && entry.isFile()) {
      const segment = decodeSegment(entry.name.slice(OBJECT_PREFIX.length));
      if (segment === null) continue;
      const key = `${keyPrefix}${segment}`;
      if (key.startsWith(prefix)) {
        found.push({ key, objectPath: path.join(dir, entry.name) });
      }
    } else if (entry.name.startsWith(DIRECTORY_PREFIX) && entry.isDirectory()) {
      const segment = decodeSegment(entry.name.slice(DIRECTORY_PREFIX.length));
      if (segment === null) continue;
      const childPrefix = `${keyPrefix}${segment}/`;
      // Descend only where a key could match: the prefix may end anywhere.
      if (childPrefix.startsWith(prefix) || prefix.startsWith(childPrefix)) {
        await collectObjects(
          path.join(dir, entry.name),
          childPrefix,
          prefix,
          found,
        );
      }
    }
    // Lock files, temp files and anything foreign are skipped.
  }
}

function compareKeys(left: ObjectListing, right: ObjectListing): number {
  // Byte order of the UTF-8 keys, as GCS and S3 list.
  return Buffer.compare(Buffer.from(left.key), Buffer.from(right.key));
}

// --- The store ---------------------------------------------------------------

export function openObjectStore(
  store: ObjectStoreName,
  env: EnvSource,
): ObjectStore {
  let resolvedRoot: string | undefined;
  const root = (): string => {
    resolvedRoot ??= resolveRoot(env);
    return resolvedRoot;
  };
  const storeDirectory = (name: ObjectStoreName): string =>
    path.join(root(), name);
  const at = (key: string, name: ObjectStoreName = store): ObjectLocation =>
    locate(storeDirectory(name), key);

  return {
    name: store,
    backend: 'local',

    async put(key, bytes, options) {
      const target = at(key);
      const header = newHeader(
        options.contentType,
        lowercaseMetadata(options.metadata),
      );
      try {
        const tempPath = await writeTempObject(
          target.dir,
          header,
          (handle, position) => writeAll(handle, bytes, position),
        );
        await commitTempObject(tempPath, target, commitMode(options));
      } catch (error) {
        throw writeFailure(error, root());
      }
    },

    async get(key) {
      const target = at(key);
      try {
        const opened = await openExistingObject(target.objectPath);
        try {
          return await readExactly(
            opened.handle,
            opened.sizeBytes,
            opened.bodyOffset,
          );
        } finally {
          await opened.handle.close();
        }
      } catch (error) {
        throw readFailure(error);
      }
    },

    async createReadStream(key): Promise<Readable> {
      // `validate` is a GCS download check; there is nothing to validate here.
      const target = at(key);
      let opened: OpenObject;
      try {
        opened = await openExistingObject(target.objectPath);
      } catch (error) {
        throw readFailure(error);
      }
      // The stream reads the opened file, which a later replace never touches.
      return opened.handle.createReadStream({
        start: opened.bodyOffset,
        autoClose: true,
      });
    },

    async createWriteStream(key, options) {
      const target = at(key);
      const rootDir = root();
      const header = encodeHeader(
        newHeader(options.contentType, lowercaseMetadata(options.metadata)),
      );
      const mode = commitMode(options);
      let tempPath: string;
      let handle: FileHandle;
      try {
        await prepareDirectory(target.dir);
        tempPath = tempPathIn(target.dir);
        handle = await fs.open(tempPath, 'wx');
      } catch (error) {
        throw writeFailure(error, rootDir);
      }
      let position = 0;
      // `committing` cannot be aborted: the link or rename may already be done.
      let state: 'open' | 'committing' | 'done' = 'open';
      const discard = async (): Promise<void> => {
        await handle.close().catch(() => undefined);
        await removeQuietly(tempPath);
      };
      try {
        await writeAll(handle, header, 0);
        position = header.length;
      } catch (error) {
        await discard();
        throw writeFailure(error, rootDir);
      }

      return new Writable({
        write(
          chunk: unknown,
          _encoding: BufferEncoding,
          callback: (error?: Error | null) => void,
        ) {
          if (!(chunk instanceof Uint8Array)) {
            callback(new ObjectStoreError('Object streams accept bytes only.'));
            return;
          }
          writeAll(handle, chunk, position).then(
            () => {
              position += chunk.byteLength;
              callback();
            },
            (error: unknown) => callback(writeFailure(error, rootDir)),
          );
        },
        final(callback: (error?: Error | null) => void) {
          state = 'committing';
          const commit = async (): Promise<void> => {
            try {
              await handle.sync();
              await handle.close();
            } catch (error) {
              await discard();
              throw error;
            }
            await commitTempObject(tempPath, target, mode);
          };
          commit().then(
            () => {
              state = 'done';
              callback();
            },
            (error: unknown) => {
              state = 'done';
              callback(writeFailure(error, rootDir));
            },
          );
        },
        destroy(error: Error | null, callback: (error?: Error | null) => void) {
          if (state !== 'open') {
            callback(error);
            return;
          }
          state = 'done';
          discard().then(
            () => callback(error),
            () => callback(error),
          );
        },
      });
    },

    async head(key): Promise<ObjectHead> {
      const target = at(key);
      try {
        const opened = await openExistingObject(target.objectPath);
        await opened.handle.close();
        const { header } = opened;
        return {
          key,
          sizeBytes: opened.sizeBytes,
          version: header.version,
          contentType: header.contentType,
          metadata: lowercaseMetadata(header.metadata),
          createdAt: new Date(header.createdAt),
          updatedAt: new Date(header.updatedAt),
        };
      } catch (error) {
        throw readFailure(error);
      }
    },

    async list(prefix) {
      assertValidObjectPrefix(prefix);
      try {
        const found: Array<{ key: string; objectPath: string }> = [];
        await collectObjects(storeDirectory(store), '', prefix, found);
        const listings: ObjectListing[] = [];
        for (let start = 0; start < found.length; start += LIST_CONCURRENCY) {
          const batch = await Promise.all(
            found
              .slice(start, start + LIST_CONCURRENCY)
              .map(({ key, objectPath }) => listingFor(key, objectPath)),
          );
          for (const listing of batch) {
            if (listing !== null) listings.push(listing);
          }
        }
        return listings.sort(compareKeys);
      } catch (error) {
        throw readFailure(error);
      }
    },

    async delete(key, options) {
      const target = at(key);
      try {
        // Every delete takes the lock, so an unconditional one cannot land
        // between an `ifVersion` writer's check and its rename.
        const expected = options?.ifVersion;
        await withObjectLock(target.lockPath, async () => {
          // An unconditional delete reads no header, so a corrupt object can
          // still be removed.
          if (expected !== undefined) {
            const current = await readVersion(target.objectPath);
            if (current === null) return;
            if (current !== expected) throw preconditionFailed();
          }
          await fs.rm(target.objectPath, { force: true });
        });
      } catch (error) {
        // No directory means no object (the lock file cannot be created).
        if (isMissing(error)) return;
        throw writeFailure(error, root());
      }
    },

    async copyTo(key, options) {
      const source = at(key);
      const destination = at(options.toKey, options.toStore ?? store);
      // One handle serves the version check and the copy, and object files are
      // immutable, so no lock is needed.
      let opened: OpenObject;
      try {
        opened = await openExistingObject(source.objectPath);
      } catch (error) {
        throw readFailure(error);
      }
      try {
        if (
          options.sourceVersion !== undefined &&
          opened.header.version !== options.sourceVersion
        ) {
          throw objectNotFound();
        }
        const header = newHeader(
          opened.header.contentType,
          opened.header.metadata,
        );
        const tempPath = await writeTempObject(
          destination.dir,
          header,
          async (handle, position) => {
            for (let copied = 0; copied < opened.sizeBytes; ) {
              const length = Math.min(
                COPY_CHUNK_BYTES,
                opened.sizeBytes - copied,
              );
              const chunk = await readExactly(
                opened.handle,
                length,
                opened.bodyOffset + copied,
              );
              await writeAll(handle, chunk, position + copied);
              copied += length;
            }
          },
        );
        await commitTempObject(
          tempPath,
          destination,
          options.ifAbsent === true ? { kind: 'create' } : { kind: 'replace' },
        );
      } catch (error) {
        throw writeFailure(error, root());
      } finally {
        await opened.handle.close().catch(() => undefined);
      }
    },

    createUploadTarget(key, options) {
      assertValidObjectKey(key);
      return Promise.resolve(createRelayUploadTarget(store, key, options, env));
    },

    createDownloadTarget(key, options) {
      assertValidObjectKey(key);
      return Promise.resolve(
        createRelayDownloadTarget(store, key, options, env),
      );
    },

    publicUrl(key) {
      assertValidObjectKey(key);
      return relayPublicUrl(key, env);
    },

    keyFromPublicUrl(url) {
      return keyFromRelayPublicUrl(url, env);
    },
  };
}

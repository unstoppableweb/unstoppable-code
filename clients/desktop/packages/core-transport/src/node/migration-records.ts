import { createCipheriv, createDecipheriv, hkdf } from 'node:crypto';
import { promisify } from 'node:util';
import type { CanopyFramedAuthOptions } from '../connection';
import {
  migrationFirstFrame,
  type MigrationByteChannel,
  type MigrationChannelVersion,
} from './migration-channel';

/**
 * CAN-5865 Unit B: v2 records only on Windows. Darwin's live (paused) B3
 * channel stays on v1; moving it needs Val's agreement and a signed-macOS
 * requalification.
 */
export function migrationChannelVersion(
  os: 'darwin' | 'win32' | 'linux',
): MigrationChannelVersion {
  return os === 'win32' ? 'v2' : 'v1';
}

/**
 * HKDF info per sending role. D3's HMACs key on the secret itself
 * (connection.ts); these keys come from an HKDF-extracted key under their own
 * labels, so neither can stand in for the other.
 */
export const MIGRATION_RECORD_LABELS = Object.freeze({
  daemon: 'canopy-migration-records-v2\ndaemon-to-launcher',
  launcher: 'canopy-migration-records-v2\nlauncher-to-daemon',
} as const);

/** The largest plaintext one record carries: migrationChannelDuplex's write chunk. */
export const MIGRATION_RECORD_MAX_BYTES = 65536;

const RECORD_DATA = 0x01;
const RECORD_CLOSE = 0x02;
/** Type (1), sequence (8) and length (4); all of it is GCM's additional data. */
const HEADER_BYTES = 13;
const TAG_BYTES = 16;
const LAST_SEQUENCE = 0xffff_ffff_ffff_ffffn;
/** The close record is best effort; the underlying channel closes regardless. */
const CLOSE_RECORD_TIMEOUT_MS = 1000;

type MigrationRole = 'daemon' | 'launcher';

interface RecordKeys {
  readonly send: Buffer;
  readonly receive: Buffer;
}

function refused(): Error {
  return new Error('Migration records refused.');
}

function closedError(): Error {
  return new Error('Migration channel closed.');
}

const deriveKey = promisify(hkdf);

/** Rejects before any I/O on an unusable secret or data root. */
async function recordKeys(
  role: MigrationRole,
  auth: CanopyFramedAuthOptions,
): Promise<RecordKeys> {
  const secret =
    typeof auth.secret === 'string'
      ? Buffer.from(auth.secret, 'utf8')
      : Buffer.from(auth.secret);
  try {
    if (secret.length === 0 || !/^[0-9a-f]{64}$/.test(auth.dataRootHash))
      throw refused();
    const salt = Buffer.from(auth.dataRootHash, 'hex');
    const key = async (label: string): Promise<Buffer> =>
      Buffer.from(await deriveKey('sha256', secret, salt, label, 32));
    const peer: MigrationRole = role === 'daemon' ? 'launcher' : 'daemon';
    const [send, receive] = await Promise.all([
      key(MIGRATION_RECORD_LABELS[role]),
      key(MIGRATION_RECORD_LABELS[peer]),
    ]);
    return { send, receive };
  } finally {
    secret.fill(0);
  }
}

/** The counter nonce: each per-spawn secret keys one channel, so a sequence never repeats under a key. */
function recordNonce(sequence: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(sequence, 4);
  return nonce;
}

function recordHeader(type: number, sequence: bigint, length: number): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(type, 0);
  header.writeBigUInt64BE(sequence, 1);
  header.writeUInt32BE(length, 9);
  return header;
}

function sealRecord(
  key: Buffer,
  type: number,
  sequence: bigint,
  plaintext: Uint8Array,
): Buffer {
  const header = recordHeader(type, sequence, plaintext.length);
  const cipher = createCipheriv('aes-256-gcm', key, recordNonce(sequence));
  cipher.setAAD(header);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([header, body, cipher.getAuthTag()]);
}

/**
 * Wraps a channel whose v2 prelude has passed in AES-256-GCM records: strict
 * sequence, an authenticated close (an end without one is a failure, never an
 * end of stream), and a permanent close on any failure.
 */
function recordChannel(
  channel: MigrationByteChannel,
  keys: RecordKeys,
): MigrationByteChannel {
  let sendSequence = 0n;
  let receiveSequence = 0n;
  let buffered: Buffer = Buffer.alloc(0);
  let closed = false;
  let failed = false;
  let closeRead = false;
  let peerClosed = false;
  let reading = false;
  let writesInFlight = 0;
  let tail: Promise<void> = Promise.resolve();
  const stop = new AbortController();
  const stopped = new Promise<never>((_, reject) => {
    stop.signal.addEventListener('abort', () => reject(closedError()), {
      once: true,
    });
  });
  void stopped.catch(() => undefined);

  const nextSendSequence = (): bigint => {
    if (sendSequence >= LAST_SEQUENCE) throw refused();
    const sequence = sendSequence;
    sendSequence += 1n;
    return sequence;
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    stop.abort();
    buffered = Buffer.alloc(0);
    keys.receive.fill(0);
    // After a refused record or a failed write, or with a record possibly half
    // written, the peer must read a truncation, not an authenticated end. A
    // cancelled read leaves the send direction intact.
    if (failed || writesInFlight > 0 || sendSequence >= LAST_SEQUENCE) {
      keys.send.fill(0);
      channel.close();
      return;
    }
    const record = sealRecord(
      keys.send,
      RECORD_CLOSE,
      nextSendSequence(),
      new Uint8Array(0),
    );
    keys.send.fill(0);
    void channel
      .write(record, AbortSignal.timeout(CLOSE_RECORD_TIMEOUT_MS))
      .catch(() => undefined)
      .finally(() => channel.close());
  };

  const fail = (): void => {
    failed = true;
    close();
  };

  /** A refused or truncated inbound stream: never answered with a close record. */
  const refusedInbound = (error: Error = refused()): Error => {
    failed = true;
    return error;
  };

  /** One whole record from the buffer, or undefined until one has arrived. */
  const takeRecord = ():
    | { readonly type: 'data'; readonly bytes: Uint8Array }
    | { readonly type: 'close' }
    | undefined => {
    if (buffered.length < HEADER_BYTES) return undefined;
    const type = buffered.readUInt8(0);
    const sequence = buffered.readBigUInt64BE(1);
    const length = buffered.readUInt32BE(9);
    if (sequence !== receiveSequence || sequence >= LAST_SEQUENCE)
      throw refusedInbound();
    if (
      type === RECORD_DATA
        ? length === 0 || length > MIGRATION_RECORD_MAX_BYTES
        : type !== RECORD_CLOSE || length !== 0
    )
      throw refusedInbound();
    const end = HEADER_BYTES + length + TAG_BYTES;
    if (buffered.length < end) return undefined;
    const decipher = createDecipheriv(
      'aes-256-gcm',
      keys.receive,
      recordNonce(sequence),
    );
    decipher.setAAD(buffered.subarray(0, HEADER_BYTES));
    decipher.setAuthTag(buffered.subarray(HEADER_BYTES + length, end));
    const opened = decipher.update(
      buffered.subarray(HEADER_BYTES, HEADER_BYTES + length),
    );
    try {
      decipher.final();
    } catch {
      opened.fill(0);
      throw refusedInbound();
    }
    receiveSequence += 1n;
    buffered = Buffer.from(buffered.subarray(end));
    return type === RECORD_CLOSE
      ? { type: 'close' }
      : { type: 'data', bytes: Uint8Array.from(opened) };
  };

  return {
    async read(readSignal): Promise<Uint8Array | null> {
      // Cancelled before it starts, a read retires the channel as one
      // cancelled mid-read does.
      if (readSignal?.aborted) {
        close();
        readSignal.throwIfAborted();
      }
      if (closed) throw closedError();
      if (peerClosed) return null;
      if (reading) {
        fail();
        throw refused();
      }
      reading = true;
      let release = (): void => undefined;
      const cancelled = new Promise<never>((_, reject) => {
        if (!readSignal) return;
        const abort = (): void => reject(closedError());
        readSignal.addEventListener('abort', abort, { once: true });
        release = (): void => readSignal.removeEventListener('abort', abort);
      });
      void cancelled.catch(() => undefined);
      try {
        for (;;) {
          // Nothing may follow the peer's authenticated close, in this read
          // or a later one, so the end waits for the channel's own end. No
          // timeout: the peer's close() ends its channel right after the
          // record, and readSignal bounds a peer that does not.
          if (closeRead && buffered.length > 0) throw refusedInbound();
          const record = closeRead ? undefined : takeRecord();
          if (record?.type === 'data') return record.bytes;
          if (record?.type === 'close') {
            closeRead = true;
            continue;
          }
          // The underlying read gets no signal: aborting it would close the
          // channel before close() can send its record.
          const bytes = await Promise.race([
            channel.read(),
            stopped,
            cancelled,
          ]);
          readSignal?.throwIfAborted();
          if (closed) throw closedError();
          if (bytes === null && closeRead) {
            peerClosed = true;
            return null;
          }
          if (bytes === null)
            throw refusedInbound(new Error('Migration channel truncated.'));
          buffered = Buffer.concat([buffered, bytes]);
        }
      } catch (error) {
        // A cancelled read may have consumed part of a record; never resume it.
        if (!readSignal?.aborted && !closed) failed = true;
        close();
        throw error;
      } finally {
        release();
        reading = false;
      }
    },
    async write(bytes, writeSignal): Promise<void> {
      // As a write cancelled mid-record does, though nothing was sent.
      if (writeSignal?.aborted) {
        fail();
        writeSignal.throwIfAborted();
      }
      if (closed) throw closedError();
      writesInFlight += 1;
      // Serialized: sequence order must be byte order on the wire.
      const run = tail.then(async () => {
        for (let at = 0; at < bytes.length; at += MIGRATION_RECORD_MAX_BYTES) {
          writeSignal?.throwIfAborted();
          if (closed) throw closedError();
          await channel.write(
            sealRecord(
              keys.send,
              RECORD_DATA,
              nextSendSequence(),
              bytes.subarray(at, at + MIGRATION_RECORD_MAX_BYTES),
            ),
            writeSignal,
          );
        }
        writeSignal?.throwIfAborted();
        if (closed) throw closedError();
      });
      tail = run.catch(() => undefined);
      try {
        await run;
      } catch (error) {
        // A failed or cancelled write may have sent part of a record.
        writesInFlight -= 1;
        fail();
        throw error;
      }
      writesInFlight -= 1;
    },
    close,
  };
}

/**
 * The migration channel's prelude at `version`, then for v2 its records.
 * v1 is exactly migrationFirstFrame. v2 derives its keys from the per-spawn
 * secret before any I/O, so an unusable secret writes no prelude.
 */
export async function openMigrationChannel(
  channel: MigrationByteChannel,
  role: MigrationRole,
  capture: () => boolean,
  signal: AbortSignal,
  options: {
    readonly version: MigrationChannelVersion;
    readonly auth: CanopyFramedAuthOptions;
  },
): Promise<MigrationByteChannel> {
  if (options.version === 'v1')
    return migrationFirstFrame(channel, role, capture, signal);
  let keys: RecordKeys;
  try {
    keys = await recordKeys(role, options.auth);
  } catch (error) {
    channel.close();
    throw error;
  }
  try {
    const opened = await migrationFirstFrame(
      channel,
      role,
      capture,
      signal,
      'v2',
    );
    return recordChannel(opened, keys);
  } catch (error) {
    keys.send.fill(0);
    keys.receive.fill(0);
    throw error;
  }
}

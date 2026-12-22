import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  isPipelineContentHash,
  isPipelinePackageDigest,
} from '@canopy/protocol/pipelines';
import type {
  CapabilityPackageInstallOwner,
  CapabilityPackageInstallRecord,
} from '@canopy/protocol/canopy-core';
import { damagedCopiesOf, pruneDamagedCopies } from '../../damaged-copies';

import {
  isInstallLedger,
  parseOwner,
  isRecord,
  wireInstalledAt,
  pipelinePackageInstallOwnerKey,
  parsePipelinePackageInstallRow,
} from './records';

// Core-daemon serializes each ledger mutation under a per-path queue and
// an owner lock, including the read, decision and durable replay receipt.
/**
 * The private folder holding the ledger's cross-process write lock, beside
 * the other writer locks under `<data>/locks`.
 */
export const PIPELINE_PACKAGE_INSTALL_LOCK_DIRECTORY = join(
  'locks',
  'pipeline-package-installs',
);

const LOCK_MAX_WAIT_MS = 30_000;
const LOCK_TIMEOUT_MESSAGE =
  'Timed out waiting for the pipeline package install ledger lock';

/** The ledger's cross-process write lock path. */
export function pipelinePackageInstallLockPath(storePath: string): string {
  return join(
    dirname(storePath),
    PIPELINE_PACKAGE_INSTALL_LOCK_DIRECTORY,
    'writer.lock',
  );
}

/** Thrown when the ledger must not be replaced (written by a newer version). */
export class PipelinePackageInstallLedgerRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PipelinePackageInstallLedgerRefusedError';
  }
}

/** The host's cross-process owner lock (`@canopy/core-platform/owner-lock-file`). */
export interface PipelinePackageInstallLock {
  ensurePrivateLockDirectory(directory: string): Promise<void>;
  withOwnerLockFile<T>(
    lockPath: string,
    operation: () => Promise<T>,
    options: { maxWaitMs: number; timeoutMessage: string },
  ): Promise<T>;
}

export interface PipelinePackageInstallWriterHost {
  /** The ledger file; never taken from a caller. */
  readonly storePath: string;
  readonly lock: PipelinePackageInstallLock;
  /** The platform directory flush (including a writable handle on Windows). */
  readonly flushDirectory: (directory: string) => Promise<'flushed'>;
  readonly admitLock?: () => void;
  /**
   * Checks this host may write the ledger, before each replacement or
   * side copy (the daemon checks its storage-ownership row here).
   */
  readonly admitWrite?: () => void;
  /**
   * Installs the ledger text durably and atomically. Defaults to a
   * temp-file, fsync and rename in the ledger's folder.
   */
  readonly writeText?: (storePath: string, text: string) => Promise<void>;
}

/**
 * A write whose caller has gone stops before it reads the ledger under the
 * lock, so a write that waited behind another never lands after its caller
 * saw it fail.
 */
export interface PipelinePackageInstallWriteOptions {
  readonly signal?: AbortSignal;
  readonly receipt?: {
    readonly key: string;
    readonly fingerprint: string;
    readonly conflict: () => Error;
  };
  /**
   * Called under the ledger lock once the write is past its last
   * cancellation check, just before the ledger is read for the write: from
   * here the write may commit, so a later cancel or deadline is an unknown
   * outcome, not a refusal.
   */
  readonly onCommitBoundary?: () => void;
}

export interface PipelinePackageInstallWriter {
  upsert(
    record: CapabilityPackageInstallRecord,
    options?: PipelinePackageInstallWriteOptions,
  ): Promise<void>;
  /**
   * With `ifPackageDigest`, only while the row still pins that package, so a
   * cleanup decided from an older read never drops a newer install.
   */
  remove(
    owner: CapabilityPackageInstallOwner,
    options?: PipelinePackageInstallWriteOptions & {
      readonly ifPackageDigest?: string;
      readonly ifRecord?: CapabilityPackageInstallRecord;
    },
  ): Promise<void>;
  /** False when a row for the owner already exists; it is left untouched. */
  insertIfAbsent(
    record: CapabilityPackageInstallRecord,
    options?: PipelinePackageInstallWriteOptions,
  ): Promise<boolean>;
  /**
   * Moves the owner's local content pin from `expected` to `next` while it
   * still pins `expected` (a row without its own pin pins its manifest hash).
   */
  repinLocalContent(
    owner: CapabilityPackageInstallOwner,
    expected: string,
    next: string,
    options?: PipelinePackageInstallWriteOptions,
  ): Promise<boolean>;
  /**
   * Compare-and-swap of one owner's row: while the row is exactly `expected`
   * (null: the owner has none), it becomes `replacement` (null: removed).
   * False, writing nothing, when the row is anything else, so an undo never
   * overwrites a row someone wrote after the write it undoes.
   */
  restore(
    owner: CapabilityPackageInstallOwner,
    expected: CapabilityPackageInstallRecord | null,
    replacement: CapabilityPackageInstallRecord | null,
    options?: PipelinePackageInstallWriteOptions,
  ): Promise<boolean>;
  /**
   * Releases a package in one write: while no owner other than a pipeline
   * still pins `packageDigest`, removes each pipeline row that is still
   * exactly one of `observed`, and nothing else. All the rows go or none do,
   * and a row a concurrent install wrote since `observed` was read stays.
   * Answers how many rows went.
   */
  releasePackage(
    packageDigest: string,
    observed: readonly CapabilityPackageInstallRecord[],
    options?: PipelinePackageInstallWriteOptions,
  ): Promise<number>;
}

function canonicalRow(
  row: CapabilityPackageInstallRecord | null | undefined,
): string {
  if (row === null || row === undefined) return 'null';
  const parsed = parsePipelinePackageInstallRow(row);
  if (!parsed) return 'invalid';
  // An oversized legacy row was sent as its ISO form; it still matches.
  const normalized = {
    ...parsed,
    installedAt: wireInstalledAt(parsed.installedAt),
  };
  const ordered = (value: unknown): unknown =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, ordered(Reflect.get(value, key))]),
        )
      : value;
  return JSON.stringify(ordered(normalized));
}

// A bounded replay window shared by every writer. The key includes the
// operation, so the scalar answer decodes to that operation's result type.
export const MAX_REPLAY_ENTRIES = 512;

interface Receipt {
  key: string;
  fingerprint: string;
  answer: boolean | number | null;
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

type WriteOperation =
  | 'upsert'
  | 'remove'
  | 'insertIfAbsent'
  | 'repinLocalContent'
  | 'restore'
  | 'releasePackage';

interface BoundReceipt {
  readonly key: string;
  readonly fingerprint: string;
  readonly conflict: () => Error;
}

function isReceipt(value: unknown): value is Receipt {
  return (
    isRecord(value) &&
    typeof value.key === 'string' &&
    SHA256_HEX.test(value.key) &&
    typeof value.fingerprint === 'string' &&
    SHA256_HEX.test(value.fingerprint) &&
    (value.answer === null || isFlag(value.answer) || isCount(value.answer))
  );
}

/**
 * CAN-9910: a receipt is checked before its write is queued, so a malformed
 * key or fingerprint is never persisted to block later writes, and what it
 * stores is bound to the operation and its normalized operands, so a key
 * never replays one operation's answer for another or for other arguments.
 */
function bindReceipt(
  operation: WriteOperation,
  operands: string,
  receipt: PipelinePackageInstallWriteOptions['receipt'],
): BoundReceipt | undefined {
  if (!receipt) return undefined;
  const { key, fingerprint, conflict } = receipt;
  if (!SHA256_HEX.test(key) || !SHA256_HEX.test(fingerprint))
    throw new Error('Invalid package install receipt');
  return {
    key,
    fingerprint: createHash('sha256')
      .update(JSON.stringify([operation, operands, fingerprint]))
      .digest('hex'),
    conflict,
  };
}

function isFlag(answer: unknown): answer is boolean {
  return typeof answer === 'boolean';
}

function isCount(answer: unknown): answer is number {
  return (
    typeof answer === 'number' && Number.isSafeInteger(answer) && answer >= 0
  );
}

function isEmptyAnswer(answer: unknown): answer is null {
  return answer === null;
}

interface LedgerRead {
  receipts?: Receipt[];
  records: CapabilityPackageInstallRecord[];
  /** Rows this build cannot parse, written back verbatim. */
  unreadable: unknown[];
  /** Original bytes for the first daemon replacement of a legacy ledger. */
  legacy?: Buffer;
  /** The file exists but is not a recognized ledger; its bytes are copied aside first. */
  unreadableFile?: boolean;
  /** The file is from a newer version; no write may replace it. */
  newerVersion?: boolean;
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

/**
 * Reads the ledger for a mutation. Keyed by owner, last row wins, matching
 * upsert's newest-write-is-authoritative rule.
 */
async function readLedger(storePath: string): Promise<LedgerRead> {
  let raw: Buffer;
  try {
    raw = await readFile(storePath);
  } catch (error) {
    if (isMissing(error)) return { records: [], unreadable: [] };
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw.toString('utf8'));
  } catch {
    return { records: [], unreadable: [], unreadableFile: true };
  }
  if (
    isRecord(value) &&
    typeof value.version === 'number' &&
    value.version > 1 &&
    !isInstallLedger(value)
  ) {
    return { records: [], unreadable: [], newerVersion: true };
  }
  if (!isInstallLedger(value))
    return { records: [], unreadable: [], unreadableFile: true };
  const byOwner = new Map<string, CapabilityPackageInstallRecord>();
  const unreadable: unknown[] = [];
  for (const row of value.records) {
    const record = parsePipelinePackageInstallRow(row);
    if (record === null) unreadable.push(row);
    else byOwner.set(pipelinePackageInstallOwnerKey(record.owner), record);
  }
  // A legacy ledger never carried receipts; a duplicate key would answer one
  // replay two ways.
  const receipts = value.receipts ?? [];
  if (
    (value.version === 1 && value.receipts !== undefined) ||
    !Array.isArray(receipts) ||
    !receipts.every(isReceipt) ||
    new Set(receipts.map((entry) => entry.key)).size !== receipts.length
  )
    throw new PipelinePackageInstallLedgerRefusedError(
      'Invalid package install receipts',
    );
  return {
    ...(value.version === 1 ? { legacy: raw } : {}),
    records: Array.from(byOwner.values()),
    unreadable,
    receipts: receipts.slice(-MAX_REPLAY_ENTRIES),
  };
}

const RENAME_RETRY_DELAYS_MS = [50, 100, 150, 200, 250] as const;
const RETRIED_RENAME_CODES: readonly unknown[] = ['EPERM', 'EACCES', 'EBUSY'];

async function renameWithRetry(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const wait = RENAME_RETRY_DELAYS_MS[attempt];
      if (
        wait === undefined ||
        !isRecord(error) ||
        !RETRIED_RENAME_CODES.includes(error.code)
      )
        throw error;
      await delay(wait);
    }
  }
}

/** Temp file in the ledger's folder, fsynced, renamed over the ledger. */
export async function writePipelinePackageInstallLedgerText(
  storePath: string,
  text: string | Buffer,
): Promise<void> {
  const directory = dirname(storePath);
  const tempPath = join(
    directory,
    `.pipeline-package-installs-${process.pid}-${randomUUID()}.tmp`,
  );
  let installed = false;
  try {
    const handle = await open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(tempPath, storePath);
    installed = true;
  } finally {
    if (!installed) await unlink(tempPath).catch(() => undefined);
  }
}

const mutationQueues = new Map<string, Promise<void>>();

async function inQueue<T>(
  storePath: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = mutationQueues.get(storePath) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(run);
  const settled = operation.then(
    () => undefined,
    () => undefined,
  );
  mutationQueues.set(storePath, settled);
  try {
    return await operation;
  } finally {
    if (mutationQueues.get(storePath) === settled)
      mutationQueues.delete(storePath);
  }
}

function normalizedOrThrow(
  record: CapabilityPackageInstallRecord,
): CapabilityPackageInstallRecord {
  // The NORMALIZED row is stored, never the caller's object, so extra fields
  // are not persisted forward.
  const normalized = parsePipelinePackageInstallRow(record);
  if (!normalized) throw new Error('Invalid pipeline package install record');
  return normalized;
}

async function refuseLink(
  path: string,
  kind: 'directory' | 'file',
): Promise<void> {
  const entry = await lstat(path).catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (entry && (kind === 'directory' ? !entry.isDirectory() : !entry.isFile()))
    throw new PipelinePackageInstallLedgerRefusedError(
      'Unsafe package install path or symbolic link',
    );
}

/** The ledger's one locked writer over `host.storePath`. */
export function createPipelinePackageInstallWriter(
  host: PipelinePackageInstallWriterHost,
): PipelinePackageInstallWriter {
  const { storePath } = host;
  const writeText = host.writeText ?? writePipelinePackageInstallLedgerText;
  const flush = async (keyed: boolean): Promise<void> => {
    try {
      await host.flushDirectory(dirname(storePath));
    } catch (error) {
      // The rename may have committed. Keyed replay retries the flush before
      // acknowledging the decision, without repeating its mutation; an
      // unkeyed write has no replay, so its outcome is unknown.
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          code: 'core.pipeline.packageInstalls.flushFailed',
          message: keyed
            ? 'The package install folder could not be flushed.'
            : 'The package install folder could not be flushed; the write outcome is unknown.',
          retry: keyed ? { kind: 'same_idempotency_key' } : { kind: 'never' },
        },
        error,
      );
    }
  };

  const backupLegacy = async (bytes: Buffer, keyed: boolean): Promise<void> => {
    const hash = createHash('sha256').update(bytes).digest('hex');
    const backup = storePath + '.v1-' + hash + '.bak';
    await refuseLink(backup, 'file');
    const existing = await readFile(backup).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (!existing) await writePipelinePackageInstallLedgerText(backup, bytes);
    await flush(keyed);
    if (!(existing ?? (await readFile(backup))).equals(bytes))
      throw new PipelinePackageInstallLedgerRefusedError(
        'The package install backup did not verify.',
      );
    // A previous desktop version did not take this writer's lock.
    await refuseLink(storePath, 'file');
    if (!(await readFile(storePath)).equals(bytes))
      throw new PipelinePackageInstallLedgerRefusedError(
        'The package install ledger changed during backup.',
      );
  };

  const write = async (
    ledger: LedgerRead,
    records: CapabilityPackageInstallRecord[],
    keyed: boolean,
  ): Promise<void> => {
    host.admitWrite?.();
    await mkdir(dirname(storePath), { recursive: true });
    if (ledger.legacy) await backupLegacy(ledger.legacy, keyed);
    if (ledger.unreadableFile) {
      // Keep the bytes this build cannot read; if the copy fails, nothing is
      // replaced. Only the newest five copies are kept.
      await copyFile(
        storePath,
        `${storePath}.unreadable-${Date.now()}`,
        constants.COPYFILE_EXCL,
      );
      await pruneDamagedCopies(damagedCopiesOf(storePath, '.unreadable-'));
    }
    await writeText(
      storePath,
      `${JSON.stringify(
        {
          version: 2,
          writer: 'core-daemon',
          records: [...records, ...ledger.unreadable],
          receipts: ledger.receipts?.length ? ledger.receipts : undefined,
        },
        null,
        2,
      )}\n`,
    );
    await flush(keyed);
  };

  const mutate = <T extends Receipt['answer']>(
    operation: WriteOperation,
    operands: string,
    options: PipelinePackageInstallWriteOptions | undefined,
    accepts: (answer: unknown) => answer is T,
    mutation: (ledger: LedgerRead) => T,
  ): Promise<T> => {
    const receipt = bindReceipt(operation, operands, options?.receipt);
    const keyed = receipt !== undefined;
    return inQueue(storePath, async () => {
      options?.signal?.throwIfAborted();
      const lockPath = pipelinePackageInstallLockPath(storePath);
      host.admitLock?.();
      await refuseLink(dirname(dirname(lockPath)), 'directory');
      await host.lock.ensurePrivateLockDirectory(dirname(lockPath));
      return host.lock.withOwnerLockFile(
        lockPath,
        async () => {
          options?.signal?.throwIfAborted();
          await refuseLink(storePath, 'file');
          options?.signal?.throwIfAborted();
          options?.onCommitBoundary?.();
          const ledger = await readLedger(storePath);
          // A newer ledger's rows and receipts are unknown here: no answer,
          // replayed or new, is given from it.
          if (ledger.newerVersion)
            throw new PipelinePackageInstallLedgerRefusedError(
              'Pipeline package install ledger is from a newer version',
            );
          const previous =
            receipt && ledger.receipts?.find((row) => row.key === receipt.key);
          if (receipt && previous) {
            if (previous.fingerprint !== receipt.fingerprint)
              throw receipt.conflict();
            if (!accepts(previous.answer))
              throw new PipelinePackageInstallLedgerRefusedError(
                'Invalid package install answer',
              );
            if (ledger.legacy) await write(ledger, ledger.records, true);
            else await flush(true);
            return previous.answer;
          }
          // Commit the answer and changed rows by one rename, including a
          // refused CAS that could succeed if repeated after a restart.
          const before = ledger.records;
          const answer = mutation(ledger);
          if (receipt) {
            const { key, fingerprint } = receipt;
            ledger.receipts = [
              ...(ledger.receipts ?? []),
              { key, fingerprint, answer },
            ].slice(-MAX_REPLAY_ENTRIES);
          }
          if (receipt || ledger.records !== before)
            await write(ledger, ledger.records, keyed);
          return answer;
        },
        { maxWaitMs: LOCK_MAX_WAIT_MS, timeoutMessage: LOCK_TIMEOUT_MESSAGE },
      );
    });
  };

  const indexOf = (
    ledger: LedgerRead,
    owner: CapabilityPackageInstallOwner,
  ): number => {
    const key = pipelinePackageInstallOwnerKey(owner);
    return ledger.records.findIndex(
      (entry) => pipelinePackageInstallOwnerKey(entry.owner) === key,
    );
  };

  return {
    upsert: async (record, options) => {
      const normalized = normalizedOrThrow(record);
      await mutate(
        'upsert',
        canonicalRow(normalized),
        options,
        isEmptyAnswer,
        (ledger) => {
          const records = [...ledger.records];
          const index = indexOf(ledger, normalized.owner);
          if (index === -1) records.push(normalized);
          else records[index] = normalized;
          ledger.records = records;
          return null;
        },
      );
    },
    remove: async (owner, options) => {
      const parsed = parseOwner(owner);
      if (!parsed) throw new Error('Invalid pipeline package install owner');
      const ifPackageDigest = options?.ifPackageDigest;
      const ifRecord = options?.ifRecord
        ? canonicalRow(normalizedOrThrow(options.ifRecord))
        : undefined;
      const operands = JSON.stringify([
        pipelinePackageInstallOwnerKey(parsed),
        ifPackageDigest ?? null,
        ifRecord ?? null,
      ]);
      await mutate('remove', operands, options, isEmptyAnswer, (ledger) => {
        const index = indexOf(ledger, parsed);
        const row = ledger.records[index];
        if (ifRecord !== undefined && canonicalRow(row) !== ifRecord)
          return null;
        if (
          ifPackageDigest !== undefined &&
          row !== undefined &&
          (row.distributionMode === 'definition_only' ||
            row.packageDigest !== ifPackageDigest)
        )
          return null;
        if (index === -1) return null;
        ledger.records = ledger.records.filter(
          (_, position) => position !== index,
        );
        return null;
      });
    },
    insertIfAbsent: async (record, options) => {
      const normalized = normalizedOrThrow(record);
      return mutate(
        'insertIfAbsent',
        canonicalRow(normalized),
        options,
        isFlag,
        (ledger) => {
          if (indexOf(ledger, normalized.owner) !== -1) return false;
          ledger.records = [...ledger.records, normalized];
          return true;
        },
      );
    },
    repinLocalContent: async (owner, expected, next, options) => {
      const parsed = parseOwner(owner);
      if (!parsed) throw new Error('Invalid pipeline package install owner');
      if (!isPipelineContentHash(next))
        throw new Error('Invalid pipeline package install content hash');
      const operands = JSON.stringify([
        pipelinePackageInstallOwnerKey(parsed),
        expected,
        next,
      ]);
      return mutate(
        'repinLocalContent',
        operands,
        options,
        isFlag,
        (ledger) => {
          const index = indexOf(ledger, parsed);
          const record = ledger.records[index];
          if (
            record === undefined ||
            (record.localContentHash ?? record.pipelineContentHash) !== expected
          )
            return false;
          const records = [...ledger.records];
          records[index] = { ...record, localContentHash: next };
          ledger.records = records;
          return true;
        },
      );
    },
    restore: async (owner, expected, replacement, options) => {
      const parsed = parseOwner(owner);
      if (!parsed) throw new Error('Invalid pipeline package install owner');
      const ownerKey = pipelinePackageInstallOwnerKey(parsed);
      const next = replacement === null ? null : normalizedOrThrow(replacement);
      if (
        next !== null &&
        pipelinePackageInstallOwnerKey(next.owner) !== ownerKey
      )
        throw new Error('The replacement row belongs to another owner');
      const expectedRow = canonicalRow(
        expected === null ? null : normalizedOrThrow(expected),
      );
      const operands = JSON.stringify([
        ownerKey,
        expectedRow,
        canonicalRow(next),
      ]);
      return mutate('restore', operands, options, isFlag, (ledger) => {
        const index = indexOf(ledger, parsed);
        if (canonicalRow(ledger.records[index] ?? null) !== expectedRow)
          return false;
        if (index === -1 && next === null) return true;
        const records = ledger.records.filter((_, at) => at !== index);
        if (next !== null) {
          if (index === -1) records.push(next);
          else records.splice(index, 0, next);
        }
        ledger.records = records;
        return true;
      });
    },
    releasePackage: async (packageDigest, observed, options) => {
      if (!isPipelinePackageDigest(packageDigest))
        throw new Error('Invalid pipeline package digest');
      const keep = new Set(
        observed
          .filter(
            (row) =>
              row.owner.kind === 'pipeline' &&
              row.distributionMode !== 'definition_only' &&
              row.packageDigest === packageDigest,
          )
          .map(canonicalRow),
      );
      const operands = JSON.stringify([packageDigest, [...keep].sort()]);
      return mutate('releasePackage', operands, options, isCount, (ledger) => {
        const pinned = (row: CapabilityPackageInstallRecord): boolean =>
          row.distributionMode !== 'definition_only' &&
          row.packageDigest === packageDigest;
        // A row a newer build wrote, kept verbatim, may pin it too.
        const opaquelyPinned = (row: unknown): boolean =>
          isRecord(row) &&
          row.distributionMode !== 'definition_only' &&
          row.packageDigest === packageDigest;
        // Another owner still installs the package: its pipelines stay linked.
        if (
          ledger.records.some(
            (row) => row.owner.kind !== 'pipeline' && pinned(row),
          ) ||
          ledger.unreadable.some(opaquelyPinned)
        )
          return 0;
        const records = ledger.records.filter(
          (row) =>
            !(
              row.owner.kind === 'pipeline' &&
              pinned(row) &&
              keep.has(canonicalRow(row))
            ),
        );
        const released = ledger.records.length - records.length;
        if (released > 0) ledger.records = records;
        return released;
      });
    },
  };
}

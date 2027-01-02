import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  rename as fsRename,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_INITIATED_WORK_WATCHER_INSTRUCTION_DEFINITIONS,
  CORE_INITIATED_WORK_WATCHER_QUERY_DEFINITIONS,
  CORE_WATCHER_CONTROL_INSTRUCTION_DEFINITIONS,
  CORE_WATCHER_STORE_INSTRUCTION_DEFINITIONS,
  CORE_WATCHER_STORE_QUERY_DEFINITIONS,
  CORE_WATCHER_STORE_STREAM_DEFINITIONS,
  WATCHER_STORE_ERROR_CODES,
  WATCHER_STORE_MAX_FILE_BYTES,
  WATCHER_STORE_SCHEMA_REVISIONS,
  WatcherStoreReadResultSchema,
  type CanopyJsonValue,
  type WatcherCreateParams,
  type WatcherDeleteParams,
  type WatcherDeliveryAcknowledgeParams,
  type WatcherFiringHoldParams,
  type WatcherListParams,
  type WatcherReport,
  type WatcherStoreAdmissionRequest,
  type WatcherStoreAdmissionRespondParams,
  type WatcherStoreBotFence,
  type WatcherStoreCommitParams,
  type WatcherStoreCommitResult,
  type WatcherStoreReadParams,
  type WatcherStoreReadResult,
  type WatcherStoreReadScope,
  type WatcherStoreRowChanges,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import { CanopyOperationError } from '../../runtime/errors';
import { STORAGE_OWNERSHIP } from '../../storage/storage-ownership.generated';
import { assertAdmittedWriter } from '../../storage/writer-authority';
import { IdentifierValidationError, validateId } from '../identifiers';
import { KeyedOutcomes } from '../operations/keyed-outcomes';
import {
  currentRenameRetryExhaustedSeq,
  waitForWindowsRenameRetry,
} from '../rename-replacing';
import {
  CHAT_AUTHORITY_RECEIPT_LIMIT,
  CHAT_AUTHORITY_RECEIPT_RETENTION_MS,
  isMissingFileError,
  parseLegacyWatcherFile,
} from './watcher-store-codec';
import {
  UnattendedCommandWatchers,
  type CommandWatcherHost,
  type UnattendedCommandWatchersOptions,
} from './unattended-command-watchers';
import {
  applyWatcherRowChanges,
  isWatcherRow,
  WatcherRowChanges,
} from './watcher-row-changes';

export const WATCHER_STORE_ADMITTED_MODULE =
  'packages/core-runtime/src/node/initiated-work/watcher-store.ts';
export const WATCHER_LEGACY_FILE_NAME = 'app-advisor-watchers.json';
export const WATCHER_CANONICAL_FILE_NAME =
  'app-advisor-watchers-canonical.json';

const ADMISSION_CONFIRM_TIMEOUT_MS = 5_000;
const READ_CHUNK_BYTES = 64 * 1024;
const WATCHER_STORE_MAX_QUEUED_COMMITS = 64;
const WATCHER_STORE_MAX_QUEUED_BYTES = 4 * WATCHER_STORE_MAX_FILE_BYTES;
export const WATCHER_SCHEDULER_TICK_MS = 30_000;
export const WATCHER_SCHEDULER_TICK_TIMEOUT_MS = 120_000;
export const MAX_HELD_CHAT_TARGETS = 512;

export interface WatcherControlHost {
  listWatchers(
    params: WatcherListParams,
    signal: AbortSignal,
  ): Promise<WatcherReport>;
  createWatchers(
    params: WatcherCreateParams,
    signal: AbortSignal,
    markDispatched?: () => void,
  ): Promise<WatcherReport>;
  deleteWatchers(
    params: WatcherDeleteParams,
    signal: AbortSignal,
    markDispatched?: () => void,
  ): Promise<WatcherReport>;
  setFiringHold(
    params: WatcherFiringHoldParams,
    signal: AbortSignal,
  ): Promise<void>;
  releaseFiringHold(
    params: WatcherFiringHoldParams,
    signal: AbortSignal,
  ): Promise<void>;
  acknowledgeDelivery(
    params: WatcherDeliveryAcknowledgeParams,
    signal: AbortSignal,
  ): Promise<{ readonly acknowledged: boolean }>;
  onOwnerDetach?: (fn: () => void) => () => void;
}

interface CanonicalStoreEnvelope {
  [key: string]: unknown;
  version: 1;
  updatedAt: string;
  watchers: unknown[];
}

interface CanonicalRead {
  readonly revision: string | null;
  readonly envelope: CanonicalStoreEnvelope;
  readonly rows: CanopyJsonValue[];
}

interface LegacyRead {
  readonly revision: string | null;
  readonly raw: string | null;
}

export type WatcherBotFenceCheckResult =
  | { readonly status: 'ok' }
  | {
      readonly status: 'mismatch';
      readonly failed: readonly WatcherStoreBotFence[];
    }
  | { readonly status: 'unavailable'; readonly message: string };

export type WithWatcherBotFenceLock = <T>(
  fences: readonly WatcherStoreBotFence[],
  runUnderFence: (check: WatcherBotFenceCheckResult) => Promise<T>,
) => Promise<T>;

export type WatcherAdmissionConfirmation =
  | { readonly outcome: 'admitted' }
  | {
      readonly outcome: 'refused';
      readonly rowIds?: readonly string[];
      readonly botIds?: readonly string[];
    }
  | { readonly outcome: 'unavailable'; readonly message?: string };

export type ConfirmWatcherAdmission = (
  request: {
    readonly admissionToken: string;
    readonly stage: 'canonical' | 'legacy';
  },
  signal: AbortSignal,
) => Promise<WatcherAdmissionConfirmation>;

export interface WatcherSchedulerTickAnswer {
  readonly status: 'done' | 'busy' | 'not_ready';
  readonly nextCheckInMs?: number;
}
export interface WatcherSchedulerHost {
  presence(): 'attached' | 'unserved' | 'detached';
  onPresenceChange(fn: () => void): () => void;
  tick(
    req: { watcherIds: readonly string[]; revision: string | null },
    signal: AbortSignal,
  ): Promise<WatcherSchedulerTickAnswer>;
}
export interface WatcherSchedulerOptions {
  readonly now?: () => number;
  readonly setTimer?: (run: () => void, ms: number) => () => void;
  readonly tickMs?: number;
  readonly tickTimeoutMs?: number;
  readonly backoffMinMs?: number;
  readonly backoffMaxMs?: number;
  readonly warn?: (message: string) => void;
}
export interface WatcherStoreOptions {
  readonly dataRoot: string;
  readonly platform: string | null;
  readonly flushDirectory: (directoryPath: string) => Promise<void>;
  readonly withBotFenceLock?: WithWatcherBotFenceLock;
  readonly confirmAdmission?: ConfirmWatcherAdmission;
  readonly scheduler?: {
    readonly host: WatcherSchedulerHost;
    readonly options?: WatcherSchedulerOptions;
  };
  readonly controlHost?: WatcherControlHost;
  readonly commandWatchers?: {
    readonly host: CommandWatcherHost;
    readonly presence: Pick<
      WatcherSchedulerHost,
      'presence' | 'onPresenceChange'
    >;
    readonly options?: UnattendedCommandWatchersOptions;
  };
  readonly now?: () => Date;
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function unreadableError(
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: WATCHER_STORE_ERROR_CODES.unreadable,
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

function admissionUnavailableError(
  message: string,
  stage: 'canonical' | 'legacy',
  canonicalPublished: boolean,
  legacyPublished: boolean,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: WATCHER_STORE_ERROR_CODES.admissionUnavailable,
    message,
    retry: { kind: 'never' },
    details: {
      stage,
      canonicalPublished,
      legacyPublished,
    },
  });
}

function botFenceMismatchError(
  stage: 'canonical' | 'legacy',
  canonicalPublished: boolean,
  legacyPublished: boolean,
  botIds: readonly string[],
  rowIds: readonly string[],
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: WATCHER_STORE_ERROR_CODES.botFenceMismatch,
    message: 'Bot admission changed before watcher store publication.',
    retry: { kind: 'never' },
    details: {
      stage,
      canonicalPublished,
      legacyPublished,
      botIds: Array.from(new Set(botIds)),
      rowIds: Array.from(new Set(rowIds)),
    },
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

async function entryOf(
  filePath: string,
): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(filePath, { bigint: true });
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

async function readBoundedRegularFile(
  filePath: string,
  label: string,
  platform: string | null,
): Promise<string | null> {
  const isWin32 = platform === 'win32';
  const checkLinkFallback =
    isWin32 || constants.O_NOFOLLOW === undefined || constants.O_NOFOLLOW === 0;
  if (checkLinkFallback) {
    let preEntry: Awaited<ReturnType<typeof lstat>> | null;
    try {
      preEntry = await entryOf(filePath);
    } catch (error) {
      throw unreadableError(`${label} could not be inspected.`, error);
    }
    if (preEntry === null) return null;
    if (
      preEntry.isSymbolicLink() ||
      !preEntry.isFile() ||
      preEntry.nlink !== 1n
    ) {
      throw unreadableError(`${label} entry is not a regular file.`);
    }
  }
  const flags =
    constants.O_RDONLY |
    (isWin32 ? 0 : (constants.O_NOFOLLOW ?? 0)) |
    (constants.O_NONBLOCK ?? 0);
  let handle: FileHandle;
  try {
    handle = await open(filePath, flags);
  } catch (error) {
    if (isMissingFileError(error)) return null;
    const code = errorCode(error);
    if (code === 'ELOOP' || code === 'ENXIO' || code === 'EISDIR') {
      throw unreadableError(`${label} entry is not a regular file.`, error);
    }
    throw unreadableError(`${label} could not be read.`, error);
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.nlink !== 1n) {
      throw unreadableError(`${label} entry is not a regular file.`);
    }
    if (checkLinkFallback) {
      const entry = await entryOf(filePath);
      if (
        entry === null ||
        entry.isSymbolicLink() ||
        entry.dev !== info.dev ||
        entry.ino !== info.ino
      ) {
        throw unreadableError(`${label} entry is not a regular file.`);
      }
    }
    if (info.size > BigInt(WATCHER_STORE_MAX_FILE_BYTES)) {
      throw unreadableError(`${label} exceeds maximum size.`);
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for (;;) {
      const chunk = Buffer.alloc(READ_CHUNK_BYTES);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > WATCHER_STORE_MAX_FILE_BYTES) {
        throw unreadableError(`${label} exceeds maximum size.`);
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw unreadableError(`${label} could not be read.`, error);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function legacyWitnessBatchIds(
  legacyWatchers: readonly unknown[],
): Set<string> {
  const committed = new Set<string>();
  for (const raw of legacyWatchers) {
    if (!isPlainRecord(raw)) continue;
    const target =
      raw.kind === 'admission_pending_watcher' && isPlainRecord(raw.watcher)
        ? raw.watcher
        : raw;
    if (typeof target.chatWatcherBatchId === 'string') {
      committed.add(target.chatWatcherBatchId);
    }
  }
  return committed;
}

function deriveCommittedCanonicalRows(
  canonicalRows: readonly unknown[],
  legacyWatchers: readonly unknown[],
): unknown[] {
  const committed = legacyWitnessBatchIds(legacyWatchers);
  return canonicalRows.flatMap((raw) => {
    if (!isPlainRecord(raw) || !('chatWatcherBatch' in raw)) return [raw];
    const batch = raw.chatWatcherBatch;
    if (
      !isPlainRecord(batch) ||
      batch.state !== 'staged' ||
      typeof batch.batchId !== 'string' ||
      !committed.has(batch.batchId)
    ) {
      return [];
    }
    const unwrapped = { ...raw };
    delete unwrapped.chatWatcherBatch;
    return [unwrapped];
  });
}

function isReceiptRow(row: unknown): row is Record<string, unknown> {
  return isPlainRecord(row) && row.kind === 'chat_delivery_authority';
}

function isReleasedReceiptRow(
  row: unknown,
): row is Record<string, unknown> & { readonly releasedAt: string } {
  return (
    isReceiptRow(row) &&
    row.released === true &&
    typeof row.releasedAt === 'string' &&
    Number.isFinite(Date.parse(row.releasedAt))
  );
}

function isPromotedRowMatch(
  committedRow: unknown,
  promotedRow: unknown,
): boolean {
  if (isDeepStrictEqual(committedRow, promotedRow)) return true;
  if (
    isReceiptRow(committedRow) &&
    committedRow.released !== true &&
    isReleasedReceiptRow(promotedRow)
  ) {
    return isDeepStrictEqual(
      {
        ...committedRow,
        released: true,
        releasedAt: promotedRow.releasedAt,
      },
      promotedRow,
    );
  }
  return false;
}

function assertPromotedCanonicalDerived(
  canonicalRows: readonly unknown[],
  legacyWatchers: readonly unknown[],
  promotedCanonicalRows: readonly unknown[],
  nowMs: number,
): void {
  const expected = deriveCommittedCanonicalRows(canonicalRows, legacyWatchers);
  const cutoffMs = nowMs - CHAT_AUTHORITY_RECEIPT_RETENTION_MS;
  let retainedReleasedCount = 0;
  let minRetainedReleasedAtMs = Number.POSITIVE_INFINITY;
  for (const row of promotedCanonicalRows) {
    if (isReleasedReceiptRow(row)) {
      retainedReleasedCount += 1;
      const stamp = Date.parse(row.releasedAt);
      if (stamp < minRetainedReleasedAtMs) {
        minRetainedReleasedAtMs = stamp;
      }
    }
  }
  const canOmitReceipt = (candidate: unknown): boolean => {
    if (!isReleasedReceiptRow(candidate)) return false;
    const stamp = Date.parse(candidate.releasedAt);
    if (stamp < cutoffMs) return true;
    return (
      retainedReleasedCount >= CHAT_AUTHORITY_RECEIPT_LIMIT &&
      stamp <= minRetainedReleasedAtMs
    );
  };
  let cursor = 0;
  for (const promotedRow of promotedCanonicalRows) {
    let matched = false;
    while (cursor < expected.length) {
      const candidate = expected[cursor];
      cursor += 1;
      if (isPromotedRowMatch(candidate, promotedRow)) {
        matched = true;
        break;
      }
      if (!canOmitReceipt(candidate)) {
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message:
            'Promoted canonical rows do not match the staged canonical and legacy witness rows.',
          retry: { kind: 'never' },
        });
      }
    }
    if (!matched) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message:
          'Promoted canonical rows contain rows not derived from the admitted commit.',
        retry: { kind: 'never' },
      });
    }
  }
  while (cursor < expected.length) {
    if (!canOmitReceipt(expected[cursor])) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message:
          'Promoted canonical rows omit retained rows from the admitted commit.',
        retry: { kind: 'never' },
      });
    }
    cursor += 1;
  }
}

function rowsFromChanges(
  changes: WatcherStoreRowChanges,
  stored: readonly unknown[],
): unknown[] {
  const rows = applyWatcherRowChanges(changes, stored);
  if (rows) return rows;
  throw new CanopyOperationError({
    kind: 'invalid_argument',
    message:
      'Watcher row changes keep a row twice, or rows that the store does not have.',
    retry: { kind: 'never' },
  });
}

function assertSerializedWithinLimit(serialized: string): number {
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (
    serialized.length > WATCHER_STORE_MAX_FILE_BYTES ||
    bytes > WATCHER_STORE_MAX_FILE_BYTES
  ) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'Watcher store payload exceeds maximum size.',
      retry: { kind: 'never' },
    });
  }
  return bytes;
}

export class WatcherStore {
  private tail: Promise<void> = Promise.resolve();
  private queuedCommits = 0;
  private queuedCommitBytes = 0;
  private readonly commitListeners = new Set<(legacy: boolean) => void>();
  private readonly rowChanges = new WatcherRowChanges();
  private readonly legacyPath: string;
  private readonly canonicalPath: string;
  private readonly withBotFenceLock: WithWatcherBotFenceLock;
  private readonly confirmAdmission: ConfirmWatcherAdmission;
  private readonly now: () => Date;

  constructor(private readonly options: WatcherStoreOptions) {
    this.legacyPath = join(options.dataRoot, WATCHER_LEGACY_FILE_NAME);
    this.canonicalPath = join(options.dataRoot, WATCHER_CANONICAL_FILE_NAME);
    this.withBotFenceLock =
      options.withBotFenceLock ??
      (<T>(
        _fences: readonly WatcherStoreBotFence[],
        runUnderFence: (check: WatcherBotFenceCheckResult) => Promise<T>,
      ): Promise<T> =>
        runUnderFence({
          status: 'unavailable',
          message: 'Bot fence verification is not configured.',
        }));
    this.confirmAdmission =
      options.confirmAdmission ??
      ((): Promise<WatcherAdmissionConfirmation> =>
        Promise.resolve({
          outcome: 'unavailable',
          message: 'Live admission confirmation is not configured.',
        }));
    this.now = options.now ?? ((): Date => new Date());
  }

  private enqueue<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(async () => {
      signal.throwIfAborted();
      return work();
    });
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private readLegacyFile(): Promise<LegacyRead>;
  private readLegacyFile(known: string | undefined): Promise<LegacyRead | null>;
  private async readLegacyFile(known?: string): Promise<LegacyRead | null> {
    const raw = await readBoundedRegularFile(
      this.legacyPath,
      'Legacy watcher store',
      this.options.platform,
    );
    if (raw === null) return { revision: null, raw: null };
    const revision = sha256(raw);
    if (revision === known) return null;
    try {
      parseLegacyWatcherFile(raw);
    } catch (error) {
      throw unreadableError(
        'Legacy watcher store has an unsupported format.',
        error,
      );
    }
    return { revision, raw };
  }

  private readCanonicalFile(): Promise<CanonicalRead>;
  private readCanonicalFile(
    known: string | undefined,
  ): Promise<CanonicalRead | null>;
  private async readCanonicalFile(
    known?: string,
  ): Promise<CanonicalRead | null> {
    const raw = await readBoundedRegularFile(
      this.canonicalPath,
      'Canonical watcher store',
      this.options.platform,
    );
    if (raw === null) {
      return {
        revision: null,
        envelope: {
          version: 1,
          updatedAt: this.now().toISOString(),
          watchers: [],
        },
        rows: [],
      };
    }
    const revision = sha256(raw);
    if (revision === known) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw unreadableError(
        'Canonical watcher store contains malformed JSON.',
        error,
      );
    }
    if (
      !isPlainRecord(parsed) ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.watchers)
    ) {
      throw unreadableError(
        'Canonical watcher store has an unsupported format.',
      );
    }
    const envelope: CanonicalStoreEnvelope = {
      ...parsed,
      version: 1,
      updatedAt:
        typeof parsed.updatedAt === 'string'
          ? parsed.updatedAt
          : this.now().toISOString(),
      watchers: parsed.watchers,
    };
    const validatedRows = WatcherStoreReadResultSchema.shape.canonical
      .unwrap()
      .shape.rows.safeParse(parsed.watchers);
    if (!validatedRows.success) {
      throw unreadableError(
        'Canonical watcher store contains non-JSON or oversized rows.',
      );
    }
    return {
      revision,
      envelope,
      rows: validatedRows.data,
    };
  }

  private async renameAttemptWithFences(
    tempPath: string,
    filePath: string,
    signal: AbortSignal,
    guard:
      | {
          readonly stage: 'canonical' | 'legacy';
          readonly fences: readonly WatcherStoreBotFence[] | undefined;
          readonly admissionToken: string | undefined;
          readonly canonicalPublished: boolean;
          readonly legacyPublished: boolean;
        }
      | undefined,
  ): Promise<void> {
    const performRename = this.options.rename ?? fsRename;
    const hasFences = Boolean(guard?.fences && guard.fences.length > 0);
    const hasToken = Boolean(guard?.admissionToken);
    if (!guard || (!hasFences && !hasToken)) {
      signal.throwIfAborted();
      await performRename(tempPath, filePath);
      return;
    }

    const runConfirmedRename = async (): Promise<void> => {
      signal.throwIfAborted();
      if (guard.admissionToken) {
        const confirmation = await this.confirmAdmission(
          { admissionToken: guard.admissionToken, stage: guard.stage },
          signal,
        );
        if (confirmation.outcome === 'refused') {
          throw botFenceMismatchError(
            guard.stage,
            guard.canonicalPublished,
            guard.legacyPublished,
            confirmation.botIds ??
              (guard.fences ?? []).map((fence) => fence.botId),
            confirmation.rowIds ??
              (guard.fences ?? [])
                .map((fence) => fence.rowId)
                .filter((id): id is string => id !== undefined),
          );
        }
        if (confirmation.outcome !== 'admitted') {
          throw admissionUnavailableError(
            confirmation.message ??
              'Live desktop admission could not be confirmed.',
            guard.stage,
            guard.canonicalPublished,
            guard.legacyPublished,
          );
        }
      }
      signal.throwIfAborted();
      await performRename(tempPath, filePath);
    };

    if (!hasFences || !guard.fences) {
      await runConfirmedRename();
      return;
    }

    await this.withBotFenceLock(guard.fences, async (check) => {
      signal.throwIfAborted();
      if (check.status === 'unavailable') {
        throw admissionUnavailableError(
          check.message,
          guard.stage,
          guard.canonicalPublished,
          guard.legacyPublished,
        );
      }
      if (check.status === 'mismatch') {
        throw botFenceMismatchError(
          guard.stage,
          guard.canonicalPublished,
          guard.legacyPublished,
          check.failed.map((fence) => fence.botId),
          check.failed
            .map((fence) => fence.rowId)
            .filter((id): id is string => id !== undefined),
        );
      }
      await runConfirmedRename();
    });
  }

  private async writeAtomicFile(
    filePath: string,
    serialized: string,
    signal: AbortSignal,
    guard?: {
      readonly stage: 'canonical' | 'legacy';
      readonly fences: readonly WatcherStoreBotFence[] | undefined;
      readonly admissionToken: string | undefined;
      readonly canonicalPublished: boolean;
      readonly legacyPublished: boolean;
    },
  ): Promise<string> {
    const directory = dirname(filePath);
    await mkdir(directory, { recursive: true });
    const tempPath = join(
      directory,
      `.${basename(filePath)}-${process.pid}-${randomUUID()}.tmp`,
    );
    let renamed = false;
    try {
      // eslint-disable-next-line admitted-writers/no-unadmitted-write -- admitted writer checked per namespace in commit() before any file I/O.
      const handle = await open(tempPath, 'wx', 0o600);
      try {
        signal.throwIfAborted();
        await handle.writeFile(serialized, 'utf8');
        signal.throwIfAborted();
        await handle.sync();
      } finally {
        await handle.close();
      }
      for (let attempt = 1; ; attempt += 1) {
        signal.throwIfAborted();
        const beforeSeq = currentRenameRetryExhaustedSeq();
        try {
          await this.renameAttemptWithFences(tempPath, filePath, signal, guard);
          renamed = true;
          break;
        } catch (error) {
          if (error instanceof CanopyOperationError || signal.aborted) {
            throw error;
          }
          const retry = await waitForWindowsRenameRetry(
            error,
            attempt,
            {
              platform: this.options.platform,
              ...(this.options.sleep ? { sleep: this.options.sleep } : {}),
            },
            beforeSeq,
          );
          if (!retry) throw error;
        }
      }
      await this.options.flushDirectory(directory);
    } catch (error) {
      if (error instanceof CanopyOperationError || signal.aborted) {
        throw error;
      }
      if (renamed) {
        throw new CanopyOperationError(
          {
            kind: 'unavailable',
            message: 'Could not confirm watcher store publication.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
      throw unreadableError('Watcher store write failed.', error);
    } finally {
      if (!renamed) {
        // eslint-disable-next-line admitted-writers/no-unadmitted-write -- cleans up this writer's staged temporary file on abort/failure.
        await unlink(tempPath).catch(() => undefined);
      }
    }
    return sha256(serialized);
  }

  onCommit(listener: (legacyPublished: boolean) => void): () => void {
    this.commitListeners.add(listener);
    return (): void => void this.commitListeners.delete(listener);
  }
  read(
    scope: WatcherStoreReadScope,
    signal: AbortSignal,
    known: WatcherStoreReadParams['known'] = {},
  ): Promise<WatcherStoreReadResult> {
    return this.enqueue(signal, async () => {
      const result: WatcherStoreReadResult = {};
      const unchanged: ('legacy' | 'canonical')[] = [];
      if (scope === 'both' || scope === 'legacy') {
        const legacy = await this.readLegacyFile(known.legacy);
        if (legacy) result.legacy = legacy;
        else unchanged.push('legacy');
      }
      if (scope === 'both' || scope === 'canonical') {
        const canonical = await this.readCanonicalFile(known.canonical);
        if (canonical)
          result.canonical = {
            revision: canonical.revision,
            rows: canonical.rows,
          };
        else unchanged.push('canonical');
      }
      if (unchanged.length > 0) result.unchanged = unchanged;
      return result;
    });
  }

  private published(legacy: boolean): void {
    for (const fn of [...this.commitListeners])
      try {
        fn(legacy);
      } catch {}
  }

  changeRow(
    id: string,
    change: (row: Record<string, unknown>) => Record<string, unknown> | null,
    signal: AbortSignal,
  ): Promise<boolean> {
    return this.enqueue(signal, async () => {
      assertAdmittedWriter(
        'app_advisor_watchers',
        'daemon',
        WATCHER_STORE_ADMITTED_MODULE,
        STORAGE_OWNERSHIP,
      );
      const { revision, raw } = await this.readLegacyFile();
      if (revision === null || raw === null) return false;
      const { watchers } = parseLegacyWatcherFile(raw);
      const matches = watchers.filter((row) => isWatcherRow(row, id));
      const before = matches[0];
      if (matches.length !== 1 || !isWatcherRow(before, id)) return false;
      const after = change(before);
      if (after === null) return false;
      const serialized = `${JSON.stringify({
        version: 1,
        updatedAt: this.now().toISOString(),
        watchers: watchers.map((row) => (row === before ? after : row)),
      })}\n`;
      assertSerializedWithinLimit(serialized);
      const to = await this.writeAtomicFile(
        this.legacyPath,
        serialized,
        signal,
      );
      this.rowChanges.add({ from: revision, to, id, before, after });
      this.published(true);
      return true;
    });
  }

  commit(
    params: WatcherStoreCommitParams,
    signal: AbortSignal,
  ): Promise<WatcherStoreCommitResult> {
    if (signal.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error('Aborted'),
      );
    }
    let preQueuedBytes = 0;
    try {
      if (params.canonicalRows !== undefined) {
        preQueuedBytes += assertSerializedWithinLimit(
          JSON.stringify(params.canonicalRows),
        );
      }
      if (params.canonicalRowChanges !== undefined) {
        preQueuedBytes += assertSerializedWithinLimit(
          JSON.stringify(params.canonicalRowChanges),
        );
      }
      if (params.legacyRowChanges !== undefined) {
        preQueuedBytes += assertSerializedWithinLimit(
          JSON.stringify(params.legacyRowChanges),
        );
      }
      if (params.legacy !== undefined) {
        preQueuedBytes += assertSerializedWithinLimit(
          `${JSON.stringify({
            version: 1,
            updatedAt: params.legacy.updatedAt,
            watchers: params.legacy.watchers,
          })}\n`,
        );
      }
      if (params.promotedCanonicalRows !== undefined) {
        preQueuedBytes += assertSerializedWithinLimit(
          JSON.stringify(params.promotedCanonicalRows),
        );
        if (params.canonicalRows === undefined || params.legacy === undefined) {
          throw new CanopyOperationError({
            kind: 'invalid_argument',
            message:
              'promotedCanonicalRows requires both canonicalRows and legacy.',
            retry: { kind: 'never' },
          });
        }
        assertPromotedCanonicalDerived(
          params.canonicalRows,
          params.legacy.watchers,
          params.promotedCanonicalRows,
          this.now().getTime(),
        );
      }
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    if (
      this.queuedCommits >= WATCHER_STORE_MAX_QUEUED_COMMITS ||
      this.queuedCommitBytes + preQueuedBytes > WATCHER_STORE_MAX_QUEUED_BYTES
    ) {
      return Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'Watcher store commit queue capacity exceeded.',
          retry: { kind: 'never' },
        }),
      );
    }
    this.queuedCommits += 1;
    this.queuedCommitBytes += preQueuedBytes;
    let released = false;
    const releaseQueueSlot = (): void => {
      if (released) return;
      released = true;
      this.queuedCommits = Math.max(0, this.queuedCommits - 1);
      this.queuedCommitBytes = Math.max(
        0,
        this.queuedCommitBytes - preQueuedBytes,
      );
    };
    const { legacyRowChanges, canonicalRowChanges } = params;
    const sendsLegacy =
      params.legacy !== undefined || legacyRowChanges !== undefined;
    const sendsCanonical =
      params.canonicalRows !== undefined || canonicalRowChanges !== undefined;
    return this.enqueue(signal, async () => {
      if (sendsLegacy) {
        assertAdmittedWriter(
          'app_advisor_watchers',
          'daemon',
          WATCHER_STORE_ADMITTED_MODULE,
          STORAGE_OWNERSHIP,
        );
      }
      if (sendsCanonical) {
        assertAdmittedWriter(
          'app_advisor_watchers_canonical',
          'daemon',
          WATCHER_STORE_ADMITTED_MODULE,
          STORAGE_OWNERSHIP,
        );
      }

      const currentCanonical = sendsCanonical
        ? await this.readCanonicalFile()
        : undefined;
      const currentLegacy = sendsLegacy
        ? await this.readLegacyFile()
        : undefined;

      if (
        currentCanonical &&
        currentCanonical.revision !== params.expectedCanonicalRevision
      ) {
        throw new CanopyOperationError({
          kind: 'conflict',
          code: WATCHER_STORE_ERROR_CODES.revisionChanged,
          message:
            'The canonical watcher store changed before this commit could land.',
          retry: { kind: 'never' },
        });
      }
      const canonicalRows =
        canonicalRowChanges && currentCanonical
          ? rowsFromChanges(canonicalRowChanges, currentCanonical.rows)
          : params.canonicalRows;
      const legacyBase =
        legacyRowChanges &&
        currentLegacy &&
        this.rowChanges.rowsAt(
          params.expectedLegacyRevision,
          currentLegacy.revision,
          currentLegacy.raw === null
            ? []
            : parseLegacyWatcherFile(currentLegacy.raw).watchers,
        );
      const sentLegacyRows =
        legacyRowChanges && legacyBase
          ? rowsFromChanges(legacyRowChanges.rows, legacyBase)
          : params.legacy?.watchers;
      const legacyWatchers =
        sentLegacyRows && currentLegacy
          ? this.rowChanges.onto(
              sentLegacyRows,
              params.expectedLegacyRevision,
              currentLegacy.revision,
            )
          : undefined;
      if (legacyWatchers === null || legacyBase === null) {
        throw new CanopyOperationError({
          kind: 'conflict',
          code: WATCHER_STORE_ERROR_CODES.revisionChanged,
          message:
            'The legacy watcher store changed before this commit could land.',
          retry: { kind: 'never' },
        });
      }

      const canonicalSerialized =
        canonicalRows !== undefined && currentCanonical
          ? `${JSON.stringify({
              ...currentCanonical.envelope,
              version: 1,
              updatedAt: this.now().toISOString(),
              watchers: canonicalRows,
            })}\n`
          : undefined;
      const legacyUpdatedAt =
        params.legacy?.updatedAt ?? legacyRowChanges?.updatedAt;
      const legacySerialized =
        legacyWatchers !== undefined
          ? `${JSON.stringify({
              version: 1,
              updatedAt: legacyUpdatedAt,
              watchers: legacyWatchers,
            })}\n`
          : undefined;
      const promotedSerialized =
        params.promotedCanonicalRows !== undefined && currentCanonical
          ? `${JSON.stringify({
              ...currentCanonical.envelope,
              version: 1,
              updatedAt: this.now().toISOString(),
              watchers: params.promotedCanonicalRows,
            })}\n`
          : undefined;

      if (canonicalSerialized !== undefined) {
        assertSerializedWithinLimit(canonicalSerialized);
      }
      if (legacySerialized !== undefined) {
        assertSerializedWithinLimit(legacySerialized);
      }
      if (promotedSerialized !== undefined) {
        assertSerializedWithinLimit(promotedSerialized);
      }

      let canonicalRevision = currentCanonical?.revision ?? null;
      let legacyRevision = currentLegacy?.revision ?? null;
      let legacyRaw: string | null = currentLegacy?.raw ?? null;
      let canonicalPublished = false;
      let legacyPublished = false;

      if (canonicalSerialized !== undefined) {
        canonicalRevision = await this.writeAtomicFile(
          this.canonicalPath,
          canonicalSerialized,
          signal,
          {
            stage: 'canonical',
            fences: params.canonicalBotFences,
            admissionToken: params.admissionToken,
            canonicalPublished: false,
            legacyPublished: false,
          },
        );
        canonicalPublished = true;
      }

      if (legacySerialized !== undefined) {
        legacyRevision = await this.writeAtomicFile(
          this.legacyPath,
          legacySerialized,
          signal,
          {
            stage: 'legacy',
            fences: params.legacyBotFences,
            admissionToken: params.admissionToken,
            canonicalPublished,
            legacyPublished: false,
          },
        );
        legacyRaw = legacySerialized;
        legacyPublished = true;
      }

      if (promotedSerialized !== undefined) {
        try {
          canonicalRevision = await this.writeAtomicFile(
            this.canonicalPath,
            promotedSerialized,
            signal,
            {
              stage: 'canonical',
              fences: params.canonicalBotFences,
              admissionToken: params.admissionToken,
              canonicalPublished,
              legacyPublished,
            },
          );
        } catch (error) {
          if (!legacyPublished) throw error;
        }
      }

      if (legacyPublished || canonicalPublished)
        this.published(legacyPublished);
      return {
        legacyRevision,
        canonicalRevision,
        legacyRaw,
      };
    }).finally(releaseQueueSlot);
  }
}
function scanLocalWatchers(
  raw: string | null,
  nowMs: number,
): { dueIds: string[]; nextAtMs?: number } {
  if (raw === null || !Number.isFinite(nowMs)) return { dueIds: [] };
  const due = new Map<string, number>();
  let nextAtMs: number | undefined;
  try {
    for (const r of parseLegacyWatcherFile(raw).watchers) {
      if (!isPlainRecord(r) || r.kind !== undefined) continue;
      const { id, status: s, runtimeState: rs } = r;
      if (typeof id !== 'string' || !id || id.length > 256) continue;
      if ((s !== 'active' && s !== 'firing') || !isPlainRecord(rs)) continue;
      const { kind, cancellationPending: cp, nextAttemptAt: ts } = rs;
      if (kind !== 'local_watcher' || cp !== undefined) continue;
      const at = typeof ts === 'string' ? Date.parse(ts) : NaN;
      if (!Number.isFinite(at)) continue;
      if (at <= nowMs) due.set(id, Math.min(at, due.get(id) ?? Infinity));
      else nextAtMs = Math.min(at, nextAtMs ?? Infinity);
    }
  } catch {
    return { dueIds: [] };
  }
  const dueIds = [...due].sort((a, b) => a[1] - b[1]).map(([id]) => id);
  return { dueIds, nextAtMs };
}
export const dueLocalWatcherIds = (raw: string | null, now: number): string[] =>
  scanLocalWatchers(raw, now).dueIds;
const clampMs = (v?: number, fb = 1, hi = 2_147_483_647): number =>
  v !== undefined && Number.isFinite(v)
    ? Math.min(hi, Math.max(1, Math.trunc(v)))
    : fb;
export class WatcherScheduler {
  private cancelTimer: (() => void) | null = null;
  private passCtrl: AbortController | null = null;
  private unsubs: (() => void)[] = [];
  private runningGen = 0;
  private again = false;
  private stopped = true;
  private gen = 0;
  private failures = 0;
  constructor(
    private readonly store: WatcherStore,
    private readonly host: WatcherSchedulerHost,
    private readonly opts: WatcherSchedulerOptions = {},
  ) {}
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.abortPass();
    this.unsubs = [
      this.host.onPresenceChange(() =>
        this.host.presence() === 'attached' ? this.kick() : this.abortPass(),
      ),
      this.store.onCommit((legacy) => legacy && this.kick()),
    ];
    this.kick();
  }
  stop(): void {
    this.stopped = true;
    this.abortPass();
    this.unsubs.splice(0).forEach((off) => off());
  }
  kick(): void {
    if (this.stopped) return;
    if (this.runningGen === this.gen) return void (this.again = true);
    this.cancelTimer = (this.cancelTimer?.(), null);
    void this.pass(this.gen);
  }
  private abortPass(): void {
    this.gen += 1;
    this.runningGen = this.failures = 0;
    this.again = false;
    this.passCtrl = (this.passCtrl?.abort(), null);
    this.cancelTimer = (this.cancelTimer?.(), null);
  }
  private armTimer(run: () => void, ms: number): () => void {
    if (this.opts.setTimer) return this.opts.setTimer(run, ms);
    const t = setTimeout(run, ms);
    t.unref?.();
    return (): void => clearTimeout(t);
  }
  private backoffMs(): number {
    const lo = clampMs(this.opts.backoffMinMs, 1_000);
    const hi = Math.max(lo, clampMs(this.opts.backoffMaxMs, 30_000));
    return Math.min(hi, lo * 2 ** Math.min(this.failures++, 30));
  }
  private async pass(gen: number): Promise<void> {
    this.runningGen = gen;
    this.again = false;
    const ctrl = new AbortController();
    this.passCtrl = ctrl;
    const { now = Date.now, warn, tickMs: tm, tickTimeoutMs: to } = this.opts;
    const tickMs = clampMs(tm, WATCHER_SCHEDULER_TICK_MS);
    const lim = clampMs(to, WATCHER_SCHEDULER_TICK_TIMEOUT_MS);
    const sig = ctrl.signal;
    const alive = (): boolean =>
      gen === this.gen &&
      (this.host.presence() === 'attached' || ((this.failures = 0), false));
    let delay: number | null = null;
    let timedOut = false;
    try {
      if (!alive()) return;
      const { legacy } = await this.store.read('legacy', sig);
      if (!alive()) return;
      const raw = legacy?.raw ?? null;
      const { dueIds, nextAtMs } = scanLocalWatchers(raw, now());
      const rem = (): number | null =>
        nextAtMs === undefined ? null : clampMs(nextAtMs - now(), 1, tickMs);
      if (!dueIds.length) return void ((this.failures = 0), (delay = rem()));
      const watcherIds = dueIds.slice(0, 1_000);
      const revision = legacy?.revision ?? null;
      let off = (): void => undefined;
      const ans = await new Promise<WatcherSchedulerTickAnswer>((ok, fail) => {
        const onAbort = (): void => fail(new Error('aborted'));
        sig.addEventListener('abort', onAbort, { once: true });
        const onTo = (): void => ((timedOut = true), ctrl.abort());
        const stop = this.armTimer(onTo, lim);
        off = (): void => (stop(), sig.removeEventListener('abort', onAbort));
        this.host.tick({ watcherIds, revision }, sig).then(ok, fail);
      }).finally(() => off());
      if (!alive()) return;
      const hint = clampMs(ans.nextCheckInMs, 0, tickMs);
      delay =
        ans.status === 'done'
          ? ((this.failures = 0), Math.min(rem() ?? tickMs, hint || tickMs))
          : Math.max(this.backoffMs(), hint);
    } catch {
      if (!alive()) return;
      warn?.(timedOut ? 'Watcher tick timed out.' : 'Watcher pass failed.');
      delay = this.backoffMs();
    } finally {
      if (this.runningGen === gen) {
        this.passCtrl = null;
        this.runningGen = 0;
        if (!this.stopped && this.again) this.kick();
        else if (!this.stopped && delay !== null) {
          const run = (): void => ((this.cancelTimer = null), this.kick());
          this.cancelTimer = this.armTimer(run, clampMs(delay, tickMs));
        }
      }
    }
  }
}

export function createWatcherStoreModule(options: WatcherStoreOptions): {
  readonly module: RuntimeModule;
  readonly store: WatcherStore;
  readonly scheduler?: WatcherScheduler;
} {
  type AdmissionSubscriber = {
    readonly emit: (item: WatcherStoreAdmissionRequest) => void;
  };
  const subscribers = new Set<AdmissionSubscriber>();
  const pending = new Map<
    string,
    {
      readonly subscriber: AdmissionSubscriber;
      readonly resolve: (value: WatcherAdmissionConfirmation) => void;
      readonly cleanup: () => void;
    }
  >();

  const settlePending = (
    requestId: string,
    confirmation: WatcherAdmissionConfirmation,
  ): void => {
    const entry = pending.get(requestId);
    if (!entry) return;
    pending.delete(requestId);
    entry.cleanup();
    entry.resolve(confirmation);
  };

  const confirmViaOwnerStream: ConfirmWatcherAdmission = (request, signal) => {
    if (signal.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error('Aborted'),
      );
    }
    let emitter: AdmissionSubscriber | undefined;
    for (const candidate of subscribers) {
      emitter = candidate;
    }
    if (!emitter) {
      return Promise.resolve({
        outcome: 'unavailable',
        message: 'Desktop owner admission stream is not subscribed.',
      });
    }
    const requestId = randomUUID();
    return new Promise<WatcherAdmissionConfirmation>((resolve, reject) => {
      const timer = setTimeout(() => {
        settlePending(requestId, {
          outcome: 'unavailable',
          message: 'Desktop owner admission confirmation timed out.',
        });
      }, ADMISSION_CONFIRM_TIMEOUT_MS);
      timer.unref?.();
      const onAbort = (): void => {
        const entry = pending.get(requestId);
        if (!entry) return;
        pending.delete(requestId);
        entry.cleanup();
        reject(
          signal.reason instanceof Error ? signal.reason : new Error('Aborted'),
        );
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      pending.set(requestId, { subscriber: emitter, resolve, cleanup });
      try {
        emitter.emit({
          requestId,
          admissionToken: request.admissionToken,
          stage: request.stage,
        });
      } catch {
        settlePending(requestId, {
          outcome: 'unavailable',
          message: 'Desktop owner admission stream failed to emit.',
        });
      }
    });
  };

  const store = new WatcherStore({
    ...options,
    confirmAdmission: options.confirmAdmission ?? confirmViaOwnerStream,
  });
  const s = options.scheduler;
  const scheduler = s && new WatcherScheduler(store, s.host, s.options);
  const commandWatchers =
    options.commandWatchers &&
    new UnattendedCommandWatchers(
      store,
      options.commandWatchers.presence,
      options.commandWatchers.host,
      options.commandWatchers.options,
    );
  const controlHost = options.controlHost;
  const confirmedHeldSeqByKey = new Map<string, number>();
  const pendingHoldSetCounts = new Map<string, number>();
  const lastReleaseSeqByKey = new Map<string, number>();
  let holdSeq = 0;
  let ownerEpoch = 0;
  let detachOwnerListener: (() => void) | undefined;

  const resetTransientControlState = (): void => {
    ownerEpoch += 1;
    confirmedHeldSeqByKey.clear();
    pendingHoldSetCounts.clear();
    lastReleaseSeqByKey.clear();
  };
  if (controlHost?.onOwnerDetach) {
    detachOwnerListener = controlHost.onOwnerDetach(resetTransientControlState);
  }

  const reusedKeyError = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'conflict',
      message: 'This idempotency key was used with other parameters.',
      retry: { kind: 'never' },
    });
  const shouldForgetTransientError = (error: unknown): boolean =>
    error instanceof CanopyOperationError &&
    error.payload.code !== CANOPY_OUTCOME_UNKNOWN_CODE &&
    (error.payload.kind === 'unavailable' ||
      error.payload.kind === 'cancelled' ||
      error.payload.kind === 'resource_exhausted' ||
      (error.payload.kind === 'failed_precondition' &&
        error.payload.code === 'core.initiatedWork.watcher.unavailable'));
  const watcherCreates = new KeyedOutcomes<WatcherReport>({
    reusedError: reusedKeyError,
    forget: shouldForgetTransientError,
  });
  const watcherDeletes = new KeyedOutcomes<WatcherReport>({
    reusedError: reusedKeyError,
    forget: shouldForgetTransientError,
  });

  const requireControlHost = (): WatcherControlHost => {
    if (!controlHost) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.initiatedWork.watcher.unavailable',
        message: 'The desktop watcher owner is not connected.',
        retry: { kind: 'never' },
      });
    }
    return controlHost;
  };

  const validateSafeId = (value: string, label: string): void => {
    try {
      validateId(value, label);
    } catch (error) {
      throw new CanopyOperationError(
        {
          kind: 'invalid_argument',
          message:
            error instanceof IdentifierValidationError
              ? error.message
              : `Invalid ${label}.`,
          retry: { kind: 'never' },
        },
        error,
      );
    }
  };

  const firingHoldKey = (params: WatcherFiringHoldParams): string =>
    JSON.stringify([
      params.scope,
      params.projectId,
      params.worktreeId,
      params.chatId,
    ]);

  const countReservedHoldTargets = (): number => {
    let pendingOnly = 0;
    for (const key of pendingHoldSetCounts.keys()) {
      if (!confirmedHeldSeqByKey.has(key)) pendingOnly += 1;
    }
    return confirmedHeldSeqByKey.size + pendingOnly;
  };

  const resolveKeyedContext = <
    T extends { readonly metadata: { readonly idempotencyKey?: string } },
  >(
    ctx: T,
    paramKey: string,
  ): T => {
    const headerKey = ctx.metadata.idempotencyKey;
    if (headerKey !== undefined && headerKey !== paramKey) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Mismatched idempotency key between metadata and parameters.',
        retry: { kind: 'never' },
      });
    }
    if (headerKey !== undefined) return ctx;
    return {
      ...ctx,
      metadata: { ...ctx.metadata, idempotencyKey: paramKey },
    };
  };

  const svc =
    scheduler || detachOwnerListener || commandWatchers
      ? {
          name: 'core.initiatedWork.watcherScheduler',
          plane: 'core' as const,
          start: (): void => {
            scheduler?.start();
            commandWatchers?.start();
          },
          stop: {
            3: async (): Promise<void> => {
              scheduler?.stop();
              detachOwnerListener?.();
              detachOwnerListener = undefined;
              resetTransientControlState();
              await commandWatchers?.stop();
            },
          },
        }
      : undefined;

  const requireBotRecipient = ({
    recipient,
    botTurn,
  }: Pick<WatcherCreateParams, 'recipient'> & {
    readonly botTurn?: unknown;
  }): void => {
    if (
      botTurn !== undefined &&
      (recipient.delegation !== undefined ||
        !isBotProjectId(recipient.workspaceId))
    )
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: "Only a Bot's own chat names a Bot turn.",
        retry: { kind: 'never' },
      });
  };

  const requireNamedBots = ({
    recipient,
    botTurn,
  }: Pick<WatcherCreateParams, 'recipient' | 'botTurn'>): void => {
    if (
      botTurn &&
      (recipient.delegation !== undefined ||
        botTurn.target !== undefined ||
        botTurn.origins.kind !== 'set' ||
        botTurn.origins.origins.length === 0)
    )
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'The Bots behind this turn are not known.',
        retry: { kind: 'never' },
      });
  };

  const requireDesktopPeer = (caller: {
    readonly dispatchTagPrincipal?: string;
  }): void => {
    if (!isDesktopPeerCaller(caller)) {
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message:
          'Watcher store operations are restricted to the launching desktop peer.',
        retry: { kind: 'never' },
      });
    }
    commandWatchers?.noteApp();
  };

  const module = defineRuntimeModule({
    name: 'core.initiatedWork.watcherStore',
    plane: 'core',
    schemaRevisions: WATCHER_STORE_SCHEMA_REVISIONS,
    ...(svc && { services: [svc] }),
    definitions: {
      queries: {
        ...CORE_WATCHER_STORE_QUERY_DEFINITIONS,
        ...CORE_INITIATED_WORK_WATCHER_QUERY_DEFINITIONS,
      },
      instructions: {
        ...CORE_WATCHER_STORE_INSTRUCTION_DEFINITIONS,
        ...CORE_INITIATED_WORK_WATCHER_INSTRUCTION_DEFINITIONS,
        ...CORE_WATCHER_CONTROL_INSTRUCTION_DEFINITIONS,
      },
      streams: CORE_WATCHER_STORE_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.initiatedWork.watcher.store.read': (params, ctx) => {
          requireDesktopPeer(ctx.caller);
          return store.read(params.scope ?? 'both', ctx.signal, params.known);
        },
        'core.initiatedWork.watcher.list': (params, ctx) => {
          requireDesktopPeer(ctx.caller);
          requireBotRecipient(params);
          return requireControlHost().listWatchers(params, ctx.signal);
        },
      },
      instructions: {
        'core.initiatedWork.watcher.store.commit': (params, ctx) => {
          requireDesktopPeer(ctx.caller);
          return store.commit(params, ctx.signal);
        },
        'core.initiatedWork.watcher.store.admission.respond': (
          params: WatcherStoreAdmissionRespondParams,
          ctx,
        ) => {
          requireDesktopPeer(ctx.caller);
          if (params.outcome === 'admitted') {
            settlePending(params.requestId, { outcome: 'admitted' });
          } else if (params.outcome === 'refused') {
            settlePending(params.requestId, {
              outcome: 'refused',
              ...(params.rowIds ? { rowIds: params.rowIds } : {}),
              ...(params.botIds ? { botIds: params.botIds } : {}),
            });
          } else {
            settlePending(params.requestId, {
              outcome: 'unavailable',
              message: 'Desktop owner could not confirm admission.',
            });
          }
          return {};
        },
        'core.initiatedWork.watcher.create': (params, ctx) => {
          requireDesktopPeer(ctx.caller);
          if (isBotProjectId(params.recipient.workspaceId))
            requireBotRecipient(params);
          else requireNamedBots(params);
          if (
            (params.request.kind === 'command' ||
              params.request.kind === 'wakeup') &&
            !params.createdBy
          ) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'A local watcher names the call that made it.',
              retry: { kind: 'never' },
            });
          }
          const keyedCtx = resolveKeyedContext(
            ctx,
            params._meta.idempotencyKey,
          );
          const host = requireControlHost();
          const createBody = Object.fromEntries(
            Object.entries(params).filter(([key]) => key !== '_meta'),
          );
          return watcherCreates.run(keyedCtx, createBody, () =>
            host.createWatchers(params, ctx.signal, ctx.markDispatched),
          );
        },
        'core.initiatedWork.watcher.delete': (params, ctx) => {
          requireDesktopPeer(ctx.caller);
          const keyedCtx = resolveKeyedContext(
            ctx,
            params._meta.idempotencyKey,
          );
          const host = requireControlHost();
          const deleteBody = Object.fromEntries(
            Object.entries(params).filter(([key]) => key !== '_meta'),
          );
          return watcherDeletes.run(keyedCtx, deleteBody, () =>
            host.deleteWatchers(params, ctx.signal, ctx.markDispatched),
          );
        },
        'core.initiatedWork.watcher.firingHold.set': async (params, ctx) => {
          requireDesktopPeer(ctx.caller);
          validateSafeId(params.projectId, 'projectId');
          validateSafeId(params.worktreeId, 'worktreeId');
          validateSafeId(params.chatId, 'chatId');
          const key = firingHoldKey(params);
          const myEpoch = ownerEpoch;
          const mySeq = ++holdSeq;
          const alreadyReserved =
            confirmedHeldSeqByKey.has(key) || pendingHoldSetCounts.has(key);
          if (
            !alreadyReserved &&
            countReservedHoldTargets() >= MAX_HELD_CHAT_TARGETS
          ) {
            throw new CanopyOperationError({
              kind: 'resource_exhausted',
              message: 'Too many chat watcher firing holds are active.',
              retry: { kind: 'never' },
            });
          }
          pendingHoldSetCounts.set(
            key,
            (pendingHoldSetCounts.get(key) ?? 0) + 1,
          );
          let succeeded = false;
          try {
            await requireControlHost().setFiringHold(params, ctx.signal);
            succeeded = true;
          } finally {
            if (ownerEpoch === myEpoch) {
              const releasedAfterStart =
                (lastReleaseSeqByKey.get(key) ?? 0) > mySeq;
              if (succeeded && !releasedAfterStart) {
                confirmedHeldSeqByKey.set(
                  key,
                  Math.max(confirmedHeldSeqByKey.get(key) ?? 0, mySeq),
                );
              }
              const remaining = (pendingHoldSetCounts.get(key) ?? 1) - 1;
              if (remaining <= 0) {
                pendingHoldSetCounts.delete(key);
                lastReleaseSeqByKey.delete(key);
              } else {
                pendingHoldSetCounts.set(key, remaining);
              }
            }
          }
          return { ok: true as const };
        },
        'core.initiatedWork.watcher.firingHold.release': async (
          params,
          ctx,
        ) => {
          requireDesktopPeer(ctx.caller);
          validateSafeId(params.projectId, 'projectId');
          validateSafeId(params.worktreeId, 'worktreeId');
          validateSafeId(params.chatId, 'chatId');
          const key = firingHoldKey(params);
          const myEpoch = ownerEpoch;
          const mySeq = ++holdSeq;
          const releaseDaemonHoldCache = (): void => {
            if (ownerEpoch !== myEpoch) return;
            const confirmedSeq = confirmedHeldSeqByKey.get(key);
            if (confirmedSeq !== undefined && confirmedSeq < mySeq) {
              confirmedHeldSeqByKey.delete(key);
            }
            if (pendingHoldSetCounts.has(key)) {
              lastReleaseSeqByKey.set(
                key,
                Math.max(lastReleaseSeqByKey.get(key) ?? 0, mySeq),
              );
            } else {
              lastReleaseSeqByKey.delete(key);
            }
          };
          try {
            await requireControlHost().releaseFiringHold(params, ctx.signal);
          } catch (error) {
            const isTransient =
              error instanceof CanopyOperationError &&
              (error.payload.kind === 'unavailable' ||
                error.payload.kind === 'deadline_exceeded' ||
                error.payload.kind === 'cancelled' ||
                error.payload.kind === 'resource_exhausted' ||
                (error.payload.kind === 'failed_precondition' &&
                  error.payload.code ===
                    'core.initiatedWork.watcher.unavailable'));
            if (!isTransient) {
              releaseDaemonHoldCache();
            }
            throw error;
          }
          releaseDaemonHoldCache();
          return { ok: true as const };
        },
        'core.initiatedWork.watcher.delivery.acknowledge': async (
          params,
          ctx,
        ) => {
          requireDesktopPeer(ctx.caller);
          validateSafeId(params.watcherId, 'watcherId');
          validateSafeId(params.deliveryId, 'deliveryId');
          const { acknowledged } =
            await requireControlHost().acknowledgeDelivery(params, ctx.signal);
          return { ok: true as const, acknowledged };
        },
      },
      streams: {
        'core.initiatedWork.watcher.store.admissionRequests': (
          _params,
          ctx,
          sink,
        ): Promise<() => void> => {
          requireDesktopPeer(ctx.caller);
          const subscriber = {
            emit: (item: WatcherStoreAdmissionRequest): void => {
              sink.emit(item);
            },
          };
          subscribers.add(subscriber);
          const detach = (): void => {
            subscribers.delete(subscriber);
            for (const [requestId, entry] of Array.from(pending.entries())) {
              if (entry.subscriber === subscriber || subscribers.size === 0) {
                settlePending(requestId, {
                  outcome: 'unavailable',
                  message: 'Desktop owner admission stream disconnected.',
                });
              }
            }
          };
          ctx.signal.addEventListener(
            'abort',
            () => {
              detach();
              sink.end('cancelled');
            },
            { once: true },
          );
          return Promise.resolve(detach);
        },
      },
    },
  });
  return scheduler ? { module, store, scheduler } : { module, store };
}

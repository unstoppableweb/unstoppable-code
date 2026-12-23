import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createMemoryUlidFactory } from '@canopy/protocol/memory-sync';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { stableStringify } from '@canopy/protocol/plans';
import {
  ORCHESTRATOR_LABEL,
  botNameTaken,
  orchestratorDisplayName,
} from '@canopy/protocol/ui-labels';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_CHAT_ALIAS,
  isBotId,
  isBotProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  BOT_NAME_MAX_LENGTH,
  BotDescriptionSchema,
  BotGlyphSchema,
  BotNameSchema,
  BotOwnerScopeSchema,
  BotRecordSchema,
  readStoredBotGlyph,
  type BotArchiveState,
  type BotOwnerScope,
  type BotPin,
  type BotRecord,
} from '@canopy/protocol/canopy-core/core/bots/record';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  pinsInOwnScope,
  pinsToSave,
  readBotPinScopeEvidence,
  type BotPinScopeSource,
} from './pin-scope';
import {
  isStorageOutcomeUnknownError,
  StorageOutcomeUnknownError,
} from '../../storage/outcome-unknown';
import type {
  ImportReceipt,
  PendingImport,
  PendingImportStore,
} from './share/inspect-import';

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_MAX_AGE_MS = 5 * 60_000;
const RECLAIM_LOCK_STALE_MS = 5_000;
const LOCK_RETRY_BASE_MS = 10;
const LOCK_RETRY_JITTER_MS = 20;

export type { BotPinScopeSource } from './pin-scope';

export interface BotFileLockOptions {
  readonly timeoutMs?: number;
  readonly staleMs?: number;
  readonly maxAgeMs?: number;
  /**
   * CAN-9808: false never creates the folder. A missing folder rejects with
   * `ENOENT` instead, so a write that races a purge can't bring it back.
   */
  readonly createDirectory?: boolean;
}

interface BotFileLockMetadata {
  readonly pid: number;
  readonly token: string;
  readonly createdAt: number;
}

function lockErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

function lockSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parseLockMetadata(raw: string): BotFileLockMetadata | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const pid: unknown = Reflect.get(parsed, 'pid');
    const token: unknown = Reflect.get(parsed, 'token');
    const createdAt: unknown = Reflect.get(parsed, 'createdAt');
    if (
      typeof pid !== 'number' ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof token !== 'string' ||
      token.length === 0 ||
      typeof createdAt !== 'number' ||
      !Number.isFinite(createdAt)
    ) {
      return null;
    }
    return { pid, token, createdAt };
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = lockErrorCode(error);
    return code === 'EPERM';
  }
}

function isLockStale(
  raw: string,
  mtimeMs: number,
  staleMs: number,
  maxAgeMs: number,
): boolean {
  const metadata = parseLockMetadata(raw);
  if (metadata !== null) {
    if (Date.now() - metadata.createdAt >= maxAgeMs) return true;
    if (isProcessAlive(metadata.pid)) return false;
    return true;
  }
  return Date.now() - mtimeMs >= staleMs;
}

async function readRegularLockFile(
  lockPath: string,
): Promise<{ readonly info: Stats; readonly raw: string } | null> {
  const info = await lstat(lockPath);
  if (!info.isFile()) return null;
  const handle = await open(
    lockPath,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const fdStats = await handle.stat();
    if (
      !fdStats.isFile() ||
      fdStats.dev !== info.dev ||
      fdStats.ino !== info.ino
    ) {
      return null;
    }
    const raw = await handle.readFile('utf8');
    return { info: fdStats, raw };
  } finally {
    await handle.close();
  }
}

async function tryReclaimStaleLock(
  lockPath: string,
  observedDev: number,
  observedIno: number,
  observedRaw: string,
  staleMs: number,
  maxAgeMs: number,
): Promise<boolean> {
  const reclaimPath = `${lockPath}.reclaim`;
  let reclaimHandle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    reclaimHandle = await open(reclaimPath, 'wx', 0o600);
  } catch (error) {
    if (lockErrorCode(error) === 'EEXIST') {
      try {
        const reclaimInfo = await lstat(reclaimPath);
        if (Date.now() - reclaimInfo.mtimeMs >= RECLAIM_LOCK_STALE_MS) {
          await unlink(reclaimPath).catch(() => undefined);
        }
      } catch {
        // Reclaim lock already disappeared.
      }
    }
    return false;
  }

  try {
    await reclaimHandle.close();
    reclaimHandle = null;

    let current: { readonly info: Stats; readonly raw: string } | null;
    try {
      current = await readRegularLockFile(lockPath);
    } catch {
      return false;
    }

    if (
      current === null ||
      current.info.dev !== observedDev ||
      current.info.ino !== observedIno ||
      current.raw !== observedRaw ||
      !isLockStale(current.raw, current.info.mtimeMs, staleMs, maxAgeMs)
    ) {
      return false;
    }

    await unlink(lockPath).catch(() => undefined);
    return true;
  } finally {
    if (reclaimHandle !== null) {
      await reclaimHandle.close().catch(() => undefined);
    }
    await unlink(reclaimPath).catch(() => undefined);
  }
}

/**
 * Coordinates cross-process writers on Bot files (`bots.json`, `settings.json`,
 * instruction files) using an atomic exclusive lockfile (`<dir>/.<name>.lock`).
 */
export async function withBotRegistryFileLock<T>(
  filePath: string,
  operation: () => Promise<T>,
  options: BotFileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const maxAgeMs =
    options.maxAgeMs ?? Math.max(DEFAULT_LOCK_MAX_AGE_MS, staleMs);
  const directory = dirname(filePath);
  const lockPath = join(directory, `.${basename(filePath)}.lock`);
  const token = randomUUID();
  if (options.createDirectory !== false)
    await mkdir(directory, { recursive: true });

  let acquiredPayload = '';
  let acquiredDev: number | null = null;
  let acquiredIno: number | null = null;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const attemptPayload = `${JSON.stringify({
      pid: process.pid,
      token,
      createdAt: Date.now(),
    })}\n`;
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(attemptPayload, 'utf8');
        const acquiredInfo = await handle.stat();
        acquiredPayload = attemptPayload;
        acquiredDev = acquiredInfo.dev;
        acquiredIno = acquiredInfo.ino;
      } catch (writeError) {
        await handle.close().catch(() => undefined);
        await rm(lockPath, { force: true }).catch(() => undefined);
        throw writeError;
      }
      await handle.close();
      break;
    } catch (error) {
      if (lockErrorCode(error) !== 'EEXIST') throw error;
      try {
        const current = await readRegularLockFile(lockPath);
        if (
          current !== null &&
          isLockStale(current.raw, current.info.mtimeMs, staleMs, maxAgeMs)
        ) {
          const reclaimed = await tryReclaimStaleLock(
            lockPath,
            current.info.dev,
            current.info.ino,
            current.raw,
            staleMs,
            maxAgeMs,
          );
          if (reclaimed) continue;
        }
      } catch (statError) {
        if (lockErrorCode(statError) === 'ENOENT') {
          if (Date.now() < deadline) continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for Bot file lock');
      }
      const delay =
        LOCK_RETRY_BASE_MS + Math.floor(Math.random() * LOCK_RETRY_JITTER_MS);
      await lockSleep(delay);
    }
  }

  try {
    return await operation();
  } finally {
    try {
      const current = await readRegularLockFile(lockPath);
      if (
        current !== null &&
        current.raw === acquiredPayload &&
        (acquiredDev === null ||
          (current.info.dev === acquiredDev &&
            current.info.ino === acquiredIno))
      ) {
        await unlink(lockPath).catch(() => undefined);
      }
    } catch {
      // Lock file already removed or unreadable; nothing left to release.
    }
  }
}

export const withBotFileLock = withBotRegistryFileLock;

export interface BotAtomicWriteOptions {
  readonly mode?: number;
  readonly durable?: boolean;
  readonly syncDirectory?:
    | ((directoryPath: string) => Promise<void>)
    | undefined;
}

/**
 * The default folder flush for durable Bot writes. Windows `FlushFileBuffers`
 * refuses a read-only handle: EPERM after the rename landed, so a durable
 * write reported an unknown outcome (CAN-10870). `os` is the host's operating
 * system (`PlatformServices.os`, passed by the daemon composition);
 * core-runtime reads no `process.platform` for it. Windows opens the folder
 * `'r+'`, as `@canopy/core-platform/directory-flush` does; an absent host
 * value opens it read-only.
 */
export async function syncBotDirectory(
  directoryPath: string,
  os: PlatformOperatingSystem | null = null,
): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(directoryPath, os === 'win32' ? 'r+' : 'r');
  } catch (error) {
    const code = lockErrorCode(error);
    if (code === 'EISDIR' || code === 'EPERM' || code === 'EINVAL') return;
    throw error;
  }
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const BOT_RENAME_MAX_RETRIES = 5;
const BOT_RENAME_RETRY_STEP_MS = 50;

function isTransientRenameError(error: unknown): boolean {
  const code = lockErrorCode(error);
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

/**
 * Retries a Bot file rename (atomic replacement or corrupt-file quarantine)
 * briefly (CAN-9910): on Windows a scanner, or another process reading a bot
 * file the daemon replaces or quarantines, holds it open for a moment and the
 * rename fails with EPERM/EACCES/EBUSY. Waits 50 ms more on each of five
 * retries, as W5's durable writes do.
 */
export async function renameBotFileWith(
  performRename: (oldPath: string, newPath: string) => Promise<void>,
  source: string,
  target: string,
  attempt = 0,
): Promise<void> {
  for (let current = attempt; ; current += 1) {
    try {
      await performRename(source, target);
      return;
    } catch (error) {
      if (current >= BOT_RENAME_MAX_RETRIES || !isTransientRenameError(error)) {
        throw error;
      }
      await lockSleep(BOT_RENAME_RETRY_STEP_MS * (current + 1));
    }
  }
}

export async function renameBotFile(
  source: string,
  target: string,
  attempt = 0,
): Promise<void> {
  await renameBotFileWith(
    (oldPath, newPath) => rename(oldPath, newPath),
    source,
    target,
    attempt,
  );
}

export async function writeBotFileAtomically(
  filePath: string,
  contents: string | Uint8Array,
  options: BotAtomicWriteOptions = {},
): Promise<void> {
  const directory = dirname(filePath);
  await mkdir(directory, { recursive: true });
  const tempPath = join(
    directory,
    `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let renamed = false;
  try {
    const handle = await open(tempPath, 'wx', options.mode ?? 0o600);
    try {
      if (typeof contents === 'string') {
        await handle.writeFile(contents, 'utf8');
      } else {
        await handle.writeFile(contents);
      }
      if (options.durable) await handle.sync();
    } finally {
      await handle.close();
    }
    await renameBotFile(tempPath, filePath);
    renamed = true;
    if (options.durable) {
      const flush = options.syncDirectory ?? syncBotDirectory;
      await flush(directory);
    }
  } catch (error) {
    if (!renamed) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
    throw new StorageOutcomeUnknownError('directory_flush', error);
  }
}

/** Creates lowercase public Bot IDs from the shared monotonic ULID source. */
export function createBotIdGenerator(now: () => Date): () => BotId {
  const nextUlid = createMemoryUlidFactory({ now: () => now().getTime() });
  return (): BotId => {
    const botId: BotId = `bot_${nextUlid().toLowerCase()}`;
    return botId;
  };
}

/**
 * The newest registry file this build reads. A file holding an image glyph
 * is written as version 2 (CAN-9943), so a build that predates image glyphs
 * reads it as newer (read-only) instead of quarantining it; any other file
 * stays version 1. Widening what a stored glyph may be needs another bump.
 * A file holding a Bot's `ownerScope` is version 3 (CAN-10681) for the same
 * reason.
 */
const REGISTRY_VERSION = 3;
const REGISTRY_IMAGE_GLYPH_VERSION = 2;
const REGISTRY_IMAGE_FREE_VERSION = 1;
const DEFAULT_TIMESTAMP = new Date(0).toISOString();
const MAX_RECEIPTS = 256;
const RECEIPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type BotRegistryOperation = 'create' | 'update' | 'pins.set' | 'delete';
type BotRegistryMutation =
  | BotRegistryOperation
  | 'primary.set'
  | 'archive.set'
  | 'delete.restore'
  | 'delete.revert'
  | 'delete.purge';

/** BOTS-56: a Bot's archive lifecycle; `active` is a record with no `archive`. */
export type BotArchiveLifecycle = 'active' | BotArchiveState['state'];

/** The lifecycle of `record` (see {@link BotArchiveLifecycle}). */
export function botArchiveLifecycle(record: BotRecord): BotArchiveLifecycle {
  return record.archive?.state ?? 'active';
}

const ARCHIVE_TRANSITIONS: ReadonlySet<string> = new Set([
  'active>archiving',
  'archiving>archived',
  'archiving>active',
  'archived>active',
]);

/** Primary revision of a custom Bot's first Primary chat; 0 means none yet. */
export const FIRST_PRIMARY_REVISION = 1;

export interface BotRegistryReceipt {
  scope: string;
  fingerprint: string;
  /**
   * Optional earlier receipt scopes recognized for replay compatibility across
   * transport migrations (new receipts always persist under `scope`).
   */
  readonly legacyScopes?: readonly string[];
}

export interface BotReceipt extends BotRegistryReceipt {
  operation: BotRegistryOperation;
  bot: BotRecord;
  completedAt: string;
}

interface PendingBotReceipt extends BotRegistryReceipt {
  operation: BotRegistryOperation;
  bot: BotRecord;
}

export type BotRegistryFailure =
  | 'unknown_bot'
  | 'revision_conflict'
  | 'name_conflict'
  | 'invalid_input'
  | 'unknown_project'
  | 'default_bot_protected'
  | 'experiment_off'
  | 'key_reused'
  | 'storage_failed'
  | 'archive_in_progress';

export class BotRegistryError extends Error {
  /**
   * True when a write may have been installed before it failed (the durable
   * writer renamed the file, then could not confirm the directory flush), so a
   * keyed retry can still find its receipt.
   */
  readonly outcomeUnknown: boolean;

  constructor(
    readonly reason: BotRegistryFailure,
    options: { readonly outcomeUnknown?: boolean } = {},
  ) {
    super(reason);
    this.name = 'BotRegistryError';
    this.outcomeUnknown = options.outcomeUnknown ?? false;
  }
}

export interface BotCreateInput {
  name: string;
  description?: string | null;
  glyph?: BotGlyph;
  pins?: readonly string[];
  showInSidebar?: boolean;
  pinnedToTop?: boolean;
  ownerScope?: BotOwnerScope;
}

export interface BotUpdatePatch {
  name?: string;
  description?: string | null;
  glyph?: BotGlyph;
  showInSidebar?: boolean;
  pinnedToTop?: boolean;
  ownerScope?: BotOwnerScope;
  /** CAN-10684: stored pins a move removes; only with `ownerScope`. */
  unpin?: readonly string[];
}

export interface BotRegistryStore {
  load(): Promise<void>;
  /**
   * A load for reads that never changes the disk: no temporary-file cleanup
   * and no quarantine. A corrupt or unreadable file exposes the default Bot
   * only, in memory, and leaves the recovery to the next writer load.
   */
  loadForRead(): Promise<void>;
  snapshot(): readonly BotRecord[];
  create(
    input: BotCreateInput,
    receipt?: BotRegistryReceipt,
  ): Promise<BotRecord>;
  update(
    botId: string,
    expectedRevision: number,
    patch: BotUpdatePatch,
    receipt?: BotRegistryReceipt,
  ): Promise<BotRecord>;
  setPins(
    botId: string,
    expectedRevision: number,
    projectIds: readonly string[],
    receipt?: BotRegistryReceipt,
  ): Promise<BotRecord>;
  delete(
    botId: string,
    expectedRevision: number,
    receipt?: BotRegistryReceipt,
  ): Promise<BotRecord>;
  /**
   * CAN-10626: the Bot a create saved under this receipt scope, while the
   * receipt is kept (the same bounds a keyed replay uses); null otherwise.
   */
  createdUnder(scope: string): Promise<BotId | null>;
  /**
   * Name a Bot's Primary at the expected revision. Replaying the last
   * assignment returns the current record without a commit so the chat
   * owner can finish an interrupted tab write.
   */
  setPrimary(
    botId: string,
    expectedPrimaryRevision: number,
    primaryChatId: string,
    assertCanCommit?: () => void,
  ): Promise<BotRecord>;
  /**
   * Main-internal (BOTS-56, no protocol operation of its own): move a custom
   * Bot from `from` to `to` in its archive lifecycle, through the archive
   * service only. Allowed: active->archiving, archiving->archived,
   * archiving->active and archived->active. Refused with
   * `archive_in_progress` unless the stored lifecycle is `from`, so two
   * writers can never both win; the record revision is not an input, so an
   * identity edit during an archive does not fail it.
   */
  setArchiveState(
    botId: string,
    from: BotArchiveLifecycle,
    to: BotArchiveLifecycle,
  ): Promise<BotRecord>;
  /**
   * Main-internal (BOTS-27, D6, no protocol operation): bring a deleted
   * custom Bot back, through the Bot deletion owner only. Clears the
   * tombstone and the archive lifecycle (the Bot is active again) and its
   * pins; name, glyph, description and Primary are kept. A name another Bot
   * took meanwhile gets a " (restored)" suffix. A live Bot is returned as is;
   * a Bot with no record is `unknown_bot`.
   */
  restoreDeleted(botId: string): Promise<BotRecord>;
  /**
   * Main-internal (BOTS-27, D6): undo a `restoreDeleted` whose entry restore
   * then failed. `tombstone` is the deleted record as it was before the
   * restore. Writes it back (its `deletedAt`, archive state, name and pins,
   * at a later revision) only while the stored record is still exactly the
   * restored one (live, at `tombstone.revision + 1`); a Bot edited, deleted
   * or restored again meanwhile is left as it is. Returns the stored record.
   */
  revertRestoreDeleted(tombstone: BotRecord): Promise<BotRecord>;
  /**
   * Main-internal (BOTS-27, D6): remove a deleted custom Bot's record once
   * the archive purge removed everything else of it. Refused with
   * `unknown_bot` unless the stored record is a tombstone whose `deletedAt`
   * equals `expectedDeletedAt`, so a restore that won't race keeps its
   * Bot. Resolves without a write when the record is already gone.
   */
  purgeDeleted(botId: string, expectedDeletedAt: string): Promise<void>;
  /**
   * Called after each durable commit (create, update, pins.set, delete,
   * setPrimary, setArchiveState, restoreDeleted, purgeDeleted) with every
   * stored record, deleted ones included; never before the write is
   * durable, and not for a keyed replay that writes nothing. A listener
   * error is logged and never changes the commit's outcome. Returns an
   * unsubscribe function.
   */
  onCommitted(listener: BotRegistryCommitListener): () => void;
}

export type BotRegistryCommitListener = (bots: readonly BotRecord[]) => void;

export interface BotRegistryFileStat {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly isFile?: boolean;
}

export interface BotRegistryFileSystem {
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  rename(oldPath: string, newPath: string): Promise<void>;
  readdir?(directoryPath: string): Promise<string[]>;
  unlink?(filePath: string): Promise<void>;
  stat?(filePath: string): Promise<BotRegistryFileStat>;
}

export interface BotRegistryStoreDependencies {
  filePath: string;
  now: () => Date;
  isEnabled: () => boolean;
  projectExists: (projectId: string) => Promise<boolean>;
  log: (message: string, error: unknown) => void;
  fileSystem?: BotRegistryFileSystem;
  writeAtomically?: (filePath: string, contents: string) => Promise<void>;
  /**
   * Coordinate cross-process writers with an exclusive `.bots.json.lock` file.
   * Defaults to `true` when using the real disk (`fileSystem` and
   * `writeAtomically` omitted), and `false` for custom/mocked filesystems.
   */
  useFileLock?: boolean;
  /** ID of a new Primary chat tab; defaults to a random UUID, as for every tab. */
  newChatId?: () => string;
  /**
   * CAN-10694: pinned projects' owners. With it, create and setPins store
   * only the pins in the Bot's scope; without it every pin is stored.
   */
  pinScope?: BotPinScopeSource;
  /**
   * The host's folder flush for durable writes (CAN-9910). Default
   * `syncBotDirectory` with no host OS, whose read-only handle Windows
   * refuses to flush.
   */
  syncDirectory?: (directoryPath: string) => Promise<void>;
}

interface ParsedCreateInput {
  name: string;
  description: string | null;
  glyph: BotGlyph;
  projectIds: string[];
  showInSidebar: boolean | undefined;
  pinnedToTop: boolean | undefined;
  ownerScope: BotOwnerScope | undefined;
}

interface ParsedUpdatePatch {
  fields: Record<string, unknown>;
  hasName: boolean;
  name: string | undefined;
  /** CAN-10684: stored pins a move removes. */
  unpin?: string[];
}

export type RegistryFileParseResult =
  | { kind: 'valid'; records: BotRecord[]; receipts: BotReceipt[] }
  | { kind: 'newer' }
  | { kind: 'corrupt'; error: Error };

function isBotRegistryOperation(value: unknown): value is BotRegistryOperation {
  return (
    value === 'create' ||
    value === 'update' ||
    value === 'pins.set' ||
    value === 'delete'
  );
}

function isValidBotRecord(record: BotRecord): boolean {
  return record.botId === APP_ADVISOR_BOT_ID || record.kind === 'custom';
}

function parseBotReceipt(value: unknown): BotReceipt | undefined {
  if (
    !hasOnlyKeys(value, [
      'scope',
      'operation',
      'fingerprint',
      'bot',
      'completedAt',
    ]) ||
    typeof value.scope !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.scope) ||
    !isBotRegistryOperation(value.operation) ||
    typeof value.fingerprint !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.fingerprint) ||
    typeof value.completedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.completedAt))
  ) {
    return undefined;
  }
  const parsedBot = BotRecordSchema.safeParse(withReadableGlyph(value.bot));
  if (
    !parsedBot.success ||
    !isValidBotRecord(parsedBot.data) ||
    new Date(value.completedAt).toISOString() !== value.completedAt
  ) {
    return undefined;
  }
  return {
    scope: value.scope,
    operation: value.operation,
    fingerprint: value.fingerprint,
    bot: parsedBot.data,
    completedAt: value.completedAt,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function safeParseFailure(message: string): Error {
  return new Error(message);
}

function hasOnlyKeys(
  value: unknown,
  allowedKeys: readonly string[],
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => allowedKeys.includes(key))
  );
}

function parseName(value: unknown): string {
  if (typeof value !== 'string') throw new BotRegistryError('invalid_input');
  const result = BotNameSchema.safeParse(value);
  if (!result.success) throw new BotRegistryError('invalid_input');
  return result.data;
}

function parseDescription(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') throw new BotRegistryError('invalid_input');
  const result = BotDescriptionSchema.safeParse(value);
  if (!result.success) throw new BotRegistryError('invalid_input');
  return result.data;
}

function hasImageGlyph(record: BotRecord): boolean {
  return record.glyph.kind === 'image';
}

/** The oldest file version that can hold every one of `bots`. */
function registryFileVersion(bots: readonly BotRecord[]): number {
  if (bots.some((bot) => bot.ownerScope !== undefined)) return REGISTRY_VERSION;
  return bots.some(hasImageGlyph)
    ? REGISTRY_IMAGE_GLYPH_VERSION
    : REGISTRY_IMAGE_FREE_VERSION;
}

function parseOwnerScope(value: unknown): BotOwnerScope {
  const result = BotOwnerScopeSchema.safeParse(value);
  if (!result.success) throw new BotRegistryError('invalid_input');
  return result.data;
}

function parseGlyph(value: unknown): BotGlyph {
  const result = BotGlyphSchema.safeParse(value);
  if (!result.success) throw new BotRegistryError('invalid_input');
  return result.data;
}

/** The string ids of a request, for reading their owners before it is parsed. */
function requestedProjectIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === 'string')
    : [];
}

function parseStringList(value: unknown): string[] {
  if (!Array.isArray(value)) throw new BotRegistryError('invalid_input');
  const values: readonly unknown[] = value;
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) {
      throw new BotRegistryError('invalid_input');
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

/**
 * CAN-10684: `pins` without `unpin`, every other pin in place with its
 * `pinnedAt` (hidden pins to deleted projects included). Each unpin must be
 * a stored pin: an update only drops pins.
 */
function withoutPins(
  pins: readonly BotPin[],
  unpin: readonly string[],
): BotPin[] {
  const stored = new Set(pins.map((pin) => pin.projectId));
  if (unpin.some((projectId) => !stored.has(projectId)))
    throw new BotRegistryError('invalid_input');
  const dropped = new Set(unpin);
  return pins
    .filter((pin) => !dropped.has(pin.projectId))
    .map((pin) => ({ ...pin }));
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function parseOptionalBoolean(
  value: Record<string, unknown>,
  key: string,
): boolean | undefined {
  if (!hasOwn(value, key)) return undefined;
  const field = value[key];
  if (typeof field !== 'boolean') throw new BotRegistryError('invalid_input');
  return field;
}

function parseCreateInput(value: unknown): ParsedCreateInput {
  if (
    !hasOnlyKeys(value, [
      'name',
      'description',
      'glyph',
      'pins',
      'showInSidebar',
      'pinnedToTop',
      'ownerScope',
    ])
  ) {
    throw new BotRegistryError('invalid_input');
  }
  if (!hasOwn(value, 'name')) throw new BotRegistryError('invalid_input');

  const description = hasOwn(value, 'description')
    ? parseDescription(value.description)
    : null;
  const projectIds = hasOwn(value, 'pins') ? parseStringList(value.pins) : [];
  return {
    name: parseName(value.name),
    description,
    glyph: hasOwn(value, 'glyph')
      ? parseGlyph(value.glyph)
      : { kind: 'default' },
    projectIds,
    showInSidebar: parseOptionalBoolean(value, 'showInSidebar'),
    pinnedToTop: parseOptionalBoolean(value, 'pinnedToTop'),
    ownerScope:
      hasOwn(value, 'ownerScope') && value.ownerScope !== undefined
        ? parseOwnerScope(value.ownerScope)
        : undefined,
  };
}

function parseUpdatePatch(value: unknown): ParsedUpdatePatch {
  if (
    !hasOnlyKeys(value, [
      'name',
      'description',
      'glyph',
      'showInSidebar',
      'pinnedToTop',
      'ownerScope',
      'unpin',
    ])
  ) {
    throw new BotRegistryError('invalid_input');
  }
  const keys = Object.keys(value);
  if (keys.length === 0) throw new BotRegistryError('invalid_input');

  const fields: Record<string, unknown> = {};
  const hasName = hasOwn(value, 'name');
  const name = hasName ? parseName(value.name) : undefined;
  if (hasName) fields.name = name;
  if (hasOwn(value, 'description')) {
    fields.description = parseDescription(value.description);
  }
  if (hasOwn(value, 'glyph')) fields.glyph = parseGlyph(value.glyph);
  if (hasOwn(value, 'showInSidebar')) {
    fields.showInSidebar = parseOptionalBoolean(value, 'showInSidebar');
  }
  if (hasOwn(value, 'pinnedToTop')) {
    fields.pinnedToTop = parseOptionalBoolean(value, 'pinnedToTop');
  }
  if (hasOwn(value, 'ownerScope')) {
    fields.ownerScope = parseOwnerScope(value.ownerScope);
  }
  // CAN-10684: a move's unpins ride with its scope, never alone.
  let unpin: string[] | undefined;
  if (hasOwn(value, 'unpin')) {
    if (!hasOwn(value, 'ownerScope'))
      throw new BotRegistryError('invalid_input');
    unpin = parseStringList(value.unpin);
    if (unpin.length === 0) throw new BotRegistryError('invalid_input');
  }
  return { fields, hasName, name, ...(unpin === undefined ? {} : { unpin }) };
}

/** A tab ID: never empty and never the host-resolved alias itself. */
function parsePrimaryChatId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 128 ||
    value === BOT_PRIMARY_CHAT_ALIAS ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new BotRegistryError('invalid_input');
  }
  return value;
}

export function createDefaultBotRecord(): BotRecord {
  return BotRecordSchema.parse({
    botId: APP_ADVISOR_BOT_ID,
    kind: 'default',
    name: ORCHESTRATOR_LABEL,
    description: null,
    glyph: { kind: 'default' },
    pins: [],
    showInSidebar: true,
    pinnedToTop: false,
    primaryChatId: null,
    primaryRevision: 0,
    createdAt: DEFAULT_TIMESTAMP,
    updatedAt: DEFAULT_TIMESTAMP,
    revision: 0,
    deletedAt: null,
  });
}

/** Whether `record` names a Primary chat: an ID at a revision of at least 1. */
export function botHasPrimary<
  R extends Pick<BotRecord, 'primaryChatId' | 'primaryRevision'>,
>(record: R): record is R & { primaryChatId: string } {
  return record.primaryChatId !== null && record.primaryRevision >= 1;
}

function defaultBotPrimary(
  record: BotRecord,
): Pick<BotRecord, 'primaryChatId' | 'primaryRevision'> {
  return botHasPrimary(record)
    ? {
        primaryChatId: record.primaryChatId,
        primaryRevision: record.primaryRevision,
      }
    : { primaryChatId: null, primaryRevision: 0 };
}

function normalizeDefaultBot(record: BotRecord): BotRecord {
  const result = BotRecordSchema.safeParse({
    ...record,
    kind: 'default',
    // CAN-10062: the person's name for it, else Orchestrator. A custom name
    // is never rewritten here, so a later write can't erase it.
    name: orchestratorDisplayName(record.name),
    createdAt: DEFAULT_TIMESTAMP,
    ...defaultBotPrimary(record),
    deletedAt: null,
  });
  return result.success ? result.data : createDefaultBotRecord();
}

function withDefaultBot(records: readonly BotRecord[]): BotRecord[] {
  const storedDefault = records.find(
    (record) => record.botId === APP_ADVISOR_BOT_ID,
  );
  const defaultBot =
    storedDefault === undefined
      ? createDefaultBotRecord()
      : normalizeDefaultBot(storedDefault);
  return [
    defaultBot,
    ...records.filter((record) => record.botId !== APP_ADVISOR_BOT_ID),
  ];
}

/**
 * A stored Bot with an image glyph this build can't verify reads with the
 * default mark (CAN-9943), so the Bot and the rest of the registry load;
 * any other invalid glyph is left for the record schema to refuse.
 */
function withReadableGlyph(candidate: unknown): unknown {
  if (!isRecord(candidate) || !hasOwn(candidate, 'glyph')) return candidate;
  const glyph = readStoredBotGlyph(candidate.glyph);
  return glyph === null ? candidate : { ...candidate, glyph };
}

/**
 * The canonical `bots.json` decoder: every supported version (1, and 2 once
 * an image avatar is stored) decodes, a newer one is `newer`, anything else
 * is `corrupt`. Pure, so read-only admission can share it (CAN-9910 M-Bot).
 */
export function parseRegistryFile(value: unknown): RegistryFileParseResult {
  if (!isRecord(value)) {
    return {
      kind: 'corrupt',
      error: safeParseFailure('Registry root must be an object'),
    };
  }
  if (typeof value.version === 'number' && value.version > REGISTRY_VERSION) {
    return { kind: 'newer' };
  }
  if (
    (value.version !== REGISTRY_IMAGE_FREE_VERSION &&
      value.version !== REGISTRY_IMAGE_GLYPH_VERSION &&
      value.version !== REGISTRY_VERSION) ||
    !Array.isArray(value.bots) ||
    !Object.keys(value).every(
      (key) => key === 'version' || key === 'bots' || key === 'receipts',
    ) ||
    (hasOwn(value, 'receipts') && !Array.isArray(value.receipts))
  ) {
    return {
      kind: 'corrupt',
      error: safeParseFailure('Registry file schema is invalid'),
    };
  }

  const candidates: readonly unknown[] = value.bots;
  const records: BotRecord[] = [];
  const ids = new Set<string>();
  for (const candidate of candidates) {
    const parsed = BotRecordSchema.safeParse(withReadableGlyph(candidate));
    if (!parsed.success) {
      return {
        kind: 'corrupt',
        error: safeParseFailure('Registry contains an invalid Bot'),
      };
    }
    if (ids.has(parsed.data.botId)) {
      return {
        kind: 'corrupt',
        error: safeParseFailure('Registry contains a duplicate Bot ID'),
      };
    }
    if (!isValidBotRecord(parsed.data)) {
      return {
        kind: 'corrupt',
        error: safeParseFailure('Custom Bot IDs must use the custom kind'),
      };
    }
    ids.add(parsed.data.botId);
    records.push(parsed.data);
  }
  const receipts: BotReceipt[] = [];
  const scopes = new Set<string>();
  if (Array.isArray(value.receipts)) {
    for (const candidate of value.receipts) {
      const receipt = parseBotReceipt(candidate);
      if (receipt === undefined) {
        return {
          kind: 'corrupt',
          error: safeParseFailure('Registry contains an invalid Bot receipt'),
        };
      }
      if (scopes.has(receipt.scope)) {
        return {
          kind: 'corrupt',
          error: safeParseFailure(
            'Registry contains a duplicate Bot receipt scope',
          ),
        };
      }
      scopes.add(receipt.scope);
      receipts.push(receipt);
    }
  }
  return { kind: 'valid', records: withDefaultBot(records), receipts };
}

interface RegistryLoadState {
  status: 'healthy-absent' | 'loaded' | 'unreadable' | 'unsupported';
}

export interface BotRegistryLoadRead {
  status: RegistryLoadState['status'];
  record: BotRecord | null;
}

const registryLoadReaders = new WeakMap<
  BotRegistryStore,
  (botId: BotId, readOnly: boolean) => Promise<BotRegistryLoadRead>
>();

export function readBotRegistryLoadState(
  store: BotRegistryStore,
  botId: BotId,
  options?: { readOnly: true },
): Promise<BotRegistryLoadRead> {
  return (
    registryLoadReaders.get(store)?.(botId, options?.readOnly === true) ??
    Promise.resolve({ status: 'unreadable', record: null })
  );
}

function cloneRecord(record: BotRecord): BotRecord {
  return structuredClone(record);
}

function restoredBotName(
  records: readonly BotRecord[],
  restored: BotRecord,
): string {
  // Its own tombstoned name gives it no claim: others may have taken it.
  const others = records.filter((record) => record.botId !== restored.botId);
  const taken = (name: string): boolean =>
    botNameTaken(name, restored.botId, others);
  if (!taken(restored.name)) return restored.name;
  for (let attempt = 1; attempt < 1000; attempt += 1) {
    const suffix = attempt === 1 ? ' (restored)' : ` (restored ${attempt})`;
    const name = `${restored.name
      .slice(0, BOT_NAME_MAX_LENGTH - suffix.length)
      .trimEnd()}${suffix}`;
    if (!taken(name)) return name;
  }
  throw new BotRegistryError('name_conflict');
}

function formatFileStamp(fileStat: BotRegistryFileStat): string {
  return `${fileStat.dev}:${fileStat.ino}:${fileStat.size}:${fileStat.mtimeMs}`;
}

export function createBotRegistryStore(
  dependencies: BotRegistryStoreDependencies,
): BotRegistryStore {
  const injectedFileSystem = dependencies.fileSystem;
  const fileSystem: BotRegistryFileSystem = injectedFileSystem ?? {
    readFile,
    rename: renameBotFile,
    readdir,
    unlink,
    stat: async (filePath: string): Promise<BotRegistryFileStat> => {
      const info = await stat(filePath);
      return {
        dev: info.dev,
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
        isFile: info.isFile(),
      };
    },
  };
  const renameForQuarantine = injectedFileSystem
    ? (oldPath: string, newPath: string): Promise<void> =>
        renameBotFileWith(
          (from, to) => injectedFileSystem.rename(from, to),
          oldPath,
          newPath,
        )
    : renameBotFile;
  const atomicWrite =
    dependencies.writeAtomically ??
    (async (filePath: string, contents: string): Promise<void> =>
      writeBotFileAtomically(filePath, contents, {
        mode: 0o600,
        durable: true,
        syncDirectory: dependencies.syncDirectory,
      }));
  const useFileLock =
    dependencies.useFileLock ??
    (dependencies.fileSystem === undefined &&
      dependencies.writeAtomically === undefined);
  const nextBotId = createBotIdGenerator(dependencies.now);
  const nextChatId = dependencies.newChatId ?? randomUUID;

  let records: BotRecord[] = [createDefaultBotRecord()];
  let receipts: BotReceipt[] = [];
  let loaded = false;
  let writerLoaded = false;
  let needsReload = false;
  let readOnly: 'retry' | 'permanent' | null = null;
  let loadState: RegistryLoadState = { status: 'unreadable' };
  let lastFileStamp: string | null = null;
  let lastLoadedUnderLock = false;
  let queue: Promise<void> = Promise.resolve();
  const commitListeners = new Set<BotRegistryCommitListener>();

  async function currentFileStamp(): Promise<string | null> {
    if (!fileSystem.stat) return null;
    try {
      const info = await fileSystem.stat(dependencies.filePath);
      if (info.isFile === false) return null;
      return formatFileStamp(info);
    } catch (error) {
      if (lockErrorCode(error) === 'ENOENT') return 'ENOENT';
      return null;
    }
  }

  async function hasExternalDiskChange(): Promise<boolean> {
    if (!fileSystem.stat) return false;
    if (lastFileStamp === null) return true;
    const stamp = await currentFileStamp();
    return stamp === null || stamp !== lastFileStamp;
  }

  function notifyCommitted(): void {
    if (commitListeners.size === 0) return;
    for (const listener of [...commitListeners]) {
      try {
        listener(records.map(cloneRecord));
      } catch (error) {
        log('A Bot registry commit listener failed', error);
      }
    }
  }

  function log(message: string, error: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {
      // Logging must not change whether a registry mutation is safe.
    }
  }

  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.then(operation, operation);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function setDefaultState(): void {
    exposeDefaultOnly();
    loaded = true;
    needsReload = false;
    readOnly = null;
  }

  function exposeDefaultOnly(): void {
    records = [createDefaultBotRecord()];
    receipts = [];
    // Custom records are hidden now, so ownership readers must not keep
    // trusting an earlier successful load. Callers that know better (absent,
    // unsupported) overwrite this right after.
    loadState = { status: 'unreadable' };
  }

  async function quarantine(cause: Error): Promise<void> {
    log('Found a corrupt Bot registry', cause);
    let timestamp: number;
    try {
      timestamp = dependencies.now().getTime();
    } catch (error) {
      exposeDefaultOnly();
      loaded = true;
      needsReload = true;
      readOnly = 'retry';
      lastFileStamp = null;
      log('Could not timestamp the corrupt Bot registry quarantine', error);
      return;
    }
    const quarantinePath = join(
      dirname(dependencies.filePath),
      `bots.corrupt-${timestamp}.json`,
    );
    try {
      await renameForQuarantine(dependencies.filePath, quarantinePath);
      setDefaultState();
      loadState = { status: 'healthy-absent' };
      lastFileStamp = 'ENOENT';
    } catch (error) {
      exposeDefaultOnly();
      loaded = true;
      needsReload = true;
      readOnly = 'retry';
      lastFileStamp = null;
      log('Could not quarantine the corrupt Bot registry', error);
    }
  }

  async function loadIfNeeded(
    options: { readonly locked?: boolean } = {},
  ): Promise<void> {
    if (writerLoaded && readOnly === 'permanent') return;
    const mustReload =
      options.locked === true && (useFileLock || !lastLoadedUnderLock);
    if (
      !mustReload &&
      writerLoaded &&
      loaded &&
      !needsReload &&
      readOnly !== 'retry' &&
      !(await hasExternalDiskChange())
    )
      return;
    needsReload = false;
    if (loadState.status !== 'loaded') {
      loadState = { status: 'unreadable' };
    }
    writerLoaded = true;
    lastLoadedUnderLock = false;

    if (options.locked === true || !useFileLock) {
      await cleanOrphanTemporaryFiles();
    }

    const beforeStamp = await currentFileStamp();
    let contents: string;
    try {
      contents = await fileSystem.readFile(dependencies.filePath, 'utf8');
    } catch (error) {
      if (lockErrorCode(error) === 'ENOENT') {
        setDefaultState();
        loadState = { status: 'healthy-absent' };
        lastFileStamp = beforeStamp === 'ENOENT' ? 'ENOENT' : null;
        lastLoadedUnderLock = options.locked === true && lastFileStamp !== null;
        return;
      }
      exposeDefaultOnly();
      loaded = true;
      needsReload = true;
      readOnly = 'retry';
      lastFileStamp = null;
      log('Could not read the Bot registry', error);
      return;
    }

    let decoded: unknown;
    try {
      decoded = JSON.parse(contents);
    } catch (error) {
      await quarantine(asError(error));
      return;
    }

    const parsed = parseRegistryFile(decoded);
    if (parsed.kind === 'newer') {
      exposeDefaultOnly();
      loaded = true;
      needsReload = false;
      readOnly = 'permanent';
      loadState = { status: 'unsupported' };
      const afterStamp = await currentFileStamp();
      lastFileStamp =
        beforeStamp !== null && beforeStamp === afterStamp ? beforeStamp : null;
      lastLoadedUnderLock = options.locked === true && lastFileStamp !== null;
      log(
        'Bot registry uses a newer unsupported version',
        new Error('Unsupported registry version'),
      );
      return;
    }
    if (parsed.kind === 'corrupt') {
      await quarantine(parsed.error);
      return;
    }

    records = parsed.records;
    receipts = parsed.receipts;
    loaded = true;
    needsReload = false;
    readOnly = null;
    loadState = { status: 'loaded' };
    const afterStamp = await currentFileStamp();
    lastFileStamp =
      beforeStamp !== null && beforeStamp === afterStamp ? beforeStamp : null;
    lastLoadedUnderLock = options.locked === true && lastFileStamp !== null;
  }

  async function loadForReadIfNeeded(): Promise<void> {
    if (readOnly === 'permanent') return;
    if (
      loaded &&
      !needsReload &&
      readOnly !== 'retry' &&
      !(await hasExternalDiskChange())
    )
      return;

    lastLoadedUnderLock = false;
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const beforeStamp = await currentFileStamp();
      let contents: string;
      try {
        contents = await fileSystem.readFile(dependencies.filePath, 'utf8');
      } catch (error) {
        if (lockErrorCode(error) === 'ENOENT') {
          setDefaultState();
          loadState = { status: 'healthy-absent' };
          lastFileStamp = beforeStamp === 'ENOENT' ? 'ENOENT' : null;
          return;
        }
        leaveForWriterRecovery('Could not read the Bot registry', error);
        return;
      }

      const afterStamp = await currentFileStamp();
      const canStat = fileSystem.stat !== undefined;
      const stampStable = beforeStamp !== null && beforeStamp === afterStamp;
      if (canStat && !stampStable && attempt < maxAttempts) {
        continue;
      }

      let decoded: unknown;
      try {
        decoded = JSON.parse(contents);
      } catch (error) {
        leaveForWriterRecovery('Found a corrupt Bot registry', error);
        return;
      }

      const parsed = parseRegistryFile(decoded);
      if (parsed.kind === 'newer') {
        exposeDefaultOnly();
        loaded = true;
        needsReload = false;
        readOnly = 'permanent';
        loadState = { status: 'unsupported' };
        lastFileStamp = stampStable ? beforeStamp : null;
        log(
          'Bot registry uses a newer unsupported version',
          new Error('Unsupported registry version'),
        );
        return;
      }
      if (parsed.kind === 'corrupt') {
        leaveForWriterRecovery('Found a corrupt Bot registry', parsed.error);
        return;
      }

      records = parsed.records;
      receipts = parsed.receipts;
      loaded = true;
      needsReload = false;
      readOnly = null;
      loadState = { status: 'loaded' };
      lastFileStamp = stampStable ? beforeStamp : null;
      return;
    }
  }

  function leaveForWriterRecovery(message: string, cause: unknown): void {
    exposeDefaultOnly();
    loaded = true;
    needsReload = true;
    readOnly = 'retry';
    lastFileStamp = null;
    lastLoadedUnderLock = false;
    log(message, cause);
  }

  async function cleanOrphanTemporaryFiles(): Promise<void> {
    if (fileSystem.readdir === undefined || fileSystem.unlink === undefined)
      return;
    const directoryPath = dirname(dependencies.filePath);
    let names: string[];
    try {
      names = await fileSystem.readdir(directoryPath);
    } catch (error) {
      log('Could not list Bot registry temporary files', error);
      return;
    }
    for (const name of names) {
      const match = /^\.bots\.json\.(\d+)\.[0-9a-f-]{36}\.tmp$/.exec(name);
      if (match === null || match[1] === String(process.pid)) continue;
      try {
        await fileSystem.unlink(join(directoryPath, name));
      } catch (error) {
        log('Could not remove an abandoned Bot registry temporary file', error);
      }
    }
  }

  function currentTime(): string {
    try {
      return dependencies.now().toISOString();
    } catch (error) {
      log('Could not create a Bot registry timestamp', error);
      throw new BotRegistryError('storage_failed');
    }
  }

  function updatedTimestamp(record: BotRecord, now: string): string {
    try {
      const timestamp = Math.max(
        Date.parse(now),
        Date.parse(record.updatedAt) + 1,
      );
      return new Date(timestamp).toISOString();
    } catch (error) {
      log('Could not create a monotonic Bot registry timestamp', error);
      throw new BotRegistryError('storage_failed');
    }
  }

  function validateReceipt(receipt: BotRegistryReceipt): void {
    if (
      !/^[0-9a-f]{64}$/.test(receipt.scope) ||
      !/^[0-9a-f]{64}$/.test(receipt.fingerprint) ||
      (receipt.legacyScopes !== undefined &&
        receipt.legacyScopes.some((scope) => !/^[0-9a-f]{64}$/.test(scope)))
    ) {
      throw new BotRegistryError('invalid_input');
    }
  }

  function requireExperimentEnabled(): void {
    let enabled: boolean;
    try {
      enabled = dependencies.isEnabled();
    } catch (error) {
      log('Could not evaluate the Bot experiment', error);
      throw new BotRegistryError('storage_failed');
    }
    if (!enabled) throw new BotRegistryError('experiment_off');
  }

  function requireStorageWritable(): void {
    if (readOnly !== null) throw new BotRegistryError('storage_failed');
  }

  async function requirePinsExist(
    projectIds: readonly string[],
  ): Promise<void> {
    for (const projectId of projectIds) {
      if (projectId === APP_ADVISOR_PROJECT_ID || isBotProjectId(projectId)) {
        throw new BotRegistryError('unknown_project');
      }
      const state = await pinProjectState(
        dependencies.projectExists,
        projectId,
        (error) => log('Could not check a Bot pin project', error),
      );
      if (state === 'unchecked') throw new BotRegistryError('storage_failed');
      if (state === 'gone') throw new BotRegistryError('unknown_project');
    }
  }

  /**
   * The stored pins a pins write leaves out but must keep: those to gone
   * projects, which reads hide, so a caller can't keep them. One that can't
   * be checked could be one of those or one the caller unpinned, so the
   * write is refused.
   */
  async function omittedPinsToKeep(
    pins: readonly BotPin[],
    requested: ReadonlySet<string>,
  ): Promise<BotPin[]> {
    const kept: BotPin[] = [];
    for (const pin of pins) {
      if (requested.has(pin.projectId)) continue;
      const state = await pinProjectState(
        dependencies.projectExists,
        pin.projectId,
        (error) => log('Could not check a stored Bot pin project', error),
      );
      if (state === 'unchecked') throw new BotRegistryError('storage_failed');
      if (state === 'gone') kept.push({ ...pin });
    }
    return kept;
  }

  function requireBot(botId: string): BotRecord {
    if (!isBotId(botId)) throw new BotRegistryError('invalid_input');
    const record = records.find((candidate) => candidate.botId === botId);
    if (record === undefined || record.deletedAt !== null) {
      throw new BotRegistryError('unknown_bot');
    }
    return record;
  }

  function requireRevision(revision: number): void {
    if (!Number.isSafeInteger(revision) || revision < 0) {
      throw new BotRegistryError('invalid_input');
    }
  }

  function assertRevision(record: BotRecord, expectedRevision: number): void {
    requireRevision(expectedRevision);
    if (record.revision !== expectedRevision) {
      throw new BotRegistryError('revision_conflict');
    }
  }

  // CAN-10062: no live Bot may answer to another's name, the Orchestrator's
  // "Orchestrator" included (botNameTaken).
  function assertNameAvailable(name: string, exceptBotId?: string): void {
    if (botNameTaken(name, exceptBotId, records))
      throw new BotRegistryError('name_conflict');
  }

  async function persist(
    nextRecords: BotRecord[],
    pendingReceipt?: PendingBotReceipt,
  ): Promise<void> {
    const now = currentTime();
    const cutoff = Date.parse(now) - RECEIPT_MAX_AGE_MS;
    const nextReceipts = receipts.filter(
      (receipt) =>
        Date.parse(receipt.completedAt) >= cutoff &&
        receipt.scope !== pendingReceipt?.scope,
    );
    if (pendingReceipt !== undefined) {
      nextReceipts.push({
        operation: pendingReceipt.operation,
        scope: pendingReceipt.scope,
        fingerprint: pendingReceipt.fingerprint,
        bot: pendingReceipt.bot,
        completedAt: now,
      });
    }
    const boundedReceipts = nextReceipts.slice(-MAX_RECEIPTS);
    const serializedFile = `${JSON.stringify(
      {
        version: registryFileVersion([
          ...nextRecords,
          ...boundedReceipts.map((receipt) => receipt.bot),
        ]),
        bots: nextRecords,
        receipts: boundedReceipts,
      },
      null,
      2,
    )}\n`;
    requireExperimentEnabled();
    requireStorageWritable();
    try {
      await atomicWrite(dependencies.filePath, serializedFile);
    } catch (error) {
      needsReload = true;
      lastFileStamp = null;
      lastLoadedUnderLock = false;
      log('Could not durably write the Bot registry', error);
      throw new BotRegistryError('storage_failed', {
        outcomeUnknown: isStorageOutcomeUnknownError(error),
      });
    }
    records = nextRecords;
    receipts = boundedReceipts;
    loaded = true;
    needsReload = false;
    readOnly = null;
    loadState = { status: 'loaded' };
    lastFileStamp = await currentFileStamp();
    lastLoadedUnderLock = lastFileStamp !== null;
    notifyCommitted();
  }

  async function withMutationLock<T>(operation: () => Promise<T>): Promise<T> {
    if (!useFileLock) return operation();
    try {
      return await withBotRegistryFileLock(dependencies.filePath, operation);
    } catch (error) {
      if (error instanceof BotRegistryError) throw error;
      log('Could not acquire the Bot registry file lock', error);
      throw new BotRegistryError('storage_failed');
    }
  }

  function mutate(
    operationName: BotRegistryMutation,
    receipt: BotRegistryReceipt | undefined,
    validate: () => void,
    operation: () => Promise<BotRecord>,
  ): Promise<BotRecord> {
    return serialize(() =>
      withMutationLock(async () => {
        requireExperimentEnabled();
        await loadIfNeeded({ locked: true });
        requireExperimentEnabled();
        requireStorageWritable();
        if (receipt !== undefined) {
          validateReceipt(receipt);
          const cutoff = Date.parse(currentTime()) - RECEIPT_MAX_AGE_MS;
          const activeReceipts = receipts
            .filter((candidate) => Date.parse(candidate.completedAt) >= cutoff)
            .slice(-MAX_RECEIPTS);
          const existing = activeReceipts.find(
            (candidate) =>
              candidate.scope === receipt.scope ||
              receipt.legacyScopes?.includes(candidate.scope) === true,
          );
          if (existing !== undefined) {
            if (
              existing.operation !== operationName ||
              existing.fingerprint !== receipt.fingerprint
            ) {
              throw new BotRegistryError('key_reused');
            }
            return cloneRecord(existing.bot);
          }
        }
        validate();
        return operation();
      }),
    );
  }

  async function loadWithOptionalFileLock(): Promise<void> {
    if (!useFileLock) {
      await loadIfNeeded({ locked: true });
      return;
    }
    try {
      await withMutationLock(() => loadIfNeeded({ locked: true }));
    } catch (error) {
      leaveForWriterRecovery('Could not lock the Bot registry', error);
    }
  }

  const load = (): Promise<void> => serialize(loadWithOptionalFileLock);
  const store: BotRegistryStore = {
    load,
    loadForRead: (): Promise<void> => serialize(loadForReadIfNeeded),
    createdUnder: (scope: string): Promise<BotId | null> =>
      serialize(async (): Promise<BotId | null> => {
        await loadForReadIfNeeded();
        const cutoff = Date.parse(currentTime()) - RECEIPT_MAX_AGE_MS;
        const found = receipts
          .filter((candidate) => Date.parse(candidate.completedAt) >= cutoff)
          .slice(-MAX_RECEIPTS)
          .find(
            (candidate) =>
              candidate.scope === scope && candidate.operation === 'create',
          );
        return found?.bot.botId ?? null;
      }),
    snapshot: (): readonly BotRecord[] => records.map(cloneRecord),
    onCommitted: (listener: BotRegistryCommitListener): (() => void) => {
      commitListeners.add(listener);
      return (): void => {
        commitListeners.delete(listener);
      };
    },
    create: async (
      input: BotCreateInput,
      receipt?: BotRegistryReceipt,
    ): Promise<BotRecord> => {
      // CAN-10694: owners are read before the lock is taken.
      const evidence = await readBotPinScopeEvidence(
        dependencies.pinScope,
        requestedProjectIds(input.pins),
      );
      return mutate(
        'create',
        receipt,
        (): void => undefined,
        async (): Promise<BotRecord> => {
          const parsedInput = parseCreateInput(input);
          assertNameAvailable(parsedInput.name);
          await requirePinsExist(parsedInput.projectIds);
          const pinnedIds = pinsToSave(
            { kind: 'custom', ownerScope: parsedInput.ownerScope },
            parsedInput.projectIds.map((projectId) => ({ projectId })),
            evidence,
          ).map((pin) => pin.projectId);
          const timestamp = currentTime();
          let botId: BotId;
          try {
            botId = nextBotId();
          } catch (error) {
            log('Could not generate a Bot ID', error);
            throw new BotRegistryError('storage_failed');
          }
          if (records.some((record) => record.botId === botId)) {
            throw new BotRegistryError('storage_failed');
          }
          let primaryChatId: string;
          try {
            primaryChatId = parsePrimaryChatId(nextChatId());
          } catch (error) {
            log('Could not generate a Primary chat ID', error);
            throw new BotRegistryError('storage_failed');
          }
          const candidate: unknown = {
            botId,
            kind: 'custom',
            name: parsedInput.name,
            description: parsedInput.description,
            glyph: parsedInput.glyph,
            pins: pinnedIds.map((projectId) => ({
              projectId,
              pinnedAt: timestamp,
            })),
            showInSidebar: parsedInput.showInSidebar ?? true,
            pinnedToTop: parsedInput.pinnedToTop ?? false,
            primaryChatId,
            primaryRevision: FIRST_PRIMARY_REVISION,
            createdAt: timestamp,
            updatedAt: timestamp,
            revision: 1,
            deletedAt: null,
            ...(parsedInput.ownerScope === undefined
              ? {}
              : { ownerScope: parsedInput.ownerScope }),
          };
          const parsedRecord = BotRecordSchema.safeParse(candidate);
          if (!parsedRecord.success)
            throw new BotRegistryError('invalid_input');
          await persist(
            [...records.map(cloneRecord), parsedRecord.data],
            receipt === undefined
              ? undefined
              : {
                  ...receipt,
                  operation: 'create',
                  bot: parsedRecord.data,
                },
          );
          return cloneRecord(parsedRecord.data);
        },
      );
    },
    update: (
      botId: string,
      expectedRevision: number,
      patch: BotUpdatePatch,
      receipt?: BotRegistryReceipt,
    ): Promise<BotRecord> =>
      mutate(
        'update',
        receipt,
        // CAN-10062: the default Bot's name is the person's to change too.
        (): void => undefined,
        async (): Promise<BotRecord> => {
          const parsedPatch = parseUpdatePatch(patch);
          const record = requireBot(botId);
          assertRevision(record, expectedRevision);
          // CAN-10681: the default Bot belongs to every scope.
          if (record.kind === 'default' && 'ownerScope' in parsedPatch.fields)
            throw new BotRegistryError('invalid_input');
          if (parsedPatch.hasName && parsedPatch.name !== undefined) {
            assertNameAvailable(parsedPatch.name, botId);
          }
          const timestamp = currentTime();
          const updatedAt = updatedTimestamp(record, timestamp);
          const candidate: unknown = {
            ...record,
            ...parsedPatch.fields,
            ...(parsedPatch.unpin === undefined
              ? {}
              : { pins: withoutPins(record.pins, parsedPatch.unpin) }),
            updatedAt,
            revision: record.revision + 1,
          };
          const parsedRecord = BotRecordSchema.safeParse(candidate);
          if (!parsedRecord.success)
            throw new BotRegistryError('invalid_input');
          const nextRecords = records.map((existing) =>
            existing.botId === botId
              ? parsedRecord.data
              : cloneRecord(existing),
          );
          await persist(
            nextRecords,
            receipt === undefined
              ? undefined
              : {
                  ...receipt,
                  operation: 'update',
                  bot: parsedRecord.data,
                },
          );
          return cloneRecord(parsedRecord.data);
        },
      ),
    setPins: async (
      botId: string,
      expectedRevision: number,
      projectIds: readonly string[],
      receipt?: BotRegistryReceipt,
    ): Promise<BotRecord> => {
      // CAN-10694: owners are read before the lock is taken. A kept pin to
      // a gone project isn't among them: its owner is unknown, so it stays.
      // The default Bot keeps every pin, so it needs none.
      const evidence = await readBotPinScopeEvidence(
        botId === APP_ADVISOR_BOT_ID ? undefined : dependencies.pinScope,
        requestedProjectIds(projectIds),
      );
      return mutate(
        'pins.set',
        receipt,
        (): void => undefined,
        async (): Promise<BotRecord> => {
          const parsedProjectIds = parseStringList(projectIds);
          const record = requireBot(botId);
          assertRevision(record, expectedRevision);
          const previousPinnedAt = new Map<string, string>();
          for (const pin of record.pins) {
            previousPinnedAt.set(pin.projectId, pin.pinnedAt);
          }
          // A stored pin the caller sends back stays, whether or not its
          // project can be checked now (CAN-9970). Only a new pin must exist.
          await requirePinsExist(
            parsedProjectIds.filter((id) => !previousPinnedAt.has(id)),
          );
          const timestamp = currentTime();
          const hiddenPins = await omittedPinsToKeep(
            record.pins,
            new Set(parsedProjectIds),
          );
          const updatedAt = updatedTimestamp(record, timestamp);
          // The scope the Bot has with the pins written, never the old ones.
          const pins = pinsToSave(
            record,
            [
              ...parsedProjectIds.map((projectId) => ({
                projectId,
                pinnedAt: previousPinnedAt.get(projectId) ?? timestamp,
              })),
              ...hiddenPins,
            ],
            evidence,
          );
          const candidate: unknown = {
            ...record,
            pins,
            updatedAt,
            revision: record.revision + 1,
          };
          const parsedRecord = BotRecordSchema.safeParse(candidate);
          if (!parsedRecord.success)
            throw new BotRegistryError('invalid_input');
          const nextRecords = records.map((existing) =>
            existing.botId === botId
              ? parsedRecord.data
              : cloneRecord(existing),
          );
          await persist(
            nextRecords,
            receipt === undefined
              ? undefined
              : {
                  ...receipt,
                  operation: 'pins.set',
                  bot: parsedRecord.data,
                },
          );
          return cloneRecord(parsedRecord.data);
        },
      );
    },
    delete: (
      botId: string,
      expectedRevision: number,
      receipt?: BotRegistryReceipt,
    ): Promise<BotRecord> =>
      mutate(
        'delete',
        receipt,
        (): void => {
          if (botId === APP_ADVISOR_BOT_ID) {
            throw new BotRegistryError('default_bot_protected');
          }
        },
        async (): Promise<BotRecord> => {
          const record = requireBot(botId);
          assertRevision(record, expectedRevision);
          const timestamp = currentTime();
          const updatedAt = updatedTimestamp(record, timestamp);
          const candidate: unknown = {
            ...record,
            updatedAt,
            revision: record.revision + 1,
            deletedAt: timestamp,
          };
          const parsedRecord = BotRecordSchema.safeParse(candidate);
          if (!parsedRecord.success)
            throw new BotRegistryError('storage_failed');
          const nextRecords = records.map((existing) =>
            existing.botId === botId
              ? parsedRecord.data
              : cloneRecord(existing),
          );
          await persist(
            nextRecords,
            receipt === undefined
              ? undefined
              : {
                  ...receipt,
                  operation: 'delete',
                  bot: parsedRecord.data,
                },
          );
          return cloneRecord(parsedRecord.data);
        },
      ),
    setPrimary: (
      botId: string,
      expectedPrimaryRevision: number,
      primaryChatId: string,
      assertCanCommit?: () => void,
    ): Promise<BotRecord> =>
      mutate(
        'primary.set',
        undefined,
        (): void => undefined,
        async (): Promise<BotRecord> => {
          const chatId = parsePrimaryChatId(primaryChatId);
          const record = requireBot(botId);
          requireRevision(expectedPrimaryRevision);
          if (
            record.primaryRevision === expectedPrimaryRevision + 1 &&
            record.primaryChatId === chatId
          ) {
            assertCanCommit?.();
            return cloneRecord(record);
          }
          if (record.primaryRevision !== expectedPrimaryRevision) {
            throw new BotRegistryError('revision_conflict');
          }
          const timestamp = currentTime();
          const candidate: unknown = {
            ...record,
            primaryChatId: chatId,
            primaryRevision: record.primaryRevision + 1,
            updatedAt: updatedTimestamp(record, timestamp),
            revision: record.revision + 1,
          };
          const parsedRecord = BotRecordSchema.safeParse(candidate);
          if (!parsedRecord.success)
            throw new BotRegistryError('invalid_input');
          assertCanCommit?.();
          await persist(
            records.map((existing) =>
              existing.botId === botId
                ? parsedRecord.data
                : cloneRecord(existing),
            ),
          );
          return cloneRecord(parsedRecord.data);
        },
      ),
    setArchiveState: (
      botId: string,
      from: BotArchiveLifecycle,
      to: BotArchiveLifecycle,
    ): Promise<BotRecord> =>
      mutate(
        'archive.set',
        undefined,
        (): void => {
          if (botId === APP_ADVISOR_BOT_ID) {
            throw new BotRegistryError('default_bot_protected');
          }
          if (!ARCHIVE_TRANSITIONS.has(`${from}>${to}`)) {
            throw new BotRegistryError('invalid_input');
          }
        },
        async (): Promise<BotRecord> => {
          const record = requireBot(botId);
          if (botArchiveLifecycle(record) !== from) {
            throw new BotRegistryError('archive_in_progress');
          }
          const timestamp = currentTime();
          const candidate: Record<string, unknown> = {
            ...record,
            updatedAt: updatedTimestamp(record, timestamp),
            revision: record.revision + 1,
          };
          if (to === 'active') delete candidate.archive;
          else candidate.archive = { state: to, since: timestamp };
          const parsedRecord = BotRecordSchema.safeParse(candidate);
          if (!parsedRecord.success)
            throw new BotRegistryError('storage_failed');
          await persist(
            records.map((existing) =>
              existing.botId === botId
                ? parsedRecord.data
                : cloneRecord(existing),
            ),
          );
          return cloneRecord(parsedRecord.data);
        },
      ),
    restoreDeleted: (botId: string): Promise<BotRecord> =>
      mutate(
        'delete.restore',
        undefined,
        (): void => {
          if (botId === APP_ADVISOR_BOT_ID) {
            throw new BotRegistryError('default_bot_protected');
          }
          if (!isBotId(botId)) throw new BotRegistryError('invalid_input');
        },
        async (): Promise<BotRecord> => {
          const record = records.find((candidate) => candidate.botId === botId);
          if (record === undefined || record.kind !== 'custom')
            throw new BotRegistryError('unknown_bot');
          if (record.deletedAt === null) return cloneRecord(record);
          const timestamp = currentTime();
          const candidate: Record<string, unknown> = {
            ...record,
            name: restoredBotName(records, record),
            pins: [],
            deletedAt: null,
            updatedAt: updatedTimestamp(record, timestamp),
            revision: record.revision + 1,
          };
          delete candidate.archive;
          const parsedRecord = BotRecordSchema.safeParse(candidate);
          if (!parsedRecord.success)
            throw new BotRegistryError('storage_failed');
          await persist(
            records.map((existing) =>
              existing.botId === botId
                ? parsedRecord.data
                : cloneRecord(existing),
            ),
          );
          return cloneRecord(parsedRecord.data);
        },
      ),
    revertRestoreDeleted: (tombstone: BotRecord): Promise<BotRecord> =>
      mutate(
        'delete.revert',
        undefined,
        (): void => {
          if (tombstone.botId === APP_ADVISOR_BOT_ID) {
            throw new BotRegistryError('default_bot_protected');
          }
          if (tombstone.kind !== 'custom' || tombstone.deletedAt === null)
            throw new BotRegistryError('invalid_input');
        },
        async (): Promise<BotRecord> => {
          const record = records.find(
            (candidate) => candidate.botId === tombstone.botId,
          );
          if (record === undefined) throw new BotRegistryError('unknown_bot');
          if (
            record.deletedAt !== null ||
            record.revision !== tombstone.revision + 1
          )
            return cloneRecord(record);
          const parsedRecord = BotRecordSchema.safeParse({
            ...tombstone,
            updatedAt: updatedTimestamp(record, currentTime()),
            revision: record.revision + 1,
          });
          if (!parsedRecord.success)
            throw new BotRegistryError('storage_failed');
          await persist(
            records.map((existing) =>
              existing.botId === tombstone.botId
                ? parsedRecord.data
                : cloneRecord(existing),
            ),
          );
          return cloneRecord(parsedRecord.data);
        },
      ),
    purgeDeleted: async (
      botId: string,
      expectedDeletedAt: string,
    ): Promise<void> => {
      await serialize(() =>
        withMutationLock(async () => {
          requireExperimentEnabled();
          await loadIfNeeded({ locked: true });
          requireExperimentEnabled();
          requireStorageWritable();
          if (botId === APP_ADVISOR_BOT_ID)
            throw new BotRegistryError('default_bot_protected');
          const record = records.find((candidate) => candidate.botId === botId);
          if (record === undefined) return;
          if (
            record.deletedAt === null ||
            record.deletedAt !== expectedDeletedAt
          )
            throw new BotRegistryError('unknown_bot');
          await persist(
            records
              .filter((existing) => existing.botId !== botId)
              .map(cloneRecord),
          );
        }),
      );
    },
  };
  registryLoadReaders.set(store, (botId, readOnlyFlag) =>
    serialize(async () => {
      if (readOnlyFlag) await loadForReadIfNeeded();
      else await loadWithOptionalFileLock();
      const { status } = loadState;
      if (status === 'unreadable' || status === 'unsupported') {
        return { status, record: null };
      }
      const record = records.find((candidate) => candidate.botId === botId);
      return {
        status,
        record: record === undefined ? null : cloneRecord(record),
      };
    }),
  );
  return store;
}

/** What is known now about a pin's project. */
type PinProjectState = 'present' | 'gone' | 'unchecked';

/**
 * The one place a project lookup becomes a pin's state: a lookup that fails
 * means `unchecked`, never `gone` (CAN-9970).
 */
async function pinProjectState(
  projectExists: (projectId: string) => Promise<boolean>,
  projectId: string,
  onUnchecked: (error: unknown) => void,
): Promise<PinProjectState> {
  try {
    return (await projectExists(projectId)) ? 'present' : 'gone';
  } catch (error) {
    onUnchecked(error);
    return 'unchecked';
  }
}

export interface BotVisibilityDependencies {
  store: Pick<BotRegistryStore, 'loadForRead' | 'snapshot'>;
  isEnabled: () => boolean;
  projectExists: (projectId: string) => Promise<boolean>;
  log?: (message: string) => void;
  /** CAN-10694: pinned projects' owners, for `pinsInScope`; absent: every pin counts. */
  pinScope?: BotPinScopeSource;
}

/**
 * Bots as callers see them. Their pins leave out gone projects only: a
 * caller edits the list it read and saves it whole, so a pin that can't be
 * checked stays in it. `pinnedProjectIds`, a scope hint, has only the
 * projects confirmed now, in the Bot's scope. Behaviour reads pins through
 * `pinsInScope` (CAN-10694): a pin outside the Bot's scope is listed here
 * until the next pin write drops it, but wakes, names and reaches nothing.
 */
export interface BotVisibility {
  readVisibleBots(): Promise<BotRecord[]>;
  readVisibleBot(botId: string): Promise<BotRecord>;
  projectVisible(record: BotRecord): Promise<BotRecord>;
  pinnedProjectIds(botId: string): Promise<string[]>;
  /** The record's pins that count: those in its scope (CAN-10680 rule C). */
  pinsInScope(record: BotRecord): Promise<BotPin[]>;
  memoryBotIds(): Promise<BotId[]>;
}

export function createBotVisibility(
  dependencies: BotVisibilityDependencies,
): BotVisibility {
  function warnUnchecked(warning: { logged: boolean }): void {
    if (warning.logged) return;
    warning.logged = true;
    try {
      dependencies.log?.('[bots] A pinned project could not be checked.');
    } catch {
      // A logging failure must not block visibility checks.
    }
  }

  async function withVisiblePins(
    record: BotRecord,
    warning: { logged: boolean },
  ): Promise<BotRecord> {
    const pins: BotPin[] = [];
    for (const pin of record.pins) {
      const state = await pinProjectState(
        dependencies.projectExists,
        pin.projectId,
        () => warnUnchecked(warning),
      );
      if (state !== 'gone') pins.push(pin);
    }
    return { ...record, pins };
  }

  async function readVisibleBots(): Promise<BotRecord[]> {
    await dependencies.store.loadForRead();
    const enabled = dependencies.isEnabled();
    const records = dependencies.store
      .snapshot()
      .filter(
        (record) =>
          record.deletedAt === null &&
          (enabled || record.botId === APP_ADVISOR_BOT_ID),
      );
    const visible: BotRecord[] = [];
    const warning = { logged: false };
    for (const record of records)
      visible.push(await withVisiblePins(record, warning));
    return dependencies.isEnabled()
      ? visible
      : visible
          .filter((record) => record.botId === APP_ADVISOR_BOT_ID)
          .map((record) => ({ ...record, primaryChatId: null }));
  }

  async function readVisibleBot(botId: string): Promise<BotRecord> {
    const record = (await readVisibleBots()).find((bot) => bot.botId === botId);
    if (!record) throw new BotRegistryError('unknown_bot');
    return record;
  }

  function projectVisible(record: BotRecord): Promise<BotRecord> {
    return withVisiblePins(record, { logged: false });
  }

  async function pinsInScope(record: BotRecord): Promise<BotPin[]> {
    // The default Bot belongs to every scope: no owner reads.
    if (record.kind === 'default') return [...record.pins];
    const evidence = await readBotPinScopeEvidence(
      dependencies.pinScope,
      record.pins.map((pin) => pin.projectId),
    );
    return pinsInOwnScope(record, record.pins, evidence);
  }

  async function pinnedProjectIds(botId: string): Promise<string[]> {
    if (!dependencies.isEnabled()) return [];
    try {
      const confirmed: string[] = [];
      for (const { projectId } of await pinsInScope(
        await readVisibleBot(botId),
      )) {
        const state = await pinProjectState(
          dependencies.projectExists,
          projectId,
          () => undefined,
        );
        if (state === 'present') confirmed.push(projectId);
      }
      return confirmed;
    } catch {
      return [];
    }
  }

  async function memoryBotIds(): Promise<BotId[]> {
    if (!dependencies.isEnabled()) return [];
    const bots = await readVisibleBots();
    return dependencies.isEnabled() ? bots.map((bot) => bot.botId) : [];
  }

  return {
    readVisibleBots,
    readVisibleBot,
    projectVisible,
    pinnedProjectIds,
    pinsInScope,
    memoryBotIds,
  };
}

const TRUSTED_LOCAL_DESKTOP_PRINCIPALS = new Set([
  'desktop-owner',
  'local-user',
  'local-desktop-user',
  'local-desktop-renderer:main',
  'local-desktop-renderer:app-advisor',
]);

const LEGACY_PLACEMENT_DESKTOP_PRINCIPALS = [
  'local-desktop-renderer:main',
  'local-desktop-renderer:app-advisor',
] as const;

export interface BotReceiptContext {
  readonly caller: {
    readonly principalId: string;
    readonly interfaceKind: string;
  };
  readonly metadata: {
    readonly idempotencyKey?: string;
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * True when the caller is one of Electron main's / core-daemon's trusted local
 * desktop principals (shared between `core-daemon` and desktop in-process
 * fallback so idempotency receipts stay byte-identical across routes).
 */
export function isTrustedLocalDesktopBotCaller(
  context: Pick<BotReceiptContext, 'caller'>,
): boolean {
  const { principalId, interfaceKind } = context.caller;
  return (
    (interfaceKind === 'desktop' || interfaceKind === 'daemon') &&
    TRUSTED_LOCAL_DESKTOP_PRINCIPALS.has(principalId)
  );
}

/** The principal every trusted local desktop caller's receipts are kept under. */
export const LOCAL_DESKTOP_RECEIPT_PRINCIPAL = 'local-desktop-user';

/** A keyed write's receipt scope: one per principal and idempotency key. */
export function botRegistryReceiptScope(
  principal: string,
  key: string,
): string {
  return sha256(`${principal}\0${key}`);
}

/**
 * Canonical idempotency receipt for a keyed Bot registry write, shared between
 * `@canopy/core-runtime/node/bots/module` and desktop's `core-bots-adapter`.
 */
export function buildBotRegistryReceipt(
  context: BotReceiptContext,
  params: { readonly _meta: unknown },
  operation?: 'core.bots.placement.update' | 'core.bots.placement.pins.set',
): BotRegistryReceipt | undefined {
  const idempotencyKey = context.metadata.idempotencyKey;
  if (idempotencyKey === undefined) return undefined;
  const key =
    operation === undefined
      ? idempotencyKey
      : `${operation}\0${idempotencyKey}`;
  const trustedLocal = isTrustedLocalDesktopBotCaller(context);
  const principal = trustedLocal
    ? LOCAL_DESKTOP_RECEIPT_PRINCIPAL
    : context.caller.principalId;
  const legacyScopes =
    operation !== undefined && trustedLocal
      ? LEGACY_PLACEMENT_DESKTOP_PRINCIPALS.map((legacyPrincipal) =>
          sha256(`${legacyPrincipal}\0${key}`),
        )
      : undefined;
  const { _meta: metadata, ...replayed } = params;
  void metadata;
  return {
    scope: botRegistryReceiptScope(principal, key),
    fingerprint: sha256(stableStringify(replayed) ?? 'null'),
    ...(legacyScopes === undefined ? {} : { legacyScopes }),
  };
}

/**
 * What a Bot chat's provider session started with, kept across app restarts
 * (BOTS-25 phase 02c, R7-D02): only for a session that started with the
 * memory tools, and only once its provider session ID is known. One
 * JSON file beside the Bot registry, written atomically by this store alone,
 * serialized in process. It holds no memory, prompt or message.
 */
const SESSIONS_VERSION = 1;
/** Older records go first; a deleted chat's record ages out here. */
const MAX_BOT_CHAT_MEMORY_SESSIONS = 200;

export interface StoredBotChatMemorySession {
  chatId: string;
  projectId: string;
  /** The provider session (Claude session or Codex thread) it belongs to. */
  providerSessionId: string;
  memoryOn: boolean;
  executionHarness: 'claude' | 'codex';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStoredSession(value: unknown): StoredBotChatMemorySession | null {
  if (!isPlainRecord(value)) return null;
  const keys = Object.keys(value);
  if (
    keys.length !== 5 ||
    typeof value.chatId !== 'string' ||
    value.chatId.length === 0 ||
    typeof value.projectId !== 'string' ||
    value.projectId.length === 0 ||
    typeof value.providerSessionId !== 'string' ||
    value.providerSessionId.length === 0 ||
    typeof value.memoryOn !== 'boolean' ||
    (value.executionHarness !== 'claude' && value.executionHarness !== 'codex')
  ) {
    return null;
  }
  return {
    chatId: value.chatId,
    projectId: value.projectId,
    providerSessionId: value.providerSessionId,
    memoryOn: value.memoryOn,
    executionHarness: value.executionHarness,
  };
}

function parseSessionsFile(
  value: unknown,
): StoredBotChatMemorySession[] | null {
  if (!isPlainRecord(value)) return null;
  const keys = Object.keys(value);
  if (
    keys.length !== 2 ||
    value.version !== SESSIONS_VERSION ||
    !Array.isArray(value.sessions)
  ) {
    return null;
  }
  const parsed: StoredBotChatMemorySession[] = [];
  for (const item of value.sessions) {
    const session = parseStoredSession(item);
    if (session === null) return null;
    parsed.push(session);
  }
  return parsed;
}

export interface BotChatMemorySessionStore {
  /** The chat's stored record; undefined when none or unreadable. */
  read(chatId: string): Promise<StoredBotChatMemorySession | undefined>;
  /** Stores the record, replacing the chat's earlier one. */
  put(session: StoredBotChatMemorySession): Promise<void>;
  /** Removes the chat's record when it has one. */
  remove(chatId: string): Promise<void>;
}

export interface BotChatMemorySessionStoreDependencies {
  filePath: () => string;
  log: (message: string, error: unknown) => void;
  writeAtomically?: (filePath: string, contents: string) => Promise<void>;
}

export function createBotChatMemorySessionStore(
  dependencies: BotChatMemorySessionStoreDependencies,
): BotChatMemorySessionStore {
  const atomicWrite =
    dependencies.writeAtomically ??
    ((filePath: string, contents: string): Promise<void> =>
      writeBotFileAtomically(filePath, contents, {
        mode: 0o600,
        durable: true,
      }));

  let sessions: StoredBotChatMemorySession[] | null = null;
  let futureVersion = false;
  let queue: Promise<void> = Promise.resolve();

  function log(message: string, error: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {
      // Logging must not change what is stored.
    }
  }

  async function load(): Promise<StoredBotChatMemorySession[]> {
    if (sessions !== null) return sessions;
    let text: string;
    try {
      text = await readFile(dependencies.filePath(), 'utf8');
    } catch (error) {
      if (lockErrorCode(error) !== 'ENOENT') throw error;
      sessions = [];
      return sessions;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      log('Bot chat memory sessions are not valid JSON; starting empty', error);
      sessions = [];
      return sessions;
    }
    if (
      typeof raw === 'object' &&
      raw !== null &&
      'version' in raw &&
      typeof raw.version === 'number' &&
      raw.version > SESSIONS_VERSION
    ) {
      futureVersion = true;
      sessions = [];
      return sessions;
    }
    const parsed = parseSessionsFile(raw);
    if (parsed === null) {
      log(
        'Bot chat memory sessions are invalid; starting empty',
        new Error('Invalid Bot chat memory sessions file'),
      );
    }
    sessions = parsed ?? [];
    return sessions;
  }

  function serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function save(next: StoredBotChatMemorySession[]): Promise<void> {
    if (futureVersion) return;
    try {
      await atomicWrite(
        dependencies.filePath(),
        `${JSON.stringify({ version: SESSIONS_VERSION, sessions: next }, null, 2)}\n`,
      );
      sessions = next;
    } catch (error) {
      sessions = null;
      throw error;
    }
  }

  return {
    read: (chatId) =>
      serialized(async () => {
        try {
          const current = await load();
          return futureVersion
            ? undefined
            : current.find((session) => session.chatId === chatId);
        } catch (error) {
          log('Could not read Bot chat memory sessions', error);
          return undefined;
        }
      }),
    put: (session) =>
      serialized(async () => {
        const current = await load();
        const next = [
          ...current.filter((stored) => stored.chatId !== session.chatId),
          session,
        ].slice(-MAX_BOT_CHAT_MEMORY_SESSIONS);
        await save(next);
      }),
    remove: (chatId) =>
      serialized(async () => {
        const current = await load();
        if (!current.some((stored) => stored.chatId === chatId)) return;
        await save(current.filter((stored) => stored.chatId !== chatId));
      }),
  };
}

/** Installs the whole file atomically and durably, with the given mode. */
export type PendingImportStoreWriter = (
  filePath: string,
  data: string,
  options: { readonly mode: number },
) => Promise<void>;

export interface FilePendingImportStoreDependencies {
  /** `bot-imports-pending.json`, resolved on every read and write. */
  readonly filePath: () => string;
  readonly writeAtomically: PendingImportStoreWriter;
  readonly now?: () => number;
}

/**
 * A record this version can't read is dropped: the next Add starts over.
 * Rule W′: a record from before the content baseline (it carries only the
 * per-process `instructionsRevision`) resumes with no baseline, so the next
 * Add reads one now and writes the shared instructions; it never skips them.
 */
function readPendingImport(value: unknown): PendingImport | null {
  if (!isRecord(value)) return null;
  const {
    importKey,
    attempt,
    contentHash,
    accountDigest,
    botId,
    provenanceChecked,
    instructionsBaseline = null,
    instructionsSaved,
  } = value;
  if (
    typeof importKey !== 'string' ||
    typeof attempt !== 'number' ||
    !Number.isInteger(attempt) ||
    attempt < 1 ||
    typeof contentHash !== 'string' ||
    typeof accountDigest !== 'string' ||
    typeof provenanceChecked !== 'boolean' ||
    (instructionsBaseline !== null &&
      typeof instructionsBaseline !== 'string') ||
    typeof instructionsSaved !== 'boolean' ||
    (botId !== null && (typeof botId !== 'string' || !isBotId(botId)))
  )
    return null;
  return {
    importKey,
    attempt,
    contentHash,
    accountDigest,
    botId,
    provenanceChecked,
    instructionsBaseline,
    instructionsSaved,
  };
}

/**
 * CAN-9652 Rule R: receipts are kept seven days, at most the newest 256, the
 * same bounds as the Bot registry's own create receipts. A lost reply is
 * replayed by its caller within seconds or minutes; a week of Adds is far
 * fewer than 256.
 */
const IMPORT_RECEIPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_IMPORT_RECEIPTS = 256;

interface StoredImportReceipt extends ImportReceipt {
  readonly finishedAt: string;
}

interface PendingImportFile {
  readonly imports: Record<string, PendingImport>;
  /** By request key; a Map, so no key reaches an object prototype. */
  readonly receipts: Map<string, StoredImportReceipt>;
}

function readImportReceipt(value: unknown): StoredImportReceipt | null {
  if (!isRecord(value)) return null;
  const { botId, accountDigest, shareKey, finishedAt } = value;
  if (
    typeof botId !== 'string' ||
    !isBotId(botId) ||
    typeof accountDigest !== 'string' ||
    typeof shareKey !== 'string' ||
    typeof finishedAt !== 'string' ||
    Number.isNaN(Date.parse(finishedAt))
  )
    return null;
  return { botId, accountDigest, shareKey, finishedAt };
}

/** Rule R: drops receipts past their age, then all but the newest 256. */
function liveImportReceipts(
  receipts: ReadonlyMap<string, StoredImportReceipt>,
  now: number,
): Map<string, StoredImportReceipt> {
  return new Map(
    [...receipts]
      .filter(
        ([, receipt]) =>
          now - Date.parse(receipt.finishedAt) < IMPORT_RECEIPT_MAX_AGE_MS,
      )
      .sort(
        ([, a], [, b]) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt),
      )
      .slice(0, MAX_IMPORT_RECEIPTS),
  );
}

/**
 * The file store behind shared Bot imports (`bot-imports-pending.json`):
 * owner-only, one writer per store, each change reading, editing and
 * installing the whole file in turn.
 */
export function createFilePendingImportStore({
  filePath,
  writeAtomically,
  now = Date.now,
}: FilePendingImportStoreDependencies): PendingImportStore {
  const readFileState = async (): Promise<PendingImportFile> => {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(filePath(), 'utf8'));
    } catch (error) {
      if (lockErrorCode(error) === 'ENOENT')
        return { imports: {}, receipts: new Map() };
      // An unreadable file must not block every later Add. The file is
      // written atomically, so only outside damage makes it unparsable.
      if (error instanceof SyntaxError)
        return { imports: {}, receipts: new Map() };
      throw error;
    }
    const imports: Record<string, PendingImport> = {};
    const receipts = new Map<string, StoredImportReceipt>();
    if (isRecord(raw) && isRecord(raw.imports))
      for (const [shareKey, value] of Object.entries(raw.imports)) {
        const pending = readPendingImport(value);
        if (pending !== null) imports[shareKey] = pending;
      }
    if (isRecord(raw) && isRecord(raw.receipts))
      for (const [requestKey, value] of Object.entries(raw.receipts)) {
        const receipt = readImportReceipt(value);
        if (receipt !== null) receipts.set(requestKey, receipt);
      }
    return { imports, receipts: liveImportReceipts(receipts, now()) };
  };

  let writes: Promise<unknown> = Promise.resolve();
  const change = (edit: (file: PendingImportFile) => void): Promise<void> => {
    const run = async (): Promise<void> => {
      const file = await readFileState();
      edit(file);
      await writeAtomically(
        filePath(),
        `${JSON.stringify(
          {
            version: 1,
            imports: file.imports,
            receipts: Object.fromEntries(
              liveImportReceipts(file.receipts, now()),
            ),
          },
          null,
          2,
        )}\n`,
        // Owner-only, as storage-ownership.yaml declares for this store.
        { mode: 0o600 },
      );
    };
    const next = writes.then(run, run);
    writes = next.catch(() => undefined);
    return next;
  };

  return {
    get: async (shareKey) => (await readFileState()).imports[shareKey] ?? null,
    put: (shareKey, pending) =>
      change(({ imports }) => {
        imports[shareKey] = pending;
      }),
    remove: (shareKey) =>
      change(({ imports }) => {
        delete imports[shareKey];
      }),
    receipt: async (requestKey) => {
      const receipt = (await readFileState()).receipts.get(requestKey);
      if (receipt === undefined) return null;
      const { botId, accountDigest, shareKey } = receipt;
      return { botId, accountDigest, shareKey };
    },
    finish: (shareKey, requestKey, receipt) =>
      change(({ imports, receipts }) => {
        delete imports[shareKey];
        receipts.set(requestKey, {
          ...receipt,
          finishedAt: new Date(now()).toISOString(),
        });
      }),
  };
}

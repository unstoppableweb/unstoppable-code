import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  BOT_ALWAYS_ALLOW_VERSION,
  BOT_ALWAYS_ALLOW_WRITERS,
  BOT_CHANGE_UNDO_BOTS_ONLY_VERSION,
  BOT_CHANGE_UNDO_VERSION,
  BOT_PROPOSAL_MAX_NOTICES,
  BOT_PROPOSAL_REFUSAL_REASONS,
  BotAlwaysAllowFileSchema,
  BotChangeUndoFileSchema,
  BotProposalChangeSchema,
  BotProposalFileSchema,
  BotProposalIdSchema,
  BotProposalNoticeIdSchema,
  BotWakeCheckChangeSchema,
  type BotAlwaysAllowWriter,
  type BotChangeUndoEntry,
  type BotProposalChange,
  type BotProposalChangeRequest,
  type BotProposalRecord,
  type BotProposalRefusalReason,
  type BotProposer,
  type BotRoutineUndoEntry,
  type BotWakeCheckChange,
  type BotWakeCheckRequest,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import { isStorageOutcomeUnknownError } from '../../storage/outcome-unknown';
import {
  BOT_CHANGE_UNDO_FILE,
  liveBotUndoEntries,
  liveRoutineUndoEntries,
} from './change-undo';
import {
  renameBotFile,
  renameBotFileWith,
  withBotRegistryFileLock,
  writeBotFileAtomically,
} from './registry-store';

/**
 * Bot proposals (CAN-8128): changes an agent proposed with bots.propose that
 * the person accepts or declines. One single-owner JSON file beside the Bot
 * registry, written atomically by this store alone, serialized in process.
 */
const PROPOSALS_VERSION = 1;
/**
 * Rule V (CAN-9816): a file holding a kind of change older builds don't
 * know (a wake check) is written under this version, so those builds take
 * their newer-version path and keep the file intact instead of setting it
 * aside. Both versions are read; a file without such a change stays at 1.
 */
const PROPOSALS_WAKE_CHECK_VERSION = 2;
/**
 * Rule V again (CAN-9952): a file holding a new Bot's brief, in a draft or
 * as a record's delivery state, is written under this version, with or
 * without a wake check. All three versions are read.
 */
const PROPOSALS_BRIEF_VERSION = 3;
/** Rule V again (CAN-9969): while a record says what part was saved. */
const PROPOSALS_SAVED_PART_VERSION = 4;
/** Closed proposals are kept this long, for idempotent answers. */
const CLOSED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CLOSED_PROPOSALS = 200;
const ALWAYS_ALLOW_FILE = 'bot-always-allow.json';

export {
  BOT_ALWAYS_ALLOW_WRITERS,
  BOT_PROPOSAL_MAX_NOTICES,
  BOT_PROPOSAL_REFUSAL_REASONS,
  BotProposalIdSchema,
  BotProposalNoticeIdSchema,
  BotWakeCheckChangeSchema,
  type BotAlwaysAllowWriter,
  type BotProposalChange,
  type BotProposalChangeRequest,
  type BotProposalRecord,
  type BotProposalRefusalReason,
  type BotProposer,
  type BotWakeCheckChange,
  type BotWakeCheckRequest,
};

/** Narrows an agent's parsed change to the registry's ID types. */
export function parseBotProposalChange(
  value: unknown,
): BotProposalChange | null {
  const parsed = BotProposalChangeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export type BotProposalNotice = NonNullable<
  BotProposalRecord['notices']
>[number];

export type BotProposalFailure =
  | 'experiment_off'
  | 'not_found'
  | 'accepted'
  | 'declined'
  | 'expired'
  | 'accept_in_progress'
  | 'quota_exceeded'
  | 'idempotency_conflict'
  | 'chat_state_unavailable'
  | 'unknown_bot'
  | 'name_conflict'
  | 'invalid_input'
  | 'unknown_project'
  | 'default_bot_protected'
  | 'revision_conflict'
  | 'instructions_changed'
  | 'instructions_too_long'
  | 'unknown_routine'
  | 'not_own_routine'
  | 'routine_changed'
  | 'wake_check_secret'
  /** Rule D: invisible or bidirectional characters in the command. */
  | 'wake_check_invisible'
  /** Rule V′: empty or only whitespace; only null removes a check. */
  | 'wake_check_blank'
  | 'wake_check_too_long'
  | 'wake_check_unchanged'
  /** CAN-9960: the proposing turn was stopped; nothing was written. */
  | 'turn_stopped'
  /** CAN-9953: a later edit changed what undo would restore; kept. */
  | 'undo_changed'
  /** CAN-9953: too old, or its Bot, project or name is no longer there. */
  | 'undo_gone'
  | 'storage_failed';

export class BotProposalError extends Error {
  /** True when a Bot or proposal write may have landed before it failed. */
  readonly outcomeUnknown: boolean;
  /** A `revision_conflict` at propose time: the Bot's revision now (CAN-8702). */
  readonly currentRevision: number | null;

  constructor(
    readonly reason: BotProposalFailure,
    options: {
      readonly outcomeUnknown?: boolean;
      readonly currentRevision?: number;
    } = {},
  ) {
    super(reason);
    this.name = 'BotProposalError';
    this.outcomeUnknown = options.outcomeUnknown ?? false;
    this.currentRevision = options.currentRevision ?? null;
  }
}

/**
 * Raised at the daemon write boundary when the caller's revocable desktop
 * Bot-effect admission was revoked before the proposal was recorded or
 * standing-applied.
 */
export class BotProposalAdmissionError extends Error {
  constructor(
    readonly code: string,
    readonly detailMessage: string,
  ) {
    super(detailMessage);
    this.name = 'BotProposalAdmissionError';
  }
}

export interface BotProposalTransaction {
  /** Current proposals, with lapsed ones already marked expired. */
  readonly records: readonly BotProposalRecord[];
  /**
   * CAN-9953: the person's Always allow switch, read with the proposals so
   * one transaction decides on one value. False when its file is missing,
   * unreadable, corrupt or newer.
   */
  readonly alwaysAllow: boolean;
  /** False while its file is unreadable or newer, so it can't be set. */
  readonly alwaysAllowWritable: boolean;
  /**
   * Durably sets the switch. Refused while Bots are off or while its file
   * is unreadable or newer. Only the person's routes call it.
   */
  setAlwaysAllow(enabled: boolean, by: BotAlwaysAllowWriter): Promise<void>;
  /** CAN-9953: card-free changes that can be, or were, undone. */
  readonly undoEntries: readonly BotChangeUndoEntry[];
  /** False while their file can't be read, so none shows up above. */
  readonly undoReadable: boolean;
  /** Durably replaces them, less the ones that lapsed. */
  writeUndoEntries(next: readonly BotChangeUndoEntry[]): Promise<void>;
  /** The same for a Bot's routine changes, kept in the same file. */
  readonly routineUndoEntries: readonly BotRoutineUndoEntry[];
  writeRoutineUndoEntries(next: readonly BotRoutineUndoEntry[]): Promise<void>;
  readonly now: Date;
  /** Durably replaces every proposal; refused while Bots are off. */
  write(next: readonly BotProposalRecord[]): Promise<void>;
}

export interface BotProposalStore {
  /** Runs `operation` alone: no other read or write of the file interleaves. */
  run<T>(operation: (tx: BotProposalTransaction) => Promise<T>): Promise<T>;
  /**
   * CAN-9953: the Always allow switch's stored revision while it is on, or
   * null: off, or a file that is missing, unreadable, corrupt or newer. Reads
   * the file alone, without this store's queue or lock, so a caller holding
   * the routines' queue can ask (a write replaces the file whole).
   */
  alwaysAllowRevision(): Promise<number | null>;
}

export interface BotProposalStoreDependencies {
  filePath: string;
  now: () => Date;
  isEnabled: () => boolean;
  log: (message: string, error: unknown) => void;
  readFile?: (filePath: string) => Promise<string>;
  rename?: (oldPath: string, newPath: string) => Promise<void>;
  writeAtomically?: (filePath: string, contents: string) => Promise<void>;
  syncDirectory?: (directoryPath: string) => Promise<void>;
}

/** The lowest version whose readers know every record in the file (Rule V). */
function proposalsFileVersion(records: readonly BotProposalRecord[]): number {
  if (records.some((record) => record.saved !== undefined))
    return PROPOSALS_SAVED_PART_VERSION;
  if (
    records.some(
      (record) =>
        (record.brief !== undefined && record.brief !== null) ||
        (record.change.kind === 'create' &&
          record.change.draft.brief !== undefined),
    )
  )
    return PROPOSALS_BRIEF_VERSION;
  return records.some((record) => record.change.kind === 'wake_check')
    ? PROPOSALS_WAKE_CHECK_VERSION
    : PROPOSALS_VERSION;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

/**
 * Lapses open proposals past their expiry (unless an accept already started)
 * and drops closed ones older than the retention window, newest kept.
 */
function normalize(
  records: readonly BotProposalRecord[],
  now: Date,
): BotProposalRecord[] {
  const nowMs = now.getTime();
  const swept = records.map((record) =>
    record.state === 'open' &&
    record.acceptStartedAt === null &&
    Date.parse(record.expiresAt) <= nowMs
      ? { ...record, state: 'expired' as const, closedAt: record.expiresAt }
      : record,
  );
  const closed = swept
    .filter(
      (record) =>
        record.state !== 'open' &&
        Date.parse(record.closedAt ?? record.createdAt) >=
          nowMs - CLOSED_RETENTION_MS,
    )
    .slice(-MAX_CLOSED_PROPOSALS);
  const kept = new Set(closed.map((record) => record.proposalId));
  return swept.filter(
    (record) => record.state === 'open' || kept.has(record.proposalId),
  );
}

export function createBotProposalStore(
  dependencies: BotProposalStoreDependencies,
): BotProposalStore {
  const read =
    dependencies.readFile ??
    ((filePath: string): Promise<string> => readFile(filePath, 'utf8'));
  const injectedRename = dependencies.rename;
  const move = injectedRename
    ? (oldPath: string, newPath: string): Promise<void> =>
        renameBotFileWith(injectedRename, oldPath, newPath)
    : renameBotFile;
  const atomicWrite =
    dependencies.writeAtomically ??
    ((filePath: string, contents: string): Promise<void> =>
      writeBotFileAtomically(filePath, contents, {
        mode: 0o600,
        durable: true,
        syncDirectory: dependencies.syncDirectory,
      }));

  const useFileLock =
    dependencies.readFile === undefined &&
    dependencies.rename === undefined &&
    dependencies.writeAtomically === undefined;

  let records: BotProposalRecord[] = [];
  let loaded = false;
  // 'retry': unreadable now, reread next time. 'permanent': a newer version.
  let readOnly: 'retry' | 'permanent' | null = null;
  let lastFileStamp: string | null = null;
  let queue: Promise<void> = Promise.resolve();

  async function currentFileStamp(
    targetPath = dependencies.filePath,
  ): Promise<string | null> {
    if (!useFileLock) return null;
    try {
      const info = await stat(targetPath);
      return `${info.ino}:${info.size}:${info.mtimeMs}`;
    } catch (error) {
      return errorCode(error) === 'ENOENT' ? 'ENOENT' : null;
    }
  }

  async function changedOnDisk(
    path: string,
    lastStamp: string | null,
  ): Promise<boolean> {
    if (!useFileLock) return false;
    const stamp = await currentFileStamp(path);
    return stamp === null || stamp !== lastStamp;
  }

  async function withCrossProcessLock<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    if (!useFileLock) return operation();
    try {
      return await withBotRegistryFileLock(dependencies.filePath, operation);
    } catch (error) {
      if (
        error instanceof BotProposalError ||
        error instanceof BotProposalAdmissionError
      )
        throw error;
      log('Could not acquire Bot proposals file lock', error);
      throw new BotProposalError('storage_failed');
    }
  }

  function log(message: string, error: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {
      // Logging must not change whether a write is safe.
    }
  }

  function requireEnabled(): void {
    let enabled: boolean;
    try {
      enabled = dependencies.isEnabled();
    } catch (error) {
      log('Could not evaluate the Bot experiment', error);
      throw new BotProposalError('storage_failed');
    }
    if (!enabled) throw new BotProposalError('experiment_off');
  }

  async function load(): Promise<void> {
    if (
      readOnly === 'permanent' ||
      (loaded &&
        readOnly === null &&
        !(await changedOnDisk(dependencies.filePath, lastFileStamp)))
    )
      return;
    let contents: string;
    try {
      contents = await read(dependencies.filePath);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        records = [];
        loaded = true;
        readOnly = null;
        lastFileStamp = 'ENOENT';
        return;
      }
      records = [];
      readOnly = 'retry';
      lastFileStamp = null;
      log('Could not read Bot proposals', error);
      return;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(contents);
    } catch {
      decoded = undefined;
    }
    const version: unknown =
      typeof decoded === 'object' && decoded !== null && 'version' in decoded
        ? decoded.version
        : undefined;
    if (typeof version === 'number' && version > PROPOSALS_SAVED_PART_VERSION) {
      records = [];
      readOnly = 'permanent';
      lastFileStamp = await currentFileStamp();
      log('Bot proposals use a newer version', new Error(String(version)));
      return;
    }
    const parsed = BotProposalFileSchema.safeParse(decoded);
    if (parsed.success) {
      records = parsed.data.proposals;
      loaded = true;
      readOnly = null;
      lastFileStamp = await currentFileStamp();
      return;
    }
    // A corrupt file is set aside; proposals are disposable, Bots are not.
    try {
      const quarantine = join(
        dirname(dependencies.filePath),
        `bot-proposals.corrupt-${dependencies.now().getTime()}.json`,
      );
      await move(dependencies.filePath, quarantine);
      log('Set aside corrupt Bot proposals', parsed.error);
      records = [];
      loaded = true;
      readOnly = null;
      lastFileStamp = 'ENOENT';
    } catch (error) {
      records = [];
      readOnly = 'retry';
      lastFileStamp = null;
      log('Could not set aside corrupt Bot proposals', error);
    }
  }

  /**
   * A small versioned file beside the proposals (CAN-9953), read and written
   * only inside `run`. Missing, unreadable, corrupt or newer reads as null;
   * a corrupt one is set aside, and one that can't be read or is newer is
   * never written over.
   */
  function sideFile<T>(
    name: string,
    label: string,
    version: number,
    schema: {
      safeParse(
        contents: unknown,
      ): { success: true; data: T } | { success: false };
    },
  ): {
    load(): Promise<void>;
    readonly value: T | null;
    readonly writable: boolean;
    write(next: T): Promise<void>;
  } {
    const path = join(dirname(dependencies.filePath), name);
    let value: T | null = null;
    let fileLoaded = false;
    let fileReadOnly: 'retry' | 'permanent' | null = null;
    let lastStamp: string | null = null;
    return {
      get value(): T | null {
        return value;
      },
      get writable(): boolean {
        return fileReadOnly === null;
      },
      async load(): Promise<void> {
        // A newer build's file is read again too once it changed, so this
        // never differs for long from `alwaysAllowRevision`.
        if (
          (fileReadOnly === 'permanent' ||
            (fileLoaded && fileReadOnly === null)) &&
          !(await changedOnDisk(path, lastStamp))
        )
          return;
        value = null;
        let contents: string;
        try {
          contents = await read(path);
        } catch (error) {
          if (errorCode(error) === 'ENOENT') {
            fileLoaded = true;
            fileReadOnly = null;
            lastStamp = 'ENOENT';
            return;
          }
          fileReadOnly = 'retry';
          lastStamp = null;
          log(`Could not read ${label}`, error);
          return;
        }
        let decoded: unknown;
        try {
          decoded = JSON.parse(contents);
        } catch {
          decoded = undefined;
        }
        const found: unknown =
          typeof decoded === 'object' &&
          decoded !== null &&
          'version' in decoded
            ? decoded.version
            : undefined;
        if (typeof found === 'number' && found > version) {
          fileReadOnly = 'permanent';
          lastStamp = await currentFileStamp(path);
          log(`A newer version wrote ${label}`, new Error(String(found)));
          return;
        }
        const parsed = schema.safeParse(decoded);
        if (parsed.success) {
          value = parsed.data;
          fileLoaded = true;
          fileReadOnly = null;
          lastStamp = await currentFileStamp(path);
          return;
        }
        try {
          await move(
            path,
            path.replace(
              /\.json$/,
              `.corrupt-${dependencies.now().getTime()}.json`,
            ),
          );
          // Not the parse error: it may quote what the file holds.
          log(`Set aside ${label}: the file was corrupt`, undefined);
          fileLoaded = true;
          fileReadOnly = null;
          lastStamp = 'ENOENT';
        } catch (error) {
          fileReadOnly = 'retry';
          lastStamp = null;
          log(`Could not set aside ${label}: the file is corrupt`, error);
        }
      },
      async write(next): Promise<void> {
        requireEnabled();
        if (fileReadOnly !== null) throw new BotProposalError('storage_failed');
        try {
          await atomicWrite(path, `${JSON.stringify(next, null, 2)}\n`);
        } catch (error) {
          fileLoaded = false;
          lastStamp = null;
          log(`Could not durably write ${label}`, error);
          throw new BotProposalError('storage_failed', {
            outcomeUnknown: isStorageOutcomeUnknownError(error),
          });
        }
        value = next;
        lastStamp = await currentFileStamp(path);
      },
    };
  }

  const alwaysAllow = sideFile(
    ALWAYS_ALLOW_FILE,
    'the Always allow setting',
    BOT_ALWAYS_ALLOW_VERSION,
    BotAlwaysAllowFileSchema,
  );
  const undoFile = sideFile(
    BOT_CHANGE_UNDO_FILE,
    'Bot change undo data',
    BOT_CHANGE_UNDO_VERSION,
    BotChangeUndoFileSchema,
  );

  return {
    run<T>(operation: (tx: BotProposalTransaction) => Promise<T>): Promise<T> {
      const attempt = (): Promise<T> =>
        withCrossProcessLock(async (): Promise<T> => {
          requireEnabled();
          await load();
          await alwaysAllow.load();
          await undoFile.load();
          const now = dependencies.now();
          const current = normalize(records, now);
          let view: readonly BotProposalRecord[] = current;
          const liveUndo = (
            entries: readonly BotChangeUndoEntry[],
          ): BotChangeUndoEntry[] =>
            liveBotUndoEntries(
              entries,
              new Set(view.map((record) => record.proposalId)),
              now,
            );
          const storedUndo = (): readonly BotChangeUndoEntry[] =>
            undoFile.value?.entries ?? [];
          const storedRoutineUndo = (): readonly BotRoutineUndoEntry[] =>
            undoFile.value?.routines ?? [];
          const writeUndo = (
            entries: readonly BotChangeUndoEntry[],
            routineEntries: readonly BotRoutineUndoEntry[],
          ): Promise<void> => {
            const routines = liveRoutineUndoEntries(routineEntries, now);
            return undoFile.write({
              version:
                routines.length > 0
                  ? BOT_CHANGE_UNDO_VERSION
                  : BOT_CHANGE_UNDO_BOTS_ONLY_VERSION,
              // While the proposals can't be read no entry has a record, so
              // Bot changes stay as they are.
              entries: readOnly === null ? liveUndo(entries) : [...entries],
              ...(routines.length > 0 ? { routines } : {}),
            });
          };
          // Replaced text leaves the file once it can't be restored.
          if (
            undoFile.writable &&
            ((readOnly === null &&
              liveUndo(storedUndo()).length < storedUndo().length) ||
              liveRoutineUndoEntries(storedRoutineUndo(), now).length <
                storedRoutineUndo().length)
          )
            await writeUndo(storedUndo(), storedRoutineUndo()).catch(
              () => undefined,
            );
          const tx: BotProposalTransaction = {
            get records(): readonly BotProposalRecord[] {
              return view;
            },
            get alwaysAllow(): boolean {
              return alwaysAllow.value?.enabled === true;
            },
            get alwaysAllowWritable(): boolean {
              return alwaysAllow.writable;
            },
            async setAlwaysAllow(enabled, by): Promise<void> {
              await alwaysAllow.write({
                version: BOT_ALWAYS_ALLOW_VERSION,
                enabled,
                changedAt: now.toISOString(),
                changedBy: by,
                revision: (alwaysAllow.value?.revision ?? 0) + 1,
              });
            },
            get undoEntries(): readonly BotChangeUndoEntry[] {
              return liveUndo(storedUndo());
            },
            get undoReadable(): boolean {
              return undoFile.writable;
            },
            writeUndoEntries: (next) => writeUndo(next, storedRoutineUndo()),
            get routineUndoEntries(): readonly BotRoutineUndoEntry[] {
              return liveRoutineUndoEntries(storedRoutineUndo(), now);
            },
            writeRoutineUndoEntries: (next) => writeUndo(storedUndo(), next),
            now,
            async write(next): Promise<void> {
              requireEnabled();
              if (readOnly !== null)
                throw new BotProposalError('storage_failed');
              // An older build's per-Bot "Don't ask again" choices are left
              // out here: no decision reads them, and one Bot's choice is
              // never turned into the switch (CAN-9953).
              const contents = `${JSON.stringify(
                { version: proposalsFileVersion(next), proposals: next },
                null,
                2,
              )}\n`;
              try {
                await atomicWrite(dependencies.filePath, contents);
              } catch (error) {
                // Reread before the next operation: the rename may have landed.
                loaded = false;
                lastFileStamp = null;
                log('Could not durably write Bot proposals', error);
                throw new BotProposalError('storage_failed', {
                  outcomeUnknown: isStorageOutcomeUnknownError(error),
                });
              }
              records = [...next];
              view = records;
              lastFileStamp = await currentFileStamp();
            },
          };
          return operation(tx);
        });
      const result = queue.then(attempt, attempt);
      queue = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },

    async alwaysAllowRevision(): Promise<number | null> {
      try {
        const parsed = BotAlwaysAllowFileSchema.safeParse(
          JSON.parse(
            await read(join(dirname(dependencies.filePath), ALWAYS_ALLOW_FILE)),
          ),
        );
        return parsed.success && parsed.data.enabled
          ? parsed.data.revision
          : null;
      } catch {
        return null;
      }
    },
  };
}

/** Maps a Bot proposal error to a typed `CanopyOperationError`. */
export function toProposalOperationError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof BotProposalAdmissionError) {
    return new CanopyOperationError(
      {
        kind: 'permission_denied',
        code: 'core.bots.admissionRevoked',
        message: error.detailMessage,
        details: {
          reason: 'admission_revoked',
          errorCode: error.code,
          errorMessage: error.detailMessage,
        },
        retry: { kind: 'never' },
      },
      error,
    );
  }
  const reason: BotProposalFailure =
    error instanceof BotProposalError ? error.reason : 'storage_failed';
  const currentRevision =
    error instanceof BotProposalError && error.currentRevision !== null
      ? error.currentRevision
      : undefined;
  const outcomeUnknown =
    error instanceof BotProposalError && error.outcomeUnknown;
  const details = {
    reason,
    ...(currentRevision !== undefined ? { currentRevision } : {}),
  };
  const retry = outcomeUnknown
    ? ({ kind: 'same_idempotency_key' } as const)
    : ({ kind: 'never' } as const);
  switch (reason) {
    case 'experiment_off':
      return new CanopyOperationError(
        {
          kind: 'capability_unavailable',
          code: 'core.bots.unavailable',
          message: 'Bots are unavailable while the experiment is off.',
          details,
          retry,
        },
        error,
      );
    case 'unknown_bot':
    case 'not_found':
    case 'unknown_routine':
      return new CanopyOperationError(
        {
          kind: 'not_found',
          code: 'core.bots.notFound',
          message: 'The requested Bot or proposal was not found.',
          details,
          retry,
        },
        error,
      );
    case 'unknown_project':
      return new CanopyOperationError(
        {
          kind: 'not_found',
          code: 'core.bots.unknownProject',
          message: 'The selected project is not available.',
          details,
          retry,
        },
        error,
      );
    case 'name_conflict':
      return new CanopyOperationError(
        {
          kind: 'already_exists',
          code: 'core.bots.nameConflict',
          message: 'A Bot with that name already exists.',
          details,
          retry,
        },
        error,
      );
    case 'revision_conflict':
      return new CanopyOperationError(
        {
          kind: 'conflict',
          code: 'core.bots.revisionConflict',
          message: 'This Bot changed before your request completed.',
          details,
          retry,
        },
        error,
      );
    case 'idempotency_conflict':
      return new CanopyOperationError(
        {
          kind: 'conflict',
          code: 'core.bots.proposalIdempotencyConflict',
          message: 'This tool call already proposed something else.',
          details,
          retry,
        },
        error,
      );
    case 'turn_stopped':
      return new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: 'core.bots.proposalRefused',
          message:
            'The turn stopped before this Bot change was saved, so nothing changed.',
          details,
          retry,
        },
        error,
      );
    case 'quota_exceeded':
      return new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: 'core.bots.proposalQuotaExceeded',
          message: 'The open Bot proposal limit has been reached.',
          details,
          retry,
        },
        error,
      );
    case 'default_bot_protected':
      return new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: 'core.bots.defaultBotProtected',
          message: 'This change is not available for the default Bot.',
          details,
          retry,
        },
        error,
      );
    case 'invalid_input':
      return new CanopyOperationError(
        {
          kind: 'invalid_argument',
          code: 'core.bots.invalidInput',
          message: 'Invalid Bot proposal parameters.',
          details,
          retry,
        },
        error,
      );
    case 'storage_failed':
    case 'chat_state_unavailable':
      return new CanopyOperationError(
        {
          kind: 'unavailable',
          code: 'core.bots.storageFailed',
          message: 'Bot proposals could not be read or updated.',
          details,
          retry,
        },
        error,
      );
    default:
      return new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: 'core.bots.proposalRefused',
          message: `Bot proposal refused: ${reason}`,
          details,
          retry,
        },
        error,
      );
  }
}

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isStorageOutcomeUnknownError } from '../../storage/outcome-unknown';
import {
  BOT_APPROVALS_VERSION,
  BOT_MODE_EXCEPTIONS_VERSION,
  BotApprovalFileSchema,
  BotModeExceptionsFileSchema,
  type BotApprovalRequest,
  type BotApprovalRow,
  type BotModeException,
} from '@canopy/protocol/canopy-core';
import {
  addBotModeException,
  answerApproval,
  claimApproval,
  markApprovalNoticesDelivered,
  normalizeApprovals,
  resolveApproval,
  type BotApprovalAnswer,
  type BotApprovalClaim,
  type BotApprovalResolution,
} from './approvals';
import {
  renameBotFile,
  withBotRegistryFileLock,
  writeBotFileAtomically,
} from './registry-store';

/**
 * The store can't be read or written. Nothing is granted while it is: the
 * gate refuses with `approval_unavailable`. `outcomeUnknown` is a write
 * whose rename may have landed.
 */
export class BotApprovalStoreError extends Error {
  constructor(readonly outcomeUnknown: boolean) {
    super('Bot approvals are unavailable');
    this.name = 'BotApprovalStoreError';
  }
}

export interface BotApprovalStoreDependencies {
  filePath: string;
  /** Mode exceptions (S6d); `bot-mode-exceptions.json` beside `filePath`. */
  exceptionsFilePath?: string;
  now: () => Date;
  log: (message: string, error: unknown) => void;
  newId?: () => string;
  /**
   * The host's folder flush for durable writes (CAN-10870). Default
   * `syncBotDirectory` with no host OS, which Windows refuses to flush.
   */
  syncDirectory?: (directoryPath: string) => Promise<void>;
  /** Test seam for a write that fails before or after it lands. */
  writeAtomically?: (filePath: string, contents: string) => Promise<void>;
}

export interface BotApprovalStore {
  /** The gate's write for a `needs_approval` call (D0 §4). */
  resolve(
    request: BotApprovalRequest,
    toolUseId: string | null,
  ): Promise<BotApprovalResolution>;
  claim(
    request: Parameters<typeof claimApproval>[1],
  ): Promise<BotApprovalClaim>;
  answer(
    request: Parameters<typeof answerApproval>[1],
  ): Promise<BotApprovalAnswer>;
  /** Every current row, lapsed ones already expired. */
  list(): Promise<BotApprovalRow[]>;
  /**
   * The mode exceptions (S6d). Read without the lock: every write is an
   * atomic rename made under the approvals lock, the only writer.
   */
  exceptions(): Promise<BotModeException[]>;
  /** Notices the Bot has not been sent yet, oldest first (R8). */
  undeliveredNotices(): Promise<{ noticeId: string; row: BotApprovalRow }[]>;
  markNoticesDelivered(noticeIds: readonly string[]): Promise<void>;
}

/**
 * One store for every pending approval and grant (R1). Each call is one run
 * under the cross-process file lock: reread and validate the file, lapse
 * expired rows, apply one transition, write atomically. The lock, not the
 * process, makes it the single writer: the daemon and main's in-process
 * fallback may both hold a store over the same file.
 */
export function createBotApprovalStore(
  dependencies: BotApprovalStoreDependencies,
): BotApprovalStore {
  const newId =
    dependencies.newId ?? ((): string => `bot_approval_${randomUUID()}`);
  const write =
    dependencies.writeAtomically ??
    ((filePath: string, contents: string): Promise<void> =>
      writeBotFileAtomically(filePath, contents, {
        mode: 0o600,
        durable: true,
        syncDirectory: dependencies.syncDirectory,
      }));
  const exceptionsFilePath =
    dependencies.exceptionsFilePath ??
    join(dirname(dependencies.filePath), 'bot-mode-exceptions.json');
  let queue: Promise<void> = Promise.resolve();

  function log(message: string, error: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {
      // Logging never changes an outcome.
    }
  }

  /**
   * Reads one of the store's files and validates it. A garbled file never
   * grants: this call fails, and under the lock (`setAside`) the file is
   * set aside, so the next call starts empty (open requests are asked
   * again; exceptions are gone). A newer build's file is never written over.
   */
  async function readChecked<T>(
    file: {
      path: string;
      label: string;
      version: number;
      parse: (decoded: unknown) => T | undefined;
    },
    empty: T,
    setAside = true,
  ): Promise<T> {
    let contents: string;
    try {
      contents = await readFile(file.path, 'utf8');
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
        return empty;
      log(`Could not read ${file.label}`, error);
      throw new BotApprovalStoreError(false);
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(contents);
    } catch {
      decoded = undefined;
    }
    const parsed = file.parse(decoded);
    if (parsed !== undefined) return parsed;
    const version =
      typeof decoded === 'object' && decoded !== null && 'version' in decoded
        ? decoded.version
        : undefined;
    if (typeof version === 'number' && version > file.version) {
      log(`${file.label} use a newer version`, new Error(String(version)));
      throw new BotApprovalStoreError(false);
    }
    if (!setAside) {
      log(`Could not read garbled ${file.label}`, undefined);
      throw new BotApprovalStoreError(false);
    }
    try {
      await renameBotFile(
        file.path,
        join(
          dirname(file.path),
          `${basename(file.path, '.json')}.corrupt-${dependencies.now().getTime()}.json`,
        ),
      );
      log(`Set aside corrupt ${file.label}`, undefined);
    } catch (error) {
      log(`Could not set aside corrupt ${file.label}`, error);
    }
    throw new BotApprovalStoreError(false);
  }

  const load = (): Promise<BotApprovalRow[]> =>
    readChecked(
      {
        path: dependencies.filePath,
        label: 'Bot approvals',
        version: BOT_APPROVALS_VERSION,
        parse: (decoded) =>
          BotApprovalFileSchema.safeParse(decoded).data?.approvals,
      },
      [],
    );

  const loadExceptions = (setAside = true): Promise<BotModeException[]> =>
    readChecked(
      {
        path: exceptionsFilePath,
        label: 'Bot mode exceptions',
        version: BOT_MODE_EXCEPTIONS_VERSION,
        parse: (decoded) =>
          BotModeExceptionsFileSchema.safeParse(decoded).data?.exceptions,
      },
      [],
      setAside,
    );

  /**
   * Checked like a read, so a bad write (an extra field, an id out of
   * bounds) is refused here instead of making the whole file unreadable.
   */
  async function writeChecked(
    path: string,
    label: string,
    file: { success: boolean; error?: unknown },
    contents: unknown,
  ): Promise<void> {
    if (!file.success) {
      log(`Refused an invalid ${label} write`, file.error);
      throw new BotApprovalStoreError(false);
    }
    try {
      await write(path, `${JSON.stringify(contents, null, 2)}\n`);
    } catch (error) {
      log(`Could not durably write ${label}`, error);
      throw new BotApprovalStoreError(isStorageOutcomeUnknownError(error));
    }
  }

  async function save(rows: readonly BotApprovalRow[]): Promise<void> {
    const contents = { version: BOT_APPROVALS_VERSION, approvals: rows };
    await writeChecked(
      dependencies.filePath,
      'Bot approvals',
      BotApprovalFileSchema.safeParse(contents),
      contents,
    );
  }

  /** Runs `body` alone under the approvals lock. */
  function locked<T>(body: (now: Date) => Promise<T>): Promise<T> {
    const attempt = (): Promise<T> =>
      withBotRegistryFileLock(dependencies.filePath, () =>
        body(dependencies.now()),
      ).catch((error: unknown) => {
        if (error instanceof BotApprovalStoreError) throw error;
        log('Bot approvals call failed', error);
        throw new BotApprovalStoreError(false);
      });
    const result = queue.then(attempt, attempt);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Runs one transition alone; writes only when it changed a row. */
  function run<T>(
    transition: (
      rows: BotApprovalRow[],
      now: Date,
    ) => { rows: BotApprovalRow[]; result: T },
  ): Promise<T> {
    return locked(async (now) => {
      const rows = normalizeApprovals(await load(), now);
      const next = transition(rows, now);
      if (JSON.stringify(next.rows) !== JSON.stringify(rows))
        await save(next.rows);
      return next.result;
    });
  }

  /**
   * The person's answer (R6). Always allow (S6d) writes the answered row
   * first, then its exception, both under the approvals lock. A lost
   * exception write fails the call as `outcomeUnknown` with the row already
   * approved, which grants less, never more; retrying the same answer is
   * `ok` and writes the missing exception.
   */
  function answer(
    request: Parameters<typeof answerApproval>[1],
  ): Promise<BotApprovalAnswer> {
    if (request.alwaysAllow !== true)
      return run((rows, now) => answerApproval(rows, request, now));
    return locked(async (now) => {
      const rows = normalizeApprovals(await load(), now);
      const next = answerApproval(rows, request, now);
      const result = next.result;
      if (result.kind !== 'ok') {
        if (JSON.stringify(next.rows) !== JSON.stringify(rows))
          await save(next.rows);
        return result;
      }
      const exceptions = await loadExceptions();
      const added = addBotModeException(exceptions, result.row, now);
      if (added === null) {
        // The exception list is full: nothing more is written.
        const row = rows.find((r) => r.approvalId === request.approvalId);
        if (row !== undefined) return { kind: 'not_eligible', row };
        throw new BotApprovalStoreError(false);
      }
      if (JSON.stringify(next.rows) !== JSON.stringify(rows))
        await save(next.rows);
      if (added.length !== exceptions.length) {
        const contents = {
          version: BOT_MODE_EXCEPTIONS_VERSION,
          exceptions: added,
        };
        await writeChecked(
          exceptionsFilePath,
          'Bot mode exceptions',
          BotModeExceptionsFileSchema.safeParse(contents),
          contents,
        ).catch(() => {
          // The answered row is on disk: the outcome is a partial write.
          throw new BotApprovalStoreError(true);
        });
      }
      return result;
    });
  }

  return {
    resolve: (request, toolUseId) =>
      run((rows, now) =>
        resolveApproval(rows, request, { now, newId, toolUseId }),
      ),
    claim: (request) => run((rows, now) => claimApproval(rows, request, now)),
    answer,
    list: () => run((rows) => ({ rows, result: rows })),
    // Unlocked: a garbled file is only set aside by a locked answer, so a
    // late rename never moves a file an answer just wrote.
    exceptions: () => loadExceptions(false),
    undeliveredNotices: () =>
      run((rows) => ({
        rows,
        result: rows.flatMap((row) =>
          row.notices
            .filter((notice) => notice.deliveredAt === null)
            .map((notice) => ({ noticeId: notice.noticeId, row })),
        ),
      })),
    markNoticesDelivered: (noticeIds) =>
      run((rows, now) => ({
        rows: markApprovalNoticesDelivered(rows, noticeIds, now),
        result: undefined,
      })),
  };
}

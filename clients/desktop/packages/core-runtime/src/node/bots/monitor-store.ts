import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  BOT_MONITOR_STARTED_BY,
  BOT_MONITOR_TITLE_MAX,
  BotMonitorFileSchema,
  type BotMonitorRecord,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import { isStorageOutcomeUnknownError } from '../../storage/outcome-unknown';
import {
  BotRegistryError,
  renameBotFile,
  renameBotFileWith,
  withBotRegistryFileLock,
  writeBotFileAtomically,
} from './registry-store';

/**
 * Bot monitors (BOTS-21): the project tasks each Bot follows, whose updates
 * reach its Primary chat. One single-owner JSON file beside the Bot registry,
 * written atomically by this store alone, serialized in process. A record is
 * an active monitor; stopping or ending one removes it.
 */
const MONITORS_VERSION = 1;

export { BOT_MONITOR_STARTED_BY, BOT_MONITOR_TITLE_MAX, type BotMonitorRecord };

/**
 * A task title cut to what a monitor record keeps. Task titles have no length
 * limit of their own, and a record over the limit would fail the next load.
 */
export function boundBotMonitorTitle(title: string | null): string | null {
  if (title === null || title.length <= BOT_MONITOR_TITLE_MAX) return title;
  const end = BOT_MONITOR_TITLE_MAX;
  // Do not keep half of a surrogate pair.
  const last = title.charCodeAt(end - 1);
  return title.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

export type BotMonitorFailure =
  | 'experiment_off'
  | 'limit_reached'
  | 'no_primary'
  | 'storage_failed';

export class BotMonitorError extends Error {
  readonly outcomeUnknown: boolean;
  constructor(
    readonly reason: BotMonitorFailure,
    options?: { outcomeUnknown?: boolean },
  ) {
    super(`Bot monitor refused: ${reason}`);
    this.name = 'BotMonitorError';
    this.outcomeUnknown = options?.outcomeUnknown === true;
  }
}

export interface BotMonitorTransaction {
  readonly records: readonly BotMonitorRecord[];
  /**
   * False when the file could not be read or uses a newer version: `records`
   * is then empty, not the stored monitors, and every write is refused.
   */
  readonly readable: boolean;
  readonly now: Date;
  write(next: readonly BotMonitorRecord[]): Promise<void>;
}

export interface BotMonitorStore {
  /**
   * Runs `operation` alone: no other read or write of the file interleaves.
   * `allowWhileOff` lets an operation that only removes monitors run while
   * Bots are off, so a task archived meanwhile leaves no monitor behind.
   */
  run<T>(
    operation: (tx: BotMonitorTransaction) => Promise<T>,
    options?: { allowWhileOff?: boolean },
  ): Promise<T>;
}

export interface BotMonitorStoreDependencies {
  filePath: string;
  now: () => Date;
  isEnabled: () => boolean;
  log: (message: string, error: unknown) => void;
  readFile?: (filePath: string) => Promise<string>;
  rename?: (oldPath: string, newPath: string) => Promise<void>;
  writeAtomically?: (filePath: string, contents: string) => Promise<void>;
  syncDirectory?: (directoryPath: string) => Promise<void>;
  /** After each write that may have changed the file. Never throws. */
  onWritten?: () => void;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

export function createBotMonitorStore(
  dependencies: BotMonitorStoreDependencies,
): BotMonitorStore {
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

  let records: BotMonitorRecord[] = [];
  let loaded = false;
  // 'retry': unreadable now, reread next time. 'permanent': a newer version.
  let readOnly: 'retry' | 'permanent' | null = null;
  let lastFileStamp: string | null = null;
  let queue: Promise<void> = Promise.resolve();

  async function currentFileStamp(): Promise<string | null> {
    if (!useFileLock) return null;
    try {
      const info = await stat(dependencies.filePath);
      return `${info.ino}:${info.size}:${info.mtimeMs}`;
    } catch (error) {
      return errorCode(error) === 'ENOENT' ? 'ENOENT' : null;
    }
  }

  async function hasExternalDiskChange(): Promise<boolean> {
    if (!useFileLock || lastFileStamp === null) return false;
    const stamp = await currentFileStamp();
    return stamp === null || stamp !== lastFileStamp;
  }

  async function withCrossProcessLock<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    if (!useFileLock) return operation();
    try {
      return await withBotRegistryFileLock(dependencies.filePath, operation);
    } catch (error) {
      if (error instanceof BotMonitorError) throw error;
      log('Could not acquire Bot monitors file lock', error);
      throw new BotMonitorError('storage_failed');
    }
  }

  function log(message: string, error: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {
      // Logging must not change whether a write is safe.
    }
  }

  function written(): void {
    try {
      dependencies.onWritten?.();
    } catch (error) {
      log('Could not announce a Bot monitor change', error);
    }
  }

  function requireEnabled(): void {
    let enabled: boolean;
    try {
      enabled = dependencies.isEnabled();
    } catch (error) {
      log('Could not evaluate the Bot experiment', error);
      throw new BotMonitorError('storage_failed');
    }
    if (!enabled) throw new BotMonitorError('experiment_off');
  }

  async function load(): Promise<void> {
    if (
      readOnly === 'permanent' ||
      (loaded && readOnly === null && !(await hasExternalDiskChange()))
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
      log('Could not read Bot monitors', error);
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
    if (typeof version === 'number' && version > MONITORS_VERSION) {
      records = [];
      readOnly = 'permanent';
      lastFileStamp = await currentFileStamp();
      log('Bot monitors use a newer version', new Error(String(version)));
      return;
    }
    const parsed = BotMonitorFileSchema.safeParse(decoded);
    if (parsed.success) {
      records = parsed.data.monitors;
      loaded = true;
      readOnly = null;
      lastFileStamp = await currentFileStamp();
      return;
    }
    // A corrupt file is set aside: monitors can be started again.
    try {
      const quarantine = join(
        dirname(dependencies.filePath),
        `bot-monitors.corrupt-${dependencies.now().getTime()}.json`,
      );
      await move(dependencies.filePath, quarantine);
      log('Set aside corrupt Bot monitors', parsed.error);
      records = [];
      loaded = true;
      readOnly = null;
      lastFileStamp = 'ENOENT';
    } catch (error) {
      records = [];
      readOnly = 'retry';
      lastFileStamp = null;
      log('Could not set aside corrupt Bot monitors', error);
    }
  }

  return {
    run<T>(
      operation: (tx: BotMonitorTransaction) => Promise<T>,
      options?: { allowWhileOff?: boolean },
    ): Promise<T> {
      const gate = (): void => {
        if (options?.allowWhileOff !== true) requireEnabled();
      };
      const attempt = (): Promise<T> =>
        withCrossProcessLock(async (): Promise<T> => {
          gate();
          await load();
          const now = dependencies.now();
          let view: readonly BotMonitorRecord[] = records;
          const tx: BotMonitorTransaction = {
            get records(): readonly BotMonitorRecord[] {
              return view;
            },
            now,
            readable: readOnly === null,
            async write(next): Promise<void> {
              gate();
              if (readOnly !== null)
                throw new BotMonitorError('storage_failed');
              // A record the next load would reject is refused, not saved.
              const checked = BotMonitorFileSchema.safeParse({
                version: MONITORS_VERSION,
                monitors: next,
              });
              if (!checked.success) {
                log('Refused an invalid Bot monitor record', checked.error);
                throw new BotMonitorError('storage_failed');
              }
              const contents = `${JSON.stringify(
                { version: MONITORS_VERSION, monitors: next },
                null,
                2,
              )}\n`;
              try {
                await atomicWrite(dependencies.filePath, contents);
              } catch (error) {
                // Reread before the next operation: the rename may have landed.
                loaded = false;
                lastFileStamp = null;
                log('Could not durably write Bot monitors', error);
                const outcomeUnknown = isStorageOutcomeUnknownError(error);
                if (outcomeUnknown) written();
                throw new BotMonitorError('storage_failed', { outcomeUnknown });
              }
              records = [...next];
              view = records;
              lastFileStamp = await currentFileStamp();
              written();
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
  };
}

/** Maps a Bot monitor start error to a typed `CanopyOperationError`. */
export function toMonitorStartError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  const reason: BotMonitorFailure | 'unknown_bot' =
    error instanceof BotMonitorError
      ? error.reason
      : error instanceof BotRegistryError &&
          (error.reason === 'unknown_bot' || error.reason === 'experiment_off')
        ? error.reason
        : 'storage_failed';
  switch (reason) {
    case 'experiment_off':
      return new CanopyOperationError(
        {
          kind: 'capability_unavailable',
          code: 'core.bots.unavailable',
          message: 'Bots are unavailable while the experiment is off.',
          details: { reason },
          retry: { kind: 'never' },
        },
        error,
      );
    case 'limit_reached':
      return new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: 'core.bots.monitorLimitReached',
          message: 'This Bot already monitors the maximum number of tasks.',
          details: { reason },
          retry: { kind: 'never' },
        },
        error,
      );
    case 'no_primary':
      return new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: 'core.bots.monitorNoPrimary',
          message: 'Monitoring needs a Bot with a Primary chat.',
          details: { reason },
          retry: { kind: 'never' },
        },
        error,
      );
    case 'unknown_bot':
      return new CanopyOperationError(
        {
          kind: 'not_found',
          code: 'core.bots.notFound',
          message: 'This Bot is not available.',
          details: { reason },
          retry: { kind: 'never' },
        },
        error,
      );
    case 'storage_failed':
      return new CanopyOperationError(
        {
          kind: 'unavailable',
          code: 'core.bots.storageFailed',
          message: 'Bot monitors could not be saved.',
          details: { reason },
          retry: { kind: 'never' },
        },
        error,
      );
  }
}

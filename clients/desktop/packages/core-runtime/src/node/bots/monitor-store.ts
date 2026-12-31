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

const MONITORS_VERSION = 1;

export { BOT_MONITOR_STARTED_BY, BOT_MONITOR_TITLE_MAX, type BotMonitorRecord };

export function boundBotMonitorTitle(title: string | null): string | null {
  if (title === null || title.length <= BOT_MONITOR_TITLE_MAX) return title;
  const end = BOT_MONITOR_TITLE_MAX;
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
  readonly readable: boolean;
  readonly now: Date;
  write(next: readonly BotMonitorRecord[]): Promise<void>;
}

export interface BotMonitorStore {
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
    } catch {}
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

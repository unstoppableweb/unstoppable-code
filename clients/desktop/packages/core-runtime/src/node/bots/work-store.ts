import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BOT_WORK_VERSION,
  BotIdSchema,
  BotWorkFileSchema,
  type BotWorkFile,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import { isStorageOutcomeUnknownError } from '../../storage/outcome-unknown';
import {
  withBotRegistryFileLock,
  writeBotFileAtomically,
} from './registry-store';
import { emptyBotWorkRecord } from './work';

/** The folder in the data root that holds one work file per Bot. */
export const BOT_WORK_DIRECTORY_NAME = 'bot-work';

/**
 * The path of a Bot's work file. Refuses a malformed Bot ID, so no caller
 * can name a file outside `bot-work/`.
 */
export function botWorkFilePath(dataRoot: string, botId: string): string {
  if (!BotIdSchema.safeParse(botId).success)
    throw new Error('Malformed Bot ID for a work file.');
  return join(dataRoot, BOT_WORK_DIRECTORY_NAME, `${botId}.json`);
}

/**
 * The work file can't be read or written. An unreadable or newer-version
 * file is left untouched; it is never reset. `outcomeUnknown` is a write
 * whose rename may have landed.
 */
export class BotWorkStoreError extends Error {
  constructor(readonly outcomeUnknown: boolean) {
    super('The Bot work record is unavailable');
    this.name = 'BotWorkStoreError';
  }
}

export interface BotWorkStoreDependencies {
  readonly dataRoot: string;
  readonly now: () => Date;
  readonly log: (message: string, error?: unknown) => void;
  /** Test seam for a write that fails before or after it lands. */
  readonly writeAtomically?: (
    filePath: string,
    contents: string,
  ) => Promise<void>;
}

export interface BotWorkStore {
  /** The Bot's record; a missing file reads as an empty one. */
  read(botId: BotId): Promise<BotWorkFile>;
  /**
   * Runs `transition` alone for this Bot under its file lock, on the record
   * as it is on disk now, and writes the record it returns when it changed.
   */
  update<T>(
    botId: BotId,
    transition: (
      record: BotWorkFile,
      now: Date,
    ) => {
      readonly record: BotWorkFile;
      readonly result: T;
    },
  ): Promise<T>;
  /** Deletes the Bot's record (the Bot was deleted). */
  remove(botId: BotId): Promise<void>;
  /** Every Bot with a work file. */
  botIds(): Promise<BotId[]>;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

/**
 * One file per Bot, written atomically (temp file, then rename) by the core
 * daemon alone. Writes are serialized per Bot in this process and under a
 * file lock across processes.
 */
export function createBotWorkStore(
  dependencies: BotWorkStoreDependencies,
): BotWorkStore {
  const write =
    dependencies.writeAtomically ??
    ((filePath: string, contents: string): Promise<void> =>
      writeBotFileAtomically(filePath, contents, {
        mode: 0o600,
        durable: true,
      }));
  const queues = new Map<BotId, Promise<void>>();

  function log(message: string, error?: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {
      // Logging never changes an outcome.
    }
  }

  async function read(botId: BotId): Promise<BotWorkFile> {
    const path = botWorkFilePath(dependencies.dataRoot, botId);
    let contents: string;
    try {
      contents = await readFile(path, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT')
        return emptyBotWorkRecord(dependencies.now());
      log('Could not read a Bot work record', error);
      throw new BotWorkStoreError(false);
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(contents);
    } catch {
      decoded = undefined;
    }
    const parsed = BotWorkFileSchema.safeParse(decoded);
    if (parsed.success) return parsed.data;
    const version =
      typeof decoded === 'object' && decoded !== null && 'version' in decoded
        ? decoded.version
        : undefined;
    log(
      typeof version === 'number' && version > BOT_WORK_VERSION
        ? 'A Bot work record uses a newer version'
        : 'A Bot work record is unreadable',
    );
    throw new BotWorkStoreError(false);
  }

  function update<T>(
    botId: BotId,
    transition: (
      record: BotWorkFile,
      now: Date,
    ) => {
      readonly record: BotWorkFile;
      readonly result: T;
    },
  ): Promise<T> {
    const path = botWorkFilePath(dependencies.dataRoot, botId);
    const attempt = (): Promise<T> =>
      withBotRegistryFileLock(path, async () => {
        const current = await read(botId);
        const next = transition(current, dependencies.now());
        if (JSON.stringify(next.record) !== JSON.stringify(current)) {
          const checked = BotWorkFileSchema.safeParse(next.record);
          if (!checked.success) {
            log('Refused an invalid Bot work record write', checked.error);
            throw new BotWorkStoreError(false);
          }
          try {
            await write(path, `${JSON.stringify(checked.data, null, 2)}\n`);
          } catch (error) {
            log('Could not durably write a Bot work record', error);
            throw new BotWorkStoreError(isStorageOutcomeUnknownError(error));
          }
        }
        return next.result;
      }).catch((error: unknown) => {
        if (error instanceof BotWorkStoreError) throw error;
        log('A Bot work record call failed', error);
        throw new BotWorkStoreError(false);
      });
    const previous = queues.get(botId) ?? Promise.resolve();
    const result = previous.then(attempt, attempt);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    queues.set(botId, settled);
    void settled.then(() => {
      if (queues.get(botId) === settled) queues.delete(botId);
    });
    return result;
  }

  async function remove(botId: BotId): Promise<void> {
    const path = botWorkFilePath(dependencies.dataRoot, botId);
    const run = (): Promise<void> =>
      withBotRegistryFileLock(path, () => rm(path, { force: true }));
    const previous = queues.get(botId) ?? Promise.resolve();
    const result = previous.then(run, run);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    queues.set(botId, settled);
    void settled.then(() => {
      if (queues.get(botId) === settled) queues.delete(botId);
    });
    await result;
  }

  async function botIds(): Promise<BotId[]> {
    let names: string[];
    try {
      names = await readdir(
        join(dependencies.dataRoot, BOT_WORK_DIRECTORY_NAME),
      );
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return [];
      throw error;
    }
    const ids: BotId[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -'.json'.length);
      const parsed = BotIdSchema.safeParse(id);
      if (parsed.success) ids.push(parsed.data);
    }
    return ids.sort();
  }

  return { read, update, remove, botIds };
}

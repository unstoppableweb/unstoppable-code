import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BOT_DECISIONS_VERSION,
  BotDecisionsFileSchema,
  BotIdSchema,
  type BotDecisionsFile,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import { isStorageOutcomeUnknownError } from '../../storage/outcome-unknown';
import { emptyBotDecisionsFile } from './decisions';
import {
  withBotRegistryFileLock,
  writeBotFileAtomically,
} from './registry-store';

export const BOT_DECISIONS_DIRECTORY_NAME = 'bot-decisions';

export function botDecisionsFilePath(dataRoot: string, botId: string): string {
  if (!BotIdSchema.safeParse(botId).success)
    throw new Error('Malformed Bot ID for a decisions file.');
  return join(dataRoot, BOT_DECISIONS_DIRECTORY_NAME, `${botId}.json`);
}

export class BotDecisionStoreError extends Error {
  constructor(readonly outcomeUnknown: boolean) {
    super('The Bot decisions record is unavailable');
    this.name = 'BotDecisionStoreError';
  }
}

class TransitionRefused extends Error {
  constructor(readonly refusal: unknown) {
    super('A Bot decisions change was refused');
    this.name = 'TransitionRefused';
  }
}

export interface BotDecisionStoreDependencies {
  readonly dataRoot: string;
  readonly log: (message: string, error?: unknown) => void;
  readonly syncDirectory?: (directoryPath: string) => Promise<void>;
}

export interface BotDecisionStore {
  read(botId: BotId): Promise<BotDecisionsFile>;
  update<T>(
    botId: BotId,
    transition: (file: BotDecisionsFile) => {
      readonly file: BotDecisionsFile;
      readonly result: T;
    },
  ): Promise<T>;
  remove(botId: BotId): Promise<void>;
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

export function createBotDecisionStore(
  dependencies: BotDecisionStoreDependencies,
): BotDecisionStore {
  const queues = new Map<BotId, Promise<void>>();

  function log(message: string, error?: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {}
  }

  async function read(botId: BotId): Promise<BotDecisionsFile> {
    const path = botDecisionsFilePath(dependencies.dataRoot, botId);
    let contents: string;
    try {
      contents = await readFile(path, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return emptyBotDecisionsFile();
      log('Could not read a Bot decisions record', error);
      throw new BotDecisionStoreError(false);
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(contents);
    } catch {
      decoded = undefined;
    }
    const parsed = BotDecisionsFileSchema.safeParse(decoded);
    if (parsed.success) return parsed.data;
    const version =
      typeof decoded === 'object' && decoded !== null && 'version' in decoded
        ? decoded.version
        : undefined;
    log(
      typeof version === 'number' && version > BOT_DECISIONS_VERSION
        ? 'A Bot decisions record uses a newer version'
        : 'A Bot decisions record is unreadable',
    );
    throw new BotDecisionStoreError(false);
  }

  function serialize<T>(botId: BotId, run: () => Promise<T>): Promise<T> {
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
    return result;
  }

  function update<T>(
    botId: BotId,
    transition: (file: BotDecisionsFile) => {
      readonly file: BotDecisionsFile;
      readonly result: T;
    },
  ): Promise<T> {
    const path = botDecisionsFilePath(dependencies.dataRoot, botId);
    return serialize(botId, () =>
      withBotRegistryFileLock(path, async () => {
        const current = await read(botId);
        let next: { readonly file: BotDecisionsFile; readonly result: T };
        try {
          next = transition(current);
        } catch (error) {
          throw new TransitionRefused(error);
        }
        if (JSON.stringify(next.file) !== JSON.stringify(current)) {
          const checked = BotDecisionsFileSchema.safeParse(next.file);
          if (!checked.success) {
            log('Refused an invalid Bot decisions record write', checked.error);
            throw new BotDecisionStoreError(false);
          }
          try {
            await writeBotFileAtomically(
              path,
              `${JSON.stringify(checked.data, null, 2)}\n`,
              {
                mode: 0o600,
                durable: true,
                ...(dependencies.syncDirectory && {
                  syncDirectory: dependencies.syncDirectory,
                }),
              },
            );
          } catch (error) {
            log('Could not durably write a Bot decisions record', error);
            throw new BotDecisionStoreError(
              isStorageOutcomeUnknownError(error),
            );
          }
        }
        return next.result;
      }).catch((error: unknown) => {
        if (error instanceof TransitionRefused) throw error.refusal;
        if (error instanceof BotDecisionStoreError) throw error;
        log('A Bot decisions record call failed', error);
        throw new BotDecisionStoreError(false);
      }),
    );
  }

  function remove(botId: BotId): Promise<void> {
    const path = botDecisionsFilePath(dependencies.dataRoot, botId);
    return serialize(botId, () =>
      withBotRegistryFileLock(path, () => rm(path, { force: true })).catch(
        (error: unknown) => {
          log('Could not remove a Bot decisions record', error);
          throw new BotDecisionStoreError(false);
        },
      ),
    );
  }

  async function botIds(): Promise<BotId[]> {
    let names: string[];
    try {
      names = await readdir(
        join(dependencies.dataRoot, BOT_DECISIONS_DIRECTORY_NAME),
      );
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return [];
      log('Could not list Bot decisions records', error);
      throw new BotDecisionStoreError(false);
    }
    const ids: BotId[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const parsed = BotIdSchema.safeParse(name.slice(0, -'.json'.length));
      if (parsed.success) ids.push(parsed.data);
    }
    return ids.sort();
  }

  return { read, update, remove, botIds };
}

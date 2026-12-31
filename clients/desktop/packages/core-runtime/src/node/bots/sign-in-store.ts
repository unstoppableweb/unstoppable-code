import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  BOT_SIGN_INS_VERSION,
  BOT_SIGN_IN_LIMITS,
  BotSignInFileSchema,
  type BotSignInFile,
  type BotSignInItem,
  type BotSignInRecordParams,
  type BotSignInRecordResult,
  type BotSignInResolveParams,
  type BotSignInResolveResult,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import { isStorageOutcomeUnknownError } from '../../storage/outcome-unknown';
import {
  renameBotFile,
  withBotRegistryFileLock,
  writeBotFileAtomically,
} from './registry-store';

export const BOT_SIGN_INS_FILE_NAME = 'bot-sign-ins.json';

export class BotSignInStoreError extends Error {
  constructor(readonly outcomeUnknown: boolean) {
    super('Bot login items are unavailable');
    this.name = 'BotSignInStoreError';
  }
}

export interface BotSignInStoreDependencies {
  readonly dataRoot: string;
  readonly now: () => Date;
  readonly log: (message: string, error?: unknown) => void;
  readonly newItemId?: () => string;
  readonly writeAtomically?: (
    filePath: string,
    contents: string,
  ) => Promise<void>;
}

export interface BotSignInStore {
  list(botId?: BotId): Promise<readonly BotSignInItem[]>;
  record(params: BotSignInRecordParams): Promise<BotSignInRecordResult>;
  resolve(params: BotSignInResolveParams): Promise<BotSignInResolveResult>;
  removeBot(botId: BotId): Promise<void>;
}

const EMPTY: BotSignInFile = { version: BOT_SIGN_INS_VERSION, items: [] };

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

function isNewerVersion(decoded: unknown): boolean {
  return (
    typeof decoded === 'object' &&
    decoded !== null &&
    'version' in decoded &&
    typeof decoded.version === 'number' &&
    decoded.version > BOT_SIGN_INS_VERSION
  );
}

function newestFirst(a: BotSignInItem, b: BotSignInItem): number {
  return (
    Date.parse(b.lastAt) - Date.parse(a.lastAt) ||
    a.itemId.localeCompare(b.itemId)
  );
}

function withinLimits(
  recorded: BotSignInItem,
  others: readonly BotSignInItem[],
): BotSignInItem[] {
  const perBot = new Map<string, number>();
  const kept: BotSignInItem[] = [];
  for (const item of [recorded, ...[...others].sort(newestFirst)]) {
    const count = perBot.get(item.botId) ?? 0;
    if (count >= BOT_SIGN_IN_LIMITS.perBot) continue;
    if (kept.length >= BOT_SIGN_IN_LIMITS.total) break;
    perBot.set(item.botId, count + 1);
    kept.push(item);
  }
  return kept;
}

export function recordBotSignIn(
  file: BotSignInFile,
  params: BotSignInRecordParams,
  at: Date,
  newItemId: () => string,
): { readonly file: BotSignInFile; readonly result: BotSignInRecordResult } {
  const iso = at.toISOString();
  const existing = file.items.find(
    (item) => item.botId === params.botId && item.origin === params.origin,
  );
  const item: BotSignInItem =
    existing === undefined
      ? {
          itemId: newItemId(),
          botId: params.botId,
          origin: params.origin,
          firstAt: iso,
          lastAt: iso,
          count: 1,
          chat: params.chat,
          runTitle: params.runTitle,
        }
      : {
          ...existing,
          lastAt:
            Date.parse(iso) > Date.parse(existing.lastAt)
              ? iso
              : existing.lastAt,
          count: Math.min(existing.count + 1, BOT_SIGN_IN_LIMITS.count),
          chat: params.chat,
          runTitle: params.runTitle,
        };
  const others = file.items.filter((other) => other !== existing);
  return {
    file: { ...file, items: withinLimits(item, others) },
    result: { item, created: existing === undefined },
  };
}

export function resolveBotSignIn(
  file: BotSignInFile,
  params: BotSignInResolveParams,
): { readonly file: BotSignInFile; readonly result: BotSignInResolveResult } {
  const items = file.items.filter(
    (item) => !(item.botId === params.botId && item.itemId === params.itemId),
  );
  return items.length === file.items.length
    ? { file, result: { kind: 'not_found' } }
    : { file: { ...file, items }, result: { kind: 'resolved' } };
}

export function createBotSignInStore(
  dependencies: BotSignInStoreDependencies,
): BotSignInStore {
  const path = join(dependencies.dataRoot, BOT_SIGN_INS_FILE_NAME);
  const newItemId =
    dependencies.newItemId ?? ((): string => `bot_sign_in_${randomUUID()}`);
  const write =
    dependencies.writeAtomically ??
    ((filePath: string, contents: string): Promise<void> =>
      writeBotFileAtomically(filePath, contents, {
        mode: 0o600,
        durable: true,
      }));
  let queue: Promise<void> = Promise.resolve();
  let reportedUnreadable = false;

  function log(message: string, error?: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {}
  }

  async function read(
    corrupt: 'set-aside' | 'read-as-empty',
  ): Promise<BotSignInFile> {
    let contents: string;
    try {
      contents = await readFile(path, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return EMPTY;
      log('Could not read Bot login items', error);
      throw new BotSignInStoreError(false);
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(contents);
    } catch {
      decoded = undefined;
    }
    const parsed = BotSignInFileSchema.safeParse(decoded);
    if (parsed.success) return parsed.data;
    if (isNewerVersion(decoded)) {
      log('Bot login items use a newer version');
      throw new BotSignInStoreError(false);
    }
    if (corrupt === 'read-as-empty') {
      if (!reportedUnreadable)
        log('Bot login items are unreadable', parsed.error);
      reportedUnreadable = true;
      return EMPTY;
    }
    const quarantine = join(
      dirname(path),
      `bot-sign-ins.corrupt-${dependencies.now().getTime()}.json`,
    );
    try {
      await renameBotFile(path, quarantine);
    } catch (error) {
      log('Could not set aside unreadable Bot login items', error);
      throw new BotSignInStoreError(false);
    }
    log('Set aside unreadable Bot login items', parsed.error);
    reportedUnreadable = false;
    return EMPTY;
  }

  function update<T>(
    transition: (file: BotSignInFile) => {
      readonly file: BotSignInFile;
      readonly result: T;
    },
  ): Promise<T> {
    const attempt = (): Promise<T> =>
      withBotRegistryFileLock(path, async () => {
        const current = await read('set-aside');
        const next = transition(current);
        if (next.file !== current) {
          const checked = BotSignInFileSchema.safeParse(next.file);
          if (!checked.success) {
            log('Refused an invalid Bot login items write', checked.error);
            throw new BotSignInStoreError(false);
          }
          try {
            await write(path, `${JSON.stringify(checked.data, null, 2)}\n`);
          } catch (error) {
            log('Could not durably write Bot login items', error);
            throw new BotSignInStoreError(isStorageOutcomeUnknownError(error));
          }
        }
        return next.result;
      }).catch((error: unknown) => {
        if (error instanceof BotSignInStoreError) throw error;
        log('A Bot login items call failed', error);
        throw new BotSignInStoreError(false);
      });
    const result = queue.then(attempt, attempt);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  return {
    async list(botId) {
      const file = await read('read-as-empty');
      return file.items
        .filter((item) => botId === undefined || item.botId === botId)
        .sort(newestFirst);
    },
    record: (params) =>
      update((file) => {
        const next = recordBotSignIn(
          file,
          params,
          dependencies.now(),
          newItemId,
        );
        const dropped =
          file.items.length +
          (next.result.created ? 1 : 0) -
          next.file.items.length;
        if (dropped > 0)
          log(`Dropped ${dropped} oldest Bot login items over the limit`);
        return next;
      }),
    resolve: (params) => update((file) => resolveBotSignIn(file, params)),
    removeBot: (botId) =>
      update((file) => {
        const items = file.items.filter((item) => item.botId !== botId);
        return {
          file: items.length === file.items.length ? file : { ...file, items },
          result: undefined,
        };
      }),
  };
}

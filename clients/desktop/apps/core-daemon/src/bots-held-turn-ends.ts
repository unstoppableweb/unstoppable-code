import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  withBotRegistryFileLock,
  writeBotFileAtomically,
} from '@canopy/core-runtime/node/bots/registry-store';
import type { DaemonChatRunEnd } from './chat-host-served-chats';

export type HeldTurnEnd = DaemonChatRunEnd & {
  readonly endedAt: number;
  readonly monitorOnly?: true;
};

export interface HeldTurnEnds {
  readonly loaded: Promise<void>;
  all(): readonly HeldTurnEnd[];
  has(end: HeldTurnEnd): boolean;
  add(end: HeldTurnEnd): Promise<void>;
  remove(end: HeldTurnEnd): Promise<void>;
  flush(): Promise<void>;
}

const LEDGER_FILE = 'bot-task-results.json';
const LEDGER_VERSION = 1;
export const MAX_HELD_TURN_ENDS = 1_000;
const RETRY_MS = 10_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const OUTCOMES = ['completed', 'failed', 'cancelled', 'interrupted'] as const;

function parseEnd(value: unknown): HeldTurnEnd | null {
  if (!isRecord(value) || !isRecord(value.scope)) return null;
  const { chatId, messageId, endedAt, transcriptIncomplete, monitorOnly } =
    value;
  const { projectId, worktreeId } = value.scope;
  const outcome = OUTCOMES.find((each) => each === value.outcome);
  if (
    !isId(projectId) ||
    !isId(worktreeId) ||
    !isId(chatId) ||
    !isId(messageId) ||
    !outcome ||
    typeof endedAt !== 'number'
  )
    return null;
  return {
    scope: { projectId, worktreeId },
    chatId,
    messageId,
    outcome,
    endedAt,
    ...(transcriptIncomplete === true && { transcriptIncomplete }),
    ...(monitorOnly === true && { monitorOnly }),
  };
}

const keyOf = ({ scope, chatId, messageId }: HeldTurnEnd): string =>
  JSON.stringify([scope.projectId, scope.worktreeId, chatId, messageId]);

export function createHeldTurnEnds(options: {
  readonly dataRoot: string;
  readonly syncDirectory: (directory: string) => Promise<void>;
  readonly log: (message: string, error?: unknown) => void;
}): HeldTurnEnds {
  const { log } = options;
  const filePath = join(options.dataRoot, LEDGER_FILE);
  let ends = new Map<string, HeldTurnEnd>();
  let isLoaded = false;
  let dirty = false;
  let writing: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failing = false;

  const readLedger = async (): Promise<Record<string, unknown>> => {
    let contents: string;
    try {
      contents = await readFile(filePath, 'utf8');
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT')
        return { version: LEDGER_VERSION, pending: [] };
      throw error;
    }
    const ledger: unknown = JSON.parse(contents);
    if (!isRecord(ledger) || ledger.version !== LEDGER_VERSION)
      throw new Error('The ledger of owed task results has another format.');
    return ledger;
  };

  const load = async (): Promise<void> => {
    const { uncheckedEnds } = await readLedger();
    const saved = Array.isArray(uncheckedEnds) ? uncheckedEnds : [];
    const read = saved.flatMap((value) => {
      const end = parseEnd(value);
      return end ? [[keyOf(end), end] as const] : [];
    });
    if (read.length < saved.length)
      log(
        `[bots] ${saved.length - read.length} saved turn ends could not be read and were dropped`,
      );
    ends = new Map([...read, ...ends]);
    isLoaded = true;
  };

  const save = (): Promise<void> =>
    withBotRegistryFileLock(filePath, async () => {
      const ledger = await readLedger();
      delete ledger.uncheckedEnds;
      dirty = false;
      await writeBotFileAtomically(
        filePath,
        JSON.stringify({
          ...ledger,
          ...(ends.size > 0 && { uncheckedEnds: [...ends.values()] }),
        }),
        { mode: 0o600, durable: true, syncDirectory: options.syncDirectory },
      );
    });

  const write = (): Promise<void> => {
    dirty = true;
    writing ??= (async (): Promise<void> => {
      try {
        if (!isLoaded) await load();
        while (dirty) await save();
        failing = false;
      } catch (error) {
        dirty = true;
        if (!failing)
          log(
            '[bots] Turn ends that wait to be checked could not be saved',
            error,
          );
        failing = true;
        clearTimeout(retry);
        retry = setTimeout(() => void write(), RETRY_MS);
        retry.unref();
      } finally {
        writing = undefined;
      }
    })();
    return writing;
  };

  const loaded = load().catch((error: unknown) => {
    log('[bots] Turn ends that wait to be checked could not be read', error);
  });

  return {
    loaded,
    all: () => [...ends.values()],
    has: (end) => ends.get(keyOf(end)) === end,
    add: async (end) => {
      const key = keyOf(end);
      ends.delete(key);
      ends.set(key, end);
      if (ends.size > MAX_HELD_TURN_ENDS) {
        const [oldest] = ends.values();
        const dropped =
          [...ends.values()].find(({ monitorOnly }) => monitorOnly) ?? oldest;
        if (dropped) ends.delete(keyOf(dropped));
        log('[bots] A finished turn was dropped: too many wait to be checked');
      }
      await write();
    },
    remove: async (end) => {
      if (ends.get(keyOf(end)) !== end) return;
      ends.delete(keyOf(end));
      await write();
    },
    flush: async () => {
      await loaded;
      if (dirty) await write();
      await writing;
      clearTimeout(retry);
    },
  };
}

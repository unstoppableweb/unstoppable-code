import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { writeFileAtomically } from '../lib/atomic-file';

/**
 * What a Bot chat's provider session started with, kept across app restarts
 * (BOTS-25 phase 02c, R7-D02): only for a session that started with the
 * memory tools, and only once its provider session ID is known. One
 * main-owned JSON file beside the Bot registry, written atomically by this
 * store alone, serialized in process. It holds no memory, prompt or message.
 */
const SESSIONS_VERSION = 1;
/** Older records go first; a deleted chat's record ages out here. */
const MAX_BOT_CHAT_MEMORY_SESSIONS = 200;

const StoredSessionSchema = z.strictObject({
  chatId: z.string().min(1),
  projectId: z.string().min(1),
  /** The provider session (Claude session or Codex thread) it belongs to. */
  providerSessionId: z.string().min(1),
  memoryOn: z.boolean(),
  executionHarness: z.enum(['claude', 'codex']),
});

const SessionsFileSchema = z.strictObject({
  version: z.literal(SESSIONS_VERSION),
  sessions: z.array(StoredSessionSchema),
});

type StoredBotChatMemorySession = z.output<typeof StoredSessionSchema>;

export interface BotChatMemorySessionStore {
  /** The chat's stored record; undefined when none or unreadable. */
  read(chatId: string): Promise<StoredBotChatMemorySession | undefined>;
  /** Stores the record, replacing the chat's earlier one. */
  put(session: StoredBotChatMemorySession): Promise<void>;
  /** Removes the chat's record when it has one. */
  remove(chatId: string): Promise<void>;
}

interface BotChatMemorySessionStoreDependencies {
  filePath: () => string;
  log: (message: string, error: unknown) => void;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

export function createBotChatMemorySessionStore(
  dependencies: BotChatMemorySessionStoreDependencies,
): BotChatMemorySessionStore {
  async function atomicWrite(
    filePath: string,
    contents: string,
  ): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFileAtomically(filePath, contents, {
      mode: 0o600,
      durable: true,
    });
  }

  let sessions: StoredBotChatMemorySession[] | null = null;
  // A newer file version is never read or overwritten by this build.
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
      if (errorCode(error) !== 'ENOENT') throw error;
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
    const parsed = SessionsFileSchema.safeParse(raw);
    if (!parsed.success)
      log('Bot chat memory sessions are invalid; starting empty', parsed.error);
    sessions = parsed.success ? parsed.data.sessions : [];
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
      // Reload before the next access: the file may or may not have changed.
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
          // Unreadable now: nothing restores, and the next access reads again.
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

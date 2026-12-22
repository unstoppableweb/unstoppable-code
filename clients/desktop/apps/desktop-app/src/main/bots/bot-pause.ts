/**
 * CAN-10682: a Bot's pause (Hide and pause), owned by Electron main. Design
 * and race table: the CAN-10682 PR description.
 *
 * - One record, `bot-pauses.json`, says which Bots are paused; this module
 *   is its only reader and writer, through one serial queue. A Bot is
 *   paused while it has an entry, whatever the entry's phase.
 * - Pause writes `pausing`, turns the Bot's schedules off (each marked, in
 *   one automations write), then writes `paused`. Resume writes `resuming`,
 *   turns back on only the marked schedules, then removes the entry. Both
 *   are idempotent, and startup finishes an entry left part-way.
 * - Triggers are never rewritten: delivery reads {@link isBotPaused} and
 *   drops the Bot's events while it is paused.
 * - A record that can't be read is never overwritten: every call rejects.
 */
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { writeFileAtomically } from '../lib/atomic-file';
import { isMissingFileError } from '../lib/fs-utils';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getBotPausesFilePath } from '../lib/paths';

export type BotPausePhase = 'pausing' | 'paused' | 'resuming';

export interface BotPauseEntry {
  readonly pausedAt: string;
  readonly phase: BotPausePhase;
}

/** One paused Bot, as Bot settings and the sidebar read it. */
export interface PausedBot {
  readonly botId: string;
  /** `false` while a pause hasn't finished turning schedules off. */
  readonly complete: boolean;
}

const FileSchema = z.strictObject({
  version: z.literal(1),
  bots: z.record(
    z.string().min(1).max(512),
    z.strictObject({
      pausedAt: z.string().max(64),
      phase: z.enum(['pausing', 'paused', 'resuming']),
    }),
  ),
});

type Entries = Readonly<Record<string, BotPauseEntry>>;

/** The read could not tell which Bots are paused; nothing was written. */
export class BotPausesUnreadableError extends Error {
  constructor() {
    super('The record of paused Bots could not be read.');
    this.name = 'BotPausesUnreadableError';
  }
}

export interface BotPauseDependencies {
  /** The stored text, or `null` when there is no file. */
  readonly readText: () => Promise<string | null>;
  readonly writeText: (text: string) => Promise<void>;
  /** Turns the Bot's schedules off and marks them (idempotent). */
  readonly pauseSchedules: (botId: string) => Promise<void>;
  /** Turns back on the Bot's marked schedules (idempotent). */
  readonly resumeSchedules: (botId: string) => Promise<void>;
  /**
   * Drops the Bot's trigger events already waiting to run (idempotent), so
   * none runs after Resume. Must not wait on {@link BotPauseService.isPaused}
   * through this service's queue.
   */
  readonly dropWaitingTriggers: (botId: string) => Promise<void>;
  /** A pause or resume a restart interrupted that couldn't be finished. */
  readonly warn?: (message: string, error: unknown) => void;
  readonly now: () => Date;
  /** After the record changed (each window reads the paused Bots again). */
  readonly onChange?: () => void;
}

export interface BotPauseService {
  pause(botId: string): Promise<void>;
  resume(botId: string): Promise<void>;
  isPaused(botId: string): Promise<boolean>;
  list(): Promise<PausedBot[]>;
  /** Finishes each pause or resume a restart interrupted. */
  reconcile(): Promise<void>;
}

export function parseBotPauses(text: string | null): Entries | null {
  if (text === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = FileSchema.safeParse(value);
  return parsed.success ? parsed.data.bots : null;
}

export function createBotPauseService(
  dependencies: BotPauseDependencies,
): BotPauseService {
  // Main is the only writer, so a read once is current until the next write.
  let cache: Entries | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };
  const load = async (): Promise<Entries> => {
    if (cache !== null) return cache;
    const entries = parseBotPauses(await dependencies.readText());
    if (entries === null) throw new BotPausesUnreadableError();
    cache = entries;
    return entries;
  };
  const store = async (entries: Entries): Promise<void> => {
    const text = JSON.stringify({ version: 1, bots: entries }, null, 2) + '\n';
    // Forget the cache first: a write whose outcome is unknown is read back.
    cache = null;
    await dependencies.writeText(text);
    cache = entries;
    dependencies.onChange?.();
  };
  const setPhase = async (
    botId: string,
    entries: Entries,
    phase: BotPausePhase,
  ): Promise<Entries> => {
    const next = {
      ...entries,
      [botId]: {
        pausedAt: entries[botId]?.pausedAt ?? dependencies.now().toISOString(),
        phase,
      },
    };
    await store(next);
    return next;
  };
  const finishPause = async (
    botId: string,
    entries: Entries,
  ): Promise<void> => {
    let current = entries;
    if (current[botId]?.phase !== 'pausing')
      current = await setPhase(botId, current, 'pausing');
    await dependencies.pauseSchedules(botId);
    // After `pausing` is stored: delivery's gate already drops new events.
    await dependencies.dropWaitingTriggers(botId);
    await setPhase(botId, current, 'paused');
  };
  const finishResume = async (
    botId: string,
    entries: Entries,
  ): Promise<void> => {
    let current = entries;
    if (current[botId]?.phase !== 'resuming')
      current = await setPhase(botId, current, 'resuming');
    await dependencies.resumeSchedules(botId);
    await store(
      Object.fromEntries(
        Object.entries(current).filter(([id]) => id !== botId),
      ),
    );
  };
  return {
    pause: (botId) =>
      serial(async () => {
        const entries = await load();
        if (entries[botId]?.phase === 'paused') return;
        await finishPause(botId, entries);
      }),
    resume: (botId) =>
      serial(async () => {
        const entries = await load();
        if (entries[botId] === undefined) return;
        await finishResume(botId, entries);
      }),
    // Not queued: delivery reads it under its per-Bot lock, which a pause
    // in this queue waits on (dropWaitingTriggers). The cache is what the
    // last write stored; without one (first read, or a write whose outcome
    // is unknown) the file is read as it is now, and not cached.
    isPaused: async (botId) => {
      if (cache !== null) return cache[botId] !== undefined;
      const entries = parseBotPauses(await dependencies.readText());
      if (entries === null) throw new BotPausesUnreadableError();
      return entries[botId] !== undefined;
    },
    list: () =>
      serial(async () =>
        Object.entries(await load())
          .map(([botId, entry]) => ({
            botId,
            complete: entry.phase !== 'pausing',
          }))
          .sort((left, right) => left.botId.localeCompare(right.botId)),
      ),
    reconcile: () =>
      serial(async () => {
        const entries = await load();
        for (const [botId, entry] of Object.entries(entries).sort(
          ([left], [right]) => left.localeCompare(right),
        )) {
          // One Bot that can't be finished doesn't hold the others.
          try {
            const current = await load();
            if (entry.phase === 'pausing') await finishPause(botId, current);
            else if (entry.phase === 'resuming')
              await finishResume(botId, current);
          } catch (error) {
            dependencies.warn?.(
              '[bots] A Bot pause or resume could not be finished',
              error,
            );
          }
        }
      }),
  };
}

let singleton: BotPauseService | null = null;
const listeners = new Set<() => void>();

/** Runs `listener` after the record of paused Bots changed (`bots:changed`). */
export function onBotPausesChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getBotPauseService(): BotPauseService {
  singleton ??= createBotPauseService({
    readText: async () => {
      try {
        return await readFile(getBotPausesFilePath(), 'utf8');
      } catch (error) {
        // Only a missing file means nothing is paused.
        if (isMissingFileError(error)) return null;
        throw new BotPausesUnreadableError();
      }
    },
    writeText: (text) =>
      writeFileAtomically(getBotPausesFilePath(), text, { durable: true }),
    pauseSchedules: async (botId) =>
      (await import('../automations/service'))
        .getAutomationsService()
        .pauseBotSchedules(botId),
    resumeSchedules: async (botId) =>
      (await import('../automations/service'))
        .getAutomationsService()
        .resumeBotSchedules(botId),
    dropWaitingTriggers: async (botId) =>
      (await import('./bot-trigger-delivery')).dropWaitingBotTriggerEvents(
        botId,
      ),
    warn: logMainProcessWarn,
    now: () => new Date(),
    onChange: () => {
      for (const listener of listeners) listener();
    },
  });
  return singleton;
}

/** Whether delivery holds back the Bot's trigger events; rejects when unreadable. */
export function isBotPaused(botId: string): Promise<boolean> {
  return getBotPauseService().isPaused(botId);
}

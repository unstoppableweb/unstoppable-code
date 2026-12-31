import type { ArmedChatWatcher } from '../services/daemon-chat-watcher-source';

type Warn = (message: string, error?: unknown) => void;

const PLACE_RETRY_MS = 60_000;
const PLACE_RETRY_MAX_MS = 30 * 60_000;

export interface ArmedRows<Row> {
  read(rows: readonly Row[]): Promise<ArmedChatWatcher[]>;
  stop(): void;
}

export function createArmedRows<Row extends { readonly id: string }>(options: {
  readonly waits: (row: Row) => boolean;
  readonly place: (row: Row) => Promise<ArmedChatWatcher | null>;
  readonly readAgain: () => void;
  readonly warn: Warn;
  readonly retryMs?: number;
}): ArmedRows<Row> {
  const { waits, place, readAgain, warn, retryMs = PLACE_RETRY_MS } = options;
  const lastPlaces = new Map<string, ArmedChatWatcher>();
  const unplaced = new Set<string>();
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const placed = async (row: Row): Promise<ArmedChatWatcher | undefined> => {
    let failure: unknown;
    try {
      const armed = await place(row);
      if (armed) {
        lastPlaces.set(row.id, armed);
        unplaced.delete(row.id);
        return armed;
      }
      lastPlaces.delete(row.id);
    } catch (error) {
      failure = error;
    }
    if (!unplaced.has(row.id))
      warn(
        `[watchers] Watcher ${row.id} waits: the chat it is for can't be found now.`,
        failure,
      );
    unplaced.add(row.id);
    return lastPlaces.get(row.id);
  };

  return {
    read: async (rows) => {
      const waiting = rows.filter(waits);
      const armed = await Promise.all(waiting.map(placed));
      const ids = new Set(waiting.map(({ id }) => id));
      for (const id of [...unplaced]) if (!ids.has(id)) unplaced.delete(id);
      for (const id of [...lastPlaces.keys()])
        if (!ids.has(id)) lastPlaces.delete(id);
      clearTimeout(timer);
      if (unplaced.size === 0) failures = 0;
      else if (!stopped) {
        timer = setTimeout(
          readAgain,
          Math.min(retryMs * 2 ** Math.min(failures, 5), PLACE_RETRY_MAX_MS),
        );
        timer.unref?.();
        failures += 1;
      }
      return armed.filter((each) => each !== undefined);
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

const REFUSAL_WRITE_MS = 30_000;

export interface ChatRefusals {
  refused(watcherId: string): Promise<void>;
  allowed(watcherId: string): Promise<void>;
}

export function createChatRefusals(
  write: (watcherId: string, through: number) => Promise<void>,
  now: () => number = Date.now,
): ChatRefusals {
  const refusals = new Map<string, { last: number; written: number }>();
  return {
    refused: async (watcherId) => {
      const last = now();
      const written = refusals.get(watcherId)?.written ?? -Infinity;
      if (last - written < REFUSAL_WRITE_MS) {
        refusals.set(watcherId, { last, written });
        return;
      }
      await write(watcherId, last);
      refusals.set(watcherId, { last, written: last });
    },
    allowed: async (watcherId) => {
      const refusal = refusals.get(watcherId);
      if (!refusal) return;
      if (refusal.last > refusal.written) await write(watcherId, refusal.last);
      refusals.delete(watcherId);
    },
  };
}

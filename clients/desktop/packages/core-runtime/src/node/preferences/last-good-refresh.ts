import type { PreferencesDocument, PreferencesLog } from './document';

export interface LastGoodRefresher {
  schedule(document: PreferencesDocument, confirmed: string): void;
  wait(document: PreferencesDocument): Promise<void>;
  running(): Promise<void>[];
}

export function createLastGoodRefresher(
  log: PreferencesLog,
): LastGoodRefresher {
  interface LastGoodRefresh {
    pending: string | null;
    running: Promise<void>;
  }

  const lastGoodRefreshes = new Map<string, LastGoodRefresh>();

  function schedule(document: PreferencesDocument, confirmed: string): void {
    const existing = lastGoodRefreshes.get(document.key);
    if (existing) {
      existing.pending = confirmed;
      return;
    }
    const refresh: LastGoodRefresh = {
      pending: confirmed,
      running: Promise.resolve(),
    };
    lastGoodRefreshes.set(document.key, refresh);
    refresh.running = (async (): Promise<void> => {
      for (;;) {
        const next = refresh.pending;
        if (next === null) break;
        refresh.pending = null;
        try {
          await document.install('lastGood', next);
        } catch (error) {
          log.error(
            'Failed to refresh the last-good preferences backup:',
            error,
          );
        }
      }
      lastGoodRefreshes.delete(document.key);
    })();
  }

  async function wait(document: PreferencesDocument): Promise<void> {
    await lastGoodRefreshes.get(document.key)?.running;
  }
  return {
    schedule,
    wait,
    running: (): Promise<void>[] =>
      Array.from(lastGoodRefreshes.values(), (refresh) => refresh.running),
  };
}

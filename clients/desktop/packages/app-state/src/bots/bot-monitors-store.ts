import type {
  BotMonitorStopOutcome,
  BotMonitorsSnapshot,
  BotsClient,
} from '@canopy/app-core';
import type { BotMonitor } from '@canopy/protocol/canopy-core/core';
import { isBotId } from '@canopy/protocol/chat-targets';

/** One Bot's monitor of one project task. */
export interface BotMonitorTarget {
  readonly botId: string;
  readonly projectId: string;
  readonly taskId: string;
}

/** The monitors every surface reads before the first read, or without one. */
export const UNAVAILABLE_BOT_MONITORS: BotMonitorsSnapshot = Object.freeze({
  status: 'unavailable',
} as const);

/**
 * Every live Bot's task monitors for one window (BOTS-21): the sidebar
 * creator marks and the monitor listings read one snapshot. Reads start with
 * the first subscriber and stop with the last, so a window that shows no
 * Bot-created row never reads. A read follows every `bots.subscribe()` notice
 * (a registry change, a monitor start or stop, Labs, focus) and every Stop
 * monitoring. A failed read replaces the last list: a mark then says the
 * monitoring could not be checked rather than keep a stale Stop.
 */
export interface BotMonitorsStore {
  readonly getSnapshot: () => BotMonitorsSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  /** Read again, for a row that has just appeared. */
  readonly refresh: () => void;
  /**
   * The person's Stop monitoring. The monitor leaves the snapshot when the
   * host confirms it, and a read follows either way.
   */
  readonly stop: (target: BotMonitorTarget) => Promise<BotMonitorStopOutcome>;
}

export function sameBotMonitorTarget(
  monitor: BotMonitorTarget,
  target: BotMonitorTarget,
): boolean {
  return (
    monitor.botId === target.botId &&
    monitor.projectId === target.projectId &&
    monitor.taskId === target.taskId
  );
}

function sameMonitors(
  a: readonly BotMonitor[],
  b: readonly BotMonitor[],
): boolean {
  return (
    a.length === b.length &&
    a.every((monitor, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        sameBotMonitorTarget(monitor, other) &&
        monitor.title === other.title &&
        monitor.startedAt === other.startedAt
      );
    })
  );
}

function sameSnapshot(a: BotMonitorsSnapshot, b: BotMonitorsSnapshot): boolean {
  if (a.status !== 'ready' || b.status !== 'ready')
    return a.status === b.status;
  return sameMonitors(a.monitors, b.monitors);
}

/** A store over `bots`; a host without monitors stays `unavailable`. */
export function createBotMonitorsStore(bots: BotsClient): BotMonitorsStore {
  let snapshot: BotMonitorsSnapshot = UNAVAILABLE_BOT_MONITORS;
  let sequence = 0;
  const listeners = new Set<() => void>();
  let unsubscribeBots: (() => void) | null = null;
  let refreshQueued = false;

  const publish = (next: BotMonitorsSnapshot): void => {
    if (sameSnapshot(snapshot, next)) return;
    snapshot = next;
    for (const listener of [...listeners]) listener();
  };

  const read = (): void => {
    const monitors = bots.monitors?.bind(bots);
    if (!monitors || listeners.size === 0) return;
    const current = ++sequence;
    void monitors().then(
      (next) => {
        // A later read, or a Stop meanwhile, owns the snapshot.
        if (current === sequence) publish(next);
      },
      () => undefined,
    );
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      if (listeners.size === 1) {
        unsubscribeBots = bots.subscribe(read);
        read();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          unsubscribeBots?.();
          unsubscribeBots = null;
          sequence += 1;
        }
      };
    },
    // Rows that appear together ask once.
    refresh: () => {
      if (refreshQueued) return;
      refreshQueued = true;
      queueMicrotask(() => {
        refreshQueued = false;
        read();
      });
    },
    stop: async (target) => {
      const stopMonitor = bots.stopMonitor?.bind(bots);
      const botId = target.botId;
      if (!stopMonitor || !isBotId(botId))
        return { ok: false, reason: 'unavailable' };
      const outcome = await stopMonitor({
        botId,
        projectId: target.projectId,
        taskId: target.taskId,
      });
      if (outcome.ok && snapshot.status === 'ready') {
        sequence += 1;
        publish({
          status: 'ready',
          monitors: snapshot.monitors.filter(
            (monitor) => !sameBotMonitorTarget(monitor, target),
          ),
        });
      }
      read();
      return outcome;
    },
  };
}

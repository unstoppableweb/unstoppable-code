import type {
  BotMonitorStopOutcome,
  BotMonitorsSnapshot,
  BotsClient,
} from '@canopy/app-core';
import type { BotMonitor } from '@canopy/protocol/canopy-core/core';
import { isBotId } from '@canopy/protocol/chat-targets';

export interface BotMonitorTarget {
  readonly botId: string;
  readonly projectId: string;
  readonly taskId: string;
}

export const UNAVAILABLE_BOT_MONITORS: BotMonitorsSnapshot = Object.freeze({
  status: 'unavailable',
} as const);

export interface BotMonitorsStore {
  readonly getSnapshot: () => BotMonitorsSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly refresh: () => void;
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

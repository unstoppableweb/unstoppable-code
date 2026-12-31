import type { BotHeldTasksSnapshot, BotsClient } from '@canopy/app-core';
import type { BotHeldTask } from '@canopy/protocol/canopy-core/core';

export const UNAVAILABLE_BOT_HELD_TASKS: BotHeldTasksSnapshot = Object.freeze({
  status: 'unavailable',
} as const);

export interface BotHeldTasksStore {
  readonly getSnapshot: () => BotHeldTasksSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly refresh: () => void;
}

const sameTask = (a: BotHeldTask, b: BotHeldTask): boolean =>
  a.botId === b.botId &&
  a.projectId === b.projectId &&
  a.taskId === b.taskId &&
  a.workAtOnce === b.workAtOnce &&
  a.firstMessage === b.firstMessage;

function sameSnapshot(
  a: BotHeldTasksSnapshot,
  b: BotHeldTasksSnapshot,
): boolean {
  if (a.status !== 'ready' || b.status !== 'ready')
    return a.status === b.status;
  return (
    a.tasks.length === b.tasks.length &&
    a.tasks.every((task, index) => {
      const other = b.tasks[index];
      return other !== undefined && sameTask(task, other);
    })
  );
}

export function createBotHeldTasksStore(bots: BotsClient): BotHeldTasksStore {
  let snapshot: BotHeldTasksSnapshot = UNAVAILABLE_BOT_HELD_TASKS;
  let generation = 0;
  let reading = false;
  let readAgain = false;
  const listeners = new Set<() => void>();
  let unsubscribeBots: (() => void) | null = null;

  const publish = (next: BotHeldTasksSnapshot): void => {
    if (sameSnapshot(snapshot, next)) return;
    snapshot = next;
    for (const listener of [...listeners]) listener();
  };

  const read = (): void => {
    const heldTasks = bots.heldTasks?.bind(bots);
    if (!heldTasks || listeners.size === 0) return;
    if (reading) {
      readAgain = true;
      return;
    }
    reading = true;
    const current = generation;
    const settle = (next: BotHeldTasksSnapshot): void => {
      reading = false;
      if (current === generation) publish(next);
      if (readAgain) {
        readAgain = false;
        read();
      }
    };
    void heldTasks().then(settle, () => settle({ status: 'failed' }));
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
          generation += 1;
          readAgain = false;
          snapshot = UNAVAILABLE_BOT_HELD_TASKS;
        }
      };
    },
    refresh: read,
  };
}

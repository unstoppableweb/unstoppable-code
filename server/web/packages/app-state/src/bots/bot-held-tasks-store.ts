import type { BotHeldTasksSnapshot, BotsClient } from '@canopy/app-core';
import type { BotHeldTask } from '@canopy/protocol/canopy-core/core';

/** The held tasks every surface reads before the first read, or without one. */
export const UNAVAILABLE_BOT_HELD_TASKS: BotHeldTasksSnapshot = Object.freeze({
  status: 'unavailable',
} as const);

/**
 * The Bot tasks waiting for a free slot, for one window (CAN-10290): the
 * chat's Waiting line, the sidebar rows and the monitor listings read one
 * snapshot. Reads start with the first subscriber and stop with the last.
 * A read follows every `bots.subscribe()` notice (a held task added, sent or
 * dropped, a Work at once saved, Labs, focus). One read runs at a time, and
 * notices meanwhile ask for one more read after it, so a burst of notices
 * costs two reads. A failed read replaces the last list, and the list is
 * forgotten when the last subscriber leaves, so nothing shows rather than a
 * stale Waiting.
 */
export interface BotHeldTasksStore {
  readonly getSnapshot: () => BotHeldTasksSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * Read again: a held task's chat was seen to start here, which changes
   * no held row, so no notice comes for it.
   */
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

/** A store over `bots`; a host without held tasks stays `unavailable`. */
export function createBotHeldTasksStore(bots: BotsClient): BotHeldTasksStore {
  let snapshot: BotHeldTasksSnapshot = UNAVAILABLE_BOT_HELD_TASKS;
  /** Bumped when the last subscriber leaves: a read from before is dropped. */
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
      // A read from before the last subscriber left publishes nothing, but
      // a subscriber that came back meanwhile still gets its read.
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

import {
  BACKGROUND_HELPER_PRIORITIES,
  type BackgroundHelperPriority,
} from '@canopy/core-runtime/node/agent/helpers';
import {
  BackgroundHelperQueue,
  DEFAULT_BACKGROUND_HELPER_INITIAL_DELAY_MS,
  DEFAULT_BACKGROUND_HELPER_INTER_TASK_DELAY_MS,
} from '@canopy/desktop-shared/lib/background-helper-queue';

export { BACKGROUND_HELPER_PRIORITIES, type BackgroundHelperPriority };

/**
 * Electron main's helper queue. The scheduler lives in desktop-shared so the
 * core daemon composes the same one for the helpers it serves.
 */
export const backgroundHelperQueue = new BackgroundHelperQueue();

/** Permanently stops the process-wide helper queue during app teardown. */
export function shutdownBackgroundHelperQueue(): void {
  backgroundHelperQueue.shutdown();
}

/** Runs one background helper on the process-wide queue. */
export function enqueueBackgroundHelperTask<T>(options: {
  priority: BackgroundHelperPriority;
  task: () => Promise<T>;
  signal?: AbortSignal;
}): Promise<T> {
  return backgroundHelperQueue.enqueue(options);
}

export const backgroundHelperQueueTestExports = {
  reset(): void {
    backgroundHelperQueue.resetForTests();
  },
  defaultInitialDelayMs: DEFAULT_BACKGROUND_HELPER_INITIAL_DELAY_MS,
  defaultInterTaskDelayMs: DEFAULT_BACKGROUND_HELPER_INTER_TASK_DELAY_MS,
};

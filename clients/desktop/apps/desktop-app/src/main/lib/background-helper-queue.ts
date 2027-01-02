import {
  BACKGROUND_HELPER_PRIORITIES,
  type BackgroundHelperPriority,
} from '@canopy/core-runtime/node/agent/helpers';
import {
  machineSlots,
  type MachineSize,
} from '@canopy/core-runtime/node/concurrency';
import { BackgroundHelperQueue } from '@canopy/desktop-shared/lib/background-helper-queue';

export { BACKGROUND_HELPER_PRIORITIES, type BackgroundHelperPriority };

const HELPER_SLOTS = {
  min: 1,
  max: 4,
  cpusPerSlot: 4,
  memoryBytesPerSlot: 6 * 1024 ** 3,
};

export function createBackgroundHelperQueue(
  machine?: MachineSize,
): BackgroundHelperQueue {
  return new BackgroundHelperQueue(undefined, {
    slots: (): number => machineSlots(HELPER_SLOTS, machine),
    lanes: {
      [BACKGROUND_HELPER_PRIORITIES.branchNaming]: 'branch-naming',
      [BACKGROUND_HELPER_PRIORITIES.worktreeSummary]: 'worktree-summary',
      [BACKGROUND_HELPER_PRIORITIES.memoryConsolidation]: 'long',
      [BACKGROUND_HELPER_PRIORITIES.memoryImport]: 'long',
      [BACKGROUND_HELPER_PRIORITIES.skillSuggestions]: 'long',
    },
  });
}

export const backgroundHelperQueue = createBackgroundHelperQueue();

export function shutdownBackgroundHelperQueue(): void {
  backgroundHelperQueue.shutdown();
}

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
};

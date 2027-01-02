import {
  BACKGROUND_HELPER_PRIORITIES,
  createBackgroundHelperQueue,
} from '../background-helper-queue';

const GIB = 1024 ** 3;
const { chatMetadata, memoryConsolidation, memoryImport } =
  BACKGROUND_HELPER_PRIORITIES;

export function registerBackgroundHelperQueueSuite(): void {
  describe('background helpers', () => {
    it('name a new chat while a memory run is still going, and never overlap two memory runs', async () => {
      const queue = createBackgroundHelperQueue({
        cpuCount: 32,
        memoryBytes: 125 * GIB,
      });
      queue.resetForTests();
      const started = Promise.withResolvers<void>();
      const memory = Promise.withResolvers<void>();
      const memoryImported = jest.fn(() => Promise.resolve());
      const first = queue.enqueue({
        priority: memoryConsolidation,
        task: () => {
          started.resolve();
          return memory.promise;
        },
      });
      await started.promise;
      const second = queue.enqueue({
        priority: memoryImport,
        task: memoryImported,
      });
      await queue.enqueue({
        priority: chatMetadata,
        task: () => Promise.resolve(),
      });
      expect(memoryImported).not.toHaveBeenCalled();
      memory.resolve();
      await Promise.all([first, second]);
      expect(memoryImported).toHaveBeenCalledTimes(1);
    });
  });
}

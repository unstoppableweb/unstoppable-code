import type { MachineSize } from '@canopy/core-runtime/node/concurrency';
import {
  BACKGROUND_HELPER_QUEUE_SHUTDOWN_MESSAGE,
  type BackgroundHelperQueue,
} from '@canopy/desktop-shared/lib/background-helper-queue';
import {
  BACKGROUND_HELPER_PRIORITIES,
  createBackgroundHelperQueue,
  type BackgroundHelperPriority,
} from '../background-helper-queue';

const GIB = 1024 ** 3;
const SMALL: MachineSize = { cpuCount: 4, memoryBytes: 15.5 * GIB };
const LARGE: MachineSize = { cpuCount: 32, memoryBytes: 125 * GIB };
const {
  branchNaming,
  chatMetadata,
  worktreeSummary,
  memoryConsolidation,
  memoryImport,
  skillSuggestions,
} = BACKGROUND_HELPER_PRIORITIES;

async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise<void>((resolve) => setImmediate(resolve));
}

class HeldRuns {
  readonly started: string[] = [];
  readonly running = new Map<string, () => void>();
  readonly queue: BackgroundHelperQueue;

  constructor(machine: MachineSize) {
    this.queue = createBackgroundHelperQueue(machine);
    this.queue.resetForTests();
  }

  add(name: string, priority: BackgroundHelperPriority): Promise<void> {
    return this.queue.enqueue({
      priority,
      task: () =>
        new Promise<void>((resolve) => {
          this.started.push(name);
          this.running.set(name, resolve);
        }),
    });
  }

  async end(name: string): Promise<void> {
    const finish = this.running.get(name);
    if (!finish) throw new Error(`${name} is not running.`);
    this.running.delete(name);
    finish();
    await settle();
  }
}

export function registerBackgroundHelperQueueSuite(): void {
  describe('background helpers share the places a machine has (CAN-9913)', () => {
    it('finishes a chat title while a memory run is still going', async () => {
      const runs = new HeldRuns(LARGE);
      const memory = runs.add('memory', memoryConsolidation);
      await settle();
      const title = runs.add('title', chatMetadata);
      await settle();
      await runs.end('title');
      await title;
      expect([...runs.running.keys()]).toEqual(['memory']);
      await runs.end('memory');
      await memory;
    });

    it.each<[string, readonly BackgroundHelperPriority[]]>([
      [
        'long runs',
        [
          memoryConsolidation,
          memoryConsolidation,
          memoryImport,
          skillSuggestions,
        ],
      ],
      ['branch names', [branchNaming, branchNaming, branchNaming]],
      ['worktree summaries', [worktreeSummary, worktreeSummary]],
    ])('never overlaps two %s, with places to spare', async (_kind, order) => {
      const runs = new HeldRuns(LARGE);
      const all = order.map((priority, index) =>
        runs.add(`run ${index}`, priority),
      );
      for (let index = 0; index < order.length; index += 1) {
        await settle();
        expect([...runs.running.keys()]).toEqual([`run ${index}`]);
        await runs.end(`run ${index}`);
      }
      await Promise.all(all);
    });

    it.each([
      [4, 15.5, 1],
      [8, 15.5, 2],
      [12, 31, 3],
      [12, 62, 3],
      [32, 125, 4],
      [32, 7.5, 1],
    ])(
      'on %i cores and %d GiB runs %i titles at once',
      async (cpuCount, gib, places) => {
        const runs = new HeldRuns({ cpuCount, memoryBytes: gib * GIB });
        const titles = Array.from({ length: 6 }, (_, index) =>
          runs.add(`title ${index}`, chatMetadata),
        );
        await settle();
        expect(runs.running.size).toBe(places);
        while (runs.running.size > 0) {
          const [name = ''] = runs.running.keys();
          await runs.end(name);
          expect(runs.running.size).toBeLessThanOrEqual(places);
        }
        await Promise.all(titles);
        expect(runs.started).toHaveLength(6);
      },
    );

    it('with one place runs one task at a time, the most urgent next', async () => {
      const runs = new HeldRuns(SMALL);
      const memory = runs.add('memory', memoryConsolidation);
      await settle();
      const title = runs.add('title', chatMetadata);
      const branch = runs.add('branch', branchNaming);
      await settle();
      expect(runs.started).toEqual(['memory']);
      await runs.end('memory');
      expect([...runs.running.keys()]).toEqual(['branch']);
      await runs.end('branch');
      expect([...runs.running.keys()]).toEqual(['title']);
      await runs.end('title');
      await Promise.all([memory, title, branch]);
    });

    it('starts nothing after shutdown', async () => {
      const runs = new HeldRuns(LARGE);
      const memory = runs.add('memory', memoryConsolidation);
      const second = runs.add('second', memoryImport);
      await settle();
      runs.queue.shutdown();
      await expect(second).rejects.toThrow(
        BACKGROUND_HELPER_QUEUE_SHUTDOWN_MESSAGE,
      );
      await runs.end('memory');
      await memory;
      await expect(runs.add('late', chatMetadata)).rejects.toThrow(
        BACKGROUND_HELPER_QUEUE_SHUTDOWN_MESSAGE,
      );
      await settle();
      expect(runs.started).toEqual(['memory']);
    });
  });
}

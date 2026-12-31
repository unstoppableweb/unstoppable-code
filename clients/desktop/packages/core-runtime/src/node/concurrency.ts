import { availableParallelism, totalmem } from 'node:os';

export function normalizeLimit(limit: number): number {
  return Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
}

export interface MachineSize {
  readonly cpuCount: number;
  readonly memoryBytes: number;
}

export interface MachineSlotLimits {
  readonly min: number;
  readonly max: number;
  readonly cpusPerSlot: number;
  readonly memoryBytesPerSlot: number;
}

export function machineSlots(
  limits: MachineSlotLimits,
  machine: MachineSize = {
    cpuCount: availableParallelism(),
    memoryBytes: totalmem(),
  },
): number {
  const fitting = Math.min(
    limits.max,
    Math.floor(machine.cpuCount / limits.cpusPerSlot),
    Math.floor(machine.memoryBytes / limits.memoryBytesPerSlot),
  );
  return Math.max(limits.min, fitting);
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = normalizeLimit(concurrency);
  const indexedItems = items.map((item, index): { item: T; index: number } => ({
    item,
    index,
  }));
  const results: R[] = [];
  results.length = items.length;
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < indexedItems.length) {
      const index = nextIndex;
      nextIndex += 1;
      const entry = indexedItems[index];
      if (!entry) {
        continue;
      }
      results[entry.index] = await mapper(entry.item, entry.index);
    }
  }

  const workerCount = Math.min(limit, indexedItems.length);
  await Promise.all(
    Array.from({ length: workerCount }, async (): Promise<void> => {
      await worker();
    }),
  );

  return results;
}

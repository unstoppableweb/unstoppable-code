import { createHeapGuard } from '@canopy/core-runtime/node/heap-guard/heap-guard';
import {
  createAllocationSampler,
  createAllocationSamplerHolds,
  followHeapPressure,
  summarizeAllocations,
} from '../../../memory-log/allocation-sampler';
import { createMemoryLog } from '../../../memory-log/memory-log';

const directory = process.argv[2];
const marker = process.argv[3];
if (!directory || !marker)
  throw new Error('Usage: heap-crash-child <logs> <marker>');

const retained: string[] = [];

function retainCustomerLedgerRows(count: number): void {
  for (let index = 0; index < count; index += 1)
    retained.push(`${marker}:${index}:${'x'.repeat(2048)}`.slice(0));
}

async function main(): Promise<void> {
  const sampler = createAllocationSampler();
  const holds = createAllocationSamplerHolds(sampler);
  const guard = createHeapGuard({
    host: 'heap-crash-child',
    env: {},
    exposeGlobal: false,
  });
  guard.onLevelChange((level) => followHeapPressure(holds, level));
  const log = createMemoryLog({
    directory,
    resourceSnapshot: () => undefined,
    heapGuard: () => {
      const snapshot = guard.snapshot();
      return {
        level: snapshot.currentLevel,
        shedEvents: snapshot.shedEventCount,
      };
    },
    onHeapShed: (listener) => guard.onShed(listener),
    components: {},
    allocations: async () => {
      const profile = await sampler.readProfile();
      return profile ? summarizeAllocations(profile) : null;
    },
    warn: () => undefined,
  });
  for (;;) {
    retainCustomerLedgerRows(4096);
    guard.sampleNow();
    await log.sample();
  }
}

void main();

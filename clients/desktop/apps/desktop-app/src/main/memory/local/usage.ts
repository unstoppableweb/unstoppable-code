import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import {
  flushPendingUsage as flushLocalUsage,
  type DeferredUsageKeys,
} from '@canopy/memory-store/usage';

export {
  deleteUsageEntries,
  flushPendingMemoryUsageForScope,
  readUsage,
  recordUsage,
  recordUsageSignals,
  recordUsageSoon,
  seedEntry,
  USAGE_BATCH_DELAY_MS,
  usageEntryFor,
  type DeferredUsageKeys,
  type MemoryUsageEntry,
  type MemoryUsageSnapshot,
} from '@canopy/memory-store/usage';

// Keep topic parsing and the daemon round trip off the prompt path. Shutdown
// drains these calls alongside the user and workspace store's usage batches.
const pendingBotUsage = new Set<Promise<void>>();

export function recordBotUsageSoon(
  scope: Extract<LocalMemoryScopeRequest, { scope: 'bot' }>,
  fileKeys: string[],
  deferredKeys?: DeferredUsageKeys,
): void {
  if (!fileKeys.length && !deferredKeys) return;
  const keys = [...fileKeys];
  const pending = new Promise<void>((ready) => setImmediate(ready))
    .then(async () => {
      if (deferredKeys) {
        try {
          keys.push(...deferredKeys());
        } catch {
          // A topic parse failure must not discard the injected inbox notes.
        }
      }
      if (!keys.length) return;
      const { writeBotUsageInDaemon } =
        await import('../../lib/daemon-memory-bot-usage-route');
      await writeBotUsageInDaemon(scope, { kind: 'record', fileKeys: keys });
    })
    .catch(() => undefined)
    .finally(() => pendingBotUsage.delete(pending));
  pendingBotUsage.add(pending);
}

export async function flushPendingUsage(): Promise<void> {
  await Promise.all([flushLocalUsage(), ...pendingBotUsage]);
}

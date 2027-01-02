import { resolve } from 'node:path';

import type {
  MemoryDeviceRef,
  MemoryScopeRef,
} from '@canopy/protocol/memory-sync';
import type { MemoryConsolidationResult } from '@canopy/memory-consolidation/run';
import type { LocalMemorySyncedConsolidation } from './replica-hooks';

import type { MemoryReplicaBinding } from './replica-files';
import { memoryScopeKey } from './replica-layout';

export interface MemoryReplicaEntry {
  accountId: string;
  scope: MemoryScopeRef;
  dir: string;
  binding: MemoryReplicaBinding;
  device: MemoryDeviceRef;
  onLocalChange: () => void;
  recordUsage: (counts: ReadonlyMap<string, number>, usedAt: string) => void;
  recordUsageAdmitted?: (
    counts: ReadonlyMap<string, number>,
    usedAt: string,
    shouldContinue: () => boolean | Promise<boolean>,
  ) => Promise<boolean>;
  runConsolidation: (
    reason: 'scheduled' | 'manual',
    run: (
      consolidation: LocalMemorySyncedConsolidation,
    ) => Promise<MemoryConsolidationResult>,
    signal?: AbortSignal,
  ) => Promise<MemoryConsolidationResult>;
}

export class MemoryReplicaRegistry {
  private readonly byDir = new Map<string, MemoryReplicaEntry>();

  constructor(private readonly onChange: () => void = (): void => undefined) {}

  register(entry: MemoryReplicaEntry): void {
    const dir = resolve(entry.dir);
    const previous = this.byDir.get(dir);
    this.byDir.set(dir, { ...entry, dir });
    if (
      previous?.accountId !== entry.accountId ||
      memoryScopeKey(previous.scope) !== memoryScopeKey(entry.scope)
    ) {
      this.onChange();
    }
  }

  unregisterDir(dir: string): void {
    if (this.byDir.delete(resolve(dir))) this.onChange();
  }

  unregisterAccount(accountId: string): void {
    let removed = false;
    for (const [dir, entry] of this.byDir) {
      if (entry.accountId !== accountId) continue;
      this.byDir.delete(dir);
      removed = true;
    }
    if (removed) this.onChange();
  }

  dirFor(accountId: string, scope: MemoryScopeRef): string | null {
    const key = memoryScopeKey(scope);
    for (const entry of this.byDir.values()) {
      if (
        entry.accountId === accountId &&
        memoryScopeKey(entry.scope) === key
      ) {
        return entry.dir;
      }
    }
    return null;
  }

  entryForDir(dir: string): MemoryReplicaEntry | null {
    return this.byDir.get(resolve(dir)) ?? null;
  }
}

import { resolve } from 'node:path';

export type ConsolidationRunKind = 'consolidation' | 'rebuild';

export interface ConsolidationRunTracker {
  isRunning(scopeDir: string): boolean;
  isRebuilding(scopeDir: string): boolean;
  /** Reserves the scope; returns false when another run already owns it. */
  begin(scopeDir: string, kind?: ConsolidationRunKind): boolean;
  end(scopeDir: string): void;
  reset(): void;
}

/**
 * Per-scope single-run guard keyed by resolved scope directory so the same
 * scope cannot run two consolidations or rebuilds concurrently.
 */
export function createConsolidationRunTracker(): ConsolidationRunTracker {
  const running = new Map<string, ConsolidationRunKind>();
  return {
    isRunning(scopeDir: string): boolean {
      return running.has(resolve(scopeDir));
    },
    isRebuilding(scopeDir: string): boolean {
      return running.get(resolve(scopeDir)) === 'rebuild';
    },
    begin(
      scopeDir: string,
      kind: ConsolidationRunKind = 'consolidation',
    ): boolean {
      const key = resolve(scopeDir);
      if (running.has(key)) return false;
      running.set(key, kind);
      return true;
    },
    end(scopeDir: string): void {
      running.delete(resolve(scopeDir));
    },
    reset(): void {
      running.clear();
    },
  };
}

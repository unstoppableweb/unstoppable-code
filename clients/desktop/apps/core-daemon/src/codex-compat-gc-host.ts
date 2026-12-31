import {
  COMPAT_GC_INTERVAL_MS,
  runCodexCompatGc,
} from '@canopy/execution-engine/node/plugins/codex-compat-gc';

/**
 * CAN-9911 I4a (Ruling 16:12): the daemon is the sole deleter of
 * codex_compatibility_cache. Its keyed GC runs only after a daemon Codex
 * compat prepare, marketplace refresh or install, holding the D3 marketplace mutation
 * lock, at most once per COMPAT_GC_INTERVAL_MS: never at startup and never on
 * a timer. A failed run is dropped; a later trigger past the window retries.
 */
export function createDaemonCodexCompatGc(options: {
  readonly dataRoot: string;
  readonly lock: { run<T>(operation: () => Promise<T>): Promise<T> };
  readonly now?: () => number;
  readonly sweep?: () => Promise<void>;
}): { afterWrite(write?: 'catalog'): Promise<void> } {
  let nextAt = 0;
  return {
    async afterWrite(write) {
      const now = (options.now ?? Date.now)();
      const compat = now >= nextAt;
      const sweep = write === 'catalog' ? options.sweep : undefined;
      if (!compat && !sweep) return;
      if (compat) nextAt = now + COMPAT_GC_INTERVAL_MS;
      // A prepare does not count as a payload sweep. Never let a failed
      // maintenance step turn a committed write into a retry.
      await options.lock
        .run(async () => {
          if (sweep) await sweep().catch(() => undefined);
          if (compat)
            await runCodexCompatGc({ dataRoot: options.dataRoot, now });
        })
        .catch(() => undefined);
    },
  };
}

import {
  COMPAT_GC_INTERVAL_MS,
  runCodexCompatGc,
} from '@canopy/execution-engine/node/plugins/codex-compat-gc';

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

import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { createDataRootInvocableInventoryRuntime } from '@canopy/core-runtime/node/catalog/invocable-inventory-data-root';
import type { CoreInvocableInventoryHost } from '@canopy/core-runtime/node/catalog/invocable-inventory-handlers';
import { resolveDaemonBundledSkillsDir } from './plugin-reads';

export interface DaemonInvocableInventoryOptions {
  readonly dataRoot: string;
  readonly brandId?: string;
  readonly brandDisplayName?: string;
  readonly bundledSkillsDir?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly os: NodeJS.Platform;
  readonly listForChat?: () => CoreInvocableInventoryHost['listForChat'];
  readonly resolveForChat?: () => CoreInvocableInventoryHost['resolveForChat'];
  readonly now?: () => number;
  readonly logWarn?: (message: string, error: unknown) => void;
}

export function createDaemonInvocableInventory(
  options: DaemonInvocableInventoryOptions,
): ReturnType<typeof createDataRootInvocableInventoryRuntime> {
  const env = options.environment ?? process.env;
  return createDataRootInvocableInventoryRuntime({
    ...options,
    resolveBundledSkillsDir: () =>
      resolveDaemonBundledSkillsDir({ brandId: options.brandId, env }),
    resolveCodexHome: (environment, os) =>
      resolveCodexHomeFromEnvironment({ environment, os }) ?? undefined,
    flushDirectory: async (dirPath: string): Promise<void> => {
      await flushDirectory(dirPath);
    },
  });
}
